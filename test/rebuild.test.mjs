import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { makeEnvelope } from '../src/protocol/index.mjs';
import { acquireLock } from '../src/core/locks.mjs';
import { runRebuild } from '../src/core/commands/rebuild.mjs';
import { writeObjects } from '../src/core/sync/store.mjs';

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
    assert.ok(fs.existsSync(path.join(repo, 'views', 'auto.next', 'k1.json')));
    fs.rmSync(path.join(repo, 'views'), { recursive: true, force: true });
    fs.rmSync(path.join(state, 'conflicts'), { recursive: true, force: true });

    const res = await captureJson((say) => runRebuild({ cfgCtx, args: { json: true }, say }));
    assert.equal(res.rc, 0);
    assert.equal(res.json.ok, true);
    assert.equal(res.json.dry_run, false);
    assert.equal(res.json.views, 1);
    assert.equal(res.json.written, 1);
    assert.equal(res.json.conflicts, 1);
    assert.equal(res.json.conflict_files, 1);
    const view = JSON.parse(fs.readFileSync(path.join(repo, 'views', 'auto.next', 'k1.json'), 'utf8'));
    assert.equal(view.winner.deviceId, 'dev-b');
    assert.ok(fs.existsSync(path.join(state, 'conflicts', 'auto.next', 'k1.json')));

    // 幂等：再跑一次无新写
    const again = await captureJson((say) => runRebuild({ cfgCtx, args: { json: true }, say }));
    assert.equal(again.rc, 0);
    assert.equal(again.json.views, 1);
    assert.equal(again.json.written, 0);
    assert.ok(again.json.conflict_files <= 1);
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
    assert.ok(fs.existsSync(path.join(repo, 'views', 'auto.session', 's1.json')));
    assert.equal(fs.existsSync(path.join(repo, 'views', 'auto.next', 'k1.json')), false);

    const dry = await captureJson((say) => runRebuild({ cfgCtx, args: { json: true, dryRun: true }, say }));
    assert.equal(dry.rc, 0);
    assert.equal(dry.json.dry_run, true);
    assert.equal(dry.json.views, 2);
    assert.equal(dry.json.written, 0);
    assert.equal(fs.existsSync(path.join(repo, 'views', 'auto.next', 'k1.json')), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('rebuild 被并发锁占用时跳过（rc=0）', async () => {
  const root = tmpRoot('lock');
  try {
    const repo = path.join(root, 'repo');
    const state = path.join(root, 'state');
    fs.mkdirSync(repo, { recursive: true });
    const release = acquireLock(state, 'rebuild', 'test-holder');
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
