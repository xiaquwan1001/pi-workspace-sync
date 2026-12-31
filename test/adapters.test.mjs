import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ADAPTERS, collectObjects, getAdapter, listAdapterIds } from '../src/adapters/index.mjs';
import { isDeniedPath, redact } from '../src/adapters/lib/redact.mjs';
import { checkPath, resolveRoots } from '../src/adapters/lib/scan.mjs';

let DatabaseSync = null;
try {
  ({ DatabaseSync } = await import('node:sqlite'));
} catch {
  DatabaseSync = null;
}

const FAKE = {
  auth: 'AUTH_FAKE_SECRET_9f2c',
  mcp: 'sk-mcpfakeXXXXXXXXXXXXXXXXXXXX1234',
  wechat: 'WECHAT_FAKE_SECRET_4a7b',
  hubToken: 'a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6',
  nextSk: 'sk-nextfakeXXXXXXXXXXXXXXXXXXXX5678',
  nextGhp: `ghp_${'A'.repeat(30)}`,
  presenceToken: 'f0e1d2c3b4a5968778695a4b3c2d1e0f',
  lastToken: 'LAST_TOKEN_FAKE_7f3a',
  leaseToken: 'LEASE_TOKEN_FAKE_8b2c',
  lockToken: 'LOCK_TOKEN_FAKE_9c4d',
};

const TASK_COLUMNS = [
  'id', 'board', 'cwd', 'title', 'spec', 'spec_path', 'model', 'role', 'state', 'priority', 'seq',
  'progress', 'max_attempts', 'attempt', 'last_token', 'version', 'idem_key', 'created_by',
  'created_at', 'updated_at', 'finished_at', 'result_summary', 'result_json', 'last_error',
  'needs', 'queue_reason', 'locks_json', 'level', 'due_at', 'expires_at', 'progress_note',
  'archived_at', 'acceptance', 'checkpoints_json',
];
const LEASE_COLUMNS = [
  'task_id', 'attempt', 'token', 'owner', 'session_id', 'pid', 'proc_start', 'host',
  'claimed_at', 'heartbeat_at', 'expires_at', 'ttl_sec',
];

function writeText(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text, 'utf8');
}

function writeJson(file, value) {
  writeText(file, JSON.stringify(value, null, 2));
}

function insertRow(db, table, columns, values) {
  const sql = `INSERT INTO ${table} (${columns.join(',')}) VALUES (${columns.map(() => '?').join(',')})`;
  db.prepare(sql).run(...columns.map((col) => (values[col] === undefined ? null : values[col])));
}

