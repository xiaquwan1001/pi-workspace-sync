import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { main, parseArgv } from '../bin/pws.mjs';
import { commitOwn } from '../src/core/publish.mjs';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const V2_COMMANDS = ['init', 'doctor', 'status', 'sync', 'export', 'import', 'resolve', 'rebuild', 'pullself', 'selftest'];
const REMOVED_COMMANDS = ['save', 'harvest', 'take', 'close', 'inbox', 'install'];

function tmpHome(name) {
  return fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), `pws-${name}-`));
}

function testEnv(home, extra = {}) {
  return { HOME: home, ...extra };
}

async function runCli(argv, home, extraEnv = {}) {
  const out = [];
  const errs = [];
  const rc = await main(argv, {
    say: (s) => out.push(String(s)),
    warn: (s) => errs.push(String(s)),
    env: testEnv(home, extraEnv),
  });
  return { rc, out: out.join('\n'), err: errs.join('\n') };
}

test('parseArgv: v2 选项与过滤器别名', () => {
  const a = parseArgv([
    'sync', '--kind', 'auto.next', '--adapter', 'auto-next',
    '--pull-only', '--push-only', '--no-net', '--list', '--all',
    '--out', '-', '--from', '/tmp/objs', '--pick', 'remote', '--key', 'k1', '-n', '--json',
  ]);
  assert.equal(a._[0], 'sync');
  assert.equal(a.kind, 'auto.next');
  assert.equal(a.adapter, 'auto-next');
  assert.equal(a.out, '-');
  assert.equal(a.from, '/tmp/objs');
  assert.equal(a.pick, 'remote');
  assert.equal(a.key, 'k1');
  assert.equal(a.pullOnly, true);
  assert.equal(a.pushOnly, true);
  assert.equal(a.noNet, true);
  assert.equal(a.list, true);
  assert.equal(a.all, true);
  assert.equal(a.dryRun, true);
  assert.equal(a.json, true);

  const b = parseArgv(['init', '--dry-run', '--config-dir', '/tmp/c', '--host', 'pc', '--install', '--entry', 'custom-pws']);
  assert.equal(b.dryRun, true);
  assert.equal(b.configDir, '/tmp/c');
  assert.equal(b.host, 'pc');
  assert.equal(b.install, true);
  assert.equal(b.entry, 'custom-pws');
  assert.equal(parseArgv(['sync', '--adapters=auto-next']).adapters, 'auto-next');
  assert.equal(parseArgv(['import', '--kinds', 'auto.next', '--keys=k1']).keys, 'k1');
  assert.equal(parseArgv(['status', '--pull']).pull, true);
  assert.equal(parseArgv(['status']).dryRun, undefined);

  assert.throws(() => parseArgv(['resolve', '--pick']), /缺少值/);
  assert.throws(() => parseArgv(['sync', '--kind', '--no-pull']), /缺少值/);
  assert.throws(() => parseArgv(['sync', '--', '--no-pull']), /位置参数/);
});

test('旧 Relay 和未知长选项在读取配置前拒绝，包括内联值', async (t) => {
  const home = tmpHome('removed-options');
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  for (const opt of [
    '--auto', '--publish', '--github', '--probe', '--raise-cap', '--no-pull', '--inject-mustdo',
    '--no-night', '--with-sync', '--enable', '--role', '--reason', '--repo', '--lane', '--window',
    '--limit', '--only', '--peer', '--unknown-option',
  ]) {
    const res = await runCli(['init', '--install', opt], home, { PWS_CONFIG: path.join(home, 'missing') });
    assert.equal(res.rc, 2, opt);
    assert.ok(res.err.includes(opt), res.err);
    assert.match(res.err, /Relay.*pws --help/);
    assert.throws(() => parseArgv([`${opt}=false`, 'sync']), /Relay/);
  }
  assert.deepEqual(fs.readdirSync(home), []);
});

