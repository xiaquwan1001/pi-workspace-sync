// Lane C：sync 合并引擎测试（全部临时目录夹具；git 全部套 timeout -k；不联网）。
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { makeEnvelope, validateObject } from '../src/protocol/index.mjs';
import { loadConfig } from '../src/core/config.mjs';
import { LockBusyError, acquireLock } from '../src/core/locks.mjs';
import { readAllObjects, writeEpoch, writeObjects } from '../src/core/sync/store.mjs';
import { buildViews } from '../src/core/sync/views.mjs';
import { mergeGroup } from '../src/core/sync/merge.mjs';
import { syncEngine } from '../src/core/sync/engine.mjs';
import { runSync } from '../src/core/commands/sync.mjs';
import { runExport } from '../src/core/commands/export.mjs';
import { runImport } from '../src/core/commands/import.mjs';
import { runResolve } from '../src/core/commands/resolve.mjs';

function tmpRoot(prefix) {
  return fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), `pws-sync-${prefix}-`));
}

// git 一律套 timeout -k（本机约束）。
function gitRun(cwd, args, { allowFail = false } = {}) {
  const res = spawnSync('timeout', ['-k', '5', '30', 'git', '-C', cwd, ...args], {
    encoding: 'utf8',
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_AUTHOR_NAME: 'test', GIT_AUTHOR_EMAIL: 'test@localhost', GIT_COMMITTER_NAME: 'test', GIT_COMMITTER_EMAIL: 'test@localhost' },
  });
  if (res.status !== 0 && !allowFail) {
    throw new Error(`git ${args.join(' ')} failed (${res.status}): ${res.stderr || res.stdout}`);
  }
  return { rc: res.status, out: (res.stdout || '').trim(), err: (res.stderr || '').trim() };
}

function initDataRepo(root, branch = 'sync/v1') {
  const repo = path.join(root, 'data');
  const remote = path.join(root, 'remote.git');
  fs.mkdirSync(repo, { recursive: true });
  gitRun(root, ['init', '--bare', '-q', remote]);
  gitRun(repo, ['init', '-q']);
  gitRun(repo, ['checkout', '-q', '-b', branch]);
  gitRun(repo, ['commit', '-q', '--allow-empty', '-m', 'init']);
  gitRun(repo, ['remote', 'add', 'origin', remote]);
  gitRun(repo, ['push', '-q', '-u', 'origin', branch]);
  return { repo, remote, branch };
}

function writeConfig(root, { deviceId, repoDir, stateDir, branch = 'sync/v1', remote = 'origin', aliases = [] }) {
  const home = path.join(root, `home-${deviceId}`);
  const cfgDir = path.join(home, '.config', 'pi-workspace-sync');
  fs.mkdirSync(cfgDir, { recursive: true });
  const lines = [
    'host = "test-host"',
    '[device]',
    `id = "${deviceId}"`,
    `aliases = [${aliases.map((a) => `"${a}"`).join(', ')}]`,
    '[data]',
    `repo_dir = "${repoDir}"`,
    `remote = "${remote}"`,
    `branch = "${branch}"`,
    '[state]',
    `dir = "${stateDir}"`,
    '[pi]',
    `agent_dir = "${path.join(home, '.pi', 'agent')}"`,
    '[legacy]',
    `repo_dir = "${path.join(home, 'pi-relay')}"`,
    '',
  ];
  fs.writeFileSync(path.join(cfgDir, 'config.toml'), lines.join('\n'));
  return home;
}

function cfgFor(root, opts) {
  const home = writeConfig(root, opts);
  return loadConfig({
    home,
    hostname: 'test-host',
    env: { HOME: home },
    argv: {},
    cwd: root,
  });
}

function cmdFor(opts) {
  const root = tmpRoot(opts.tag || 'case');
  const { repo, remote, branch } = initDataRepo(root, opts.branch || 'sync/v1');
  const stateDir = path.join(root, `state-${opts.deviceId}`);
  const cfgCtx = cfgFor(root, {
    deviceId: opts.deviceId,
    repoDir: repo,
    stateDir,
    branch,
    remote: opts.remote || 'origin',
  });
  return { root, repo, remote, stateDir, cfgCtx, branch };
}

function makeObj(kind, deviceId, key, value, at, scope = 'shared') {
  return makeEnvelope({
    kind,
    namespace: { deviceId, scope, project: null },
    key,
    value,
    rev: { seq: 0, at, baseHash: null, origin: deviceId },
  });
}