function createTaskboardDb(dbPath) {
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const db = new DatabaseSync(dbPath);
  try {
    db.exec(`
      CREATE TABLE tasks (
        id TEXT PRIMARY KEY, board TEXT, cwd TEXT, title TEXT, spec TEXT, spec_path TEXT,
        model TEXT, role TEXT, state TEXT, priority INTEGER, seq INTEGER, progress INTEGER,
        max_attempts INTEGER, attempt INTEGER, last_token TEXT, version INTEGER, idem_key TEXT,
        created_by TEXT, created_at TEXT, updated_at TEXT, finished_at TEXT,
        result_summary TEXT, result_json TEXT, last_error TEXT, needs TEXT, queue_reason TEXT,
        locks_json TEXT, level INTEGER, due_at TEXT, expires_at TEXT, progress_note TEXT,
        archived_at TEXT, acceptance TEXT, checkpoints_json TEXT
      );
      CREATE TABLE leases (
        task_id TEXT, attempt INTEGER, token TEXT, owner TEXT, session_id TEXT, pid INTEGER,
        proc_start TEXT, host TEXT, claimed_at TEXT, heartbeat_at TEXT, expires_at TEXT,
        ttl_sec INTEGER
      );
      CREATE TABLE task_deps (task_id TEXT, depends_on TEXT);
    `);
    insertRow(db, 'tasks', TASK_COLUMNS, {
      id: 't-20261222-aaaaaa',
      board: 'main',
      cwd: '/work/proj-alpha',
      title: 'fixture task one',
      spec: 'S'.repeat(3000),
      spec_path: '/work/proj-alpha/spec.md',
      model: 'provider/model-a',
      role: 'coder',
      state: 'queued',
      priority: 1,
      seq: 10,
      progress: 0,
      max_attempts: 3,
      attempt: 0,
      last_token: FAKE.lastToken,
      version: 2,
      idem_key: 'idem-1',
      created_by: 'user',
      created_at: '2026-12-22T00:00:00.000Z',
      updated_at: '2026-12-22T01:00:00.000Z',
      result_summary: 'R'.repeat(1500),
      result_json: JSON.stringify({ ok: true, note: 'result payload' }),
      last_error: 'E'.repeat(700),
      locks_json: JSON.stringify({ owner: 'agent-1', token: FAKE.lockToken }),
      level: 0,
      progress_note: 'note',
      acceptance: 'A'.repeat(2500),
      checkpoints_json: 'C'.repeat(3000),
    });
    insertRow(db, 'tasks', TASK_COLUMNS, {
      id: 't-20261222-bbbbbb',
      board: 'main',
      cwd: '',
      title: 'fixture task two',
      state: 'done',
      version: 1,
      created_at: '2026-12-22T02:00:00.000Z',
      updated_at: '2026-12-22T02:30:00.000Z',
    });
    insertRow(db, 'leases', LEASE_COLUMNS, {
      task_id: 't-20261222-aaaaaa',
      attempt: 1,
      token: FAKE.leaseToken,
      owner: 'agent-1',
      session_id: 'sess-lease-1',
      pid: 123456,
      proc_start: '654321',
      host: 'device-local-host',
      claimed_at: '2026-12-22T01:01:00.000Z',
      heartbeat_at: '2026-12-22T01:02:00.000Z',
      expires_at: '2026-12-22T01:12:00.000Z',
      ttl_sec: 600,
    });
    insertRow(db, 'task_deps', ['task_id', 'depends_on'], {
      task_id: 't-20261222-aaaaaa',
      depends_on: 't-20261222-bbbbbb',
    });
    db.exec('PRAGMA user_version = 11');
  } finally {
    db.close();
  }
}

