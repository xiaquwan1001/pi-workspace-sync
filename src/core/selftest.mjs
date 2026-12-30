import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  COMMANDS,
  DEFAULTS,
  ENV_MAP,
  LEGACY_ENV_MAP,
  OBJECT_SCHEMA,
  PROTOCOL_VERSION,
  makeEnvelope,
  resolveHostId,
  validateConfig,
  validateObject,
  validateStatus,
  validateSummary,
} from '../protocol/index.mjs';
import { loadConfig } from './config.mjs';
import { acquireLock, LockBusyError } from './locks.mjs';
import { readAllObjects, writeObjects } from './sync/store.mjs';
import { buildViews } from './sync/views.mjs';
import { runImport } from './commands/import.mjs';
import { runRebuild } from './commands/rebuild.mjs';
import { redact } from '../adapters/index.mjs';

function check(name, fn, results) {
  try {
    fn();
    results.push({ name, ok: true });
  } catch (err) {
    results.push({ name, ok: false, error: String(err && err.message ? err.message : err) });
  }
}

function assert(cond, msg) {
  if (!cond) throw new Error(msg || 'assertion failed');
}

async function checkAsync(name, fn, results) {
  try {
    await fn();
    results.push({ name, ok: true });
  } catch (err) {
    results.push({ name, ok: false, error: String(err && err.message ? err.message : err) });
  }
}

