// ARCH-06：完整快照、删除标记、源契约与 dry-run/幂等回归（全部临时仓库/临时源，不读真实 ~/.pi）。
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { makeEnvelope } from '../src/protocol/index.mjs';
import { collectObjects } from '../src/adapters/index.mjs';
import autoNext from '../src/adapters/adapters/auto-next.mjs';
import handoffPointer from '../src/adapters/adapters/handoff-pointer.mjs';
import * as taskboardModule from '../src/adapters/adapters/taskboard.mjs';
const taskboard = taskboardModule.default || taskboardModule;
const SUPPORTED_SCHEMA_VERSIONS = taskboardModule.SUPPORTED_SCHEMA_VERSIONS;
const TASKBOARD_SCHEMA_VERSION = taskboardModule.TASKBOARD_SCHEMA_VERSION;
import { loadConfig } from '../src/core/config.mjs';
import { readAllObjects, readManifestFile, writeObjects } from '../src/core/sync/store.mjs';
import { buildViews, readView } from '../src/core/sync/views.mjs';
import { mergeGroup } from '../src/core/sync/merge.mjs';
import { syncEngine } from '../src/core/sync/engine.mjs';
import { runRebuild } from '../src/core/commands/rebuild.mjs';

let DatabaseSync = null;
try {
  ({ DatabaseSync } = await import('node:sqlite'));
} catch {
  DatabaseSync = null;
}
const hasSqlite = Boolean(DatabaseSync);

function tmpRoot(prefix) {
  return fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), `pws-removal-${prefix}-`));
}

function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(value, null, 2));
}

function writeText(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text, 'utf8');
}