function sha256File(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

function buildFixture() {
  const home = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'pws-adapters-'));
  const agent = path.join(home, '.pi', 'agent');
  const piHub = path.join(home, '.config', 'pi-hub');

  // G1：默认拒绝凭据文件（若被误读会泄漏这些假串）。
  writeJson(path.join(agent, 'auth.json'), { accessToken: FAKE.auth });
  writeJson(path.join(agent, 'trust.json'), { token: FAKE.auth });
  writeJson(path.join(agent, 'mcp.json'), { apiKey: FAKE.mcp });
  writeJson(path.join(agent, 'settings.json'), { note: FAKE.auth });
  writeJson(path.join(agent, 'models-store.json'), { key: FAKE.mcp });
  writeJson(path.join(home, '.pi', 'wechat', 'credentials.json'), { token: FAKE.wechat });
  writeText(path.join(piHub, 'token'), FAKE.hubToken);
  writeJson(path.join(piHub, 'ops-auth.json'), { token: FAKE.wechat });
  writeText(path.join(piHub, 'hub.env'), `PI_HUB_TOKEN=${FAKE.hubToken}\n`);

  // auto-next fixture（1 个有效 + 归档 + 9MB 大件 + 0 字节 + 符号链接）。
  const nextDir = path.join(agent, 'state', 'auto', 'next');
  writeJson(path.join(nextDir, 'bd3390e5.json'), {
    version: 1,
    at: '2026-12-22T00:55:43.087Z',
    pid: 424242,
    procStart: '999999',
    sessionId: 'af9e0ccb-e506-4115-95c2-8e73da7a58a7',
    cwd: '/work/proj-alpha',
    next: `next step ${FAKE.nextSk}`,
    todo: `todo ${FAKE.nextGhp}`,
    human: 'human summary',
  });
  writeJson(path.join(nextDir, 'next.archived-old.json'), {
    at: '2026-01-01T00:00:00.000Z',
    sessionId: 'sess-archived',
    cwd: '/work/archived',
    next: 'old',
  });
  writeText(path.join(nextDir, 'empty-next.json'), '');
  writeText(
    path.join(nextDir, 'huge.json'),
    JSON.stringify({ sessionId: 'sess-huge', cwd: '/work/huge', next: 'x', pad: 'A'.repeat(9 * 1024 * 1024) }),
  );
  fs.symlinkSync(path.join(agent, 'auth.json'), path.join(nextDir, 'evil.json'));

  // auto-session fixture（1 个有效 + 0 字节 + >4KB 大件）。
  const autoDir = path.join(agent, 'state', 'auto');
  writeJson(path.join(autoDir, 'session-3759532.json'), {
    pid: 55555,
    cwd: '/work/proj-alpha',
    sessionId: 'sess-auto-1',
    keepAlive: true,
    rounds: 3,
    outcome: 'ok',
    phase: 'run',
    startedAt: '2026-12-22T00:10:00.000Z',
    updatedAt: '2026-12-22T00:20:00.000Z',
    procStart: '888888',
    handoffPercent: 20.5,
    contextPercentMax: 77,
  });
  writeText(path.join(autoDir, 'session-327257.json'), '');
  writeText(path.join(autoDir, 'session-big.json'), JSON.stringify({ sessionId: 'sess-big', pad: 'B'.repeat(5000) }));

  // session-index fixture。
  const sessionsDir = path.join(agent, 'sessions');
  const sessionFile = path.join(
    sessionsDir,
    'proj-alpha',
    `2026-12-22T00-00-00-000Z_${'1'.repeat(8)}-1111-4111-8111-${'1'.repeat(12)}.jsonl`,
  );
  const longUser = `user-first ${'u'.repeat(240)}`;
  const longAssistant = `assistant ${'a'.repeat(400)}`;
  writeText(sessionFile, [
    JSON.stringify({ type: 'session', id: 'sess-index-1', cwd: '/work/proj-alpha', timestamp: '2026-12-22T00:00:00.000Z' }),
    JSON.stringify({
      type: 'message',
      timestamp: '2026-12-22T00:01:00.000Z',
      message: { role: 'user', content: '<project_instructions>do not index me</project_instructions>' },
    }),
    JSON.stringify({
      type: 'message',
      timestamp: '2026-12-22T00:02:00.000Z',
      message: { role: 'user', content: longUser },
    }),
    JSON.stringify({
      type: 'message',
      timestamp: '2026-12-22T00:03:00.000Z',
      message: { role: 'assistant', content: [{ type: 'text', text: longAssistant }] },
    }),
    '',
  ].join('\n'));
  const subDir = path.join(sessionsDir, 'proj-alpha', 'subagent-artifacts');
  writeText(path.join(subDir, '2026-12-22T00-00-00-000Z_sess-subagent-1.jsonl'), [
    JSON.stringify({ type: 'session', id: 'sess-subagent-1', cwd: '/work/proj-alpha', timestamp: '2026-12-22T00:00:00.000Z' }),
    JSON.stringify({
      type: 'message',
      timestamp: '2026-12-22T00:01:00.000Z',
      message: { role: 'user', content: 'subagent artifact must not be indexed' },
    }),
    '',
  ].join('\n'));
  writeText(path.join(sessionsDir, 'proj-alpha', 'big.db'), 'D'.repeat(2 * 1024 * 1024));
  writeText(path.join(sessionsDir, 'proj-alpha', 'audit.log'), 'L'.repeat(1024));

  // >64MB 稀疏文件：只读末 256KB（缺 session 头时回退文件名后缀）。
  const tailFile = path.join(sessionsDir, 'proj-alpha', '2026-12-22T00-05-00-000Z_sess-tail-fallback.jsonl');
  const tailSize = 64 * 1024 * 1024 + 4096;
  const tailPayload = `\n${JSON.stringify({
    type: 'message',
    timestamp: '2026-12-22T00:06:00.000Z',
    message: { role: 'assistant', content: `tail assistant ${'z'.repeat(300)}` },
  })}\n`;
  const fd = fs.openSync(tailFile, 'w');
  try {
    fs.ftruncateSync(fd, tailSize);
    const buf = Buffer.from(tailPayload, 'utf8');
    fs.writeSync(fd, buf, 0, buf.length, tailSize - buf.length);
  } finally {
    fs.closeSync(fd);
  }

  // session-history fixture（meta 含 dev/ino；shadow.jsonl 不传）。
  const histDir = path.join(agent, 'session-history', '00d803a1220d491c326def5de1e74db6');
  writeJson(path.join(histDir, 'meta.json'), {
    v: 1,
    sessionFile: '/sessions/proj-alpha/x.jsonl',
    dev: 66306,
    ino: 33444866,
    size: 985193,
    updatedAt: '2026-12-22T01:00:00.000Z',
  });
  writeText(path.join(histDir, 'shadow.jsonl'), JSON.stringify({ type: 'message', message: { role: 'user', content: 'shadow' } }) + '\n');

  // handoff fixture。
  writeJson(path.join(agent, 'state', 'agent-handoff', 'last-handoff.json'), {
    at: '2026-12-22T02:00:00.000Z',
    fromPid: 777777,
    fromSessionId: 'sess-handoff-1',
    cwd: '/work/proj-alpha',
  });
  writeJson(path.join(agent, 'agent-handoff.json'), { minBriefChars: 40, kickoffMode: 'pointer' });
  writeJson(path.join(piHub, 'handoffs.json'), {
    version: 1,
    links: {
      'link-1': {
        parentId: 'parent-1',
        parentRelation: 'fork',
        relation: 'child',
        at: '2026-12-22T01:30:00.000Z',
      },
      'link-2': {
        parentId: 'parent-2',
        parentRelation: 'takeover',
        relation: 'child',
        at: '2026-12-22T01:40:00.000Z',
      },
    },
  });

  // mailbox-presence fixture（含 pid/procStart/token/tmux/boot/host；另有一个无 sessionId 的阴性样本）。
  const presenceDir = path.join(agent, 'mailbox', 'presence');
  writeJson(path.join(presenceDir, '3759532.json'), {
    pid: 3759532,
    contractVersion: 2,
    sessionId: 'sess-presence-1',
    sessionFile: '/sessions/proj-alpha/sess-presence-1.jsonl',
    cwd: '/work/proj-alpha',
    name: null,
    mode: 'run',
    boot: true,
    bootSession: null,
    tmux: true,
    busy: false,
    startedAt: '2026-12-22T03:00:00.000Z',
    heartbeatAt: '2026-12-22T03:05:00.000Z',
    token: FAKE.presenceToken,
    procStart: '3130756',
    host: 'device-local-host',
  });
  writeJson(path.join(presenceDir, '999999.json'), {
    pid: 999999,
    token: 'b'.repeat(32),
    procStart: '123456',
    cwd: '/work/no-session',
  });

  // taskboard fixture（真实 SQLite；仅在 node:sqlite 可用时创建）。
  let dbPath = '';
  let dbHashBefore = null;
  if (DatabaseSync) {
    dbPath = path.join(agent, 'state', 'taskboard', 'board.db');
    createTaskboardDb(dbPath);
    dbHashBefore = sha256File(dbPath);
  }

  return {
    home,
    dbPath,
    dbHashBefore,
    ctx: { roots: { home }, deviceId: 'dev-test-device' },
  };
}