test('sync 拒绝 --no-pull 和 --inject-mustdo，不写文件也不调 git', (t) => {
  const home = tmpHome('relay-no-io');
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const repo = path.join(home, 'repo');
  fs.mkdirSync(path.join(repo, '.git'), { recursive: true });
  fs.writeFileSync(path.join(home, 'git'), '#!/bin/sh\n: > "$HOME/git-called"\nexit 1\n', { mode: 0o755 });
  const env = { HOME: home, PATH: home, PWS_DEVICE_ID: 'dev-a', PWS_SYNC_DATA_DIR: repo };
  const before = fs.readdirSync(home, { recursive: true }).sort();
  for (const opt of ['--no-pull', '--inject-mustdo=true']) {
    const res = spawnSync(process.execPath, [path.join(import.meta.dirname, '../bin/pws.mjs'), 'sync', opt], {
      env, encoding: 'utf8', timeout: 10000,
    });
    assert.equal(res.status, 2, res.stderr);
    assert.equal(res.stdout, '');
    assert.match(res.stderr, /Relay/);
    if (opt === '--no-pull') assert.match(res.stderr, /拉取和推送.*--no-net/);
    assert.deepEqual(fs.readdirSync(home, { recursive: true }).sort(), before);
  }
});

test('--help 定位「pi 工作状态同步」并列出 v2 命令与选项（无 relay 命令）', async () => {
  const home = tmpHome('help');
  const { rc, out } = await runCli(['init', '--help'], home);
  assert.equal(rc, 0);
  const bare = await runCli(['--help'], home);
  assert.equal(bare.rc, 0);
  assert.equal(bare.out, out);
  assert.equal((await runCli([], home)).rc, 2, '省略命令且未请求帮助时仍报用法错误');
  assert.match(out, /协议 v2/);
  assert.match(out, /pi 工作状态同步/);
  for (const cmd of V2_COMMANDS) {
    assert.match(out, new RegExp(`^\\s+${cmd}\\s`, 'm'), `usage 缺少命令 ${cmd}`);
  }
  for (const cmd of REMOVED_COMMANDS) {
    assert.equal(new RegExp(`^\\s+${cmd}\\s`, 'm').test(out), false, `usage 不应列出旧命令 ${cmd}`);
  }
  for (const opt of ['--kind', '--adapter', '--out', '--from', '--pick', '--list', '--all', '--pull', '--pull-only', '--push-only', '--no-net', '--install']) {
    assert.ok(out.includes(opt), `usage 缺少选项 ${opt}`);
  }
});

test('未知/旧命令（save/inbox/install 等）返回 rc=2', async () => {
  const home = tmpHome('removed');
  for (const cmd of REMOVED_COMMANDS) {
    const res = await runCli([cmd], home);
    assert.equal(res.rc, 2, `${cmd} 应被移除（rc=2）`);
    assert.match(res.err, /未知命令/);
  }
});

