import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  DEFAULTS,
  ENV_MAP,
  LEGACY_ENV_MAP,
  OBJECT_SCHEMA,
  PROTOCOL_VERSION,
  resolveHostId,
  validateConfig,
  validateStatus,
  validateSummary,
} from '../src/protocol/index.mjs';
import { loadConfig } from '../src/core/config.mjs';

function tmpHome(name) {
  const dir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), `pws-${name}-`));
  return dir;
}

test('protocol basics', () => {
  assert.equal(PROTOCOL_VERSION, 2);
  assert.equal(OBJECT_SCHEMA, 'pi-workspace-sync/v1');
  assert.equal(DEFAULTS.schedule.sync_every_min, 10);
  assert.equal(DEFAULTS.hub, undefined);
  assert.equal(resolveHostId({ raw: 'xuqianhui.lan', hosts: { pc: { aliases: ['xuqianhui'] } } }), 'pc');
  assert.equal(validateConfig({
    device: { id: 'dev-1', aliases: [] },
    sync: { objects_max_kb: 256 },
  }).ok, true);
  assert.equal(validateConfig({ sync: { objects_max_kb: 0 } }).ok, false);
  assert.equal(validateStatus({ version: 1, host: 'a', at: 't', repos: [] }).ok, true);
  assert.equal(validateSummary({ version: 1, peer: 'b', date: '2026-01-01' }).ok, true);
  assert.equal(validateStatus({ version: 99 }).ok, false);

  // 旧键容忍但标 deprecated
  const dep = validateConfig({ host: 'a', peer: 'b', hosts: { a: { aliases: [] }, b: {} }, save: { max_file_mb: 10 } });
  assert.equal(dep.ok, true);
  assert.ok(dep.warnings.some((w) => w.startsWith('deprecated key: host')));
  assert.ok(dep.warnings.some((w) => w.startsWith('deprecated key: save.max_file_mb')));
});

test('config precedence: CLI > PWS env > legacy env > file > default', () => {
  const home = tmpHome('precedence');
  const cfgDir = path.join(home, '.config', 'pi-workspace-sync');
  fs.mkdirSync(cfgDir, { recursive: true });
  fs.writeFileSync(path.join(cfgDir, 'config.toml'), [
    '[device]',
    'id = "dev-file"',
    '[schedule]',
    'sync_every_min = 12',
    '[data]',
    'remote = "file-remote"',
    '',
  ].join('\n'));
  const ctx = loadConfig({
    home,
    hostname: 'unknown',
    env: {
      HOME: home,
      PWS_HOST: 'env-host',
      PI_RELAY_HOST: 'legacy-env-host',
      PWS_STATE_DIR: path.join(home, 'state-env'),
      PI_RELAY_UNIT_DIR: path.join(home, 'legacy-units'),
      PWS_UNIT_DIR: path.join(home, 'units'),
    },
    argv: { host: 'cli-host' },
    cwd: home,
  });
  assert.equal(ctx.host, 'cli-host');
  assert.equal(ctx.sources.host, 'cli');
  assert.equal(ctx.deviceId, 'dev-file');
  assert.equal(ctx.config.schedule.sync_every_min, 12);
  assert.equal(ctx.paths.unitDir, path.join(home, 'units'));
  assert.deepEqual(ctx.warnings.filter((w) => w.includes('schedule.')), []);
  assert.equal(ctx.config.data.remote, 'file-remote');
  assert.equal(ctx.paths.stateDir, path.join(home, 'state-env'));
  assert.equal(ctx.sources['state.dir'], 'env');
  assert.notEqual(path.resolve(ctx.paths.stateDir), path.resolve(ctx.paths.dataDir));

  // PWS_* 优先于旧 PI_RELAY_*
  const pwsWins = loadConfig({
    home,
    hostname: 'h',
    env: { HOME: home, PWS_HOST: 'pws-host', PI_RELAY_HOST: 'legacy-host' },
    cwd: home,
  });
  assert.equal(pwsWins.host, 'pws-host');
  assert.equal(ENV_MAP.PWS_HOST, 'host');
});

test('legacy env mapping and new XDG defaults', () => {
  const home = tmpHome('legacy');
  const ctx = loadConfig({
    home,
    hostname: 'h',
    env: { HOME: home, PI_RELAY_DIR: path.join(home, 'old-relay') },
    cwd: home,
  });
  assert.equal(ctx.config.data.repo_dir, path.join(home, 'old-relay'));
  assert.equal(ctx.sources['data.repo_dir'], 'env');
  assert.equal(LEGACY_ENV_MAP.PI_RELAY_DIR, 'data.repo_dir');
  const ctx2 = loadConfig({ home, hostname: 'h', env: { HOME: home }, cwd: home });
  assert.equal(ctx2.paths.dataDir, path.join(home, '.local', 'share', 'pi-workspace-sync', 'repo'));
  assert.equal(ctx2.paths.syncDataDir, path.join(home, '.local', 'share', 'pi-workspace-sync', 'repo'));
  assert.equal(ctx2.paths.stateDir, path.join(home, '.local', 'state', 'pi-workspace-sync'));
  assert.equal(ctx2.paths.inboxDir, path.join(home, '.cache', 'pi-workspace-sync', 'inbox'));
  assert.equal(ctx2.paths.configDir, path.join(home, '.config', 'pi-workspace-sync'));
});

test('legacy config dir read-only fallback with flag', () => {
  const home = tmpHome('legacycfg');
  const oldDir = path.join(home, '.config', 'pi-relay');
  fs.mkdirSync(oldDir, { recursive: true });
  fs.writeFileSync(path.join(oldDir, 'config.toml'), [
    '[device]', 'id = "dev-old-cfg"',
    '[data]', 'repo_dir = "~/pi-relay"',
    '[sync]', 'repo_dir = "~/pi-relay"',
  ].join('\n'));
  const ctx = loadConfig({ home, hostname: 'h', env: { HOME: home }, cwd: home });
  assert.equal(ctx.configLegacy, true);
  assert.equal(ctx.deviceId, 'dev-old-cfg');
  assert.equal(ctx.paths.legacyDir, path.join(home, 'pi-relay'));
  assert.equal(ctx.paths.dataDir, ctx.paths.defaultDataDir);
  assert.equal(ctx.paths.syncDataDir, ctx.paths.defaultDataDir);
  assert.equal(ctx.configPath, path.join(oldDir, 'config.toml'));
  assert.equal(ctx.configDir, path.join(home, '.config', 'pi-workspace-sync'));
});