const fixture = buildFixture();
const { home, ctx, dbPath, dbHashBefore } = fixture;

after(() => {
  try { fs.rmSync(home, { recursive: true, force: true }); } catch { /* ignore */ }
});

function byKind(objects, kind) {
  return objects.filter((obj) => obj.kind === kind);
}

function findObject(objects, kind, key) {
  return objects.find((obj) => obj.kind === kind && obj.key === key);
}

test('adapter registry exposes the unified read-only interface', () => {
  assert.deepEqual(listAdapterIds(), [
    'auto-next', 'auto-session', 'session-index', 'session-history',
    'handoff-pointer', 'mailbox-presence', 'taskboard',
  ]);
  assert.equal(ADAPTERS.length, 7);
  assert.equal(Object.isFrozen(ADAPTERS), true);
  for (const adapter of ADAPTERS) {
    assert.equal(typeof adapter.id, 'string');
    assert.ok(adapter.id.length > 0);
    assert.ok(Array.isArray(adapter.kinds) && adapter.kinds.length > 0);
    assert.equal(typeof adapter.scope, 'string');
    assert.equal(adapter.canWriteLocal, false);
    assert.equal(typeof adapter.listLocal, 'function');
    assert.equal(typeof adapter.toObjects, 'function');
  }
  assert.equal(getAdapter('taskboard').id, 'taskboard');
  assert.equal(getAdapter('does-not-exist'), null);
});