test('init 两次（幂等）保留 device.id，配置为 v2 段与 branch sync/v1', async () => {
  const home = tmpHome('init-contract');
  const first = await runCli(['init', '--json'], home);
  assert.equal(first.rc, 0, first.err);
  const out1 = JSON.parse(first.out);
  assert.match(out1.device_id, UUID_RE);
  assert.equal(out1.epoch, 1);
  const configPath = path.join(home, '.config', 'pi-workspace-sync', 'config.toml');
  assert.equal(out1.config_path, configPath);
  assert.equal(out1.data_dir, path.join(home, '.local', 'share', 'pi-workspace-sync', 'repo'));

  const text1 = fs.readFileSync(configPath, 'utf8');
  assert.match(text1, /^\[device\]$/m);
  assert.ok(text1.includes(`id = "${out1.device_id}"`));
  assert.match(text1, /^branch = "sync\/v1"$/m);
  for (const section of ['[device]', '[data]', '[state]', '[sync]', '[writeback]', '[pi]', '[legacy]', '[schedule]']) {
    assert.ok(text1.includes(section), `模板缺少 ${section}`);
  }
  for (const removed of ['[lanes]', '[registry]', '[hub]', '[ssh]', '[save]', '[harvest]']) {
    assert.equal(text1.includes(removed), false, `模板不应含旧段 ${removed}`);
  }
  assert.ok(text1.includes('sync_every_min'));
  // 数据仓目录已 git init 到 sync/v1，且 epoch 落在数据仓 sync/ 下
  assert.ok(fs.existsSync(path.join(out1.data_dir, '.git')));
  assert.match(fs.readFileSync(path.join(out1.data_dir, '.git', 'HEAD'), 'utf8'), /refs\/heads\/sync\/v1/);
  const epochFile = path.join(out1.data_dir, 'sync', `epoch-${out1.device_id}.json`);
  assert.equal(JSON.parse(fs.readFileSync(epochFile, 'utf8')).epoch, 1);

  const second = await runCli(['init', '--json'], home);
  assert.equal(second.rc, 0, second.err);
  const out2 = JSON.parse(second.out);
  assert.equal(out2.device_id, out1.device_id);
  assert.equal(out2.epoch, 1);
  assert.equal(out2.created.config, false);
  assert.equal(fs.readFileSync(configPath, 'utf8'), text1);

  const third = await runCli(['init'], home);
  assert.equal(third.rc, 0, third.err);
  assert.equal(fs.readFileSync(configPath, 'utf8'), text1);
});

test('init --dry-run 不写盘', async () => {
  const home = tmpHome('init-dry');
  const { rc, out } = await runCli(['init', '--dry-run', '--json'], home);
  assert.equal(rc, 0);
  const parsed = JSON.parse(out);
  assert.equal(parsed.dry_run, true);
  assert.equal(fs.existsSync(path.join(home, '.config', 'pi-workspace-sync', 'config.toml')), false);
  assert.equal(fs.existsSync(parsed.data_dir), false);
});

test('init --install --dry-run 打印 pws-*.timer 单元且不写单元文件', async () => {
  const home = tmpHome('init-install');
  const { rc, out, err } = await runCli(['init', '--install', '--dry-run'], home);
  assert.equal(rc, 0, err);
  assert.ok(out.includes('pws-sync.service'));
  assert.ok(out.includes('pws-sync.timer'));
  assert.equal(out.match(/^ExecStart=/gm)?.length, 1);
  assert.match(out, /^ExecStart=.* sync$/m);
  assert.doesNotMatch(out, /ExecStartPre=|pullself/);
  assert.match(out, /Environment=PWS_HOST=/);
  assert.equal(fs.existsSync(path.join(home, '.config', 'systemd', 'user', 'pws-sync.service')), false);
  const parsed = JSON.parse((await runCli(['init', '--install', '--dry-run', '--json'], home)).out);
  assert.equal(parsed.install.print_only, true);
  assert.equal(parsed.install.units[0].name, 'pws-sync');
});

test('sync 禁用 node:sqlite 时标明采集不完整，不调用外部 sqlite3', (t) => {
  const home = tmpHome('no-sqlite');
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const dir = path.join(home, '.pi', 'agent', 'state', 'taskboard');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'board.db'), '');
  fs.writeFileSync(path.join(home, 'sqlite3'), '#!/bin/sh\n: > "$HOME/cli-called"\n', { mode: 0o755 });
  const run = (...args) => spawnSync(process.execPath, [
    '--no-experimental-sqlite', path.join(import.meta.dirname, '../bin/pws.mjs'),
    'sync', '--no-net', '--adapter', 'taskboard', ...args,
  ], { env: { HOME: home, PATH: home, PWS_DEVICE_ID: 'dev-a' }, encoding: 'utf8', timeout: 10000 });
  const text = run();
  assert.equal(text.status, 0, text.stderr);
  assert.match(text.stdout, /^PARTIAL sync /);
  assert.match(text.stderr, /taskboard=error/);
  const json = run('--json');
  assert.equal(json.status, 0, json.stderr);
  const result = JSON.parse(json.stdout);
  assert.equal(result.adapter_status.taskboard.status, 'error');
  assert.deepEqual(result.complete_kinds, []);
  assert.equal(result.deleted, 0);
  assert.equal(fs.existsSync(path.join(home, 'cli-called')), false);
});