// 纯本地、无网络、无外部依赖的自检；全部用临时目录夹具。
export async function runSelftest({ say = console.log, args = {} } = {}) {
  const results = [];
  const tmp = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'pws-selftest-'));
  try {
    check('protocol.version', () => assert(
      PROTOCOL_VERSION === 2
      && DEFAULTS.schedule.sync_every_min === 10
      && OBJECT_SCHEMA === 'pi-workspace-sync/v1',
    ), results);
    check('protocol.commands_v2', () => {
      const expected = ['init', 'doctor', 'status', 'sync', 'export', 'import', 'resolve', 'rebuild', 'selftest', 'pullself'];
      assert(JSON.stringify(Object.keys(COMMANDS).sort()) === JSON.stringify([...expected].sort()), JSON.stringify(Object.keys(COMMANDS)));
      for (const removed of ['save', 'harvest', 'take', 'close', 'inbox', 'install']) {
        assert(COMMANDS[removed] === undefined, `${removed} must be removed`);
      }
    }, results);
    check('protocol.host_alias', () => {
      assert(resolveHostId({ raw: 'alias-old.lan', hosts: { pc: { aliases: ['alias-old'] } } }) === 'pc');
    }, results);
    check('protocol.validate_config', () => {
      assert(validateConfig({ device: { id: 'dev-1', aliases: ['pc'] }, schedule: { sync_every_min: 5 } }).ok);
      assert(!validateConfig({ sync: { objects_max_kb: 0 } }).ok);
      const dep = validateConfig({ save: { max_file_mb: 10 } });
      assert(dep.ok && dep.warnings.some((w) => w.startsWith('deprecated key:')), 'deprecated keys must warn');
    }, results);
    check('protocol.validate_status_summary', () => {
      assert(validateStatus({ version: 1, host: 'a', at: '2026-01-01T00:00:00Z', repos: [] }).ok);
      assert(validateSummary({ version: 1, peer: 'b', date: '2026-01-01' }).ok);
      assert(!validateStatus({ version: 99 }).ok);
    }, results);
    check('config.precedence_cli_env_file', () => {
      const home = path.join(tmp, 'home1');
      const cfgDir = path.join(home, '.config', 'pi-workspace-sync');
      fs.mkdirSync(cfgDir, { recursive: true });
      fs.writeFileSync(path.join(cfgDir, 'config.toml'), [
        '[device]',
        'id = "dev-file"',
        '[schedule]',
        'sync_every_min = 15',
        '',
      ].join('\n'));
      const ctx = loadConfig({
        home,
        hostname: 'host-file',
        env: { HOME: home, PWS_STATE_DIR: path.join(home, 'state-env') },
        argv: { host: 'cli-host' },
        cwd: tmp,
      });
      assert(ctx.host === 'cli-host', `host=${ctx.host}`);
      assert(ctx.sources.host === 'cli');
      assert(ctx.deviceId === 'dev-file', `deviceId=${ctx.deviceId}`);
      assert(ctx.paths.stateDir === path.join(home, 'state-env'));
      assert(ctx.sources['state.dir'] === 'env');
      assert(ctx.config.schedule.sync_every_min === 15);
      assert(path.resolve(ctx.paths.stateDir) !== path.resolve(ctx.paths.syncDataDir), 'state/data separated');
    }, results);
    check('config.legacy_env_mapping', () => {
      const home = path.join(tmp, 'home2');
      const legacyDir = path.join(home, 'old-relay');
      const ctx = loadConfig({ home, hostname: 'h', env: { HOME: home, PI_RELAY_DIR: legacyDir }, cwd: tmp });
      assert(ctx.config.data.repo_dir === legacyDir);
      assert(ctx.config.sync.repo_dir === legacyDir);
      assert(LEGACY_ENV_MAP.PI_RELAY_DIR === 'data.repo_dir');
      const ctx2 = loadConfig({
        home,
        hostname: 'h',
        env: { HOME: home, PI_RELAY_DIR: legacyDir, PWS_DATA_DIR: path.join(home, 'pws-data') },
        cwd: tmp,
      });
      assert(ctx2.config.data.repo_dir === path.join(home, 'pws-data'), 'PWS_* must win over legacy env');
      assert(ENV_MAP.PWS_DATA_DIR === 'data.repo_dir');
    }, results);
    check('config.xdg_defaults', () => {
      const home = path.join(tmp, 'home3');
      const ctx = loadConfig({ home, hostname: 'h', env: { HOME: home }, cwd: tmp });
      assert(ctx.paths.syncDataDir === path.join(home, '.local', 'share', 'pi-workspace-sync', 'repo'));
      assert(ctx.paths.dataDir === path.join(home, '.local', 'share', 'pi-workspace-sync', 'repo'));
      assert(ctx.paths.stateDir === path.join(home, '.local', 'state', 'pi-workspace-sync'));
      assert(ctx.paths.inboxDir === path.join(home, '.cache', 'pi-workspace-sync', 'inbox'));
      assert(ctx.paths.configDir === path.join(home, '.config', 'pi-workspace-sync'));
    }, results);
    check('config.legacy_config_fallback', () => {
      const home = path.join(tmp, 'home4');
      const oldDir = path.join(home, '.config', 'pi-relay');
      fs.mkdirSync(oldDir, { recursive: true });
      fs.writeFileSync(path.join(oldDir, 'config.toml'), '[device]\nid = "dev-legacy-cfg"\n');
      const ctx = loadConfig({ home, hostname: 'h', env: { HOME: home }, cwd: tmp });
      assert(ctx.configLegacy === true, 'legacy config flag');
      assert(ctx.deviceId === 'dev-legacy-cfg');
      assert(ctx.configPath === path.join(oldDir, 'config.toml'));
    }, results);
    check('locks.acquire_release', () => {
      const d = path.join(tmp, 'state');
      const rel = acquireLock(d, 'x', 'selftest');
      assert(fs.existsSync(path.join(d, 'x.lock')));
      let busy = false;
      try { acquireLock(d, 'x', 'selftest'); } catch (err) { busy = err instanceof LockBusyError; }
      assert(busy, 'second lock should be busy');
      rel();
      assert(!fs.existsSync(path.join(d, 'x.lock')));
    }, results);
    check('locks.stale_cleanup', () => {
      const d = path.join(tmp, 'state2');
      fs.mkdirSync(d, { recursive: true });
      fs.writeFileSync(path.join(d, 'stale.lock'), JSON.stringify({ pid: 999999999, at: 'x' }));
      const rel = acquireLock(d, 'stale', 'selftest');
      rel();
      assert(!fs.existsSync(path.join(d, 'stale.lock')));
    }, results);

    // 对象校验 / 脱敏黑名单
    check('objects.validate_and_redact', () => {
      const ns = { deviceId: 'dev-a', scope: 'shared', project: null };
      const env = makeEnvelope({ kind: 'auto.next', namespace: ns, key: 'k1', value: { at: '2026-01-01T00:00:00.000Z', next: 'hi' } });
      assert(env.schema === 'pi-workspace-sync/v1', 'schema v2 constant');
      assert(validateObject(env).ok, 'valid envelope should pass');
      assert(!validateObject({ ...env, hash: 'sha256:bad' }).ok, 'bad hash must fail');
      assert(!validateObject({ ...env, schema: 'other/v1' }).ok, 'bad schema must fail');
      const dirty = makeEnvelope({ kind: 'auto.next', namespace: ns, key: 'k2', value: { pid: 123, token: 'abc', next: 'x' } });
      const dirtyCheck = validateObject(dirty);
      assert(!dirtyCheck.ok && dirtyCheck.errors.some((e) => /denied keys/.test(e)), 'denied keys must fail');
      const red = redact({ pid: 1, token: 'xyz', keep: 'ok', nested: { procStart: 2 } });
      assert(!('pid' in red.value) && !('token' in red.value), 'redact must strip deny keys');
      assert(red.value.keep === 'ok' && !('procStart' in red.value.nested), 'redact keeps safe fields');
      assert(red.redactedFields.length >= 3, 'redact must record fields');
    }, results);

    // 命名空间隔离 + 只写本设备目录
    check('sync.namespace_isolation', () => {
      const repo = path.join(tmp, 'repo-iso');
      const make = (dev, val) => makeEnvelope({
        kind: 'auto.next',
        namespace: { deviceId: dev, scope: 'shared', project: null },
        key: 'same-key',
        value: { at: '2026-01-01T00:00:00.000Z', next: val },
      });
      const a = writeObjects(repo, 'dev-a', [make('dev-a', 'a')]);
      const b = writeObjects(repo, 'dev-b', [make('dev-b', 'b')]);
      assert(a.written === 1 && b.written === 1);
      assert(fs.existsSync(path.join(repo, 'objects', 'auto.next', 'dev-a', 'same-key.json')));
      assert(fs.existsSync(path.join(repo, 'objects', 'auto.next', 'dev-b', 'same-key.json')));
      const bad = writeObjects(repo, 'dev-a', [make('dev-b', 'b')]);
      assert(bad.written === 0 && bad.invalid === 1, 'cross-device object must be rejected');
      const all = readAllObjects(repo);
      assert(all.objects.length === 2, `expected 2 objects, got ${all.objects.length}`);
    }, results);

    // LWW 冲突双留 + 幂等 hash 去重 + 旧 schema 跳过
    check('sync.lww_conflict_double_keep', () => {
      const repo = path.join(tmp, 'repo-lww');
      const state = path.join(tmp, 'state-lww');
      const mk = (dev, at, next) => makeEnvelope({
        kind: 'auto.next',
        namespace: { deviceId: dev, scope: 'shared', project: null },
        key: 'k-lww',
        value: { at, next },
        at,
      });
      const oldObj = mk('dev-a', '2026-01-01T00:00:00.000Z', 'older');
      const newObj = mk('dev-b', '2026-01-02T00:00:00.000Z', 'newer');
      writeObjects(repo, 'dev-a', [oldObj]);
      writeObjects(repo, 'dev-b', [newObj]);
      const dup = writeObjects(repo, 'dev-b', [newObj]);
      assert(dup.written === 0 && dup.unchanged === 1, 'same key+hash must be idempotent');
      const stats = buildViews({ repoRoot: repo, stateDir: state, now: 0 });
      const view = JSON.parse(fs.readFileSync(path.join(state, 'views', 'auto.next', 'k-lww.json'), 'utf8'));
      assert(view.winner.deviceId === 'dev-b' && view.value.next === 'newer', 'LWW winner should be newer');
      assert(view.versions.length === 2, 'both versions must be traceable');
      assert(view.conflicts.length === 1 && stats.conflicts.length === 1, 'LWW cross-device must record conflict');
      assert(fs.existsSync(path.join(state, 'conflicts', 'auto.next', 'k-lww.json')), 'conflict metadata in state');
      assert(fs.existsSync(path.join(state, 'views', 'auto.next', 'k-lww.json')), 'views materialized in state');
      assert(fs.existsSync(path.join(repo, 'objects', 'auto.next', 'dev-a', 'k-lww.json'))
        && fs.existsSync(path.join(repo, 'objects', 'auto.next', 'dev-b', 'k-lww.json')), 'both object versions kept');
      // 0 字节 / 截断 object / 旧 schema object 剔除
      fs.writeFileSync(path.join(repo, 'objects', 'auto.next', 'dev-a', 'zero.json'), '');
      fs.writeFileSync(path.join(repo, 'objects', 'auto.next', 'dev-a', 'broken.json'), '{"schema":"pi-workspace-sync/v1"');
      fs.writeFileSync(path.join(repo, 'objects', 'auto.next', 'dev-a', 'old-schema.json'), JSON.stringify({
        schema: 'legacy-sync/v1', kind: 'auto.next', namespace: { deviceId: 'dev-a' }, key: 'old', value: {}, hash: 'sha256:x',
      }));
      const read = readAllObjects(repo);
      assert(read.skipped.empty === 1 && read.skipped.invalid === 1 && read.skipped.legacySchema === 1,
        `skipped=${JSON.stringify(read.skipped)}`);
    }, results);

    // import read-only-mirror 拒绝语义
    await checkAsync('import.readonly_mirror_refused', async () => {
      const repo = path.join(tmp, 'repo-import');
      const state = path.join(tmp, 'state-import');
      const obj = makeEnvelope({
        kind: 'auto.next',
        namespace: { deviceId: 'dev-a', scope: 'shared', project: null },
        key: 'imp-1',
        value: { at: '2026-01-01T00:00:00.000Z', next: 'x' },
      });
      writeObjects(repo, 'dev-a', [obj]);
      const cfgCtx = { paths: { syncDataDir: repo, dataDir: repo, stateDir: state } };
      const a = await runImport({ cfgCtx, say: () => {}, warn: () => {} });
      assert(a === 1, 'non-dry-run import must be refused rc=1');
      let line = '';
      const b = await runImport({ cfgCtx, args: { json: true }, say: (s) => { line = s; }, warn: () => {} });
      const parsed = JSON.parse(line);
      assert(b === 1 && parsed.refused === true && parsed.reason === 'read-only-mirror', 'refused payload');
      assert(Array.isArray(parsed.would_apply) && parsed.would_apply.length === 1, 'would_apply list');
      line = '';
      const c = await runImport({ cfgCtx, args: { json: true, dryRun: true }, say: (s) => { line = s; }, warn: () => {} });
      assert(c === 0, 'dry-run import rc=0');
      const dry = JSON.parse(line);
      assert(dry.ok === true && dry.would_apply.length === 1, 'dry-run lists planned items');
      assert(!fs.existsSync(path.join(state, 'conflicts')), 'import never writes state');
    }, results);

    // rebuild：从 objects 重建 views/conflicts
    await checkAsync('rebuild.recompute_views', async () => {
      const repo = path.join(tmp, 'repo-rebuild');
      const state = path.join(tmp, 'state-rebuild');
      const mk = (dev, at, next) => makeEnvelope({
        kind: 'auto.next',
        namespace: { deviceId: dev, scope: 'shared', project: null },
        key: 'rb-1',
        value: { at, next },
        at,
      });
      writeObjects(repo, 'dev-a', [mk('dev-a', '2026-01-01T00:00:00.000Z', 'a')]);
      writeObjects(repo, 'dev-b', [mk('dev-b', '2026-01-02T00:00:00.000Z', 'b')]);
      const cfgCtx = { paths: { syncDataDir: repo, dataDir: repo, stateDir: state } };
      let line = '';
      const rc = await runRebuild({ cfgCtx, args: { json: true }, say: (s) => { line = s; }, warn: () => {} });
      const payload = JSON.parse(line);
      assert(rc === 0 && payload.ok === true, 'rebuild rc=0');
      assert(payload.views === 1 && payload.written === 1, `views=${payload.views} written=${payload.written}`);
      assert(payload.conflicts === 1 && fs.existsSync(path.join(state, 'conflicts', 'auto.next', 'rb-1.json')));
      assert(fs.existsSync(path.join(state, 'views', 'auto.next', 'rb-1.json')));
      assert(!fs.existsSync(path.join(repo, 'views')), 'views must not be written into data repo');
    }, results);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
  const failed = results.filter((r) => !r.ok);
  if (args.json) {
    say(JSON.stringify({ ok: failed.length === 0, total: results.length, failed: failed.length, results }, null, 1));
  } else {
    for (const r of results) say(`${r.ok ? 'PASS' : 'FAIL'} ${r.name}${r.error ? ` (${r.error})` : ''}`);
    say(`selftest: ${results.length - failed.length}/${results.length} passed`);
  }
  return failed.length ? 1 : 0;
}