test('G1: fake credentials never appear in objects or JSON output', async () => {
  const result = await collectObjects(ctx);
  const text = JSON.stringify(result);
  assert.deepEqual(Object.keys(result).sort(), ['objects', 'ran', 'redacted_fields', 'skipped_big', 'skipped_type']);
  for (const secret of Object.values(FAKE)) {
    assert.equal(text.includes(secret), false, `secret leaked: ${secret}`);
  }
  assert.equal(result.objects.some((obj) => obj.key === 'evil'), false);

  const autoNext = findObject(result.objects, 'auto.next', 'af9e0ccb-e506-4115-95c2-8e73da7a58a7');
  assert.ok(autoNext);
  assert.ok(autoNext.value.next.includes('[redacted]'));
  assert.ok(autoNext.value.todo.includes('[redacted]'));
  assert.ok(result.redacted_fields.includes('next'));
  assert.ok(result.redacted_fields.includes('todo'));
  assert.ok(text.includes('AUTH_FAKE') === false);
  assert.ok(text.includes('WECHAT_FAKE') === false);
});

test('G2: big files/type denylist/zero-byte sessions skipped; taskboard db hash unchanged', async () => {
  const result = await collectObjects(ctx);
  assert.ok(result.skipped_big >= 1, 'expected skipped_big from 9MB / >4KB fixture');
  assert.ok(result.skipped_type >= 1, 'expected skipped_type from subagent-artifacts/.db/.log');

  assert.equal(findObject(result.objects, 'auto.next', 'sess-huge'), undefined);
  assert.equal(findObject(result.objects, 'auto.next', 'sess-archived'), undefined);
  assert.equal(findObject(result.objects, 'auto.session', 'sess-big'), undefined);
  assert.equal(findObject(result.objects, 'auto.session', 'session-327257'), undefined);
  assert.deepEqual(
    byKind(result.objects, 'auto.session').map((obj) => obj.key),
    ['sess-auto-1'],
  );
  assert.equal(findObject(result.objects, 'session.index', 'sess-subagent-1'), undefined);
  assert.equal(result.objects.some((obj) => obj.key.includes('big.db')), false);

  if (DatabaseSync) {
    assert.equal(fs.existsSync(dbPath), true);
    assert.equal(sha256File(dbPath), dbHashBefore, 'taskboard db must not be modified');
    const siblings = fs.readdirSync(path.dirname(dbPath)).sort();
    assert.deepEqual(siblings, ['board.db'], 'no copied/wal/shm files beside board.db');
    assert.ok(byKind(result.objects, 'taskboard.task').length >= 2);
  }
});