function sha256File(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

function makeCfg(root, deviceId) {
  const home = path.join(root, `home-${deviceId}`);
  const repo = path.join(root, 'repo');
  const stateDir = path.join(root, `state-${deviceId}`);
  const agentDir = path.join(home, '.pi', 'agent');
  const cfgDir = path.join(home, '.config', 'pi-workspace-sync');
  fs.mkdirSync(cfgDir, { recursive: true });
  fs.writeFileSync(path.join(cfgDir, 'config.toml'), [
    'host = "test-host"',
    '[device]',
    `id = "${deviceId}"`,
    '[data]',
    `repo_dir = "${repo}"`,
    'remote = "origin"',
    'branch = "sync/v1"',
    '[state]',
    `dir = "${stateDir}"`,
    '[pi]',
    `agent_dir = "${agentDir}"`,
    `pi_hub_dir = "${path.join(home, '.config', 'pi-hub')}"`,
    `handoff_state_dir = "${path.join(agentDir, 'state', 'agent-handoff')}"`,
    `mailbox_dir = "${path.join(agentDir, 'mailbox')}"`,
    `session_history_dir = "${path.join(agentDir, 'session-history')}"`,
    `sessions_dir = "${path.join(agentDir, 'sessions')}"`,
    `taskboard_db = "${path.join(agentDir, 'state', 'taskboard', 'board.db')}"`,
    '[legacy]',
    `repo_dir = "${path.join(home, 'pi-relay')}"`,
    '',
  ].join('\n'));
  const cfgCtx = loadConfig({
    home,
    hostname: 'test-host',
    env: { HOME: home },
    argv: {},
    cwd: root,
  });
  return { home, repo, stateDir, agentDir, cfgCtx };
}

const TASK_DDL = `
  CREATE TABLE tasks (
    id TEXT PRIMARY KEY, board TEXT, cwd TEXT, title TEXT, spec TEXT, spec_path TEXT,
    acceptance TEXT, role TEXT, state TEXT, priority INTEGER, level TEXT, due_at TEXT,
    expires_at TEXT, progress INTEGER, progress_note TEXT, checkpoints_json TEXT,
    archived_at TEXT, seq INTEGER, max_attempts INTEGER, attempt INTEGER, last_token TEXT,
    version INTEGER, idem_key TEXT, created_by TEXT, created_at TEXT, updated_at TEXT,
    finished_at TEXT, result_summary TEXT, result_json TEXT, last_error TEXT, needs TEXT,
    queue_reason TEXT, locks_json TEXT, constraints_json TEXT
  );
  CREATE TABLE leases (
    task_id TEXT PRIMARY KEY, attempt INTEGER, token TEXT, owner TEXT, session_id TEXT,
    pid INTEGER, proc_start TEXT, host TEXT, claimed_at TEXT, heartbeat_at TEXT,
    expires_at TEXT, ttl_sec INTEGER, transport TEXT, run_id TEXT, agent TEXT,
    brief_path TEXT, dispatch_state TEXT, spawn_error TEXT, log_path TEXT
  );
  CREATE TABLE task_deps (task_id TEXT, depends_on TEXT, PRIMARY KEY (task_id, depends_on));
`;

function createBoardDb(dbPath, { version = 11 } = {}) {
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const db = new DatabaseSync(dbPath);
  try {
    db.exec(TASK_DDL);
    if (version >= 11) db.exec('ALTER TABLE tasks ADD COLUMN model TEXT');
    // v10 adds a private outbox, not another synchronized object kind.
    if (version >= 10) db.exec("CREATE TABLE callback_outbox (id INTEGER PRIMARY KEY, body TEXT); INSERT INTO callback_outbox VALUES (1, 'outbox-only')");
    db.exec(`PRAGMA user_version = ${version}`);
  } finally {
    db.close();
  }
}

function withDb(dbPath, fn) {
  const db = new DatabaseSync(dbPath);
  try {
    return fn(db);
  } finally {
    db.close();
  }
}

function insertTask(db, row) {
  db.prepare(`INSERT INTO tasks (id, board, cwd, title, spec, role, state, priority, seq,
    version, created_at, updated_at, locks_json, checkpoints_json, acceptance, constraints_json)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
    row.id, 'main', row.cwd ?? '/work/proj-alpha', row.title ?? row.id, row.spec ?? 'spec',
    'worker', row.state ?? 'todo', 0, row.seq ?? 1, row.version ?? 1,
    row.created_at ?? '2026-01-01T00:00:00.000Z', row.updated_at ?? '2026-01-01T00:00:00.000Z',
    '[]', '[]', '', '[]',
  );
}

function insertLease(db, row) {
  db.prepare(`INSERT INTO leases (task_id, attempt, token, owner, session_id, pid, proc_start,
    host, claimed_at, heartbeat_at, expires_at, ttl_sec)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
    row.task_id, 1, `lease-token-${row.task_id}`, row.owner ?? 'agent-a', 'sess-lease',
    1234, '5678', 'host-a', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z',
    row.expires_at ?? '2099-01-01T00:00:00.000Z', 600,
  );
}

function insertDep(db, taskId, dependsOn) {
  db.prepare('INSERT INTO task_deps (task_id, depends_on) VALUES (?, ?)').run(taskId, dependsOn);
}

function readDevView(dev, kind, key) {
  return readView(dev.repo, kind, key, { stateDir: dev.stateDir });
}

function assertNoActiveView(view, label) {
  assert.ok(view, `missing view: ${label}`);
  if (view.kind === 'taskboard.lease') {
    assert.equal(view.deleted, true, `${label} should be deleted`);
    assert.equal(view.value.owner, null, `${label} owner must be cleared`);
    assert.equal(view.value.declarations.length, 0, `${label} declarations must be cleared`);
    return;
  }
  assert.equal(view.deleted, true, `${label} should be deleted`);
  assert.equal(view.value, null, `${label} value must be cleared`);
}

test('完整快照删除：next/租约/依赖/普通任务删除后视图清空、二次同步幂等、另一设备 rebuild 不复活', { skip: !hasSqlite }, async () => {
  const root = tmpRoot('delete-flow');
  try {
    const a = makeCfg(root, 'dev-a');
    const nextDir = path.join(a.agentDir, 'state', 'auto', 'next');
    const markerKeep = { sessionId: 'sess-keep', cwd: '/work/proj-alpha', next: 'keep-next', at: '2026-01-01T00:00:00.000Z' };
    const markerDrop = { sessionId: 'sess-drop', cwd: '/work/proj-alpha', next: 'drop-next', at: '2026-01-01T00:00:00.000Z' };
    writeJson(path.join(nextDir, 'keep.json'), markerKeep);
    writeJson(path.join(nextDir, 'drop.json'), markerDrop);

    const dbPath = path.join(a.agentDir, 'state', 'taskboard', 'board.db');
    createBoardDb(dbPath);
    withDb(dbPath, (db) => {
      insertTask(db, { id: 't-keep', title: 'keep task', state: 'doing', version: 2 });
      insertTask(db, { id: 't-drop', title: 'drop task', state: 'todo', version: 1 });
      insertLease(db, { task_id: 't-keep' });
      insertDep(db, 't-keep', 't-drop');
    });

    const first = await syncEngine({ cfgCtx: a.cfgCtx, noNet: true, now: new Date('2026-01-02T00:00:00.000Z') });
    assert.equal(first.rc, 0, JSON.stringify(first.errors || []));
    assert.ok(first.written >= 6, `first sync should write live objects, got ${first.written}`);
    assert.equal(readDevView(a, 'auto.next', 'sess-drop').value.next, 'drop-next');
    const leaseBefore = readDevView(a, 'taskboard.lease', 't-keep');
    assert.equal(leaseBefore.value.declarations.length, 1);
    assert.equal(leaseBefore.value.declarations[0].active, true);
    assert.equal(readDevView(a, 'taskboard.dep', 't-keep__t-drop').value.task_id, 't-keep');
    assert.equal(readDevView(a, 'taskboard.task', 't-drop').value.title, 'drop task');

    // 清除标记、释放租约、删除依赖、删除普通任务
    fs.rmSync(path.join(nextDir, 'drop.json'));
    withDb(dbPath, (db) => {
      db.prepare('DELETE FROM leases WHERE task_id = ?').run('t-keep');
      db.prepare('DELETE FROM task_deps WHERE task_id = ? AND depends_on = ?').run('t-keep', 't-drop');
      db.prepare('DELETE FROM tasks WHERE id = ?').run('t-drop');
    });

    const second = await syncEngine({ cfgCtx: a.cfgCtx, noNet: true, now: new Date('2026-01-02T00:01:00.000Z') });
    assert.equal(second.rc, 0);
    assert.equal(second.deleted, 4, `expected 4 tombstones, got ${second.deleted}`);
    assert.equal(second.written, 4, `expected only 4 tombstone writes, got ${second.written}`);

    const tombstones = readAllObjects(a.repo).objects.filter((o) => o.tombstone === true);
    assert.equal(tombstones.length, 4);
    for (const t of tombstones) {
      assert.equal(t.schema, 'pi-workspace-sync/v1');
      assert.equal(t.rev.deleted, true);
      assert.ok(t.rev.baseHash && t.rev.baseHash.startsWith('sha256:'));
    }
    assertNoActiveView(readDevView(a, 'auto.next', 'sess-drop'), 'auto.next drop');
    assertNoActiveView(readDevView(a, 'taskboard.task', 't-drop'), 'taskboard.task drop');
    assertNoActiveView(readDevView(a, 'taskboard.lease', 't-keep'), 'taskboard.lease released');
    assertNoActiveView(readDevView(a, 'taskboard.dep', 't-keep__t-drop'), 'taskboard.dep deleted');
    // 未删除项仍然活跃
    assert.equal(readDevView(a, 'auto.next', 'sess-keep').value.next, 'keep-next');
    assert.equal(readDevView(a, 'taskboard.task', 't-drop').value, null);
    assert.equal(readDevView(a, 'taskboard.task', 't-keep').value.title, 'keep task');

    // 第二次无变化：不产生新对象/不推进水位
    const manifestAfterDelete = readManifestFile(a.repo, 'dev-a');
    const third = await syncEngine({ cfgCtx: a.cfgCtx, noNet: true, now: new Date('2026-01-02T00:02:00.000Z') });
    assert.equal(third.rc, 0);
    assert.equal(third.written, 0);
    assert.equal(third.deleted, 0);
    assert.equal(third.manifest.after, third.manifest.before);
    assert.equal(readManifestFile(a.repo, 'dev-a').seq, manifestAfterDelete.seq);

    // 另一设备只有空/缺失源，仅 rebuild 数据仓：旧值不得复活
    const b = makeCfg(root, 'dev-b');
    let rebuilt = '';
    const rbRc = await runRebuild({
      cfgCtx: b.cfgCtx,
      args: { json: true },
      say: (s) => { rebuilt = s; },
      warn: () => {},
    });
    assert.equal(rbRc, 0);
    assert.equal(JSON.parse(rebuilt).ok, true);
    assertNoActiveView(readDevView(b, 'auto.next', 'sess-drop'), 'rebuild auto.next drop');
    assertNoActiveView(readDevView(b, 'taskboard.task', 't-drop'), 'rebuild taskboard.task drop');
    assertNoActiveView(readDevView(b, 'taskboard.lease', 't-keep'), 'rebuild lease released');
    assertNoActiveView(readDevView(b, 'taskboard.dep', 't-keep__t-drop'), 'rebuild dep deleted');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('空有效目录才删；dry-run 不落删除状态/不改水位；源目录不存在不猜测删除；重复空 sync 写入 0', async () => {
  const root = tmpRoot('empty-missing-dry');
  try {
    const a = makeCfg(root, 'dev-a');
    const nextDir = path.join(a.agentDir, 'state', 'auto', 'next');
    writeJson(path.join(nextDir, 'k1.json'), {
      sessionId: 'sess-k1', cwd: '/work/proj-alpha', next: 'v1', at: '2026-01-01T00:00:00.000Z',
    });

    const first = await syncEngine({ cfgCtx: a.cfgCtx, noNet: true, now: new Date('2026-01-01T01:00:00.000Z') });
    assert.equal(first.rc, 0);
    assert.equal(first.written, 1);
    const manifestSeq1 = readManifestFile(a.repo, 'dev-a').seq;

    // dry-run：先删除标记文件，但不落 tombstone、不改水位、不改视图
    fs.rmSync(path.join(nextDir, 'k1.json'));
    const dry = await syncEngine({
      cfgCtx: a.cfgCtx,
      noNet: true,
      dryRun: true,
      now: new Date('2026-01-01T02:00:00.000Z'),
    });
    assert.equal(dry.dry_run, true);
    assert.equal(dry.deleted, 1);
    assert.equal(dry.written, 1, 'dry-run reports would-write tombstone');
    assert.equal(readManifestFile(a.repo, 'dev-a').seq, manifestSeq1);
    const afterDryObj = readAllObjects(a.repo).objects.find((o) => o.kind === 'auto.next' && o.key === 'sess-k1');
    assert.equal(afterDryObj.tombstone, false, 'dry-run must not write tombstone');
    assert.equal(readAllObjects(a.repo).objects.filter((o) => o.tombstone).length, 0);
    assert.equal(readDevView(a, 'auto.next', 'sess-k1').value.next, 'v1');

    // 源目录根本不存在：不猜测删除
    fs.rmSync(nextDir, { recursive: true, force: true });
    const missing = await syncEngine({ cfgCtx: a.cfgCtx, noNet: true, now: new Date('2026-01-01T03:00:00.000Z') });
    assert.equal(missing.rc, 0);
    assert.equal(missing.deleted, 0, 'missing source dir must not delete');
    assert.equal(missing.written, 0);
    assert.equal(readManifestFile(a.repo, 'dev-a').seq, manifestSeq1);
    assert.equal(readDevView(a, 'auto.next', 'sess-k1').value.next, 'v1');
    const statuses = Object.fromEntries((missing.adapter_status ? Object.entries(missing.adapter_status) : []).map(([id, s]) => [id, s.status]));
    assert.equal(statuses['auto-next'], 'missing');

    // 空但有效的源目录：删除此前对象
    fs.mkdirSync(nextDir, { recursive: true });
    const empty = await syncEngine({ cfgCtx: a.cfgCtx, noNet: true, now: new Date('2026-01-01T04:00:00.000Z') });
    assert.equal(empty.rc, 0);
    assert.equal(empty.deleted, 1);
    assert.equal(empty.written, 1);
    assertNoActiveView(readDevView(a, 'auto.next', 'sess-k1'), 'empty valid dir deletion');
    assert.equal(empty.manifest.after, manifestSeq1 + 1);

    // 再次空 sync：无变化，不写不推水位
    const empty2 = await syncEngine({ cfgCtx: a.cfgCtx, noNet: true, now: new Date('2026-01-01T05:00:00.000Z') });
    assert.equal(empty2.rc, 0);
    assert.equal(empty2.deleted, 0);
    assert.equal(empty2.written, 0);
    assert.equal(empty2.manifest.after, empty2.manifest.before);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('源文件损坏/权限/超限/截断只标记不完整，不删除旧对象也不影响其它 adapter', async () => {
  const root = tmpRoot('partial-errors');
  try {
    const a = makeCfg(root, 'dev-a');
    const nextDir = path.join(a.agentDir, 'state', 'auto', 'next');
    writeJson(path.join(nextDir, 'good.json'), {
      sessionId: 'sess-good', cwd: '/work/proj-alpha', next: 'good-v1', at: '2026-01-01T00:00:00.000Z',
    });
    writeJson(path.join(nextDir, 'bad.json'), {
      sessionId: 'sess-bad', cwd: '/work/proj-alpha', next: 'bad-v1', at: '2026-01-01T00:00:00.000Z',
    });

    const first = await syncEngine({ cfgCtx: a.cfgCtx, noNet: true, now: new Date('2026-01-01T01:00:00.000Z') });
    assert.equal(first.rc, 0);
    assert.equal(readDevView(a, 'auto.next', 'sess-good').value.next, 'good-v1');
    assert.equal(readDevView(a, 'auto.next', 'sess-bad').value.next, 'bad-v1');

    // 删除 good 以便验证 partial 不产生删除推断；把 bad 截断为坏 JSON；再加一个超限文件
    fs.rmSync(path.join(nextDir, 'good.json'));
    writeText(path.join(nextDir, 'bad.json'), '{"sessionId":"sess-bad","next":"trunc');
    writeText(path.join(nextDir, 'huge.json'), JSON.stringify({
      sessionId: 'sess-huge', cwd: '/work/proj-alpha', next: 'x', pad: 'A'.repeat(70 * 1024),
    }));
    // 另一 adapter 同时变化：auto-session 新增一个有效会话文件
    const autoDir = path.join(a.agentDir, 'state', 'auto');
    writeJson(path.join(autoDir, 'session-42.json'), {
      sessionId: 'sess-auto-ok', cwd: '/work/proj-alpha', updatedAt: '2026-01-01T02:00:00.000Z',
    });

    const second = await syncEngine({ cfgCtx: a.cfgCtx, noNet: true, now: new Date('2026-01-01T02:00:00.000Z') });
    assert.equal(second.rc, 0);
    assert.equal(second.deleted, 0, 'partial source must not infer deletions');
    assert.ok(Array.isArray(second.errors) && second.errors.length >= 2, `expected visible errors: ${JSON.stringify(second.errors)}`);
    assert.ok(second.errors.some((e) => e.adapter === 'auto-next' && /invalid|big/.test(e.reason || e.message)));
    assert.equal(second.adapter_status['auto-next'].status, 'partial');
    // 旧对象原样保留
    assert.equal(readAllObjects(a.repo).objects.find((o) => o.kind === 'auto.next' && o.key === 'sess-good').tombstone, false);
    assert.equal(readDevView(a, 'auto.next', 'sess-good').value.next, 'good-v1');
    assert.equal(readDevView(a, 'auto.next', 'sess-bad').value.next, 'bad-v1');
    assert.equal(readAllObjects(a.repo).objects.some((o) => o.kind === 'auto.next' && o.key === 'sess-huge'), false);
    // 其它 adapter 正常产出新对象
    assert.equal(readDevView(a, 'auto.session', 'sess-auto-ok').value.sessionId, 'sess-auto-ok');

    // 权限移除（非 root 环境下才会 readFile 失败；root 直接跳过该子断言环境差异）
    if (typeof process.getuid === 'function' && process.getuid() !== 0) {
      const permDirRoot = tmpRoot('perm');
      try {
        const p = makeCfg(permDirRoot, 'dev-perm');
        const pd = path.join(p.agentDir, 'state', 'auto', 'next');
        writeJson(path.join(pd, 'locked.json'), {
          sessionId: 'sess-locked', cwd: '/work/proj-alpha', next: 'locked-v1', at: '2026-01-01T00:00:00.000Z',
        });
        await syncEngine({ cfgCtx: p.cfgCtx, noNet: true, now: new Date('2026-01-01T01:00:00.000Z') });
        const lockedFile = path.join(pd, 'locked.json');
        fs.chmodSync(lockedFile, 0o000);
        try {
          const res = await syncEngine({ cfgCtx: p.cfgCtx, noNet: true, now: new Date('2026-01-01T02:00:00.000Z') });
          assert.equal(res.deleted, 0);
          assert.ok(res.errors.some((e) => e.adapter === 'auto-next'), 'permission failure must be visible');
          assert.equal(res.adapter_status['auto-next'].status, 'partial');
          assert.equal(readDevView(p, 'auto.next', 'sess-locked').value.next, 'locked-v1');
        } finally {
          fs.chmodSync(lockedFile, 0o600);
        }
      } finally {
        fs.rmSync(permDirRoot, { recursive: true, force: true });
      }
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('taskboard 缺键列的空表不触发同库删除；旧版仅含键列的空表仍是完整快照', { skip: !hasSqlite }, async () => {
  const root = tmpRoot('required-columns');
  try {
    const a = makeCfg(root, 'dev-a');
    const dbPath = path.join(a.agentDir, 'state', 'taskboard', 'board.db');
    const sync = () => syncEngine({ cfgCtx: a.cfgCtx, noNet: true });
    createBoardDb(dbPath, { version: 9 });
    withDb(dbPath, (db) => {
      insertTask(db, { id: 'old' });
      insertLease(db, { task_id: 'old' });
      insertDep(db, 'old', 'other');
    });
    assert.equal((await sync()).written, 3);
    const before = readAllObjects(a.repo).objects;
    withDb(dbPath, (db) => db.exec(`
      PRAGMA user_version = 10;
      DELETE FROM leases; DELETE FROM task_deps; DELETE FROM tasks;
      ALTER TABLE tasks ADD COLUMN unexpected TEXT;
    `));
    const drift = await sync();
    assert.equal(drift.deleted, 0);
    assert.ok(drift.errors.some(e => e.reason === 'unknown-columns'));
    assert.deepEqual(readAllObjects(a.repo).objects, before);
    withDb(dbPath, (db) => db.exec(`
      DROP TABLE tasks; CREATE TABLE tasks (id TEXT);
      DROP TABLE leases; CREATE TABLE leases (task_id TEXT);
      DELETE FROM task_deps;
    `));
    for (const [table, badColumns, goodColumns, kind] of [
      ['tasks', 'title TEXT', 'id TEXT', 'taskboard.task'],
      ['leases', 'owner TEXT', 'task_id TEXT', 'taskboard.lease'],
      ['task_deps', 'task_id TEXT', 'task_id TEXT, depends_on TEXT', 'taskboard.dep'],
      ['task_deps', 'depends_on TEXT', 'task_id TEXT, depends_on TEXT', 'taskboard.dep'],
    ]) {
      const replaceTable = (columns) => withDb(dbPath, (db) => db.exec(`DROP TABLE ${table}; CREATE TABLE ${table} (${columns})`));
      replaceTable(badColumns);
      const bad = await sync();
      assert.equal(bad.deleted, 0, `${table} (${badColumns}) must not infer deletions`);
      assert.equal(bad.adapter_status.taskboard.status, 'error');
      assert.ok(bad.errors.some((e) => e.kind === kind && e.reason === 'missing-columns'));
      assert.ok(taskboard.kinds.every((k) => !bad.complete_kinds.includes(k)));
      assert.deepEqual(readAllObjects(a.repo).objects, before);
      replaceTable(goodColumns);
    }
    withDb(dbPath, (db) => db.exec('PRAGMA user_version = 0'));
    const empty = await sync();
    assert.equal(empty.adapter_status.taskboard.status, 'complete');
    assert.equal(empty.deleted, 3);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('taskboard 坏行键报告 partial，合法行仍可采集', { skip: !hasSqlite }, async () => {
  const root = tmpRoot('required-row-keys');
  try {
    const dbPath = path.join(root, 'board.db');
    createBoardDb(dbPath);
    withDb(dbPath, (db) => db.exec(`
      INSERT INTO tasks (id) VALUES ('ok'), (NULL);
      INSERT INTO leases (task_id) VALUES (' ');
      INSERT INTO task_deps VALUES ('ok', ''), (NULL, 'ok');
    `));
    const result = await taskboard.collect({ roots: { home: root, taskboardDb: dbPath } });
    assert.deepEqual(result.objects.map((o) => o.key), ['ok']);
    assert.deepEqual(result.completeKinds, []);
    for (const kind of taskboard.kinds) {
      assert.equal(result.kindStatus[kind].status, 'partial');
      assert.ok(result.errors.some((e) => e.kind === kind && e.reason === 'missing-row-key'));
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('handoff.link 坏项不删旧键，partial 仍更新合法子集，完整空集合才删除', async () => {
  const root = tmpRoot('partial-links');
  try {
    const a = makeCfg(root, 'dev-a');
    const file = path.join(a.home, '.config', 'pi-hub', 'handoffs.json');
    const sync = () => syncEngine({ cfgCtx: a.cfgCtx, noNet: true });
    fs.mkdirSync(path.join(a.agentDir, 'state', 'agent-handoff'), { recursive: true });
    writeJson(file, { links: { old: { parentId: 'p1' }, broken: { parentId: 'p1' }, keep: { parentId: 'p1' } } });
    assert.equal((await sync()).written, 3);

    writeJson(file, { links: { broken: null, keep: { parentId: 'p2' }, added: { parentId: 'p3' } } });
    writeJson(path.join(a.agentDir, 'agent-handoff.json'), { kickoffMode: 'pointer' });
    const partial = await sync();
    assert.equal(partial.deleted, 0);
    assert.equal(partial.adapter_status['handoff-pointer'].status, 'partial');
    assert.ok(partial.errors.some((e) => e.kind === 'handoff.link' && e.reason === 'invalid-link'));
    assert.ok(!partial.complete_kinds.includes('handoff.link'));
    assert.ok(partial.complete_kinds.includes('handoff.pointer'));
    assert.equal(readDevView(a, 'handoff.pointer', 'last').value.kickoffMode, 'pointer');
    for (const [key, parent] of [['old', 'p1'], ['broken', 'p1'], ['keep', 'p2'], ['added', 'p3']]) {
      assert.equal(readDevView(a, 'handoff.link', key).value.parentId, parent);
    }

    writeJson(file, { links: [] });
    const empty = await sync();
    assert.equal(empty.deleted, 4);
    assert.ok(empty.complete_kinds.includes('handoff.link'));
    assertNoActiveView(readDevView(a, 'handoff.link', 'old'), 'old link');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('handoff.link 字典/数组都要求对象和稳定键，不以下标代替缺失键', async () => {
  const root = tmpRoot('link-keys');
  try {
    const collect = (links) => {
      writeJson(path.join(root, 'handoffs.json'), { links });
      return handoffPointer.collect({ roots: { home: root, piHubDir: root } });
    };
    for (const links of [{ bad: null }, { bad: [] }, { bad: false }, { '': {} }, { ' ': {} },
      [null], [{ parentId: 'p' }], [{ id: '' }], [{ linkId: {} }]]) {
      const result = await collect(links);
      assert.equal(result.kindStatus['handoff.link'].status, 'partial', JSON.stringify(links));
      assert.ok(result.errors.some((e) => e.kind === 'handoff.link'));
      assert.deepEqual(result.objects, []);
    }
    const valid = await collect([{ id: 'a', parentId: 'p' }, { linkId: 'b', parentId: 'p' }]);
    assert.ok(valid.completeKinds.includes('handoff.link'));
    assert.deepEqual(valid.objects.map((o) => o.key), ['a', 'b']);
    assert.ok((await collect({})).completeKinds.includes('handoff.link'));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('taskboard schema 版本声明/未知版本保持旧对象且空结果不批量删除；损坏 DB 不删除', { skip: !hasSqlite }, async () => {
  const root = tmpRoot('schema');
  try {
    assert.equal(TASKBOARD_SCHEMA_VERSION, 11);
    assert.ok(SUPPORTED_SCHEMA_VERSIONS.includes(11));
    assert.equal(SUPPORTED_SCHEMA_VERSIONS.includes(12), false);
    assert.ok(SUPPORTED_SCHEMA_VERSIONS.includes(10));
    assert.ok(Array.isArray(SUPPORTED_SCHEMA_VERSIONS));
    assert.ok(SUPPORTED_SCHEMA_VERSIONS.includes(9));
    assert.ok(SUPPORTED_SCHEMA_VERSIONS.includes(0));
    assert.equal(SUPPORTED_SCHEMA_VERSIONS.includes(99), false);

    const a = makeCfg(root, 'dev-a');
    const dbPath = path.join(a.agentDir, 'state', 'taskboard', 'board.db');
    createBoardDb(dbPath, { version: 10 });
    withDb(dbPath, (db) => {
      insertTask(db, { id: 't-old', title: 'old task', state: 'doing', version: 1 });
      insertLease(db, { task_id: 't-old' });
      insertDep(db, 't-old', 't-other');
    });
    const dbHashBefore = sha256File(dbPath);
    const first = await syncEngine({ cfgCtx: a.cfgCtx, noNet: true, now: new Date('2026-01-02T00:00:00.000Z') });
    assert.equal(first.rc, 0);
    assert.equal(first.adapter_status.taskboard.status, 'complete');
    assert.equal(sha256File(dbPath), dbHashBefore);
    assert.doesNotMatch(JSON.stringify(readAllObjects(a.repo).objects), /outbox-only|lease-token-/);
    assert.equal(readDevView(a, 'taskboard.task', 't-old').value.title, 'old task');
    assert.equal(readDevView(a, 'taskboard.lease', 't-old').value.declarations.length, 1);
    assert.equal(readDevView(a, 'taskboard.dep', 't-old__t-other').value.task_id, 't-old');
    const oldTaskObj = readAllObjects(a.repo).objects.find((o) => o.kind === 'taskboard.task' && o.key === 't-old');

    // 未知更高版本 + 空表：明确报错、不批量删除既有 taskboard 对象
    withDb(dbPath, (db) => {
      db.exec('DELETE FROM leases; DELETE FROM task_deps; DELETE FROM tasks;');
      db.exec('PRAGMA user_version = 99');
    });
    const dbHashUnknown = sha256File(dbPath);
    // 同时其它 adapter 有变化，证明不会被 taskboard 影响
    writeJson(path.join(a.agentDir, 'state', 'auto', 'next', 'ok.json'), {
      sessionId: 'sess-ok', cwd: '/work/proj-alpha', next: 'ok-v1', at: '2026-01-02T01:00:00.000Z',
    });
    const unsupported = await syncEngine({ cfgCtx: a.cfgCtx, noNet: true, now: new Date('2026-01-02T01:00:00.000Z') });
    assert.equal(unsupported.rc, 0);
    assert.equal(unsupported.deleted, 0, 'unsupported schema must not generate deletions');
    assert.ok(unsupported.errors.some((e) => e.adapter === 'taskboard' && /unsupported schema/i.test(e.message || e.reason)));
    assert.equal(unsupported.adapter_status.taskboard.status, 'unsupported');
    assert.equal(sha256File(dbPath), dbHashUnknown, 'pws must not touch the source DB');
    assert.deepEqual(
      readAllObjects(a.repo).objects.find((o) => o.kind === 'taskboard.task' && o.key === 't-old').hash,
      oldTaskObj.hash,
    );
    assert.equal(readDevView(a, 'taskboard.task', 't-old').value.title, 'old task');
    assert.equal(readDevView(a, 'taskboard.lease', 't-old').value.declarations.length, 1);
    assert.equal(readDevView(a, 'taskboard.dep', 't-old__t-other').value.task_id, 't-old');
    assert.equal(readDevView(a, 'auto.next', 'sess-ok').value.next, 'ok-v1');

    // 损坏/截断 DB：可见错误、保留旧对象
    writeText(dbPath, 'SQLite format 3\0truncated-garbage');
    const corruptHash = sha256File(dbPath);
    const corrupt = await syncEngine({ cfgCtx: a.cfgCtx, noNet: true, now: new Date('2026-01-02T02:00:00.000Z') });
    assert.equal(corrupt.rc, 0);
    assert.equal(corrupt.deleted, 0);
    assert.ok(corrupt.errors.some((e) => e.adapter === 'taskboard'), 'corrupt DB must report visible error');
    assert.equal(sha256File(dbPath), corruptHash);
    assert.equal(readDevView(a, 'taskboard.task', 't-old').value.title, 'old task');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('taskboard 同轮读取同一份 WAL 快照，下一轮才看到并发提交的租约', { skip: !hasSqlite }, async (t) => {
  const root = tmpRoot('wal');
  try {
    const dbPath = path.join(root, 'board.db');
    createBoardDb(dbPath);
    withDb(dbPath, (db) => db.exec('PRAGMA journal_mode = WAL'));
    const ctx = { roots: { home: root, taskboardDb: dbPath }, deviceId: 'dev-a' };
    // 在 tasks 数据读取完、开始查询 leases 时由另一连接原子写入一对记录。
    const prepare = DatabaseSync.prototype.prepare;
    let committed = false;
    t.mock.method(DatabaseSync.prototype, 'prepare', function (sql, ...args) {
      if (!committed && /FROM leases\b/i.test(sql)) {
        withDb(dbPath, (db) => {
          db.exec('BEGIN');
          insertTask(db, { id: 't-new' });
          insertLease(db, { task_id: 't-new' });
          db.exec('COMMIT');
        });
        committed = true;
      }
      return prepare.call(this, sql, ...args);
    });
    const first = await taskboard.collect(ctx);
    assert.equal(committed, true);
    assert.equal(first.status, 'complete');
    assert.deepEqual(first.objects, []);
    const next = await taskboard.collect(ctx);
    assert.equal(next.status, 'complete');
    assert.deepEqual(next.objects.map((o) => o.kind).sort(), ['taskboard.lease', 'taskboard.task']);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('taskboard v11 只读采集 tasks.model，不采集回调发件箱且不改写 DB', { skip: !hasSqlite }, async () => {
  const root = tmpRoot('schema-v11');
  try {
    const a = makeCfg(root, 'dev-a');
    const dbPath = path.join(a.agentDir, 'state', 'taskboard', 'board.db');
    createBoardDb(dbPath, { version: 11 });
    withDb(dbPath, (db) => {
      insertTask(db, { id: 't-v11', title: 'v11 task', version: 1 });
      db.prepare('UPDATE tasks SET model = ? WHERE id = ?').run('provider/model-x', 't-v11');
      insertLease(db, { task_id: 't-v11' });
      insertDep(db, 't-v11', 't-other');
    });
    const dbHashBefore = sha256File(dbPath);
    const synced = await syncEngine({ cfgCtx: a.cfgCtx, noNet: true, now: new Date('2026-01-02T00:00:00.000Z') });
    assert.equal(synced.rc, 0);
    assert.equal(synced.adapter_status.taskboard.status, 'complete');
    assert.equal(synced.deleted, 0);
    assert.equal(sha256File(dbPath), dbHashBefore, 'pws must not touch the source DB');
    assert.doesNotMatch(JSON.stringify(readAllObjects(a.repo).objects), /outbox-only|lease-token-/);
    const task = readAllObjects(a.repo).objects.find((o) => o.kind === 'taskboard.task' && o.key === 't-v11');
    assert.equal(task.value.model, 'provider/model-x');
    assert.equal(readDevView(a, 'taskboard.task', 't-v11').value.model, 'provider/model-x');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('源租约按到期/有效性展示而非永远 active；DB 缺失不猜测删除；adapter collect 区分三态', { skip: !hasSqlite }, async () => {
  const root = tmpRoot('lease-validity');
  try {
    const a = makeCfg(root, 'dev-a');
    const dbPath = path.join(a.agentDir, 'state', 'taskboard', 'board.db');
    createBoardDb(dbPath, { version: 9 });
    withDb(dbPath, (db) => {
      insertTask(db, { id: 't-exp', title: 'expired lease task', state: 'doing', version: 1 });
      insertLease(db, { task_id: 't-exp', expires_at: '2026-01-01T00:10:00.000Z' });
    });
    const synced = await syncEngine({ cfgCtx: a.cfgCtx, noNet: true, now: new Date('2026-01-01T00:20:00.000Z') });
    assert.equal(synced.rc, 0);
    const view = readDevView(a, 'taskboard.lease', 't-exp');
    assert.equal(view.value.owner, null, 'expired source lease must not show active owner');
    assert.equal(view.value.declarations.length, 1);
    assert.equal(view.value.declarations[0].active, false);
    assert.equal(view.value.declarations[0].validity, 'expired');
    // 源 DB 仍保留租约行（pws 不复制任务板回收逻辑）
    withDb(dbPath, (db) => {
      assert.equal(db.prepare('SELECT COUNT(*) AS n FROM leases WHERE task_id = ?').get('t-exp').n, 1);
    });

    // expires_at 为 null 不得永远 active
    const nullLease = makeEnvelope({
      kind: 'taskboard.lease',
      namespace: { deviceId: 'dev-a', scope: 'shared', project: null },
      key: 't-null',
      value: { task_id: 't-null', owner: 'nobody', expires_at: null },
      at: '2026-01-01T00:00:00.000Z',
    });
    const mergedNull = mergeGroup('taskboard.lease', 't-null', [nullLease], { now: Date.parse('2026-01-01T00:00:01.000Z') });
    assert.equal(mergedNull.view.value.owner, null);
    assert.equal(mergedNull.view.value.declarations[0].active, false);

    // DB 缺失：不猜测删除旧对象
    const beforeMissing = readAllObjects(a.repo).objects.find((o) => o.kind === 'taskboard.task' && o.key === 't-exp');
    fs.rmSync(dbPath);
    const missing = await syncEngine({ cfgCtx: a.cfgCtx, noNet: true, now: new Date('2026-01-02T00:00:00.000Z') });
    assert.equal(missing.deleted, 0);
    assert.equal(missing.adapter_status.taskboard.status, 'missing');
    const afterMissing = readAllObjects(a.repo).objects.find((o) => o.kind === 'taskboard.task' && o.key === 't-exp');
    assert.equal(afterMissing.tombstone, false);
    assert.equal(afterMissing.hash, beforeMissing.hash);

    // adapter collect 三态：missing / complete(空) / partial
    const nextDir = path.join(a.agentDir, 'state', 'auto', 'next');
    const ctx = { roots: { home: a.home }, deviceId: 'dev-a', now: new Date('2026-01-01T00:00:00.000Z') };
    const missCol = await autoNext.collect(ctx);
    assert.equal(missCol.status, 'missing');
    assert.equal(missCol.kindStatus['auto.next'].complete, false);
    fs.mkdirSync(nextDir, { recursive: true });
    const emptyCol = await autoNext.collect(ctx);
    assert.equal(emptyCol.status, 'complete');
    assert.equal(emptyCol.kindStatus['auto.next'].complete, true);
    assert.deepEqual(emptyCol.objects, []);
    writeText(path.join(nextDir, 'broken.json'), '{');
    const partialCol = await autoNext.collect(ctx);
    assert.equal(partialCol.status, 'partial');
    assert.equal(partialCol.kindStatus['auto.next'].complete, false);
    assert.ok(partialCol.errors.length >= 1);

    // collectObjects 仍兼容 5 个顶层键 / v1 协议
    const collected = await collectObjects({ roots: { home: a.home }, deviceId: 'dev-a' });
    assert.deepEqual(Object.keys(collected).sort(), ['objects', 'ran', 'redacted_fields', 'skipped_big', 'skipped_type']);
    assert.ok(taskboard.kinds.includes('taskboard.lease'));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
