import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { makeEnvelope } from '../src/protocol/index.mjs';
import { mergeGroup } from '../src/core/sync/merge.mjs';
import { listConflicts, objectPath, readAllObjects, readView, writeObjects } from '../src/core/sync/store.mjs';
import { buildViews, resolveConflict } from '../src/core/sync/views.mjs';

function tempRepo(t) {
  const repoRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'pws-store-'));
  t.after(() => fs.rmSync(repoRoot, { recursive: true, force: true }));
  return repoRoot;
}

function next(deviceId, key, at = '2026-01-01T00:00:00Z', text = deviceId) {
  return makeEnvelope({
    kind: 'auto.next', key, namespace: { deviceId, scope: 'shared' },
    rev: { at }, value: { next: text },
  });
}

test('合法设备名、对象键中的 .tmp- 不应让对象和冲突消失；原子写残片仍跳过', (t) => {
  const repoRoot = tempRepo(t);
  const stateDir = path.join(repoRoot, 'state');
  const key = 'session.tmp-42';
  for (const deviceId of ['dev.tmp-a', 'dev-b']) {
    const out = writeObjects(repoRoot, deviceId, [next(deviceId, key), next(deviceId, 'regular')]);
    assert.equal(out.written, 2);
    const file = objectPath(repoRoot, 'auto.next', deviceId, 'regular');
    fs.copyFileSync(file, file + '.tmp-123-456');
  }
  const { objects, skipped } = readAllObjects(repoRoot);
  assert.equal(objects.length, 4);
  assert.equal(skipped.invalid, 0);
  assert.equal(buildViews({ repoRoot, stateDir }).conflicts.length, 2);
  assert.deepEqual(listConflicts(stateDir).map((c) => c.key).sort(), ['regular', key]);
});

test('按编码后文件名字节判断长度：边界能写入，更长的键单独拒绝，不中断批次', (t) => {
  const root = tempRepo(t);
  const key = '会'.repeat(27) + '1234567'; // 250 ASCII bytes + .json
  const batch = [key, key + '8', 'short'].map((k) => next('dev', k));
  const result = writeObjects(root, 'dev', batch);
  assert.equal(result.written, 2);
  assert.equal(result.invalid, 1);
  assert.equal(readAllObjects(root).objects.length, 2);
  assert.equal(buildViews({ repoRoot: root }).views, 2);
  assert.equal(readView(root, 'auto.next', key).key, key);
});

test('读到无法派生文件名的对象时计为 invalid，仍重建其它视图', (t) => {
  const root = tempRepo(t);
  writeObjects(root, 'dev', [next('dev', 'ok')]);
  for (const [i, key] of ['..', '长'.repeat(40), '\ud800'].entries()) {
    fs.writeFileSync(objectPath(root, 'auto.next', 'dev', 'bad-' + i), JSON.stringify(next('dev', key)));
  }
  const stats = buildViews({ repoRoot: root });
  assert.equal(stats.skipped.invalid, 3);
  assert.equal(stats.views, 1);
});

test('冲突统计不依赖 stateDir；同一冲突重建不刷新创建时间或重写文件', (t) => {
  const repoRoot = tempRepo(t);
  const stateDir = path.join(repoRoot, 'state');
  const ctx = { repoRoot, stateDir };
  for (const id of ['a', 'b']) writeObjects(repoRoot, id, [next(id, 'k')]);
  assert.equal(buildViews({ ...ctx, now: 1000 }).conflictFiles, 1);
  const [first] = listConflicts(stateDir);
  assert.equal(first.createdAt, new Date(1000).toISOString());
  assert.equal(buildViews({ ...ctx, now: 2000 }).conflictFiles, 0);
  assert.deepEqual(listConflicts(stateDir), [first]);
  assert.equal(buildViews({ repoRoot }).conflicts.length, 1);
  assert.equal(buildViews({ repoRoot, write: false }).conflicts.length, 1);
  writeObjects(repoRoot, 'b', [next('b', 'k', '2026-01-02T00:00:00Z', 'b2')]);
  assert.equal(buildViews({ ...ctx, now: 3000 }).conflictFiles, 1);
  assert.equal(listConflicts(stateDir)[0].createdAt, new Date(3000).toISOString());
});

test('指定相同值的多个设备时，resolve local 必须保留选中的设备身份', (t) => {
  const repoRoot = tempRepo(t);
  const stateDir = path.join(repoRoot, 'state');
  const ctx = { repoRoot, stateDir };
  for (const [device, text] of [['a', 'same'], ['b', 'same'], ['c', 'different']]) {
    writeObjects(repoRoot, device, [next(device, 'k', '2026-01-01T00:00:00Z', text)]);
  }
  assert.equal(buildViews(ctx).conflicts.length, 1);
  const result = resolveConflict({ ...ctx, kind: 'auto.next', key: 'k', deviceId: 'b', pick: 'local' });
  assert.equal(result.picked.deviceId, 'b');
  assert.equal(result.view.winner.deviceId, 'b');
  buildViews(ctx);
  assert.equal(readView(repoRoot, 'auto.next', 'k', { stateDir }).winner.deviceId, 'b');
});

test('updatedAt 按时刻而非时区字符串排序；手动选择旧版本不改变最新更新时间', () => {
  const old = next('a', 'k', '2026-01-02T01:00:00+08:00');
  const recent = next('b', 'k', '2026-01-01T22:00:00Z');
  for (const entries of [[old, recent], [recent, old]]) {
    const { view } = mergeGroup('auto.next', 'k', entries, { preferred: old.hash });
    assert.equal(view.winner.hash, old.hash);
    assert.equal(view.updatedAt, recent.rev.at);
  }
});