test('G3: pid/procStart/token/fromPid/dev/ino stripped and keys use sessionId', async () => {
  const result = await collectObjects(ctx);

  const next = findObject(result.objects, 'auto.next', 'af9e0ccb-e506-4115-95c2-8e73da7a58a7');
  assert.ok(next);
  assert.equal(next.key, 'af9e0ccb-e506-4115-95c2-8e73da7a58a7');
  assert.equal(next.value.project, 'proj-alpha');
  assert.equal('pid' in next.value, false);
  assert.equal('procStart' in next.value, false);
  assert.equal(JSON.stringify(next.value).includes('424242'), false);
  assert.equal(JSON.stringify(next.value).includes('999999'), false);
  assert.equal(next.schema, 'pi-workspace-sync/v1');
  assert.equal(next.namespace.deviceId, 'dev-test-device');
  assert.equal(next.namespace.scope, 'shared');
  assert.equal(next.namespace.project, null);
  assert.match(next.hash, /^sha256:[0-9a-f]{64}$/);

  const autoSession = findObject(result.objects, 'auto.session', 'sess-auto-1');
  assert.ok(autoSession);
  assert.equal(autoSession.value.sessionId, 'sess-auto-1');
  assert.equal('pid' in autoSession.value, false);
  assert.equal('procStart' in autoSession.value, false);
  assert.equal(autoSession.value.handoffPercent, 20.5);
  assert.equal(autoSession.value.contextPercentMax, 77);
  assert.equal(autoSession.namespace.scope, 'device');

  const presence = findObject(result.objects, 'mailbox.presence', 'sess-presence-1');
  assert.ok(presence);
  assert.equal(presence.key, 'sess-presence-1');
  assert.equal(findObject(result.objects, 'mailbox.presence', '3759532'), undefined);
  assert.equal(findObject(result.objects, 'mailbox.presence', '999999'), undefined);
  for (const banned of ['pid', 'procStart', 'token', 'tmux', 'boot', 'bootSession', 'host']) {
    assert.equal(banned in presence.value, false, `presence value must not contain ${banned}`);
  }
  const presenceText = JSON.stringify(presence.value);
  assert.equal(presenceText.includes('3130756'), false);
  assert.equal(presenceText.includes(FAKE.presenceToken), false);
  assert.equal(presenceText.includes('device-local-host'), false);
  assert.equal(presenceText.includes('3759532'), false);

  const hist = findObject(result.objects, 'session.history.meta', '00d803a1220d491c326def5de1e74db6');
  assert.ok(hist);
  assert.equal('dev' in hist.value, false);
  assert.equal('ino' in hist.value, false);
  assert.equal(hist.value.v, 1);
  assert.equal(hist.value.size, 985193);
  assert.equal(result.objects.some((obj) => obj.key === 'shadow'), false);

  const pointer = findObject(result.objects, 'handoff.pointer', 'last');
  assert.ok(pointer);
  assert.equal('fromPid' in pointer.value, false);
  assert.equal(JSON.stringify(pointer.value).includes('777777'), false);
  assert.equal(pointer.value.fromSessionId, 'sess-handoff-1');
  assert.equal(pointer.value.kickoffMode, 'pointer');
  assert.equal(pointer.value.minBriefChars, 40);
  assert.equal(pointer.namespace.scope, 'device');
});

test('session-index truncates text 120/200, skips project_instructions, tail-reads >64MB', async () => {
  const result = await collectObjects(ctx);
  const indexed = findObject(result.objects, 'session.index', 'sess-index-1');
  assert.ok(indexed);
  assert.equal(indexed.value.live, false);
  assert.equal(indexed.value.status, 'inactive');
  assert.equal(indexed.value.messages, 3);
  assert.ok(indexed.value.firstUserText.startsWith('user-first'));
  assert.ok(indexed.value.firstUserText.length <= 120);
  assert.ok(indexed.value.last_user.length <= 120);
  assert.ok(indexed.value.last_assistant.startsWith('assistant '));
  assert.ok(indexed.value.last_assistant.length <= 200);
  assert.equal(indexed.value.firstUserText.includes('project_instructions'), false);
  assert.equal(indexed.value.last_user.includes('project_instructions'), false);
  assert.equal(indexed.value.lastActivity, '2026-12-22T00:03:00.000Z');

  const tail = findObject(result.objects, 'session.index', 'sess-tail-fallback');
  assert.ok(tail, '>64MB file should be tail-read with filename suffix key');
  assert.ok(tail.value.last_assistant.startsWith('tail assistant'));
  assert.ok(tail.value.last_assistant.length <= 200);
  assert.equal(tail.value.lastActivity, '2026-12-22T00:06:00.000Z');
});

