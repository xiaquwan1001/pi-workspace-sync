// S-05: 同一身份从旧源、仓和 state 整套恢复。每次 sync 都用新进程，不能靠内存记住上一次 pull。
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runStatus } from '../src/core/commands/status.mjs';
import { publishData } from '../src/core/publish.mjs';

const branch = 'sync/v1';
const at = (minute) => new Date(Date.UTC(2030, 0, 1, 0, minute)).toISOString();
const object = (key) => `objects/auto.next/dev-a/${key}.json`;
const manifest = 'sync/manifest-dev-a.json';
const epoch = 'sync/epoch-dev-a.json';
const read = (file) => fs.readFileSync(file, 'utf8');
const run = (exe, args) => execFileSync(exe, args, { encoding: 'utf8', timeout: 30000, stdio: 'pipe' }).trim();
const git = (root, ...args) => run('git', ['-C', root, ...args]);
const engine = new URL('../src/core/sync/engine.mjs', import.meta.url).href;
const adapter = new URL('../src/adapters/adapters/auto-next.mjs', import.meta.url).href;

function device(root, deviceId = 'dev-a') {
  const repo = path.join(root, 'repo');
  const state = path.join(root, 'state');
  const host = path.join(root, 'host');
  const cfgCtx = {
    deviceId, home: root, config: { data: { branch, remote: 'origin' }, sync: {} },
    paths: { syncDataDir: repo, stateDir: state, autoNextDir: host },
  };
  fs.mkdirSync(host, { recursive: true });
  const put = (key, next, minute) => fs.writeFileSync(path.join(host, `${key}.json`),
    JSON.stringify({ sessionId: key, at: at(minute), next }));
  const sync = (minute, flags = {}) => JSON.parse(run(process.execPath, ['--input-type=module', '-e', `
    import { syncEngine } from ${JSON.stringify(engine)};
    import autoNext from ${JSON.stringify(adapter)};
    const options = JSON.parse(process.argv[1]);
    console.log(JSON.stringify(await syncEngine({ ...options, adapters: [autoNext], now: new Date(options.now) })));
  `, JSON.stringify({ cfgCtx, now: at(minute), ...flags })]));
  return { root, repo, state, host, cfgCtx, put, sync, anchor: path.join(state, `device-base-${deviceId}.json`) };
}

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pws-rejoin-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const trace = path.join(root, 'trace.jsonl');
  const env = {
    GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: os.devNull, GIT_TERMINAL_PROMPT: '0',
    GIT_ALLOW_PROTOCOL: 'file', GIT_TRACE2_EVENT: trace, GIT_TEMPLATE_DIR: path.join(root, 'empty'),
    GIT_CONFIG_COUNT: '2', GIT_CONFIG_KEY_0: 'core.hooksPath', GIT_CONFIG_VALUE_0: path.join(root, 'empty'),
    GIT_CONFIG_KEY_1: 'credential.helper', GIT_CONFIG_VALUE_1: '',
    GIT_AUTHOR_NAME: 'fixture', GIT_AUTHOR_EMAIL: 'fixture@localhost',
    GIT_COMMITTER_NAME: 'fixture', GIT_COMMITTER_EMAIL: 'fixture@localhost',
  };
  for (const [name, value] of Object.entries(env)) {
    const old = process.env[name];
    process.env[name] = value;
    t.after(() => { if (old === undefined) delete process.env[name]; else process.env[name] = old; });
  }
  fs.mkdirSync(env.GIT_TEMPLATE_DIR);
  const remote = path.join(root, 'remote.git');
  const a = device(path.join(root, 'a'));
  git(root, 'init', '-q', '--bare', '-b', branch, remote);
  git(root, 'clone', '-q', '--no-local', remote, a.repo);
  git(a.repo, 'commit', '-qm', 'seed', '--allow-empty');
  git(a.repo, 'push', '-qu', 'origin', branch);
  const head = () => git(remote, 'rev-parse', branch);
  const show = (file) => JSON.parse(git(remote, 'show', `${branch}:${file}`));
  const pushes = () => read(trace).split('\n').filter(Boolean).map((line) => JSON.parse(line))
    .filter((r) => r.event === 'cmd_name' && r.name === 'push').length;
  a.put('k', '0', 0);
  assert.equal(a.sync(0).manifest.after, 1);
  a.put('d', 'D', 1);
  assert.equal(a.sync(1).manifest.after, 2);
  const backup = path.join(root, 'backup');
  fs.cpSync(a.root, backup, { recursive: true });
  const restore = () => {
    fs.renameSync(a.root, path.join(root, 'stopped'));
    fs.renameSync(backup, a.root); // 不换路径、配置或身份
  };
  return { root, remote, a, head, show, pushes, restore };
}