function nextObj(deviceId, key, next, at) {
  return makeObj('auto.next', deviceId, key, { at, next, sessionId: key }, at);
}

async function readJsonFile(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function captureJson(fn) {
  let out = '';
  const say = (s) => { out = String(s); };
  return fn(say).then((rc) => ({ rc, json: JSON.parse(out) }));
}

test('两设备同 kind 同 key 落各自目录，views 在本机 state 赢家 + 两版可追溯；ls-files 无 views/state/journal/lock', async () => {
  const c = cmdFor({ tag: 'two-dev', deviceId: 'dev-a' });
  // 第二设备共享同一数据仓 remote
  const stateB = path.join(c.root, 'state-dev-b');
  const cfgB = cfgFor(c.root, { deviceId: 'dev-b', repoDir: c.repo, stateDir: stateB, branch: c.branch });
  const atA = '2026-01-01T00:00:00.000Z';
  const atB = '2026-01-02T00:00:00.000Z';
  const objA = nextObj('dev-a', 'shared-key', 'from-a', atA);
  const objB = nextObj('dev-b', 'shared-key', 'from-b', atB);

  const resA = await syncEngine({ cfgCtx: c.cfgCtx, adapters: async () => [objA] });
  assert.equal(resA.rc, 0);
  const resB = await syncEngine({ cfgCtx: cfgB, adapters: async () => [objB] });
  assert.equal(resB.rc, 0, `dev-b sync failed: ${JSON.stringify(resB.push || resB.pull)}`);

  const fileA = path.join(c.repo, 'objects', 'auto.next', 'dev-a', 'shared-key.json');
  const fileB = path.join(c.repo, 'objects', 'auto.next', 'dev-b', 'shared-key.json');
  assert.ok(fs.existsSync(fileA) && fs.existsSync(fileB), 'both devices have own object dirs');
  const view = await readJsonFile(path.join(stateB, 'views', 'auto.next', 'shared-key.json'));
  assert.equal(view.winner.deviceId, 'dev-b', 'LWW winner is newer dev-b');
  assert.equal(view.value.next, 'from-b');
  assert.equal(view.versions.length, 2, 'both versions traceable in view');
  assert.ok(view.conflicts.length >= 1, 'cross-device LWW conflict recorded');
  const conflict = await readJsonFile(path.join(stateB, 'conflicts', 'auto.next', 'shared-key.json'));
  assert.equal(conflict.kind, 'auto.next');
  assert.equal(conflict.versions.length, 2);

  // dev-a 再同步（无新对象）应 pull 到 dev-b 的对象并重建 winner
  const resA2 = await syncEngine({ cfgCtx: c.cfgCtx, adapters: async () => [] });
  assert.equal(resA2.rc, 0);
  const viewA = await readJsonFile(path.join(c.stateDir, 'views', 'auto.next', 'shared-key.json'));
  assert.equal(viewA.winner.deviceId, 'dev-b');

  // 数据仓 git ls-files 不含 .lock / journal / state/
  const ls = gitRun(c.repo, ['ls-files']).out.split('\n').filter(Boolean);
  assert.ok(ls.some((f) => f.startsWith('objects/auto.next/dev-a/')));
  assert.ok(ls.some((f) => f.startsWith('objects/auto.next/dev-b/')));
  assert.ok(ls.some((f) => f.startsWith('sync/manifest-dev-a.json')));
  assert.equal(ls.some((f) => f.startsWith('views/')), false, '派生 views 不应进入数据仓跟踪面');
  assert.equal(fs.existsSync(path.join(c.repo, 'views')), false);
  for (const f of ls) {
    assert.ok(!/(\.lock$|journal|^state\/)/.test(f), `unexpected tracked state file: ${f}`);
    assert.ok(/^(objects|sync)\//.test(f), `unexpected tracked path: ${f}`);
  }

  // 非自身命名空间的文件不会被 git add 进提交
  const rogue = makeObj('auto.next', 'dev-other', 'rogue-key', { at: atA, next: 'rogue' }, atA);
  const roguePath = path.join(c.repo, 'objects', 'auto.next', 'dev-other', 'rogue-key.json');
  fs.mkdirSync(path.dirname(roguePath), { recursive: true });
  fs.writeFileSync(roguePath, JSON.stringify(rogue, null, 1));
  await syncEngine({ cfgCtx: c.cfgCtx, adapters: async () => [], noNet: true });
  const ls2 = gitRun(c.repo, ['ls-files']).out.split('\n').filter(Boolean);
  assert.ok(!ls2.includes('objects/auto.next/dev-other/rogue-key.json'), 'foreign namespace not committed');
});

test('幂等增量：第二次 0 新对象，改 1 个 next 仅 +1 且 hash 去重，manifest seq 单调', async () => {
  const c = cmdFor({ tag: 'idem', deviceId: 'dev-a' });
  const at = '2026-01-01T00:00:00.000Z';
  const obj1 = nextObj('dev-a', 'k1', 'v1', at);
  const r1 = await syncEngine({ cfgCtx: c.cfgCtx, adapters: async () => [obj1] });
  assert.equal(r1.written, 1);
  assert.equal(r1.manifest.before, 0);
  assert.equal(r1.manifest.after, 1);
  const manifest1 = await readJsonFile(path.join(c.repo, 'sync', 'manifest-dev-a.json'));
  assert.equal(manifest1.seq, 1);
  assert.ok(manifest1.adapters.fake, 'adapter cursor recorded');

  const r2 = await syncEngine({ cfgCtx: c.cfgCtx, adapters: async () => [obj1] });
  assert.equal(r2.written, 0);
  assert.equal(r2.unchanged, 1);
  assert.equal(r2.manifest.after, r2.manifest.before, 'seq unchanged when nothing new');
  const manifest2 = await readJsonFile(path.join(c.repo, 'sync', 'manifest-dev-a.json'));
  assert.equal(manifest2.seq, 1);

  // 改 1 个 next 文件 → 仅 +1 对象
  const obj1Changed = nextObj('dev-a', 'k1', 'v2', '2026-01-01T00:01:00.000Z');
  const obj2 = nextObj('dev-a', 'k2', 'other', at);
  const r3 = await syncEngine({ cfgCtx: c.cfgCtx, adapters: async () => [obj1Changed, obj2] });
  assert.equal(r3.written, 2, 'one changed + one new');
  assert.equal(r3.unchanged, 0);
  assert.equal(r3.manifest.after, 2);
  const r4 = await syncEngine({ cfgCtx: c.cfgCtx, adapters: async () => [obj1Changed, obj2] });
  assert.equal(r4.written, 0, 'hash dedupe on repeat');
  assert.equal(r4.unchanged, 2);
  assert.equal(r4.manifest.after, r4.manifest.before);
});

test('恢复旧副本后同步：以 pull 得到的同设备水位为准，不回退 manifest 和 epoch', async (t) => {
  const deviceId = 'dev-a';
  const c = cmdFor({ tag: 'restore', deviceId });
  t.after(() => fs.rmSync(c.root, { recursive: true, force: true }));
  // 两个副本和裸仓全在临时目录。先备份，再让原副本向前推进。
  const backup = path.join(c.root, 'backup');
  gitRun(c.root, ['clone', '-q', '-b', c.branch, c.remote, backup]);
  const cfgCtx = cfgFor(path.join(c.root, 'restore'), {
    deviceId, repoDir: backup, stateDir: path.join(c.root, 'state-restore'), branch: c.branch,
  });
  writeEpoch(c.repo, deviceId, { version: 2, deviceId, epoch: 7 });
  const obj = nextObj(deviceId, 'k', 'v1', '2026-01-01T00:00:00.000Z');
  const adapters = async () => [obj];
  const first = await syncEngine({ cfgCtx: c.cfgCtx, adapters });
  assert.equal(first.rc, 0);
  assert.equal(first.manifest.after, 1);

  const replay = await syncEngine({ cfgCtx, adapters });
  assert.equal(replay.rc, 0);
  assert.equal(replay.pull.strategy, 'ff-only');
  assert.equal(replay.written, 0);
  assert.deepEqual(replay.manifest, { seq: 1, before: 1, after: 1 });
  assert.equal(replay.epoch, 7);
  assert.equal(replay.commit.committed, false, '幂等重放不应产生回退水位的提交');
  for (const name of ['manifest', 'epoch']) {
    const file = path.join('sync', `${name}-${deviceId}.json`);
    assert.deepEqual(await readJsonFile(path.join(backup, file)), await readJsonFile(path.join(c.repo, file)));
  }

  const changed = nextObj(deviceId, 'k', 'v2', '2026-01-02T00:00:00.000Z');
  const updated = await syncEngine({ cfgCtx: c.cfgCtx, adapters: async () => [changed] });
  assert.equal(updated.manifest.after, 2);
  const pulled = await syncEngine({ cfgCtx, pullOnly: true });
  assert.equal(pulled.rc, 0);
  assert.deepEqual(pulled.manifest, { seq: 2, before: 2, after: 2 });
});

test('taskboard CAS 同 task 双 version+1 进 conflicts 不静默覆盖；终态保护与 lease 争抢告警', async () => {
  const c = cmdFor({ tag: 'cas', deviceId: 'dev-a' });
  const stateB = path.join(c.root, 'state-dev-b');
  const cfgB = cfgFor(c.root, { deviceId: 'dev-b', repoDir: c.repo, stateDir: stateB, branch: c.branch });
  const t1 = '2026-01-01T00:00:00.000Z';
  const t2 = '2026-01-01T00:01:00.000Z';
  const taskA = makeObj('taskboard.task', 'dev-a', 't-1', { id: 't-1', version: 2, state: 'running', title: 'A edit', updated_at: t1 }, t1);
  const taskB = makeObj('taskboard.task', 'dev-b', 't-1', { id: 't-1', version: 2, state: 'running', title: 'B edit', updated_at: t2 }, t2);
  await syncEngine({ cfgCtx: c.cfgCtx, adapters: async () => [taskA] });
  const rb = await syncEngine({ cfgCtx: cfgB, adapters: async () => [taskB] });
  assert.equal(rb.rc, 0);
  const view = await readJsonFile(path.join(stateB, 'views', 'taskboard.task', 't-1.json'));
  assert.equal(view.versions.length, 2, 'both task versions kept');
  assert.ok(view.conflicts.some((x) => x.reason === 'cas'), 'cas conflict recorded in view');
  const conflict = await readJsonFile(path.join(stateB, 'conflicts', 'taskboard.task', 't-1.json'));
  assert.ok(conflict.versions.length === 2);
  assert.equal(conflict.strategy, 'cas');
  const objAFile = path.join(c.repo, 'objects', 'taskboard.task', 'dev-a', 't-1.json');
  const objBFile = path.join(c.repo, 'objects', 'taskboard.task', 'dev-b', 't-1.json');
  assert.ok(fs.existsSync(objAFile) && fs.existsSync(objBFile), 'both task objects retained');

  // 终态保护：terminal version 3 不会被非终态 version 4 静默回退
  const done = makeObj('taskboard.task', 'dev-a', 't-2', { id: 't-2', version: 3, state: 'done', title: 'done' }, t1);
  const reopen = makeObj('taskboard.task', 'dev-b', 't-2', { id: 't-2', version: 4, state: 'running', title: 'reopen' }, t2);
  const merged = mergeGroup('taskboard.task', 't-2', [done, reopen]);
  assert.equal(merged.view.value.state, 'done', 'terminal state protected');
  assert.ok(merged.view.conflicts.some((x) => x.reason === 'terminal-protection'));
  assert.ok(merged.conflict, 'terminal protection conflict metadata');

  // lease OR-Set + TTL：两设备同时有效声明 → 冲突告警不抢锁
  const now = Date.parse('2026-01-01T01:00:00.000Z');
  const leaseA = makeObj('taskboard.lease', 'dev-a', 't-1', {
    task_id: 't-1', owner: 'alice', expires_at: '2026-01-01T02:00:00.000Z',
    declarations: [{ deviceId: 'dev-a', owner: 'alice', expiresAt: '2026-01-01T02:00:00.000Z' }],
  }, t1);
  const leaseB = makeObj('taskboard.lease', 'dev-b', 't-1', {
    task_id: 't-1', owner: 'bob', expires_at: '2026-01-01T02:00:00.000Z',
    declarations: [{ deviceId: 'dev-b', owner: 'bob', expiresAt: '2026-01-01T02:00:00.000Z' }],
  }, t2);
  const leaseMerged = mergeGroup('taskboard.lease', 't-1', [leaseA, leaseB], { now });
  assert.equal(leaseMerged.view.value.contention, true);
  assert.ok(leaseMerged.view.conflicts.some((x) => x.reason === 'lease-contention'));
  assert.equal(leaseMerged.view.value.declarations.length, 2);
  // TTL 过期淡出
  const expired = mergeGroup('taskboard.lease', 't-1', [leaseA], { now: Date.parse('2026-01-01T03:00:00.000Z') });
  assert.equal(expired.view.value.owner, null);
  assert.equal(expired.view.value.declarations[0].active, false);
});

test('0 字节/截断 object 被剔除跳过；views 只含有效对象', async () => {
  const c = cmdFor({ tag: 'corrupt', deviceId: 'dev-a' });
  const at = '2026-01-01T00:00:00.000Z';
  const valid = nextObj('dev-a', 'good', 'ok', at);
  await syncEngine({ cfgCtx: c.cfgCtx, adapters: async () => [valid], noNet: true });

  const emptyPath = path.join(c.repo, 'objects', 'auto.next', 'dev-a', 'empty.json');
  const brokenPath = path.join(c.repo, 'objects', 'auto.next', 'dev-a', 'broken.json');
  const tmpPath = path.join(c.repo, 'objects', 'auto.next', 'dev-a', 'x.json.tmp-123');
  fs.writeFileSync(emptyPath, '');
  fs.writeFileSync(brokenPath, '{"schema":"pi-workspace-sync/v1","kind":"auto.next"');
  fs.writeFileSync(tmpPath, '{not-json');

  const read0 = readAllObjects(c.repo);
  assert.equal(read0.skipped.empty, 1);
  assert.equal(read0.skipped.invalid, 1);

  // 不能顺手提交来历不明的非空文件；核实隔离后仍清理本设备的空残片。
  const blocked = await syncEngine({ cfgCtx: c.cfgCtx, adapters: async () => [], noNet: true });
  assert.equal(blocked.baseline.reason, 'dirty-inputs');
  assert.equal(blocked.commit.committed, false);
  assert.equal(fs.existsSync(emptyPath), true);
  fs.renameSync(brokenPath, path.join(c.root, 'broken.json'));
  const res = await syncEngine({ cfgCtx: c.cfgCtx, adapters: async () => [], noNet: true });
  assert.ok(res.pruned.includes('objects/auto.next/dev-a/empty.json'), '0-byte object pruned');
  assert.ok(!fs.existsSync(emptyPath));
  fs.renameSync(path.join(c.root, 'broken.json'), brokenPath); // 截断 JSON 仍不得进入 view
  const stats = buildViews({ repoRoot: c.repo, stateDir: c.stateDir });
  assert.equal(stats.views, 1);
  assert.ok(!fs.existsSync(path.join(c.stateDir, 'views', 'auto.next', 'empty.json')));
  assert.ok(!fs.existsSync(path.join(c.stateDir, 'views', 'auto.next', 'broken.json')));
  assert.ok(fs.existsSync(path.join(c.stateDir, 'views', 'auto.next', 'good.json')));
  assert.equal(fs.existsSync(path.join(c.repo, 'views')), false);
});

test('断网/远端不可达时真正拉取失败中止且保留原状态；--no-net 本地进度保留并落 state views', async () => {
  const root = tmpRoot('offline');
  const repo = path.join(root, 'data');
  fs.mkdirSync(repo, { recursive: true });
  gitRun(repo, ['init', '-q']);
  gitRun(repo, ['checkout', '-q', '-b', 'sync/v1']);
  gitRun(repo, ['commit', '-q', '--allow-empty', '-m', 'init']);
  const missingRemote = path.join(root, 'no-such-remote.git');
  gitRun(repo, ['remote', 'add', 'origin', missingRemote]);
  const stateDir = path.join(root, 'state-dev-a');
  const cfgCtx = cfgFor(root, { deviceId: 'dev-a', repoDir: repo, stateDir, branch: 'sync/v1' });
  const at = '2026-01-01T00:00:00.000Z';
  const obj = nextObj('dev-a', 'offline-1', 'keep-me', at);
  const headBefore = gitRun(repo, ['rev-parse', 'HEAD']).out;

  // 1) 真正尝试拉取且不可达：中止在写对象/重建/提交/推送之前
  const res = await syncEngine({ cfgCtx, adapters: async () => [obj] });
  assert.equal(res.degraded, true, 'unreachable remote should degrade');
  assert.equal(res.rc, 3, 'EXIT.DEGRADED');
  assert.equal(res.ok, false);
  assert.equal(res.aborted, true);
  assert.equal(res.retryable, true);
  assert.equal(res.written, 0);
  assert.equal(res.push.skipped, true);
  assert.equal(gitRun(repo, ['rev-parse', 'HEAD']).out, headBefore);
  assert.ok(!fs.existsSync(path.join(repo, 'objects', 'auto.next', 'dev-a', 'offline-1.json')));
  assert.ok(!fs.existsSync(path.join(repo, 'sync', 'manifest-dev-a.json')));
  assert.ok(!fs.existsSync(path.join(repo, 'views')));
  assert.ok(!fs.existsSync(path.join(stateDir, 'views')));
  // 仅拉取失败时也如实报告降级，不写对象、水位不变
  const pulled = await syncEngine({ cfgCtx, pullOnly: true });
  assert.equal(pulled.rc, 3);
  assert.equal(pulled.ok, false);
  assert.equal(pulled.degraded, true);
  assert.equal(pulled.manifest.after, res.manifest.after);
  assert.ok(!fs.existsSync(path.join(repo, 'objects', 'auto.next', 'dev-a', 'offline-1.json')));
  // runSync 返回 3
  const rc = await runSync({ cfgCtx, args: { noNet: false }, say: () => {}, warn: () => {}, quiet: true });
  assert.equal(rc, 3);

  // 2) 显式本地模式 --no-net：不尝试远端，本地增量/提交/水位完整保留
  const local = await syncEngine({ cfgCtx, noNet: true, adapters: async () => [obj] });
  assert.equal(local.rc, 0);
  assert.equal(local.pull.skipped, true);
  assert.equal(local.push.skipped, true);
  assert.equal(local.written, 1);
  // 本地进度完整保留：对象文件 + state views + 本地 commit + journal
  assert.ok(fs.existsSync(path.join(repo, 'objects', 'auto.next', 'dev-a', 'offline-1.json')));
  assert.ok(fs.existsSync(path.join(stateDir, 'views', 'auto.next', 'offline-1.json')));
  assert.ok(!fs.existsSync(path.join(repo, 'views')));
  assert.ok(fs.existsSync(path.join(repo, 'sync', 'manifest-dev-a.json')));
  const tracked = gitRun(repo, ['ls-files']).out.split('\n').filter(Boolean);
  assert.ok(tracked.includes('objects/auto.next/dev-a/offline-1.json'), 'local commit retained');
  assert.equal(tracked.some((f) => f.startsWith('views/')), false, 'views 不提交进数据仓');
  assert.ok(fs.existsSync(path.join(stateDir, 'journal-dev-a.jsonl')), 'journal in state dir');
  assert.ok(!fs.existsSync(path.join(repo, 'journal-dev-a.jsonl')));
});

test('并发 sync：第二个 LockBusy 不崩溃（runSync 跳过 0）', async () => {
  const c = cmdFor({ tag: 'lock', deviceId: 'dev-a' });
  const release = acquireLock(c.stateDir, 'sync', 'test-holder');
  let err = null;
  try {
    await syncEngine({ cfgCtx: c.cfgCtx, adapters: async () => [], noNet: true });
  } catch (e) {
    err = e;
  }
  assert.ok(err instanceof LockBusyError || err?.name === 'LockBusyError', 'second sync must hit LockBusyError');
  const rcBusy = await runSync({ cfgCtx: c.cfgCtx, args: { noNet: true }, say: () => {}, warn: () => {}, quiet: true });
  assert.equal(rcBusy, 0, 'runSync skips busy lock with rc=0');
  release();

  const slowAdapter = async () => {
    await new Promise((r) => { setTimeout(r, 120); });
    return [];
  };
  const p1 = syncEngine({ cfgCtx: c.cfgCtx, adapters: slowAdapter, noNet: true });
  await new Promise((r) => { setTimeout(r, 15); });
  const p2 = syncEngine({ cfgCtx: c.cfgCtx, adapters: async () => [], noNet: true }).then(
    () => ({ ok: true }),
    (e) => ({ ok: false, err: e }),
  );
  const r2 = await p2;
  assert.equal(r2.ok, false, 'concurrent second sync should be rejected');
  assert.equal(r2.err?.name, 'LockBusyError');
  const r1 = await p1;
  assert.equal(r1.rc, 0);
});

test('export / import / resolve / --dry-run 语义与阴性用例', async () => {
  const c = cmdFor({ tag: 'cmds', deviceId: 'dev-a' });
  const stateB = path.join(c.root, 'state-dev-b');
  const cfgB = cfgFor(c.root, { deviceId: 'dev-b', repoDir: c.repo, stateDir: stateB, branch: c.branch });
  const atA = '2026-01-01T00:00:00.000Z';
  const atB = '2026-01-02T00:00:00.000Z';
  const objA = nextObj('dev-a', 'k-lww', 'older', atA);
  const objB = nextObj('dev-b', 'k-lww', 'newer', atB);
  await syncEngine({ cfgCtx: c.cfgCtx, adapters: async () => [objA] });
  await syncEngine({ cfgCtx: cfgB, adapters: async () => [objB] });

  // export：JSON 列表
  const expJson = await captureJson((say) => runExport({ cfgCtx: cfgB, args: { json: true }, say }));
  assert.equal(expJson.rc, 0);
  assert.equal(expJson.json.count, 2);
  assert.equal(expJson.json.objects.length, 2);
  assert.ok(expJson.json.objects.every((o) => validateObject(o).ok));

  // export：--out 目录
  const outDir = path.join(c.root, 'export-out');
  const expDir = await captureJson((say) => runExport({ cfgCtx: cfgB, args: { json: true, out: outDir }, say }));
  assert.equal(expDir.rc, 0);
  assert.equal(expDir.json.written, 2);
  assert.ok(fs.existsSync(path.join(outDir, 'objects', 'auto.next', 'dev-a', 'k-lww.json')));

  // export：--out '-'
  const expDash = await captureJson((say) => runExport({ cfgCtx: cfgB, args: { out: '-' }, say }));
  assert.equal(expDash.rc, 0);
  assert.equal(expDash.json.out, '-');
  assert.equal(expDash.json.count, 2);

  // import：非 dry-run 一律 refused rc=1；dry-run rc=0 只列清单；不写任何文件
  const stateBefore = fs.readdirSync(stateB).sort();
  const refused = await captureJson((say) => runImport({ cfgCtx: cfgB, args: { json: true }, say, warn: () => {} }));
  assert.equal(refused.rc, 1);
  assert.equal(refused.json.ok, false);
  assert.equal(refused.json.refused, true);
  assert.equal(refused.json.reason, 'read-only-mirror');
  assert.deepEqual(refused.json.writableKinds, []);
  assert.equal(refused.json.would_apply.length, 2);

  const dry = await captureJson((say) => runImport({ cfgCtx: cfgB, args: { json: true, dryRun: true }, say }));
  assert.equal(dry.rc, 0);
  assert.equal(dry.json.ok, true);
  assert.equal(dry.json.dry_run, true);
  assert.equal(dry.json.would_apply.length, 2);
  assert.deepEqual(fs.readdirSync(stateB).sort(), stateBefore, 'import never writes state');

  // resolve：--list 列出冲突；--pick 选 LWW 输家为胜者并标记 resolved
  const listed = await captureJson((say) => runResolve({ cfgCtx: cfgB, args: { json: true, list: true }, say }));
  assert.equal(listed.rc, 0);
  const conflictItems = listed.json.conflicts.filter((x) => x.kind === 'auto.next' && x.key === 'k-lww');
  assert.equal(conflictItems.length, 1);
  assert.equal(conflictItems[0].resolved, undefined);

  const pickedRes = await captureJson((say) => runResolve({
    cfgCtx: cfgB,
    args: { json: true, kind: 'auto.next', key: 'k-lww', pick: objA.hash },
    say,
  }));
  assert.equal(pickedRes.rc, 0);
  assert.equal(pickedRes.json.picked.hash, objA.hash);
  const viewAfter = await readJsonFile(path.join(stateB, 'views', 'auto.next', 'k-lww.json'));
  assert.equal(viewAfter.winner.hash, objA.hash, 'picked winner applied to view');
  assert.equal(viewAfter.value.next, 'older');
  const conflictAfter = await readJsonFile(path.join(stateB, 'conflicts', 'auto.next', 'k-lww.json'));
  assert.equal(conflictAfter.resolved, true);
  assert.equal(conflictAfter.picked.hash, objA.hash);

  // resolve 阴性：缺参数 rc=2；无冲突 key rc=1
  const usage = await runResolve({ cfgCtx: cfgB, args: {}, say: () => {}, warn: () => {} });
  assert.equal(usage, 2);
  const missing = await captureJson((say) => runResolve({
    cfgCtx: cfgB,
    args: { json: true, kind: 'auto.next', key: 'nope', pick: 'local' },
    say,
    warn: () => {},
  }));
  assert.equal(missing.rc, 1);
  assert.equal(missing.json.ok, false);

  // --dry-run：不写不联网只报告（即便 remote 不可达也不降级）
  const c2Root = tmpRoot('dry');
  const repo2 = path.join(c2Root, 'data');
  fs.mkdirSync(repo2, { recursive: true });
  gitRun(repo2, ['init', '-q']);
  gitRun(repo2, ['checkout', '-q', '-b', 'sync/v1']);
  gitRun(repo2, ['commit', '-q', '--allow-empty', '-m', 'init']);
  gitRun(repo2, ['remote', 'add', 'origin', path.join(c2Root, 'unreachable.git')]);
  const state2 = path.join(c2Root, 'state-dev-a');
  const cfg2 = cfgFor(c2Root, { deviceId: 'dev-a', repoDir: repo2, stateDir: state2, branch: 'sync/v1' });
  const beforeFiles = gitRun(repo2, ['status', '--porcelain']).out;
  const dryObj = nextObj('dev-a', 'dry-key', 'x', atA);
  let line = '';
  const dryRes = await runSync({
    cfgCtx: cfg2,
    args: { json: true, dryRun: true },
    say: (s) => { line = s; },
    warn: () => {},
  });
  // runSync 走真实 adapters（临时 home 无数据）且 dry-run 不联网 → rc 0
  assert.equal(dryRes, 0, 'dry-run never touches network even when remote unreachable');
  assert.equal(JSON.parse(line).dry_run, true);
  const engineDry = await syncEngine({ cfgCtx: cfg2, adapters: async () => [dryObj], dryRun: true });
  assert.equal(engineDry.dry_run, true);
  assert.equal(engineDry.rc, 0);
  assert.equal(engineDry.written, 1, 'dry-run reports would-write count');
  assert.equal(engineDry.pull.skipped, true);
  assert.equal(engineDry.push.skipped, true);
  assert.ok(!fs.existsSync(path.join(repo2, 'objects', 'auto.next', 'dev-a', 'dry-key.json')));
  assert.ok(!fs.existsSync(path.join(repo2, 'sync', 'manifest-dev-a.json')));
  assert.ok(!fs.existsSync(path.join(state2, 'journal-dev-a.jsonl')));
  assert.equal(gitRun(repo2, ['status', '--porcelain']).out, beforeFiles, 'dry-run leaves repo clean');
});

test('阴性用例：对象校验拒绝非法/越权对象；未知 kind 导入 filter 为空', async () => {
  const repo = path.join(tmpRoot('neg'), 'repo');
  const nsA = { deviceId: 'dev-a', scope: 'shared', project: null };
  const good = makeEnvelope({ kind: 'auto.next', namespace: nsA, key: 'ok', value: { at: '2026-01-01T00:00:00.000Z', next: 'x' } });
  const denied = makeEnvelope({ kind: 'auto.next', namespace: nsA, key: 'bad', value: { pid: 1, next: 'x' } });
  const badKind = { ...good, kind: 'nope.kind' };
  const badHash = { ...good, hash: 'sha256:0000' };
  const res = writeObjects(repo, 'dev-a', [good, denied, badKind, badHash]);
  assert.equal(res.written, 1);
  assert.equal(res.invalid, 3);
  assert.equal(readAllObjects(repo).objects.length, 1);
  // 跨设备写拒
  const other = makeEnvelope({ kind: 'auto.next', namespace: { deviceId: 'dev-b', scope: 'shared', project: null }, key: 'x', value: { next: 'x' } });
  assert.equal(writeObjects(repo, 'dev-a', [other]).invalid, 1);
  // 过长 key 拒
  const longKey = 'k'.repeat(201);
  const longObj = makeEnvelope({ kind: 'auto.next', namespace: nsA, key: longKey, value: { next: 'x' } });
  assert.equal(writeObjects(repo, 'dev-a', [longObj]).invalid, 1);
});