test('handoff links and mailbox presence fixtures map to expected kinds/scopes', async () => {
  const result = await collectObjects(ctx);
  const links = byKind(result.objects, 'handoff.link');
  assert.deepEqual(links.map((obj) => obj.key).sort(), ['link-1', 'link-2']);
  const link1 = findObject(result.objects, 'handoff.link', 'link-1');
  assert.equal(link1.namespace.scope, 'shared');
  assert.deepEqual(link1.value, {
    parentId: 'parent-1',
    parentRelation: 'fork',
    relation: 'child',
    at: '2026-12-22T01:30:00.000Z',
  });
  const presence = findObject(result.objects, 'mailbox.presence', 'sess-presence-1');
  assert.equal(presence.namespace.scope, 'device');
  assert.equal(presence.value.sessionId, 'sess-presence-1');
  assert.equal(presence.value.busy, false);
  assert.equal(presence.value.heartbeatAt, '2026-12-22T03:05:00.000Z');
});

test('taskboard exports tasks/leases/deps read-only with truncation and redaction', { skip: !DatabaseSync }, async () => {
  const result = await collectObjects(ctx);
  const task1 = findObject(result.objects, 'taskboard.task', 't-20261222-aaaaaa');
  assert.ok(task1);
  assert.equal(task1.namespace.scope, 'project');
  assert.equal(task1.namespace.project, 'proj-alpha');
  assert.equal('last_token' in task1.value, false);
  assert.equal('spec_path' in task1.value, false);
  assert.equal(task1.value.version, 2);
  assert.equal(task1.value.model, 'provider/model-a');
  for (const field of ['spec', 'result_summary', 'last_error', 'acceptance', 'checkpoints_json']) {
    assert.ok(task1.value.truncatedFields.includes(field), `expected truncatedFields to include ${field}`);
  }
  assert.ok(task1.value.spec.length <= 2000);
  assert.ok(task1.value.result_summary.length <= 1000);
  assert.ok(task1.value.last_error.length <= 500);
  assert.equal(task1.value.locks_json.includes(FAKE.lockToken), false);
  assert.equal(task1.value.locks_json.includes('"token"'), false);
  const taskText = JSON.stringify(task1.value);
  assert.equal(taskText.includes(FAKE.lastToken), false);
  assert.equal(taskText.includes(FAKE.lockToken), false);
  assert.ok(result.redacted_fields.some((field) => field.startsWith('locks_json')));

  const task2 = findObject(result.objects, 'taskboard.task', 't-20261222-bbbbbb');
  assert.ok(task2);
  assert.equal(task2.namespace.scope, 'shared');
  assert.deepEqual(task2.value.truncatedFields, []);

  const lease = findObject(result.objects, 'taskboard.lease', 't-20261222-aaaaaa');
  assert.ok(lease);
  assert.equal(lease.namespace.scope, 'project');
  assert.equal(lease.namespace.project, 'proj-alpha');
  for (const banned of ['token', 'pid', 'proc_start', 'host']) {
    assert.equal(banned in lease.value, false, `lease value must not contain ${banned}`);
  }
  const leaseText = JSON.stringify(lease.value);
  assert.equal(leaseText.includes(FAKE.leaseToken), false);
  assert.equal(leaseText.includes('123456'), false);
  assert.equal(leaseText.includes('654321'), false);
  assert.equal(leaseText.includes('device-local-host'), false);
  assert.equal(lease.value.session_id, 'sess-lease-1');
  assert.deepEqual(lease.value.declarations, [{
    deviceId: 'dev-test-device',
    owner: 'agent-1',
    expiresAt: '2026-12-22T01:12:00.000Z',
  }]);

  const dep = findObject(result.objects, 'taskboard.dep', 't-20261222-aaaaaa__t-20261222-bbbbbb');
  assert.ok(dep);
  assert.equal(dep.namespace.scope, 'shared');
  assert.deepEqual(dep.value, { task_id: 't-20261222-aaaaaa', depends_on: 't-20261222-bbbbbb' });

  assert.equal(sha256File(dbPath), dbHashBefore);
});

