import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { makeEnvelope } from '../src/protocol/index.mjs';
import { acquireLock } from '../src/core/locks.mjs';
import { writeObjects, readConflict } from '../src/core/sync/store.mjs';
import { buildViews, readView } from '../src/core/sync/views.mjs';
import { runRebuild } from '../src/core/commands/rebuild.mjs';
import { runResolve } from '../src/core/commands/resolve.mjs';
import { syncEngine } from '../src/core/sync/engine.mjs';
import { publishData, pullData } from '../src/core/publish.mjs';
import { runImport } from '../src/core/commands/import.mjs';

const SHARED_WRITE_LOCK = 'sync';
const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(TEST_DIR, '..');

function tmpRoot(prefix) {
  return fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), `pws-wlock-${prefix}-`));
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

function seedConflict(root) {
  const repo = path.join(root, 'repo');
  const state = path.join(root, 'state');
  const atA = '2026-01-01T00:00:00.000Z';
  const atB = '2026-01-02T00:00:00.000Z';
  const objA = makeObj('auto.next', 'dev-a', 'k1', { at: atA, next: 'a' }, atA);
  const objB = makeObj('auto.next', 'dev-b', 'k1', { at: atB, next: 'b' }, atB);
  writeObjects(repo, 'dev-a', [objA]);
  writeObjects(repo, 'dev-b', [objB]);
  buildViews({ repoRoot: repo, stateDir: state, now: 1000 });
  return { repo, state, objA, objB };
}

function waitForFile(file, timeoutMs = 5000) {
  const started = Date.now();
  while (!fs.existsSync(file)) {
    if (Date.now() - started > timeoutMs) throw new Error(`timeout waiting for ${file}`);
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
  }
}

function spawnBarrierRebuild(root, repo, state, barrier) {
  const script = path.join(root, 'barrier-rebuild.mjs');
  fs.writeFileSync(script, `
import fs from 'node:fs';
const [repoRoot, stateDir, repoPath, readyFile, releaseFile] = process.argv.slice(2);
const origRead = fs.readFileSync;
let paused = false;
fs.readFileSync = function (file) {
  const data = origRead.apply(fs, arguments);
  if (!paused && String(file).includes('${path.join('conflicts', 'auto.next', 'k1.json')}')) {
    paused = true;
    fs.writeFileSync(readyFile, 'ready');
    while (!fs.existsSync(releaseFile)) {
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
    }
  }
  return data;
};
const { runRebuild } = await import(${JSON.stringify(new URL('../src/core/commands/rebuild.mjs', import.meta.url).href)});
const rc = await runRebuild({
  cfgCtx: { paths: { syncDataDir: repoRoot, dataDir: repoRoot, stateDir } },
  args: { json: true },
  say: () => {},
  warn: (s) => { console.error(String(s)); },
});
process.exit(rc);
`);
  const ready = path.join(root, 'barrier-ready');
  const release = path.join(root, 'barrier-release');
  const child = spawn(process.execPath, [script, repo, state, repo, ready, release], {
    cwd: ROOT_DIR,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stderr = '';
  child.stderr.on('data', (chunk) => { stderr += String(chunk); });
  const done = new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch { /* ignore */ }
      reject(new Error(`barrier child timeout; stderr=${stderr}`));
    }, 10000);
    child.on('exit', (code, signal) => {
      clearTimeout(timer);
      resolve({ code, signal, stderr });
    });
    child.on('error', (err) => { clearTimeout(timer); reject(err); });
  });
  return { child, ready, release, done };
}

function capture(fn) {
  let out = '';
  const errs = [];
  const say = (s) => { out = String(s); };
  const warn = (s) => { errs.push(String(s)); };
  return Promise.resolve(fn(say, warn)).then((rc) => ({
    rc,
    json: out ? JSON.parse(out) : null,
    warn: errs.join('\n'),
  }));
}

