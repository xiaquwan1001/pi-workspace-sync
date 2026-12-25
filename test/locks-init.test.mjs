import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { acquireLock, LockBusyError, withLock } from '../src/core/locks.mjs';
import { loadConfig } from '../src/core/config.mjs';
import { runInit } from '../src/core/commands/init.mjs';
import { runDoctor } from '../src/core/commands/doctor.mjs';
import { runSelftest } from '../src/core/selftest.mjs';

function tmpHome(name) {
  return fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), `pws-${name}-`));
}

test('locks: acquire, busy, stale cleanup, release', () => {
  const dir = tmpHome('locks');
  const stateDir = path.join(dir, 'state');
  const release = acquireLock(stateDir, 'sync', 'test');
  assert.equal(fs.existsSync(path.join(stateDir, 'sync.lock')), true);
  assert.throws(() => acquireLock(stateDir, 'sync', 'test'), LockBusyError);
  release();
  assert.equal(fs.existsSync(path.join(stateDir, 'sync.lock')), false);

  fs.writeFileSync(path.join(stateDir, 'stale.lock'), JSON.stringify({ pid: 999999999 }));
  const r2 = withLock(stateDir, 'stale', 'test', () => 'ok');
  assert.equal(r2, 'ok');
  assert.equal(fs.existsSync(path.join(stateDir, 'stale.lock')), false);
});

test('init + doctor write skeleton in temp home (v2 paths)', async () => {
  const home = tmpHome('init');
  const cfgCtx = loadConfig({ home, hostname: 'pc', env: { HOME: home }, cwd: home });
  const logs = [];
  const rc = await runInit({ cfgCtx, args: {}, say: (s) => logs.push(String(s)) });
  assert.equal(rc, 0);
  assert.ok(fs.existsSync(path.join(home, '.config', 'pi-workspace-sync', 'config.toml')));
  assert.equal(fs.existsSync(path.join(home, '.config', 'pi-workspace-sync', 'lanes.tsv')), false);
  const freshCtx = loadConfig({ home, hostname: 'pc', env: { HOME: home }, cwd: home });
  const dlogs = [];
  const drc = await runDoctor({ cfgCtx: freshCtx, args: { json: true }, say: (s) => dlogs.push(String(s)) });
  assert.equal(drc, 0);
  const dout = JSON.parse(dlogs.join('\n'));
  assert.equal(dout.checks.find((c) => c.name === 'state_dir_separate').ok, true);
  assert.equal(dout.checks.find((c) => c.name === 'config_file').ok, true);
  assert.equal(dout.checks.find((c) => c.name === 'legacy_config_migration').ok, true);
  assert.equal(dout.config_legacy, false);
});

test('selftest passes', async () => {
  const logs = [];
  const rc = await runSelftest({ args: { json: true }, say: (s) => logs.push(String(s)) });
  assert.equal(rc, 0);
  const out = JSON.parse(logs.join('\n'));
  assert.equal(out.ok, true);
  assert.equal(out.failed, 0);
});