test('redact() handles case-insensitive fields, value patterns and nested JSON strings', () => {
  const privateKey = '-----BEGIN RSA PRIVATE KEY-----\nMIIEfake\n-----END RSA PRIVATE KEY-----';
  const input = {
    PID: 123,
    procStart: '456',
    Token: 'plain-token',
    nested: {
      api_key: 'x',
      passwordHash: 'hash',
      keep: `sk-${'c'.repeat(24)}`,
      list: [{ ownerPid: 9, ok: 'fine' }],
    },
    raw: privateKey,
    gh: `ghp_${'D'.repeat(30)}`,
    akia: 'AKIA0123456789ABCDEF',
    hex: 'e'.repeat(32),
    locks: JSON.stringify({ owner: 'agent', token: 'nested-secret' }),
    sessionId: 'af9e0ccb-e506-4115-95c2-8e73da7a58a7',
  };
  const { value, redactedFields } = redact(input);
  assert.equal('PID' in value, false);
  assert.equal('procStart' in value, false);
  assert.equal('Token' in value, false);
  assert.equal('api_key' in value.nested, false);
  assert.equal('passwordHash' in value.nested, false);
  assert.equal(value.nested.keep, '[redacted]');
  assert.equal('ownerPid' in value.nested.list[0], false);
  assert.equal(value.nested.list[0].ok, 'fine');
  assert.equal(value.raw, '[redacted]');
  assert.equal(value.gh, '[redacted]');
  assert.equal(value.akia, '[redacted]');
  assert.equal(value.hex, '[redacted]');
  assert.equal(value.locks.includes('nested-secret'), false);
  assert.equal(value.locks.includes('"token"'), false);
  assert.equal(value.sessionId, 'af9e0ccb-e506-4115-95c2-8e73da7a58a7');
  assert.ok(redactedFields.includes('PID'));
  assert.ok(redactedFields.includes('Token'));
  assert.ok(redactedFields.includes('locks.token'));

  const extra = redact({ keep: 1, custom_secret: 'x' }, { extraFields: ['custom_secret'] });
  assert.deepEqual(extra.value, { keep: 1 });
  assert.deepEqual(extra.redactedFields, ['custom_secret']);
});

test('path denylist and escape/symlink guards are enforced', () => {
  for (const denied of [
    '/x/auth.json', '/x/trust.json', '/x/mcp.json', '/x/settings.json', '/x/models-store.json',
    '/x/wechat/credentials.json', '/x/wechat/credentials-old.json',
    '/x/pi-hub/token', '/x/pi-hub/admin.json', '/x/pi-hub/ops-auth.json', '/x/pi-hub/hub.env',
    '/x/board.db-wal', '/x/board.db-shm', '/x/sessiond.sock', '/x/login.fifo', '/x/audit.log',
    '/x/node_modules/pkg/a.js', '/x/.git/config', '/x/subagent-artifacts/a.jsonl',
    '/x/install/a.json', '/x/_archive/a.json', '/x/data.sqlite', '/x/x.bank',
  ]) {
    assert.equal(isDeniedPath(denied), true, `expected denied: ${denied}`);
  }
  for (const allowed of [
    '/x/sessions/proj/session.jsonl', '/x/state/taskboard/board.db',
    '/x/config/pi-hub/handoffs.json', '/x/session-history/h/meta.json',
  ]) {
    assert.equal(isDeniedPath(allowed), false, `expected allowed: ${allowed}`);
  }

  const roots = resolveRoots(ctx);
  const sessionsRoot = roots.sessionsDir;
  assert.equal(checkPath(sessionsRoot, path.join(sessionsRoot, '..', 'auth.json')).reason, 'escape');
  const symlink = path.join(sessionsRoot, 'proj-alpha', 'symlink-to-auth.jsonl');
  fs.symlinkSync(path.join(roots.agentDir, 'auth.json'), symlink);
  try {
    assert.equal(checkPath(sessionsRoot, symlink).reason, 'symlink');
    assert.equal(isDeniedPath(path.join(roots.agentDir, 'auth.json')), true);
  } finally {
    try { fs.unlinkSync(symlink); } catch { /* ignore */ }
  }
  assert.ok(resolveRoots({}).agentDir.startsWith(os.homedir()));
});