test('屏障：旧快照 rebuild 与人工 resolve 交错时，最新人工选择不能被覆盖', async (t) => {
  const root = tmpRoot('barrier');
  t.after(() => {
    try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* ignore */ }
  });
  const { repo, state, objA } = seedConflict(root);
  const cfgCtx = { paths: { syncDataDir: repo, dataDir: repo, stateDir: state } };

  const barrier = spawnBarrierRebuild(root, repo, state);
  waitForFile(barrier.ready);

  // rebuild 正在持有数据仓写锁并已读取旧冲突快照（尚未写 views/conflicts）。
  const first = await capture((say, warn) => runResolve({
    cfgCtx,
    args: { json: true, kind: 'auto.next', key: 'k1', pick: objA.hash },
    say,
    warn,
  }));
  const firstApplied = Boolean(first.json && first.json.ok && first.json.picked?.hash === objA.hash);

  fs.writeFileSync(barrier.release, 'go');
  const childResult = await barrier.done;
  assert.equal(childResult.code, 0, `barrier rebuild failed: ${childResult.stderr}`);

  // 若 rebuild 期间 resolve 被正确串行化（跳过），此时锁已释放，重试裁决。
  if (!firstApplied) {
    const retry = await capture((say, warn) => runResolve({
      cfgCtx,
      args: { json: true, kind: 'auto.next', key: 'k1', pick: objA.hash },
      say,
      warn,
    }));
    assert.equal(retry.json?.ok, true, `retry resolve failed: ${retry.warn}`);
  }

  const view = readView(repo, 'auto.next', 'k1', { stateDir: state });
  const meta = readConflict(state, 'auto.next', 'k1');
  assert.equal(view.winner.hash, objA.hash, '人工 resolve 的最新选择被 rebuild 旧快照覆盖');
  assert.equal(meta.resolved, true, '人工 resolve 的 resolved 标记被旧快照覆盖');
  assert.equal(meta.picked.hash, objA.hash, '人工 resolve 的 picked 被旧快照覆盖');

  // 之后再跑一次普通 rebuild，裁决仍保留。
  await capture((say) => runRebuild({ cfgCtx, args: { json: true }, say }));
  assert.equal(readView(repo, 'auto.next', 'k1', { stateDir: state }).winner.hash, objA.hash);
  assert.equal(readConflict(state, 'auto.next', 'k1').resolved, true);
});

