import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DEFAULTS, EXIT, makeEnvelope } from '../src/protocol/index.mjs';
import { collectObjects } from '../src/adapters/index.mjs';
import { loadConfig, parseToml } from '../src/core/config.mjs';
import { main } from '../bin/pws.mjs';
import { journal } from '../src/core/locks.mjs';
import { epochPath, manifestPath, objectPath, readConflict, writeObjects } from '../src/core/sync/store.mjs';
import { buildViews, listStateConflicts, resolveConflict } from '../src/core/sync/views.mjs';

const TEST_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)));
const ROOT_DIR = path.resolve(TEST_DIR, '..');
const BIN_PATH = path.resolve(ROOT_DIR, 'bin', 'pws.mjs');

function tmpRoot(prefix) {
  return fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), `pws-hardening-${prefix}-`));
}

test('CLI bin 经 npm 风格的软链调用仍能执行', () => {
  const dir = tmpRoot('symlink');
  try {
    const link = path.join(dir, 'pws');
    fs.symlinkSync(BIN_PATH, link);
    const res = spawnSync(process.execPath, [link, '--version'], { encoding: 'utf8' });
    assert.equal(res.status, 0, res.stderr);
    const pkg = JSON.parse(fs.readFileSync(path.join(ROOT_DIR, 'package.json'), 'utf8'));
    assert.equal(res.stdout.trim(), `pi-workspace-sync ${pkg.version}`);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(value, null, 1));
}

function gitRun(cwd, args, { allowFail = false } = {}) {
  const res = spawnSync('timeout', ['-k', '5', '30', 'git', '-C', cwd, ...args], {
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_TERMINAL_PROMPT: '0',
      GIT_AUTHOR_NAME: 'test',
      GIT_AUTHOR_EMAIL: 'test@localhost',
      GIT_COMMITTER_NAME: 'test',
      GIT_COMMITTER_EMAIL: 'test@localhost',
    },
  });
  if (res.status !== 0 && !allowFail) {
    throw new Error(`git ${args.join(' ')} failed (${res.status}): ${res.stderr || res.stdout}`);
  }
  return { rc: res.status, out: (res.stdout || '').trim(), err: (res.stderr || '').trim() };
}

function runCli(argv, home, extraEnv = {}) {
  const out = [];
  const errs = [];
  const env = { HOME: home, ...extraEnv };
  return main(argv, {
    say: (s) => out.push(String(s)),
    warn: (s) => errs.push(String(s)),
    env,
  }).then((rc) => ({ rc, out: out.join('\n'), err: errs.join('\n') }));
}

function findNames(dir, needle) {
  const hits = [];
  const walk = (cur) => {
    let entries;
    try { entries = fs.readdirSync(cur, { withFileTypes: true }); } catch { return; }
    for (const ent of entries) {
      const full = path.join(cur, ent.name);
      if (ent.name.includes(needle)) hits.push(full);
      if (ent.isDirectory()) walk(full);
    }
  };
  walk(dir);
  return hits;
}

function makeLegacyHome(prefix) {
  const root = tmpRoot(prefix);
  const home = path.join(root, 'home');
  const legacy = path.join(home, 'pi-relay');
  fs.mkdirSync(path.join(legacy, 'status'), { recursive: true });
  fs.mkdirSync(path.join(legacy, 'next'), { recursive: true });
  fs.mkdirSync(path.join(legacy, 'sessions'), { recursive: true });
  fs.mkdirSync(path.join(legacy, 'notes'), { recursive: true });
  writeJson(path.join(legacy, 'status', 'pc.json'), { version: 1, host: 'pc', at: '2026-01-01T00:00:00Z', repos: [] });
  writeJson(path.join(legacy, 'status', 'xuqianhui.json'), { version: 1, host: 'xuqianhui', at: '2026-01-01T00:00:00Z', repos: [] });
  writeJson(path.join(legacy, 'next', 'a.json'), { at: '2026-01-01T00:00:00Z', next: 'legacy' });
  fs.writeFileSync(path.join(legacy, 'sessions', 's.jsonl'), '{}\n');
  fs.writeFileSync(path.join(legacy, 'notes', 'pc-2026-01-01.md'), 'legacy note\n');
  gitRun(legacy, ['init', '-q', '-b', 'main']);
  gitRun(legacy, ['add', '-A']);
  gitRun(legacy, ['commit', '-q', '-m', 'legacy init']);
  return { root, home, legacy };
}

