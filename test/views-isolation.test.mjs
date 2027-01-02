// ARCH-07：派生视图移出数据仓 git 合并面 + 拉取失败中止写推回归（全部临时目录/临时裸仓，不联网）。
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EXIT, makeEnvelope } from '../src/protocol/index.mjs';
import { loadConfig } from '../src/core/config.mjs';
import { readAllObjects, readManifestFile, readView } from '../src/core/sync/store.mjs';
import { syncEngine } from '../src/core/sync/engine.mjs';
import { publishData } from '../src/core/publish.mjs';
import { runRebuild } from '../src/core/commands/rebuild.mjs';

const GIT_ENV = {
  ...process.env,
  GIT_TERMINAL_PROMPT: '0',
  GIT_AUTHOR_NAME: 'test',
  GIT_AUTHOR_EMAIL: 'test@localhost',
  GIT_COMMITTER_NAME: 'test',
  GIT_COMMITTER_EMAIL: 'test@localhost',
};

function tmpRoot(prefix) {
  return fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), `pws-arch07-${prefix}-`));
}

function gitRun(cwd, args, { allowFail = false } = {}) {
  const res = spawnSync('timeout', ['-k', '5', '30', 'git', '-C', cwd, ...args], {
    encoding: 'utf8',
    env: GIT_ENV,
  });
  if (res.status !== 0 && !allowFail) {
    throw new Error(`git ${args.join(' ')} failed (${res.status}): ${res.stderr || res.stdout}`);
  }
  return { rc: res.status, out: (res.stdout || '').trim(), err: (res.stderr || '').trim() };
}

function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(value, null, 1) + '\n');
}