function advance(f) {
  const { a, show } = f;
  const old = show(object('d'));
  a.put('k', '1', 3);
  a.put('y', 'new', 3);
  fs.unlinkSync(path.join(a.host, 'd.json'));
  const changed = a.sync(3);
  assert.deepEqual([changed.rc, changed.written, changed.deleted, changed.manifest.after], [0, 3, 1, 3]);
  const d = show(object('d'));
  assert.deepEqual([d.tombstone, d.rev.deleted, d.rev.baseHash], [true, true, old.hash]);
  assert.equal(show(object('k')).value.next, '1');
  assert.equal(show(object('y')).value.next, 'new');
  f.restore();
}

function protect(f) {
  const { a, head, show, pushes } = f;
  const files = [object('k'), object('d'), object('y'), manifest, epoch];
  const expected = files.map(show);
  const before = [head(), pushes()];
  const base = read(a.anchor);
  const sources = () => fs.readdirSync(a.host).sort().map((name) => [name, read(path.join(a.host, name))]);
  const host = sources();
  return (r) => {
    const [k, d, y, m] = files.map(show);
    assert.deepEqual([r.rc, r.written, r.deleted, k.value.next, d.tombstone, y.tombstone, m.seq, pushes() - before[1]],
      [3, 0, 0, '1', true, false, 3, 0], 'rc/writes/deletes/remote k/d deleted/y deleted/seq/push attempts');
    assert.equal(r.abort_reason, 'device-baseline');
    assert.equal(r.retryable, false);
    assert.equal(r.aborted, true);
    assert.equal(r.commit.committed, false);
    assert.equal(r.baseline.review, undefined);
    assert.equal(r.push.skipped, true);
    assert.match(r.push.detail, /人工/);
    assert.deepEqual([head(), pushes()], before);
    assert.deepEqual(files.map(show), expected);
    assert.equal(git(a.repo, 'rev-parse', 'HEAD'), head());
    assert.equal(git(a.repo, 'status', '--porcelain'), '');
    assert.deepEqual(files.map((file) => JSON.parse(read(path.join(a.repo, file)))), expected);
    assert.deepEqual(sources(), host);
    assert.ok(base);
    assert.equal(read(a.anchor), base, '不能把拉到的水位当作本机已确认的源基线');
  };
}

for (const minute of [2, 4]) {
  test(`S-05 +${minute}: 旧副本第一轮、重启、离线均不得覆盖 k、复活 d、误删新键 y`, (t) => {
    const f = fixture(t);
    advance(f);
    const check = protect(f);
    check(f.a.sync(minute));
    check(f.a.sync(minute));
    check(f.a.sync(minute, { noNet: true }));
    check(f.a.sync(minute, { pushOnly: true }));
    assert.match(publishData(f.a.cfgCtx, 'blocked').error, /人工/);
    check(f.a.sync(minute));
  });
}

test('旧副本即使一度与删除后的完整源一致也只追赶；确认前不放行回改，确认后支持有意回改', (t) => {
  const f = fixture(t);
  advance(f);
  const { a, pushes, show } = f;
  const check = protect(f);
  check(a.sync(4));
  const base = read(a.anchor);
  const before = pushes();
  const dry = a.sync(5, { dryRun: true });
  assert.deepEqual([dry.would_write, dry.deleted, dry.baseline.review], [3, 1, undefined]);
  const held = path.join(a.root, 'old-source');
  fs.renameSync(a.host, held);
  fs.cpSync(path.join(f.root, 'stopped', 'host'), a.host, { recursive: true });
  const bad = path.join(a.host, 'broken.json');
  fs.writeFileSync(bad, '{');
  const partial = a.sync(5);
  assert.equal(partial.abort_reason, 'device-baseline');
  assert.equal(partial.baseline.review, undefined);
  fs.unlinkSync(bad);
  const same = a.sync(6);
  assert.deepEqual([same.rc, same.unchanged, same.written, same.commit.committed, same.push.skipped], [0, 2, 0, false, true]);
  assert.equal(same.baseline.reason, 'local-changed');
  assert.equal(read(a.anchor), base);
  assert.equal(pushes(), before);
  assert.equal(JSON.parse(read(path.join(a.state, 'views/auto.next/d.json'))).deleted, true);
  fs.renameSync(a.host, path.join(a.root, 'aligned'));
  fs.renameSync(held, a.host);
  check(a.sync(7));
  fs.renameSync(a.host, held);
  fs.renameSync(path.join(a.root, 'aligned'), a.host);
  // 独立对照：确为原写者在版本 3 的完整源及同一基线。仅测试在人工确认后安装候选。
  const confirmed = a.sync(8).baseline.review;
  assert.deepEqual(confirmed, JSON.parse(read(path.join(f.root, 'stopped', 'state', path.basename(a.anchor)))));
  fs.writeFileSync(a.anchor, JSON.stringify(confirmed));
  fs.renameSync(a.host, path.join(a.root, 'aligned'));
  fs.renameSync(held, a.host);
  const rollback = a.sync(9);
  assert.deepEqual([rollback.rc, rollback.written, rollback.deleted, show(manifest).seq], [0, 3, 1, 4]);
  assert.equal(show(object('k')).value.next, '0');
  assert.equal(show(object('d')).tombstone, false);
  assert.equal(show(object('y')).tombstone, true);
});