test('doctor --json 输出 device/四分离路径/legacy 与体检项', async () => {
  const home = tmpHome('doctor-contract');
  const init = JSON.parse((await runCli(['init', '--json'], home)).out);
  const { rc, out } = await runCli(['doctor', '--json'], home);
  assert.equal(rc, 0);
  const doc = JSON.parse(out);
  assert.match(doc.device.id, UUID_RE);
  assert.equal(doc.device.id, init.device_id);
  assert.ok(Array.isArray(doc.device.aliases));
  assert.ok(doc.device.source);
  for (const key of ['config_root', 'data_dir', 'sync_data_dir', 'state_dir', 'inbox_dir', 'legacy_dir', 'unit_dir']) {
    assert.equal(typeof doc.paths[key], 'string', `paths.${key} 缺失`);
    assert.ok(doc.paths[key].length > 0);
  }
  assert.notEqual(path.resolve(doc.paths.state_dir), path.resolve(doc.paths.data_dir));
  assert.equal(doc.legacy.repo_dir, doc.paths.legacy_dir);
  assert.equal(doc.legacy.readable, false);
  assert.equal(doc.config_legacy, false);
  assert.ok(doc.adapters.count >= 6);
  assert.ok(doc.adapters.enabled.includes('auto-next'));
  const check = (name) => doc.checks.find((c) => c.name === name);
  assert.equal(check('device_id_set').ok, true);
  assert.equal(check('state_dir_separate').ok, true);
  assert.equal(check('legacy_config_migration').ok, true);
  assert.equal(check('config_deprecated').ok, true);
  assert.equal(check('object_schema').ok, true);
  assert.ok(check('hardcode_gate'));

  const human = await runCli(['doctor'], home);
  assert.equal(human.rc, 0);
  assert.ok(human.out.includes(init.device_id));
  assert.ok(human.out.includes('pws doctor'));
});

test('doctor 在缺少 device.id 时仍给稳定结构（device_id_set 红）', async () => {
  const home = tmpHome('doctor-nodevice');
  const { rc, out } = await runCli(['doctor', '--json'], home);
  assert.equal(rc, 0);
  const doc = JSON.parse(out);
  assert.equal(doc.device.id, '');
  assert.equal(doc.ok, false);
  assert.equal(doc.checks.find((c) => c.name === 'device_id_set').ok, false);
  for (const key of ['config_root', 'data_dir', 'state_dir', 'inbox_dir', 'legacy_dir']) {
    assert.equal(typeof doc.paths[key], 'string');
  }
});

test('doctor 读旧配置时标 legacy_config_migration=false 且列出 deprecated 配置键', async () => {
  const home = tmpHome('doctor-legacycfg');
  const oldDir = path.join(home, '.config', 'pi-relay');
  fs.mkdirSync(oldDir, { recursive: true });
  fs.writeFileSync(path.join(oldDir, 'config.toml'), [
    '[device]',
    'id = "dev-legacy"',
    '[hosts.pc]',
    'aliases = []',
    '[save]',
    'max_file_mb = 10',
    '[schedule]',
    'role = "peer"',
    'entry = "old-relay"',
    'save_every_min = 42',
    'sync_every_min = 17',
    '',
  ].join('\n'));
  const { rc, out } = await runCli(['doctor', '--json'], home);
  assert.equal(rc, 0);
  const doc = JSON.parse(out);
  assert.equal(doc.config_legacy, true);
  assert.equal(doc.legacy_config_path, path.join(oldDir, 'config.toml'));
  assert.equal(doc.checks.find((c) => c.name === 'legacy_config_migration').ok, false);
  assert.ok(doc.deprecated.includes('deprecated key: hosts'));
  assert.ok(doc.deprecated.includes('deprecated key: save.max_file_mb'));
  assert.equal(doc.checks.find((c) => c.name === 'config_deprecated').ok, false);
  assert.deepEqual(doc.validation.warnings.filter((w) => w.includes('schedule.')), [
    'deprecated key: schedule.role', 'deprecated key: schedule.entry', 'deprecated key: schedule.save_every_min',
  ]);
  const units = await runCli(['init', '--install', '-n', '--entry', 'custom-pws'], home);
  assert.equal(units.rc, 0, units.err);
  assert.match(units.out, /ExecStart=custom-pws sync/);
  assert.match(units.out, /OnCalendar=\*:0\/17/);
  assert.doesNotMatch(units.out, /old-relay/);
});