function snapshotDir(dir) {
  const out = {};
  if (!fs.existsSync(dir)) return out;
  const walk = (cur) => {
    for (const ent of fs.readdirSync(cur, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const full = path.join(cur, ent.name);
      if (ent.isDirectory()) walk(full);
      else if (ent.isFile()) out[path.relative(dir, full)] = fs.readFileSync(full, 'utf8');
    }
  };
  walk(dir);
  return out;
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

function initRemote(root, branch = 'sync/v1', seedFn = null) {
  const remote = path.join(root, 'remote.git');
  gitRun(root, ['init', '--bare', '-q', remote]);
  const seed = path.join(root, 'seed');
  fs.mkdirSync(seed, { recursive: true });
  gitRun(seed, ['init', '-q']);
  gitRun(seed, ['checkout', '-q', '-b', branch]);
  if (seedFn) seedFn(seed);
  gitRun(seed, ['add', '-A']);
  gitRun(seed, ['commit', '-q', '--allow-empty', '-m', 'seed']);
  gitRun(seed, ['remote', 'add', 'origin', remote]);
  gitRun(seed, ['push', '-q', '-u', 'origin', branch]);
  const seedHead = gitRun(seed, ['rev-parse', 'HEAD']).out;
  return { remote, seed, seedHead, branch };
}

function cloneFrom(root, remote, name, branch = 'sync/v1') {
  const clone = path.join(root, name);
  gitRun(root, ['clone', '-q', '-b', branch, remote, clone]);
  return clone;
}

function writeConfig(root, { deviceId, repoDir, stateDir, branch = 'sync/v1', name = deviceId }) {
  const home = path.join(root, `home-${name}`);
  const cfgDir = path.join(home, '.config', 'pi-workspace-sync');
  fs.mkdirSync(cfgDir, { recursive: true });
  fs.writeFileSync(path.join(cfgDir, 'config.toml'), [
    'host = "test-host"',
    '[device]',
    `id = "${deviceId}"`,
    '[data]',
    `repo_dir = "${repoDir}"`,
    'remote = "origin"',
    `branch = "${branch}"`,
    '[state]',
    `dir = "${stateDir}"`,
    '[pi]',
    `agent_dir = "${path.join(home, '.pi', 'agent')}"`,
    '[legacy]',
    `repo_dir = "${path.join(home, 'pi-relay')}"`,
    '',
  ].join('\n'));
  return loadConfig({
    home,
    hostname: 'test-host',
    env: { HOME: home },
    argv: {},
    cwd: root,
  });
}

function cloneDevice(root, remote, name, deviceId, branch = 'sync/v1') {
  const repoDir = cloneFrom(root, remote, `repo-${name}`, branch);
  const stateDir = path.join(root, `state-${name}`);
  const cfgCtx = writeConfig(root, { deviceId, repoDir, stateDir, branch, name });
  return { repoDir, stateDir, cfgCtx };
}

test('A/B 独立 clone 同 key 不同值：views 不进 git 合并面，冲突可观测且 rebuild 到本机 state', async (t) => {
  const root = tmpRoot('two-clones');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const { remote, branch } = initRemote(root);
  const a = cloneDevice(root, remote, 'a', 'dev-a', branch);
  const b = cloneDevice(root, remote, 'b', 'dev-b', branch);
  const atA = '2026-01-01T00:00:00.000Z';
  const atB = '2026-01-02T00:00:00.000Z';

  const resA = await syncEngine({ cfgCtx: a.cfgCtx, adapters: async () => [nextObj('dev-a', 'same', 'from-a', atA)] });
  assert.equal(resA.rc, 0, JSON.stringify(resA.push || resA.pull || resA.commit));
  const resB = await syncEngine({ cfgCtx: b.cfgCtx, adapters: async () => [nextObj('dev-b', 'same', 'from-b', atB)] });
  assert.equal(resB.rc, 0, JSON.stringify(resB.push || resB.pull || resB.commit));

  // 视图只落各自 stateDir/views，不在数据仓 views/ 也不被提交
  for (const dev of [a, b]) {
    assert.equal(fs.existsSync(path.join(dev.repoDir, 'views')), false, '数据仓不应再生成 views/');
    assert.ok(fs.existsSync(path.join(dev.stateDir, 'views', 'auto.next', 'same.json')));
  }
  const remoteTree = gitRun(remote, ['ls-tree', '-r', '--name-only', branch]).out.split('\n').filter(Boolean);
  assert.equal(remoteTree.some((f) => f.startsWith('views/')), false, '远端不应跟踪派生 views');
  assert.ok(remoteTree.includes('objects/auto.next/dev-a/same.json'));
  assert.ok(remoteTree.includes('objects/auto.next/dev-b/same.json'));

  // A 再同步拉取 B 的对象并本机重建视图：既有 LWW 冲突可观测、双方原始对象都在
  const resA2 = await syncEngine({ cfgCtx: a.cfgCtx, adapters: async () => [] });
  assert.equal(resA2.rc, 0, JSON.stringify(resA2.push || resA2.pull || resA2.commit));
  const viewA = readView(a.repoDir, 'auto.next', 'same', { stateDir: a.stateDir });
  assert.equal(viewA.winner.deviceId, 'dev-b');
  assert.equal(viewA.value.next, 'from-b');
  assert.equal(viewA.versions.length, 2);
  assert.ok(viewA.conflicts.length >= 1);
  assert.ok(fs.existsSync(path.join(a.stateDir, 'conflicts', 'auto.next', 'same.json')));
  const objects = readAllObjects(a.repoDir).objects.filter((o) => o.kind === 'auto.next' && o.key === 'same');
  assert.deepEqual(objects.map((o) => o.namespace.deviceId).sort(), ['dev-a', 'dev-b']);

  // 丢弃本机派生视图后可重建出相同的可读视图
  fs.rmSync(path.join(a.stateDir, 'views'), { recursive: true, force: true });
  let line = '';
  const rc = await runRebuild({ cfgCtx: a.cfgCtx, args: { json: true }, say: (s) => { line = s; }, warn: () => {} });
  assert.equal(rc, 0);
  assert.equal(JSON.parse(line).ok, true);
  const rebuilt = readView(a.repoDir, 'auto.next', 'same', { stateDir: a.stateDir });
  assert.equal(rebuilt.winner.deviceId, 'dev-b');
  assert.equal(rebuilt.versions.length, 2);
  assert.ok(rebuilt.conflicts.length >= 1);
});

test('真正 pull 冲突：中止在任何写对象/重建/提交/推送之前，HEAD/对象/水位保持原样', async (t) => {
  const root = tmpRoot('pull-conflict');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const { remote, branch } = initRemote(root);
  const a = cloneDevice(root, remote, 'a', 'dev-shared', branch);
  const b = cloneDevice(root, remote, 'b', 'dev-shared', branch);
  const atA = '2026-01-01T00:00:00.000Z';
  const atB = '2026-01-02T00:00:00.000Z';

  // A 本地提交同一权威对象（不推）制造分叉
  const localA = await syncEngine({
    cfgCtx: a.cfgCtx,
    noNet: true,
    adapters: async () => [nextObj('dev-shared', 'same', 'A-local', atA)],
  });
  assert.equal(localA.rc, 0);
  // B 从 base 提交并成功推送（同一对象路径）
  const pushB = await syncEngine({
    cfgCtx: b.cfgCtx,
    adapters: async () => [nextObj('dev-shared', 'same', 'B-remote', atB)],
  });
  assert.equal(pushB.rc, 0, JSON.stringify(pushB.push || pushB.pull || pushB.commit));

  const headBefore = gitRun(a.repoDir, ['rev-parse', 'HEAD']).out;
  const remoteHeadBefore = gitRun(remote, ['rev-parse', `refs/heads/${branch}`]).out;
  const objectsBefore = snapshotDir(path.join(a.repoDir, 'objects'));
  const syncBefore = snapshotDir(path.join(a.repoDir, 'sync'));
  const stateBefore = snapshotDir(a.stateDir);
  const manifestBefore = readManifestFile(a.repoDir, 'dev-shared');

  let adapterCalls = 0;
  const adapters = async () => {
    adapterCalls += 1;
    return [nextObj('dev-shared', 'would-write', 'must-not-write', '2026-01-03T00:00:00.000Z')];
  };
  const failed = await syncEngine({ cfgCtx: a.cfgCtx, adapters });
  assert.equal(failed.rc, EXIT.DEGRADED);
  assert.equal(failed.degraded, true);
  assert.equal(failed.ok, false);
  assert.equal(failed.aborted, true);
  assert.equal(failed.retryable, true);
  assert.notEqual(failed.pull.rc, 0);
  assert.equal(adapterCalls, 0, '拉取失败后不得继续采集/写对象');
  assert.equal(failed.written, 0);
  assert.equal(failed.views_written, 0);
  assert.equal(failed.conflicts.length, 0);
  assert.equal(failed.push.skipped, true);
  assert.equal(gitRun(a.repoDir, ['rev-parse', 'HEAD']).out, headBefore);
  assert.equal(gitRun(remote, ['rev-parse', `refs/heads/${branch}`]).out, remoteHeadBefore);
  assert.deepEqual(snapshotDir(path.join(a.repoDir, 'objects')), objectsBefore);
  assert.deepEqual(snapshotDir(path.join(a.repoDir, 'sync')), syncBefore);
  assert.deepEqual(snapshotDir(a.stateDir), stateBefore);
  assert.deepEqual(readManifestFile(a.repoDir, 'dev-shared'), manifestBefore);
  assert.equal(gitRun(a.repoDir, ['status', '--porcelain']).out, '', '中止后工作树保持干净');

  // --pull-only 遇到同一冲突同样不写对象/不推进任何状态
  const poFailed = await syncEngine({ cfgCtx: a.cfgCtx, pullOnly: true, adapters });
  assert.equal(poFailed.rc, EXIT.DEGRADED);
  assert.equal(poFailed.degraded, true);
  assert.equal(adapterCalls, 0);
  assert.equal(poFailed.written, 0);
  assert.equal(poFailed.push.skipped, true);
  assert.equal(gitRun(a.repoDir, ['rev-parse', 'HEAD']).out, headBefore);
  assert.equal(gitRun(remote, ['rev-parse', `refs/heads/${branch}`]).out, remoteHeadBefore);
  assert.deepEqual(snapshotDir(path.join(a.repoDir, 'objects')), objectsBefore);
  assert.deepEqual(snapshotDir(path.join(a.repoDir, 'sync')), syncBefore);
});

test('--pull-only 成功时只拉取数据仓，不写对象/manifest/本机视图', async (t) => {
  const root = tmpRoot('pull-only');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const { remote, branch } = initRemote(root);
  const p = cloneDevice(root, remote, 'p', 'dev-p', branch);
  const w = cloneDevice(root, remote, 'w', 'dev-w', branch);

  const pushed = await syncEngine({
    cfgCtx: w.cfgCtx,
    adapters: async () => [nextObj('dev-w', 'remote-key', 'from-w', '2026-01-01T00:00:00.000Z')],
  });
  assert.equal(pushed.rc, 0, JSON.stringify(pushed.push || pushed.pull || pushed.commit));
  const remoteHead = gitRun(remote, ['rev-parse', `refs/heads/${branch}`]).out;
  const headBefore = gitRun(p.repoDir, ['rev-parse', 'HEAD']).out;
  assert.notEqual(headBefore, remoteHead);

  let adapterCalls = 0;
  const res = await syncEngine({
    cfgCtx: p.cfgCtx,
    pullOnly: true,
    adapters: async () => { adapterCalls += 1; return [nextObj('dev-p', 'k', 'x', '2026-01-02T00:00:00.000Z')]; },
  });
  assert.equal(res.rc, 0);
  assert.equal(res.pull.rc, 0);
  assert.equal(adapterCalls, 0);
  assert.equal(res.written, 0);
  assert.equal(res.views_written, 0);
  assert.equal(gitRun(p.repoDir, ['rev-parse', 'HEAD']).out, remoteHead, 'pull-only 应拉取远端提交');
  assert.equal(fs.existsSync(path.join(p.repoDir, 'sync', 'manifest-dev-p.json')), false);
  assert.equal(fs.existsSync(path.join(p.repoDir, 'objects', 'auto.next', 'dev-p')), false);
  assert.equal(fs.existsSync(path.join(p.stateDir, 'views')), false);
  assert.equal(fs.existsSync(path.join(p.repoDir, 'views')), false);
  assert.ok(fs.existsSync(path.join(p.repoDir, 'objects', 'auto.next', 'dev-w', 'remote-key.json')), '拉取到共享对象');
});

test('--no-net 本地增量成功不触远端；真正拉取不可达时保留本地原状态并中止', async (t) => {
  const root = tmpRoot('nonet-unreachable');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const repo = path.join(root, 'data');
  fs.mkdirSync(repo, { recursive: true });
  gitRun(repo, ['init', '-q']);
  gitRun(repo, ['checkout', '-q', '-b', 'sync/v1']);
  gitRun(repo, ['commit', '-q', '--allow-empty', '-m', 'init']);
  const remote = path.join(root, 'remote.git');
  gitRun(root, ['init', '--bare', '-q', remote]);
  gitRun(repo, ['remote', 'add', 'origin', remote]);
  // 先在远端创建同名分支，确保 --no-net 不推送可被观测
  gitRun(repo, ['push', '-q', '-u', 'origin', 'sync/v1']);
  const remoteHeadBefore = gitRun(remote, ['rev-parse', 'refs/heads/sync/v1']).out;
  const stateDir = path.join(root, 'state-a');
  const cfgCtx = writeConfig(root, { deviceId: 'dev-a', repoDir: repo, stateDir, name: 'a' });

  // --no-net：本地增量写对象/manifest/commit，但完全不推远端
  const local = await syncEngine({
    cfgCtx,
    noNet: true,
    adapters: async () => [nextObj('dev-a', 'local-1', 'v1', '2026-01-01T00:00:00.000Z')],
  });
  assert.equal(local.rc, 0);
  assert.equal(local.pull.skipped, true);
  assert.equal(local.push.skipped, true);
  assert.equal(local.written, 1);
  assert.equal(local.commit.committed, true);
  assert.equal(gitRun(remote, ['rev-parse', 'refs/heads/sync/v1']).out, remoteHeadBefore, '--no-net 不应尝试远端');
  assert.ok(fs.existsSync(path.join(stateDir, 'views', 'auto.next', 'local-1.json')));
  assert.equal(fs.existsSync(path.join(repo, 'views')), false);
  const view = readView(repo, 'auto.next', 'local-1', { stateDir });
  assert.equal(view.value.next, 'v1');
  assert.equal(readManifestFile(repo, 'dev-a').seq, 1);

  // 重建命令读取路径正常
  let line = '';
  const rc = await runRebuild({ cfgCtx, args: { json: true }, say: (s) => { line = s; }, warn: () => {} });
  assert.equal(rc, 0);
  assert.equal(JSON.parse(line).views, 1);
  assert.equal(readView(repo, 'auto.next', 'local-1', { stateDir }).value.next, 'v1');

  // 把远端改为不可达：真正尝试拉取失败必须在写对象/重建/提交/推送前中止
  gitRun(repo, ['remote', 'set-url', 'origin', path.join(root, 'missing-remote.git')]);
  const headBefore = gitRun(repo, ['rev-parse', 'HEAD']).out;
  const objectsBefore = snapshotDir(path.join(repo, 'objects'));
  const syncBefore = snapshotDir(path.join(repo, 'sync'));
  const stateBefore = snapshotDir(stateDir);
  let adapterCalls = 0;
  const failed = await syncEngine({
    cfgCtx,
    adapters: async () => {
      adapterCalls += 1;
      return [nextObj('dev-a', 'local-2', 'v2', '2026-01-02T00:00:00.000Z')];
    },
  });
  assert.equal(failed.rc, EXIT.DEGRADED);
  assert.equal(failed.degraded, true);
  assert.equal(failed.ok, false);
  assert.equal(failed.aborted, true);
  assert.equal(failed.retryable, true);
  assert.equal(adapterCalls, 0);
  assert.equal(failed.written, 0);
  assert.equal(failed.push.skipped, true);
  assert.equal(gitRun(repo, ['rev-parse', 'HEAD']).out, headBefore);
  assert.deepEqual(snapshotDir(path.join(repo, 'objects')), objectsBefore);
  assert.deepEqual(snapshotDir(path.join(repo, 'sync')), syncBefore);
  assert.deepEqual(snapshotDir(stateDir), stateBefore);
  assert.equal(fs.existsSync(path.join(repo, 'objects', 'auto.next', 'dev-a', 'local-2.json')), false);
  assert.equal(readManifestFile(repo, 'dev-a').seq, 1);
});

test('旧仓已有跟踪 views/：兼容忽略、不提交不删除旧历史，新视图重建到 stateDir', async (t) => {
  const root = tmpRoot('migrate-old-views');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const atOld = '2026-01-01T00:00:00.000Z';
  const oldObj = nextObj('dev-a', 'old', 'old-value', atOld);
  const { remote, branch, seedHead } = initRemote(root, 'sync/v1', (seed) => {
    writeJson(path.join(seed, 'objects', 'auto.next', 'dev-a', 'old.json'), oldObj);
    writeJson(path.join(seed, 'sync', 'manifest-dev-a.json'), { seq: 1, updatedAt: atOld });
    writeJson(path.join(seed, 'views', 'auto.next', 'old.json'), { legacy: true, note: 'old-cache' });
  });
  const d = cloneDevice(root, remote, 'a', 'dev-a', branch);
  const oldViewBefore = fs.readFileSync(path.join(d.repoDir, 'views', 'auto.next', 'old.json'), 'utf8');

  // 旧数据仓没有本机基线，不能直接猜测来源。以已知种子为独立对照，人工确认后再跑原增量。
  const blocked = await syncEngine({ cfgCtx: d.cfgCtx, adapters: async () => [] });
  assert.equal(blocked.abort_reason, 'device-baseline');
  assert.equal(blocked.baseline.review, undefined);
  const aligned = await syncEngine({ cfgCtx: d.cfgCtx, adapters: async () => ({
    objects: [oldObj], completeKinds: ['auto.next'],
  }) });
  assert.equal(aligned.rc, 0);
  assert.equal(aligned.push.skipped, true);
  assert.equal(gitRun(d.repoDir, ['rev-parse', 'HEAD']).out, seedHead);
  writeJson(path.join(d.stateDir, 'device-base-dev-a.json'), aligned.baseline.review);

  const res = await syncEngine({
    cfgCtx: d.cfgCtx,
    adapters: async () => [nextObj('dev-a', 'new-key', 'new-value', '2026-01-02T00:00:00.000Z')],
  });
  assert.equal(res.rc, 0, JSON.stringify(res.push || res.pull || res.commit));
  assert.equal(res.commit.committed, true);

  // 新视图重建在 stateDir；数据仓旧 views 原样保留且仍被跟踪
  const stateViewOld = readView(d.repoDir, 'auto.next', 'old', { stateDir: d.stateDir });
  assert.equal(stateViewOld.value.next, 'old-value');
  const stateViewNew = readView(d.repoDir, 'auto.next', 'new-key', { stateDir: d.stateDir });
  assert.equal(stateViewNew.value.next, 'new-value');
  assert.equal(fs.readFileSync(path.join(d.repoDir, 'views', 'auto.next', 'old.json'), 'utf8'), oldViewBefore);
  assert.ok(gitRun(d.repoDir, ['ls-files', 'views']).out.includes('views/auto.next/old.json'));

  // 新提交不触碰 views/，只含本设备对象与 sync；远端旧历史仍在
  const changed = gitRun(d.repoDir, ['diff-tree', '--no-commit-id', '--name-only', '-r', 'HEAD'])
    .out.split('\n').filter(Boolean);
  assert.ok(changed.length > 0);
  assert.equal(changed.some((f) => f.startsWith('views/')), false, `新提交不得触碰 views: ${changed.join(',')}`);
  assert.ok(changed.every((f) => /^(objects|sync)\//.test(f)), `仅提交权威输入/水位: ${changed.join(',')}`);
  const remoteHistory = gitRun(remote, ['rev-list', branch]).out.split('\n').filter(Boolean);
  assert.ok(remoteHistory.includes(seedHead), '旧仓历史 commit 不得被删除/重写');
  const remoteTree = gitRun(remote, ['ls-tree', '-r', '--name-only', branch]).out.split('\n').filter(Boolean);
  assert.ok(remoteTree.includes('views/auto.next/old.json'), '旧 views 历史文件不被删除');
  assert.ok(remoteTree.includes('objects/auto.next/dev-a/new-key.json'));
});

// 同时保留暂存版和工作树版，不能只看 status 中是否还列出了文件名。
function dirtyDeviceRepo(t, initial) {
  const root = tmpRoot('device-scope');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const repo = path.join(root, 'data');
  gitRun(root, ['init', '-q', '-b', 'sync/v1', repo]);
  const git = (...args) => gitRun(repo, args).out;
  const put = (name, value) => writeJson(path.join(repo, name), value);
  const cfgCtx = writeConfig(root, { deviceId: 'dev-a', repoDir: repo, stateDir: path.join(root, 'state') });
  const foreign = 'objects/auto.next/dev-ab';
  const staged = ['views/legacy.json', `${foreign}/staged.json`, 'sync/epoch-dev-ab.json'];
  const unstaged = [`${foreign}/modified.json`, 'sync/manifest-dev-ab.json'];
  if (!initial) {
    for (const name of [...staged, ...unstaged]) put(name, 'base');
    git('add', '--', ...staged, ...unstaged);
    git('commit', '-qm', 'base');
  }
  for (const name of staged) put(name, 'index');
  git('add', '--', ...staged);
  for (const name of [...staged, ...unstaged, 'sync/unrelated.json']) put(name, 'worktree');
  fs.writeFileSync(path.join(repo, foreign, 'zero.json'), '');
  const snapshot = () => ({
    index: git('diff', '--cached', '--no-renames', '--binary'),
    unstaged: git('diff', '--no-renames', '--binary'),
    other: snapshotDir(path.join(repo, foreign)),
    views: snapshotDir(path.join(repo, 'views')),
  });
  const before = snapshot();
  const obj = nextObj('dev-a', 'mine', 'local', '2026-01-01T00:00:00.000Z');
  const own = ['objects/auto.next/dev-a/mine.json', 'sync/epoch-dev-a.json', 'sync/manifest-dev-a.json'];
  const preparePublish = () => {
    put(own[0], obj);
    put(own[1], { epoch: 1 });
    put(own[2], { seq: 1 });
  };
  const check = () => {
    const changes = git('diff-tree', '--root', '--no-commit-id', '-r', '--name-only', 'HEAD');
    assert.deepEqual(changes.split('\n'), own);
    assert.deepEqual(snapshot(), before);
  };
  return { cfgCtx, git, repo, root, obj, own, put, check, preparePublish };
}

for (const initial of [true, false]) {
  const phase = initial ? '首次提交' : '已有 HEAD';
  test(`publish ${phase}：只提交本设备对象及两个水位，保留他机、views 与原暂存`, (t) => {
    const d = dirtyDeviceRepo(t, initial);
    d.preparePublish();
    const result = publishData(d.cfgCtx, 'local');
    assert.equal(result.rc, 2, '无 remote 也应先完成本地提交');
    d.check();
    const head = d.git('rev-parse', 'HEAD');
    assert.equal(publishData(d.cfgCtx, 'noop').rc, 2);
    assert.equal(d.git('rev-parse', 'HEAD'), head);
    d.check();
  });

  test(`sync ${phase}：只清理本机空对象，只提交本机路径，保留原暂存`, async (t) => {
    const d = dirtyDeviceRepo(t, initial);
    const zero = 'objects/auto.next/dev-a/zero.json';
    d.put(zero, null);
    fs.truncateSync(path.join(d.repo, zero));
    const result = await syncEngine({ cfgCtx: d.cfgCtx, adapters: () => [d.obj], noNet: true });
    assert.equal(result.rc, 0);
    assert.deepEqual(result.pruned, [zero]);
    d.check();
  });
}

test('设备隔离：提交被拒绝后不残留本次暂存，也不动其他暂存或本机工作树', (t) => {
  const d = dirtyDeviceRepo(t, false);
  d.preparePublish();
  const before = d.git('ls-files', '--stage');
  const head = d.git('rev-parse', 'HEAD');
  const objects = snapshotDir(path.join(d.repo, 'objects'));
  const result = publishData(d.cfgCtx, ''); // Git 拒绝空提交消息
  assert.equal(result.rc, 1);
  assert.match(result.error, /commit/);
  assert.equal(d.git('rev-parse', 'HEAD'), head);
  assert.equal(d.git('ls-files', '--stage'), before);
  assert.deepEqual(snapshotDir(path.join(d.repo, 'objects')), objects);
});

test('设备隔离：有暂存且远端领先时中止，不自动 stash 或覆盖暂存', async (t) => {
  const d = dirtyDeviceRepo(t, false);
  const remote = path.join(d.root, 'ahead.git');
  gitRun(d.root, ['init', '-q', '--bare', remote]);
  d.git('remote', 'add', 'origin', remote);
  d.git('push', '-qu', 'origin', 'sync/v1');
  const peer = cloneFrom(d.root, remote, 'peer');
  writeJson(path.join(peer, 'views', 'legacy.json'), 'index');
  gitRun(peer, ['commit', '-qm', 'peer', '--', 'views/legacy.json']);
  gitRun(peer, ['push', '-q', 'origin', 'sync/v1']);
  const before = d.git('ls-files', '--stage');
  const head = d.git('rev-parse', 'HEAD');
  const res = await syncEngine({ cfgCtx: d.cfgCtx, adapters: () => assert.fail('不应继续采集') });
  assert.equal(res.rc, EXIT.DEGRADED);
  assert.match(res.pull.detail, /暂存/);
  assert.equal(d.git('rev-parse', 'HEAD'), head);
  assert.equal(d.git('ls-files', '--stage'), before);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(d.repo, 'views/legacy.json'), 'utf8')), 'worktree');
});

for (const mode of ['sync', 'publish']) {
  test(`${mode} 通过临时裸仓发布时不得用 autostash 改写预暂存`, async (t) => {
    const d = dirtyDeviceRepo(t, false);
    const remote = path.join(d.root, 'remote.git');
    gitRun(d.root, ['init', '-q', '--bare', remote]);
    d.git('remote', 'add', 'origin', remote);
    d.git('push', '-qu', 'origin', 'sync/v1');
    if (mode === 'publish') d.preparePublish();
    const res = mode === 'publish' ? publishData(d.cfgCtx, 'push')
      : await syncEngine({ cfgCtx: d.cfgCtx, adapters: () => [d.obj] });
    assert.equal(res.rc, 0, JSON.stringify(res));
    assert.equal(gitRun(remote, ['rev-parse', 'sync/v1']).out, d.git('rev-parse', 'HEAD'));
    d.check();
  });

  test(`${mode} 遇本机同路径预暂存，在写入、清理及提交前拒绝`, async (t) => {
    const d = dirtyDeviceRepo(t, true);
    d.preparePublish();
    d.git('add', '--', d.own[0]);
    fs.truncateSync(path.join(d.repo, d.own[0]));
    const index = d.git('ls-files', '--stage');
    const objects = snapshotDir(path.join(d.repo, 'objects'));
    const res = mode === 'publish' ? publishData(d.cfgCtx, 'reject')
      : await syncEngine({ cfgCtx: d.cfgCtx, adapters: () => [d.obj], noNet: true });
    assert.match(res.error || res.commit?.error || '', /暂存/);
    assert.notEqual(res.rc, 0);
    assert.notEqual(gitRun(d.repo, ['rev-parse', '--verify', 'HEAD'], { allowFail: true }).rc, 0);
    assert.equal(d.git('ls-files', '--stage'), index);
    assert.deepEqual(snapshotDir(path.join(d.repo, 'objects')), objects);
  });
}