test('同一数据仓写锁互斥：sync/rebuild/resolve 共用锁名，持锁时均跳过且不改写', async (t) => {
  const root = tmpRoot('mutex');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const { repo, state, objA, objB } = seedConflict(root);
  const cfgCtx = {
    deviceId: 'dev-a',
    config: { sync: {} },
    paths: { syncDataDir: repo, dataDir: repo, stateDir: state },
  };
  const viewBefore = fs.readFileSync(path.join(state, 'views', 'auto.next', 'k1.json'), 'utf8');
  const metaBefore = fs.readFileSync(path.join(state, 'conflicts', 'auto.next', 'k1.json'), 'utf8');

  // pull/publish 也写同一数据仓；建出 .git 占位以越过 isGitRepo 早退，验证其取同一把锁。
  fs.mkdirSync(path.join(repo, '.git'), { recursive: true });
  const release = acquireLock(state, SHARED_WRITE_LOCK, 'test-holder');
  try {
    for (const [label, fn] of [
      ['pullData', () => pullData(cfgCtx)],
      ['publishData', () => publishData(cfgCtx, 'test')],
    ]) {
      let busy = null;
      try { fn(); } catch (err) { busy = err; }
      assert.equal(busy?.name, 'LockBusyError', `持锁时 ${label} 必须取同一把数据仓写锁`);
    }

    const rb = await capture((say, warn) => runRebuild({ cfgCtx, args: { json: true }, say, warn }));
    assert.equal(rb.rc, 0);
    assert.equal(rb.json, null, '持锁时 rebuild 应跳过');
    assert.match(rb.warn, /另一个 pws/);

    const rs = await capture((say, warn) => runResolve({
      cfgCtx,
      args: { json: true, kind: 'auto.next', key: 'k1', pick: objA.hash },
      say,
      warn,
    }));
    assert.equal(rs.rc, 0, '持锁时 resolve 应跳过（rc=0）');
    assert.equal(rs.json, null, '持锁时 resolve 不应宣告成功');
    assert.match(rs.warn, /另一个 pws/);

    const sy = await syncEngine({ cfgCtx, adapters: async () => [objA], noNet: true }).then(
      () => ({ ok: true }),
      (err) => ({ ok: false, err }),
    );
    assert.equal(sy.ok, false, '持锁时 sync 必须被拒绝');
    assert.equal(sy.err?.name, 'LockBusyError');

    assert.equal(fs.readFileSync(path.join(state, 'views', 'auto.next', 'k1.json'), 'utf8'), viewBefore);
    assert.equal(fs.readFileSync(path.join(state, 'conflicts', 'auto.next', 'k1.json'), 'utf8'), metaBefore);
    assert.equal(readConflict(state, 'auto.next', 'k1').resolved, undefined);
  } finally {
    release();
  }

  // 释放后三个写者都能正常推进。
  const rs2 = await capture((say) => runResolve({
    cfgCtx,
    args: { json: true, kind: 'auto.next', key: 'k1', pick: objB.hash },
    say,
    warn: () => {},
  }));
  assert.equal(rs2.json?.ok, true);
  const rb2 = await capture((say) => runRebuild({ cfgCtx, args: { json: true }, say }));
  assert.equal(rb2.rc, 0);
  assert.equal(rb2.json?.ok, true);
  assert.equal(readView(repo, 'auto.next', 'k1', { stateDir: state }).winner.hash, objB.hash);
});

test('读侧与只读边界：pull/resolve/rebuild 不写回宿主；import 仍拒绝写回', async (t) => {
  const root = tmpRoot('readonly');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const { repo, state, objA } = seedConflict(root);
  const hostAgent = path.join(root, 'host', '.pi', 'agent');
  const nextFile = path.join(hostAgent, 'state', 'auto', 'next', 'k1.json');
  fs.mkdirSync(path.dirname(nextFile), { recursive: true });
  fs.writeFileSync(nextFile, JSON.stringify({ next: 'host-local' }));
  const snapshot = () => {
    const out = {};
    const walk = (dir) => {
      for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, ent.name);
        if (ent.isDirectory()) walk(full);
        else out[path.relative(hostAgent, full)] = fs.readFileSync(full, 'utf8');
      }
    };
    walk(hostAgent);
    return out;
  };
  const before = snapshot();
  const cfgCtx = {
    home: path.join(root, 'host'),
    host: 'test-host',
    deviceId: 'dev-a',
    paths: {
      syncDataDir: repo,
      dataDir: repo,
      stateDir: state,
      agentDir: hostAgent,
      autoNextDir: path.dirname(nextFile),
      stateDirRaw: state,
    },
  };
  const res = await capture((say) => runResolve({
    cfgCtx,
    args: { json: true, kind: 'auto.next', key: 'k1', pick: objA.hash },
    say,
    warn: () => {},
  }));
  assert.equal(res.json?.ok, true);
  await capture((say) => runRebuild({ cfgCtx, args: { json: true }, say }));
  const pulled = await syncEngine({ cfgCtx, pullOnly: true, noNet: true });
  assert.equal(pulled.rc, 0);
  const refused = await runImport({ cfgCtx, args: { json: true }, say: () => {}, warn: () => {} });
  assert.equal(refused, 1);
  assert.deepEqual(snapshot(), before, '宿主状态应保持只读，不被 pull/resolve/rebuild/import 改写');
});