for (const field of ['rev', 'epoch']) {
  test(`相同 seq/可见值，只变 ${field} 也不能覆盖；缺失或损坏的状态不自动补证`, (t) => {
    const { a, head, pushes, show } = fixture(t);
    const file = field === 'rev' ? object('k') : epoch;
    const modified = show(file);
    if (field === 'rev') modified.rev.seq += 1; else modified.epoch += 1;
    fs.writeFileSync(path.join(a.repo, file), JSON.stringify(modified));
    git(a.repo, 'commit', '-qm', 'different version', '--', file);
    git(a.repo, 'push', '-q', 'origin', branch);
    const before = [head(), pushes(), show(manifest)];
    a.put('k', 'different', 4);
    for (const state of ['intact', 'missing', 'corrupt']) {
      if (state === 'missing') fs.unlinkSync(a.anchor);
      if (state === 'corrupt') fs.writeFileSync(a.anchor, '{');
      for (const minute of [4, 5]) {
        const r = a.sync(minute);
        assert.equal(r.abort_reason, 'device-baseline');
        assert.equal(r.baseline.reason, state === 'intact' ? 'local-changed' : 'missing-or-invalid');
        assert.equal(r.baseline.review, undefined);
        assert.deepEqual([r.written, r.deleted, show(file)], [0, 0, modified]);
        assert.deepEqual([head(), pushes(), show(manifest)], before);
      }
    }
  });
}

test('本机连续离线编辑、他机独立发布与合流，之后允许完整删除和有意重建', (t) => {
  const { a, root, remote, show, head } = fixture(t);
  const b = device(path.join(root, 'b'), 'dev-b');
  git(root, 'clone', '-q', '--no-local', remote, b.repo);
  const before = head();
  a.put('k', '1', 2);
  assert.equal(a.sync(2, { noNet: true }).rc, 0);
  a.put('k', '2', 3);
  assert.equal(a.sync(3, { noNet: true }).rc, 0);
  assert.equal(head(), before);
  const pending = JSON.parse(read(a.anchor));
  assert.notEqual(pending.local, pending.remote);
  b.put('b', 'B', 4);
  assert.equal(b.sync(4).rc, 0);
  assert.equal(show(manifest).seq, 2);
  const joined = a.sync(5);
  assert.deepEqual([joined.rc, joined.pull.strategy, joined.written, show(manifest).seq], [0, 'rebase', 0, 4]);
  assert.equal(show(object('k')).value.next, '2');
  assert.deepEqual(JSON.parse(read(a.anchor)), { ...pending, remote: pending.local });
  fs.unlinkSync(path.join(a.host, 'd.json'));
  assert.equal(a.sync(6).deleted, 1);
  assert.equal(show(object('d')).tombstone, true);
  a.put('d', 'D', 1);
  assert.equal(a.sync(7).written, 1);
  assert.equal(show(object('d')).tombstone, false);
  assert.equal(show('objects/auto.next/dev-b/b.json').value.next, 'B');
  assert.equal(show(manifest).seq, 6);
  assert.equal(git(remote, 'ls-tree', '-r', '--name-only', branch).includes('device-base'), false);
});