test('P0-1: npm pack --offline tarball includes sync/ and excludes test/', () => {
  const tmp = tmpRoot('pack');
  try {
    const packed = spawnSync('timeout', [
      '-k', '5', '60', 'npm', 'pack', '--offline', '--pack-destination', tmp,
    ], { cwd: ROOT_DIR, encoding: 'utf8' });
    assert.equal(packed.status, 0, `npm pack failed: ${packed.stderr || packed.stdout}`);
    const tgz = fs.readdirSync(tmp).find((f) => f.endsWith('.tgz'));
    assert.ok(tgz, 'npm pack 未生成 tarball');
    const listed = spawnSync('tar', ['tzf', path.join(tmp, tgz)], { encoding: 'utf8' });
    assert.equal(listed.status, 0, `tar tzf failed: ${listed.stderr}`);
    const files = listed.stdout.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
    for (const rel of [
      'src/core/sync/engine.mjs',
      'src/core/sync/store.mjs',
      'src/core/sync/merge.mjs',
      'src/core/sync/views.mjs',
      'src/core/sync/manifest.mjs',
    ]) {
      assert.ok(files.includes(`package/${rel}`), `tarball 缺少 ${rel}`);
    }
    assert.equal(files.some((f) => /^package\/test\//.test(f)), false, 'tarball 不应包含 test/');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('P1-1: 旧 ~/pi-relay 只读回退保留；init 写新 XDG 对象仓，sync 不写旧仓', async () => {
  const { root, home, legacy } = makeLegacyHome('legacy');
  try {
    // 旧数据仓只读回退：默认路径指向新 XDG 仓，旧仓仅作为 legacyDir 可读
    const pre = loadConfig({ home, hostname: 'pc', env: { HOME: home }, cwd: home });
    const xdgRepo = path.join(home, '.local', 'share', 'pi-workspace-sync', 'repo');
    assert.equal(path.resolve(pre.paths.syncDataDir), path.resolve(xdgRepo));
    assert.equal(path.resolve(pre.paths.legacyDir), path.resolve(legacy));

    const first = await runCli(['init', '--json'], home);
    assert.equal(first.rc, 0, first.err);
    const out1 = JSON.parse(first.out);
    assert.equal(path.resolve(out1.data_dir), path.resolve(xdgRepo));
    assert.notEqual(path.resolve(out1.data_dir), path.resolve(legacy));
    assert.equal(path.resolve(out1.legacy_dir), path.resolve(legacy));
    const configPath = path.join(home, '.config', 'pi-workspace-sync', 'config.toml');
    const cfgText = fs.readFileSync(configPath, 'utf8');
    const cfgDoc = parseToml(cfgText);
    assert.equal(path.resolve(cfgDoc.sync.repo_dir), path.resolve(xdgRepo), '[sync].repo_dir 应写 XDG 新对象仓');
    assert.equal(cfgDoc.legacy.repo_dir, '~/pi-relay');

    // doctor 体检能读旧仓只读回退
    const doctor = await runCli(['doctor', '--json'], home);
    assert.equal(doctor.rc, 0, doctor.err || doctor.out);
    const doc = JSON.parse(doctor.out);
    assert.equal(doc.legacy.readable, true);
    assert.equal(doc.legacy.repo_dir, legacy);

    // status 纯本地读新对象仓（不再有 local_state/hub）
    const status = await runCli(['status', '--json'], home);
    assert.equal(status.rc, 0, status.err || status.out);
    const st = JSON.parse(status.out);
    assert.equal(path.resolve(st.sync_data_dir), path.resolve(xdgRepo));
    assert.equal(st.legacy.readable, true);
    assert.equal(st.local_state, undefined);

    const second = await runCli(['init', '--json'], home);
    assert.equal(second.rc, 0, second.err);
    const out2 = JSON.parse(second.out);
    assert.equal(out2.device_id, out1.device_id);
    assert.equal(path.resolve(out2.data_dir), path.resolve(xdgRepo));

    const sync = await runCli(['sync', '--no-net', '--json'], home);
    assert.equal(sync.rc, 0, sync.err || sync.out);
    assert.ok(fs.existsSync(path.join(xdgRepo, 'sync', `epoch-${out1.device_id}.json`)));

    // 旧仓完全干净，且没有被写入任何对象同步文件
    assert.equal(gitRun(legacy, ['status', '--short']).out, '');
    const tracked = gitRun(legacy, ['ls-files']).out.split('\n').filter(Boolean);
    assert.equal(tracked.some((f) => f.startsWith('sync/')), false);
    assert.equal(fs.existsSync(path.join(legacy, 'sync')), false);
    assert.equal(fs.existsSync(path.join(legacy, 'objects')), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('P2-B: doctor 对非法 device.id 报 device_id_set=false', async () => {
  const root = tmpRoot('doctorbadid');
  const home = path.join(root, 'home');
  const cfgDir = path.join(home, '.config', 'pi-workspace-sync');
  fs.mkdirSync(cfgDir, { recursive: true });
  try {
    fs.writeFileSync(path.join(cfgDir, 'config.toml'), '[device]\nid = "../bad id"\n');
    const doctor = await runCli(['doctor', '--json'], home);
    assert.equal(doctor.rc, 0, doctor.err);
    const doc = JSON.parse(doctor.out);
    assert.equal(doc.ok, false);
    assert.equal(doc.checks.find((c) => c.name === 'device_id_set').ok, false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('P1-A: init 拒绝非法 device.id（rc=2，不写仓外文件）', async () => {
  const root = tmpRoot('initbadid');
  const home = path.join(root, 'home');
  fs.mkdirSync(home, { recursive: true });
  try {
    const init = await runCli(['init', '--json'], home, { PI_DEVICE_ID: '../../../../pwn3' });
    assert.equal(init.rc, EXIT.USAGE, `期望 rc=2，实际 ${init.rc}: ${init.out} ${init.err}`);
    assert.deepEqual(findNames(root, 'pwn3'), [], '非法 device.id 不得写出仓外文件');
    assert.equal(fs.existsSync(path.join(home, '.config', 'pi-workspace-sync', 'config.toml')), false);

    // 配置里已存的非法 device.id 同样拒绝
    const cfgDir = path.join(home, '.config', 'pi-workspace-sync');
    fs.mkdirSync(cfgDir, { recursive: true });
    fs.writeFileSync(path.join(cfgDir, 'config.toml'), '[device]\nid = "../pwn4"\n');
    const init2 = await runCli(['init', '--json'], home);
    assert.equal(init2.rc, EXIT.USAGE, `期望 rc=2，实际 ${init2.rc}: ${init2.out} ${init2.err}`);
    assert.deepEqual(findNames(root, 'pwn4'), []);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('P1-3: 非法 device.id 被 safe id 白名单拒绝（rc=2，不写仓外文件）', async () => {
  const root = tmpRoot('badid');
  const home = path.join(root, 'home');
  fs.mkdirSync(home, { recursive: true });
  try {
    const repo = path.join(root, 'repo');
    assert.throws(() => objectPath(repo, 'auto.next', '../../pwn', 'k'), (err) => err.exitCode === EXIT.USAGE);
    assert.throws(() => manifestPath(repo, '../../pwn'), (err) => err.exitCode === EXIT.USAGE);
    assert.throws(() => epochPath(repo, '../../pwn'), (err) => err.exitCode === EXIT.USAGE);
    const state = path.join(root, 'state');
    journal(state, '../../pwn', 'sync', {});
    assert.equal(fs.existsSync(path.join(root, 'pwn.jsonl')), false);
    assert.equal(findNames(root, 'pwn').length, 0, 'journal 不应写到 state 外');

    const init = await runCli(['init', '--json'], home);
    assert.equal(init.rc, 0, init.err);
    const sync = await runCli(['sync', '--no-net', '--json'], home, { PI_DEVICE_ID: '../../../../pwn' });
    assert.equal(sync.rc, EXIT.USAGE, `期望 rc=2，实际 ${sync.rc}: ${sync.out} ${sync.err}`);
    assert.deepEqual(findNames(root, 'pwn'), [], '非法 device.id 不得在仓外/仓内写文件');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('P1-4: export --out 跳过恶意 namespace.deviceId，不写到 outdir 外', async () => {
  const root = tmpRoot('export');
  try {
    const repo = path.join(root, 'repo');
    const good = makeEnvelope({
      kind: 'auto.next',
      namespace: { deviceId: 'dev-a', scope: 'shared', project: null },
      key: 'good',
      value: { at: '2026-01-01T00:00:00.000Z', next: 'ok' },
    });
    const evilSibling = makeEnvelope({
      kind: 'auto.next',
      namespace: { deviceId: `../../../../pwned-export-${process.pid}`, scope: 'shared', project: null },
      key: 'k1',
      value: { at: '2026-01-01T00:00:00.000Z', next: 'evil' },
    });
    const evilEscape = makeEnvelope({
      kind: 'auto.next',
      namespace: { deviceId: '../../escaped-dir', scope: 'shared', project: null },
      key: 'k2',
      value: { at: '2026-01-01T00:00:00.000Z', next: 'evil2' },
    });
    writeObjects(repo, 'dev-a', [good]);
    writeJson(path.join(repo, 'objects', 'auto.next', 'fakedev', 'k1.json'), evilSibling);
    writeJson(path.join(repo, 'objects', 'auto.next', 'fakedev2', 'k2.json'), evilEscape);

    const outDir = path.join(root, 'out');
    const out = [];
    const rc = await main(['export', '--from', repo, '--out', outDir, '--json'], {
      say: (s) => out.push(String(s)),
      warn: () => {},
      env: { HOME: root },
    });
    assert.equal(rc, 0);
    const payload = JSON.parse(out.join('\n'));
    assert.equal(payload.written, 1);
    assert.ok(payload.skipped.invalid >= 2, `skipped.invalid=${payload.skipped.invalid}`);
    assert.ok(fs.existsSync(path.join(outDir, 'objects', 'auto.next', 'dev-a', 'good.json')));
    assert.equal(fs.existsSync(path.resolve(root, '..', `pwned-export-${process.pid}`)), false);
    assert.equal(fs.existsSync(path.join(outDir, 'escaped-dir')), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('P1-2: selftest --json stdout 是单个可解析 JSON 且 ok=true', () => {
  const home = tmpRoot('selftest');
  try {
    const res = spawnSync(process.execPath, [BIN_PATH, 'selftest', '--json'], {
      encoding: 'utf8',
      env: { HOME: home, PATH: process.env.PATH },
    });
    assert.equal(res.status, 0, res.stderr);
    assert.equal(res.stdout.includes('WOULD-APPLY'), false, 'stdout 不应被 WOULD-APPLY 污染');
    const parsed = JSON.parse(res.stdout);
    assert.equal(parsed.ok, true);
    assert.equal(parsed.failed, 0);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('P2-2: 0 字节 session/.jsonl 跳过计入 skipped_type', async () => {
  const home = tmpRoot('empty-skip');
  try {
    const agent = path.join(home, '.pi', 'agent');
    fs.mkdirSync(path.join(agent, 'state', 'auto'), { recursive: true });
    fs.mkdirSync(path.join(agent, 'sessions'), { recursive: true });
    fs.writeFileSync(path.join(agent, 'state', 'auto', 'session-zero.json'), '');
    fs.writeFileSync(path.join(agent, 'sessions', 'empty.jsonl'), '');
    const result = await collectObjects({ roots: { home }, deviceId: 'dev-a' });
    assert.ok(result.skipped_type >= 2, `skipped_type=${result.skipped_type}`);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('P2-3: resolve 后再次分歧，冲突文件覆盖为新冲突并保留 picked 历史', () => {
  const root = tmpRoot('reconflict');
  try {
    const repo = path.join(root, 'repo');
    const state = path.join(root, 'state');
    const mk = (dev, at, next) => makeEnvelope({
      kind: 'auto.next',
      namespace: { deviceId: dev, scope: 'shared', project: null },
      key: 'k',
      value: { at, next, sessionId: 'k' },
      at,
    });
    const objA = mk('dev-a', '2026-01-01T00:00:00.000Z', 'a');
    const objB = mk('dev-b', '2026-01-02T00:00:00.000Z', 'b');
    writeObjects(repo, 'dev-a', [objA]);
    writeObjects(repo, 'dev-b', [objB]);
    buildViews({ repoRoot: repo, stateDir: state, now: 1 });
    const resolved = resolveConflict({
      repoRoot: repo,
      stateDir: state,
      kind: 'auto.next',
      key: 'k',
      pick: objA.hash,
      deviceId: 'dev-a',
    });
    assert.equal(resolved.ok, true);
    let meta = readConflict(state, 'auto.next', 'k');
    assert.equal(meta.resolved, true);
    assert.equal(meta.picked.hash, objA.hash);

    // 已解决后同 key 再出现新分歧（旧 picked 对象被新版本替换）
    const objA2 = mk('dev-a', '2026-01-03T00:00:00.000Z', 'a2');
    writeObjects(repo, 'dev-a', [objA2]);
    const stats = buildViews({ repoRoot: repo, stateDir: state, now: 2 });
    assert.equal(stats.conflicts.length, 1);
    meta = readConflict(state, 'auto.next', 'k');
    assert.equal(meta.resolved, false);
    assert.equal(meta.picked.hash, objA.hash, '保留上次 picked 历史');
    assert.ok(meta.versions.some((v) => v.hash === objA2.hash), '新冲突包含新版本');
    const listed = listStateConflicts(state);
    assert.equal(listed.filter((c) => c.key === 'k' && c.resolved).length, 0);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('P2-5: 对象同步默认分支为 sync/v1（protocol DEFAULTS + config）', () => {
  const home = tmpRoot('branch');
  try {
    assert.equal(DEFAULTS.data.branch, 'sync/v1');
    const cfgCtx = loadConfig({ home, hostname: 'h', env: { HOME: home }, cwd: home });
    assert.equal(cfgCtx.config.data.branch, 'sync/v1');
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});