test('status --json 纯本地输出 objects/manifests/devices/conflicts/legacy（无 hub/peer）', async () => {
  const home = tmpHome('status-contract');
  const init = JSON.parse((await runCli(['init', '--json'], home)).out);
  const { rc, out } = await runCli(['status', '--json'], home);
  assert.equal(rc, 0);
  const st = JSON.parse(out);
  assert.equal(typeof st.host, 'string');
  assert.equal(st.device_id, init.device_id);
  assert.equal(st.sync_data_dir, init.data_dir);
  assert.equal(st.config_path, init.config_path);
  assert.deepEqual(st.objects, { by_kind: {}, devices: [], count: 0, by_device: {} });
  assert.deepEqual(st.manifests, { count: 0, by_device: {} });
  assert.deepEqual(st.devices, []);
  assert.equal(st.views.count, 0);
  assert.equal(st.views.conflicts, 0);
  assert.deepEqual(st.conflicts, []);
  assert.equal(st.manifest.seq, 0);
  assert.equal(st.manifest.epoch, 1);
  assert.ok(Array.isArray(st.adapters.enabled));
  assert.equal(st.legacy.repo_dir, path.join(home, 'pi-relay'));
  assert.equal(st.legacy.readable, false);
  assert.equal(st.hub, undefined);
  assert.equal(st.peer_state, undefined);
  assert.equal(st.lanes, undefined);

  // 数据仓里落一个对象 + manifest + view + conflict，status 只读盘算
  const objDir = path.join(init.data_dir, 'objects', 'auto.next', init.device_id);
  fs.mkdirSync(objDir, { recursive: true });
  fs.writeFileSync(path.join(objDir, 'k1.json'), '{}');
  const stateViews = path.join(home, '.local', 'state', 'pi-workspace-sync', 'views', 'auto.next');
  fs.mkdirSync(stateViews, { recursive: true });
  fs.writeFileSync(path.join(stateViews, 'k1.json'), '{}');
  assert.equal(fs.existsSync(path.join(init.data_dir, 'views')), false);
  fs.writeFileSync(path.join(init.data_dir, 'sync', `manifest-${init.device_id}.json`), JSON.stringify({ seq: 3, updatedAt: '2026-01-01T00:00:00Z' }));
  const conflictDir = path.join(home, '.local', 'state', 'pi-workspace-sync', 'conflicts', 'auto.next');
  fs.mkdirSync(conflictDir, { recursive: true });
  fs.writeFileSync(path.join(conflictDir, 'k1.json'), JSON.stringify({ schema: 'pi-workspace-sync/conflict/v1', kind: 'auto.next', key: 'k1', strategy: 'lww' }));
  const st2 = JSON.parse((await runCli(['status', '--json'], home)).out);
  assert.deepEqual(st2.objects.by_kind, { 'auto.next': 1 });
  assert.deepEqual(st2.objects.devices, [init.device_id]);
  assert.equal(st2.objects.count, 1);
  assert.equal(st2.views.count, 1);
  assert.equal(st2.views.conflicts, 1);
  assert.equal(st2.conflicts.length, 1);
  assert.equal(st2.conflicts[0].key, 'k1');
  assert.equal(st2.manifest.seq, 3);
  assert.equal(st2.devices.length, 1);
  assert.equal(st2.devices[0].device_id, init.device_id);
  assert.equal(st2.devices[0].objects, 1);
  assert.equal(st2.devices[0].manifest.seq, 3);
});

