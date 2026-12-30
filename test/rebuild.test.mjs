import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { makeEnvelope } from '../src/protocol/index.mjs';
import { acquireLock, DATA_REPO_WRITE_LOCK } from '../src/core/locks.mjs';
import { runRebuild } from '../src/core/commands/rebuild.mjs';
import { buildViews, readView, resolveConflict } from '../src/core/sync/views.mjs';
import { readConflict, writeObjects } from '../src/core/sync/store.mjs';

function tmpRoot(prefix) {
  return fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), `pws-rebuild-${prefix}-`));
}

function makeObj(kind, deviceId, key, value, at) {
  return makeEnvelope({
    kind,
    namespace: { deviceId, scope: 'shared', project: null },
    key,
    value,
    rev: { seq: 0, at, baseHash: null, origin: deviceId },
  });
}

function captureJson(fn) {
  let out = '';
  const say = (s) => { out = String(s); };
  return fn(say).then((rc) => ({ rc, json: JSON.parse(out) }));
}

test('rebuild：从 objects/ 重算全部 views 与冲突清单（可丢弃重建）', async () => {
  const root = tmpRoot('all');
  try {
    const repo = path.join(root, 'repo');
    const state = path.join(root, 'state');
    const atA = '2026-01-01T00:00:00.000Z';
    const atB = '2026-01-02T00:00:00.000Z';
    writeObjects(repo, 'dev-a', [makeObj('auto.next', 'dev-a', 'k1', { at: atA, next: 'a' }, atA)]);
    writeObjects(repo, 'dev-b', [makeObj('auto.next', 'dev-b', 'k1', { at: atB, next: 'b' }, atB)]);
    const cfgCtx = { paths: { syncDataDir: repo, dataDir: repo, stateDir: state } };

    // 先正常构建，再删掉 views/conflicts 模拟丢弃
    await captureJson((say) => runRebuild({ cfgCtx, args: { json: true }, say }));
    assert.ok(fs.existsSync(path.join(state, 'views', 'auto.next', 'k1.json')));
    fs.rmSync(path.join(state, 'views'), { recursive: true, force: true });
    fs.rmSync(path.join(state, 'conflicts'), { recursive: true, force: true });

    const res = await captureJson((say) => runRebuild({ cfgCtx, args: { json: true }, say }));
    assert.equal(res.rc, 0);
    assert.equal(res.json.ok, true);
    assert.equal(res.json.dry_run, false);
    assert.equal(res.json.views, 1);
    assert.equal(res.json.written, 1);
    assert.equal(res.json.conflicts, 1);
    assert.equal(res.json.conflict_files, 1);
    const view = JSON.parse(fs.readFileSync(path.join(state, 'views', 'auto.next', 'k1.json'), 'utf8'));
    assert.equal(view.winner.deviceId, 'dev-b');
    assert.ok(fs.existsSync(path.join(state, 'conflicts', 'auto.next', 'k1.json')));

    // 幂等：再跑一次无新写
    const again = await captureJson((say) => runRebuild({ cfgCtx, args: { json: true }, say }));
    assert.equal(again.rc, 0);
    assert.equal(again.json.views, 1);
    assert.equal(again.json.written, 0);
    assert.equal(again.json.conflict_files, 0);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('rebuild --kind 只重建指定 kind；--dry-run 不写 views', async () => {
  const root = tmpRoot('kind');
  try {
    const repo = path.join(root, 'repo');
    const state = path.join(root, 'state');
    const at = '2026-01-01T00:00:00.000Z';
    writeObjects(repo, 'dev-a', [
      makeObj('auto.next', 'dev-a', 'k1', { at, next: 'a' }, at),
      makeObj('auto.session', 'dev-a', 's1', { at, sessionId: 's1' }, at),
    ]);
    const cfgCtx = { paths: { syncDataDir: repo, dataDir: repo, stateDir: state } };

    const filtered = await captureJson((say) => runRebuild({ cfgCtx, args: { json: true, kind: 'auto.session' }, say }));
    assert.equal(filtered.rc, 0);
    assert.equal(filtered.json.kinds[0], 'auto.session');
    assert.equal(filtered.json.views, 1);
    assert.ok(fs.existsSync(path.join(state, 'views', 'auto.session', 's1.json')));
    assert.equal(fs.existsSync(path.join(state, 'views', 'auto.next', 'k1.json')), false);

    const dry = await captureJson((say) => runRebuild({ cfgCtx, args: { json: true, dryRun: true }, say }));
    assert.equal(dry.rc, 0);
    assert.equal(dry.json.dry_run, true);
    assert.equal(dry.json.views, 2);
    assert.equal(dry.json.written, 0);
    assert.equal(fs.existsSync(path.join(state, 'views', 'auto.next', 'k1.json')), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('rebuild --kind 不应让目录与信封 kind 不符的对象写出其他类型的视图', (t) => {
  const repoRoot = tmpRoot('kind-mismatch');
  t.after(() => fs.rmSync(repoRoot, { recursive: true, force: true }));
  const at = '2026-01-01T00:00:00Z';
  const key = 'k.tmp-1';
  const misplaced = makeObj('auto.session', 'dev', key, { sessionId: key }, at);
  const { paths } = writeObjects(repoRoot, 'dev', [makeObj('auto.next', 'dev', key, { next: 'ok' }, at)]);
  fs.writeFileSync(path.join(repoRoot, paths[0]), JSON.stringify(misplaced));
  const stats = buildViews({ repoRoot, kinds: ['auto.next'] });
  assert.equal(stats.skipped.invalid, 1);
  assert.equal(stats.views, 0);
  assert.equal(readView(repoRoot, 'auto.session', key), null);
});

test('rebuild：只对裁决时的版本集复用 picked，未选设备更新也要重开冲突', (t) => {
  const root = tmpRoot('resolution');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const repoRoot = path.join(root, 'repo');
  const stateDir = path.join(root, 'state');
  const ctx = { repoRoot, stateDir };
  const kind = 'auto.next';
  const key = 'k1';
  const a = makeObj(kind, 'dev-a', key, { next: 'a' }, '2026-01-01T00:00:00Z');
  const b = makeObj(kind, 'dev-b', key, { next: 'b' }, '2026-01-02T00:00:00Z');
  writeObjects(repoRoot, 'dev-a', [a]);
  writeObjects(repoRoot, 'dev-b', [b]);
  assert.equal(buildViews(ctx).conflicts.length, 1);
  const resolve = () => resolveConflict({ ...ctx, kind, key, deviceId: 'dev-a', pick: 'local' });
  assert.equal(resolve().ok, true);
  assert.equal(buildViews(ctx).conflicts.length, 0);
  assert.equal(readView(repoRoot, kind, key, { stateDir }).winner.hash, a.hash);

  const b2 = makeObj(kind, 'dev-b', key, { next: 'b2' }, '2026-01-03T00:00:00Z');
  writeObjects(repoRoot, 'dev-b', [b2]);
  assert.equal(buildViews({ ...ctx, write: false }).conflicts.length, 1, '预览也应报告新分歧');
  assert.equal(readConflict(stateDir, kind, key).resolved, true, '预览不改裁决');
  assert.equal(buildViews(ctx).conflicts.length, 1);
  const view = readView(repoRoot, kind, key, { stateDir });
  assert.equal(view.winner.hash, b2.hash);
  assert.equal(view.conflicts[0].reason, 'lww');
  const meta = readConflict(stateDir, kind, key);
  assert.equal(meta.resolved, false);
  assert.equal(meta.picked.hash, a.hash);
  assert.deepEqual(meta.versions, view.versions);
  assert.equal(buildViews(ctx).conflicts.length, 1, '重放时历史 picked 不得再次压制冲突');
  assert.equal(readConflict(stateDir, kind, key).picked.hash, a.hash);

  // 只剩数据仓里的冲突视图时，也能裁决并稳定重建。
  fs.rmSync(path.join(stateDir, 'conflicts'), { recursive: true });
  assert.equal(resolve().ok, true);
  assert.deepEqual(readConflict(stateDir, kind, key).versions, view.versions);
  assert.equal(buildViews(ctx).conflicts.length, 0);
  assert.equal(readView(repoRoot, kind, key, { stateDir }).winner.hash, a.hash);
});

test('rebuild：旧的 CAS 裁决不能挡住未选设备合法的下一版', (t) => {
  const root = tmpRoot('cas-resolution');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const repoRoot = path.join(root, 'repo');
  const stateDir = path.join(root, 'state');
  const ctx = { repoRoot, stateDir };
  const kind = 'taskboard.task';
  const key = 't1';
  const task = (device, version) => makeObj(kind, device, key,
    { id: key, version, title: device, state: 'running' }, '2026-01-01T00:00:00Z');
  writeObjects(repoRoot, 'dev-a', [task('dev-a', 2)]);
  writeObjects(repoRoot, 'dev-b', [task('dev-b', 2)]);
  assert.equal(buildViews(ctx).conflicts.length, 1);
  assert.equal(resolveConflict({ ...ctx, kind, key, deviceId: 'dev-a', pick: 'local' }).ok, true);
  writeObjects(repoRoot, 'dev-b', [task('dev-b', 3)]);
  assert.equal(buildViews(ctx).conflicts.length, 0);
  const view = readView(repoRoot, kind, key, { stateDir });
  assert.equal(view.winner.version, 3);
  assert.equal(view.winner.deviceId, 'dev-b');
});

test('租约裁决不能复活过期声明：尚有两台持有时重新告警，剩一台时自动收敛', (t) => {
  const root = tmpRoot('lease-resolution');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const repoRoot = path.join(root, 'repo');
  const stateDir = path.join(root, 'state');
  const kind = 'taskboard.lease';
  const key = 'task';
  const ctx = { repoRoot, stateDir, now: 1000 };
  for (const [device, expires] of [['a', 2000], ['b', 3000], ['c', 4000]]) {
    const lease = makeObj(kind, device, key, {
      task_id: key, owner: device, expires_at: new Date(expires).toISOString(),
    }, new Date(0).toISOString());
    writeObjects(repoRoot, device, [lease]);
  }
  const pickLocal = () => resolveConflict({ ...ctx, kind, key, deviceId: 'a', pick: 'local' });
  assert.equal(buildViews(ctx).conflicts.length, 1);
  assert.equal(pickLocal().view.value.owner, 'a');
  ctx.now = 2000;
  assert.equal(buildViews(ctx).conflicts.length, 1, '过期时必须重新暴露仍在争抢的 b/c');
  assert.equal(readView(repoRoot, kind, key, { stateDir }).winner, null);
  assert.equal(pickLocal().ok, false, '不能手动选择过期的 a');
  assert.equal(readConflict(stateDir, kind, key).resolved, false);
  ctx.now = 3000;
  assert.equal(pickLocal().ok, false, '过期使冲突消失时，不能用旧冲突记录继续裁决');
  assert.equal(buildViews(ctx).conflicts.length, 0);
  assert.equal(readView(repoRoot, kind, key, { stateDir }).winner.deviceId, 'c');
  ctx.now = 4000;
  buildViews(ctx);
  assert.equal(readView(repoRoot, kind, key, { stateDir }).winner, null);
});

test('租约 --pick remote 只在仍有效的远端声明中选最新版本', (t) => {
  const root = tmpRoot('lease-remote');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const ctx = { repoRoot: path.join(root, 'repo'), stateDir: path.join(root, 'state'), now: 3000 };
  const kind = 'taskboard.lease';
  const key = 'task';
  for (const [deviceId, claimed, expires] of [['a', 0, 4000], ['b', 500, 5000], ['c', 1000, 2000], ['d', 100, 6000]]) {
    const expiresAt = new Date(expires).toISOString();
    const lease = makeObj(kind, deviceId, key, {
      task_id: key, owner: deviceId, expires_at: expiresAt,
      declarations: [{ deviceId, owner: deviceId, expiresAt }],
    }, new Date(claimed).toISOString());
    writeObjects(ctx.repoRoot, deviceId, [lease]);
  }
  const [conflict] = buildViews(ctx).conflicts;
  assert.deepEqual(conflict.conflicts[0].devices, ['a', 'b', 'd']);
  const expired = conflict.versions.find((version) => version.deviceId === 'c');
  assert.equal(resolveConflict({ ...ctx, kind, key, deviceId: 'a', pick: expired.hash }).ok, false);
  assert.equal(readView(ctx.repoRoot, kind, key, { stateDir: ctx.stateDir }).winner, null, '显式指定过期版本不能自动改选其他设备');
  const result = resolveConflict({ ...ctx, kind, key, deviceId: 'a', pick: 'remote' });
  assert.equal(result.ok, true, result.error);
  assert.equal(result.picked.deviceId, 'b');
  assert.equal(buildViews(ctx).conflicts.length, 0);
  assert.equal(readView(ctx.repoRoot, kind, key, { stateDir: ctx.stateDir }).value.owner, 'b');
});

test('rebuild 被并发锁占用时跳过（rc=0）', async () => {
  const root = tmpRoot('lock');
  try {
    const repo = path.join(root, 'repo');
    const state = path.join(root, 'state');
    fs.mkdirSync(repo, { recursive: true });
    const release = acquireLock(state, DATA_REPO_WRITE_LOCK, 'test-holder');
    try {
      let line = '';
      const rc = await runRebuild({
        cfgCtx: { paths: { syncDataDir: repo, dataDir: repo, stateDir: state } },
        args: { json: true },
        say: (s) => { line = s; },
        warn: () => {},
      });
      assert.equal(rc, 0);
      assert.equal(line, '');
    } finally {
      release();
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