test('不同键、相同清单的离线分叉：即使 Git 可干净重放也不先合成本地新提交', (t) => {
  const { a, show, head, pushes, restore } = fixture(t);
  a.put('k', 'upstream', 3);
  assert.equal(a.sync(3).rc, 0);
  restore();
  a.put('d', 'local', 3);
  assert.equal(a.sync(3, { noNet: true }).rc, 0);
  assert.deepEqual(JSON.parse(read(path.join(a.repo, manifest))), show(manifest));
  const snapshot = () => [head(), pushes(), git(a.repo, 'rev-parse', 'HEAD'), read(a.anchor),
    read(path.join(a.repo, object('k'))), read(path.join(a.repo, object('d'))),
    read(path.join(a.state, 'journal-dev-a.jsonl'))];
  const before = snapshot();
  for (const flags of [{}, {}, { noNet: true }, { pushOnly: true }]) {
    const result = a.sync(4, flags);
    assert.equal(result.rc, 3);
    assert.match(result.pull.detail || result.push.detail, /人工/);
    assert.deepEqual(snapshot(), before);
  }
  assert.equal(publishData(a.cfgCtx, 'blocked').rc, 1);
  assert.deepEqual(snapshot(), before);
  assert.equal(show(object('k')).value.next, 'upstream');
  assert.equal(show(object('d')).value.next, 'D');
});

test('推送确认不明、目标切换和源切换不当作连续采集；只推可确认合法离线提交', (t) => {
  const { root, a, head, show, pushes } = fixture(t);
  a.put('k', 'pending', 2);
  const before = pushes();
  assert.equal(a.sync(2, { noNet: true }).rc, 0);
  assert.equal(pushes(), before);
  const pending = read(a.anchor);
  const pushed = a.sync(3, { pushOnly: true });
  assert.equal(pushed.rc, 0);
  assert.deepEqual(pushed.ran, []);
  assert.equal(show(object('k')).value.next, 'pending');
  const confirmed = read(a.anchor);
  assert.notEqual(pending, confirmed);
  const tip = head();
  a.put('k', 'next', 4);
  fs.writeFileSync(a.anchor, pending); // 模拟远端已收、本机尚未登记确认
  assert.equal(a.sync(4).baseline.reason, 'remote-changed');
  fs.writeFileSync(a.anchor, confirmed);
  const other = path.join(root, 'different.git');
  git(root, 'clone', '-q', '--bare', '--no-local', a.repo, other);
  git(a.repo, 'remote', 'add', 'other', other);
  a.cfgCtx.config.data.remote = 'other';
  assert.equal(a.sync(5).baseline.reason, 'target-changed');
  a.cfgCtx.config.data.remote = 'origin';
  a.cfgCtx.paths.autoNextDir = path.join(root, 'empty');
  assert.equal(a.sync(6, { noNet: true }).baseline.reason, 'target-changed');
  assert.deepEqual([pushes(), head(), read(a.anchor)], [before + 1, tip, confirmed]);
  assert.equal(git(other, 'rev-parse', branch), tip);
});

test('ARCH-07：他机路径实际 rebase 冲突时不采集、不改本机状态、不推送', (t) => {
  const { a, root, remote, pushes, head } = fixture(t);
  const peer = path.join(root, 'peer');
  git(root, 'clone', '-q', '--no-local', remote, peer);
  for (const [dir, value] of [[a.repo, 'left'], [peer, 'right']]) {
    fs.writeFileSync(path.join(dir, 'foreign'), value);
    git(dir, 'add', '--', 'foreign');
    git(dir, 'commit', '-qm', value);
  }
  git(peer, 'push', '-q', 'origin', branch);
  a.put('k', 'must-not-write', 4);
  const snapshot = () => [head(), pushes(), git(a.repo, 'rev-parse', 'HEAD'), git(a.repo, 'ls-files', '--stage'),
    read(path.join(a.repo, 'foreign')), read(path.join(a.repo, manifest)), read(path.join(a.repo, object('k'))),
    fs.readdirSync(a.state, { recursive: true }).sort().map((name) => {
      const file = path.join(a.state, name);
      return [name, fs.statSync(file).isFile() && read(file)];
    })];
  const before = snapshot();
  const failed = a.sync(4);
  assert.deepEqual([failed.abort_reason, failed.retryable, failed.ran, failed.push.skipped], ['pull-failed', true, [], true]);
  assert.equal(failed.baseline, undefined);
  assert.equal(failed.pull.strategy, 'failed');
  assert.deepEqual(snapshot(), before);
});

for (const via of ['pullOnly', 'status', 'pushOnly']) {
  test(`S-05 先 ${via}：不能借下一次本地采集或发布绕过核对`, async (t) => {
    const f = fixture(t);
    advance(f);
    const { a } = f;
    const check = protect(f);
    if (via === 'status') {
      let result;
      await runStatus({ cfgCtx: a.cfgCtx, args: { pull: true, json: true }, say: (s) => { result = JSON.parse(s); } });
      assert.equal(result.pull.rc, 0);
    } else if (via === 'pullOnly') assert.equal(a.sync(4, { pullOnly: true }).rc, 0);
    else check(a.sync(4, { pushOnly: true }));
    check(a.sync(5, { noNet: true }));
    check(a.sync(6));
  });
}