test('status --json 在无数据仓/无目录时不报错', async () => {
  const home = tmpHome('status-empty');
  const { rc, out } = await runCli(['status', '--json'], home);
  assert.equal(rc, 0);
  const st = JSON.parse(out);
  assert.deepEqual(st.objects, { by_kind: {}, devices: [], count: 0, by_device: {} });
  assert.equal(st.manifest.seq, 0);
  assert.equal(st.legacy.readable, false);
});

test('writeback.allow 非空仍发布只读能力，import 只预览、正式拒绝且不改宿主', async (t) => {
  const home = tmpHome('import-refused');
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const cfgDir = path.join(home, '.config', 'pi-workspace-sync');
  fs.mkdirSync(cfgDir, { recursive: true });
  fs.writeFileSync(path.join(cfgDir, 'config.toml'), '[device]\nid = "dev-a"\n[writeback]\nallow = ["auto.next"]\n');
  const init = JSON.parse((await runCli(['init', '--json'], home)).out);
  const target = path.join(home, '.pi', 'agent', 'state', 'auto', 'next', 'item.json');
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const manifest = path.join(init.data_dir, 'sync', 'manifest-dev-a.json');
  fs.writeFileSync(manifest, JSON.stringify({ capabilities: { writeback: true } }));
  const blocked = await runCli(['sync', '--no-net', '--adapter', 'auto-next'], home);
  assert.equal(blocked.rc, 3);
  assert.match(blocked.err, /device-baseline.*人工/);
  // 明确造旧仓，核对已知空源并人工建立基线；不允许认领任意未跟踪水位。
  assert.equal(commitOwn(init.data_dir, 'dev-a', 'legacy').committed, true);
  const aligned = JSON.parse((await runCli(['sync', '--no-net', '--adapter', 'auto-next', '--json'], home)).out);
  assert.equal(aligned.commit.committed, false);
  assert.equal(JSON.parse(fs.readFileSync(manifest)).capabilities.writeback, true);
  fs.writeFileSync(path.join(path.dirname(aligned.views_dir), 'device-base-dev-a.json'), JSON.stringify(aligned.baseline.review));
  fs.writeFileSync(target, '{"next":"source"}');
  const sync = await runCli(['sync', '--no-net', '--adapter', 'auto-next', '--json'], home);
  assert.equal(sync.rc, 0, sync.err || sync.out);
  assert.equal(JSON.parse(sync.out).no_net, true);
  assert.equal(JSON.parse(fs.readFileSync(manifest)).capabilities.writeback, false);

  const local = '{"next":"keep-local"}';
  fs.writeFileSync(target, local);
  const { rc, out } = await runCli(['import', '--json'], home);
  assert.equal(rc, 1);
  const res = JSON.parse(out);
  assert.equal(res.ok, false);
  assert.equal(res.refused, true);
  assert.match(String(res.reason), /read-only-mirror/);
  assert.equal(fs.readFileSync(target, 'utf8'), local);

  const dry = await runCli(['import', '--dry-run', '--json'], home);
  assert.equal(dry.rc, 0);
  const dryRes = JSON.parse(dry.out);
  assert.equal(dryRes.dry_run, true);
  assert.equal(dryRes.refused, false);
  for (const payload of [res, dryRes]) {
    assert.deepEqual(payload.writableKinds, []);
    assert.equal(payload.would_apply.length, 1);
    assert.equal(payload.would_apply[0].target, target);
    assert.equal(payload.would_apply[0].writable, false);
  }
  assert.equal(fs.readFileSync(target, 'utf8'), local);
});
