import test from 'node:test';
import assert from 'node:assert/strict';
import {
  COMMANDS,
  DEFAULTS,
  ENV_MAP,
  EXIT,
  KINDS,
  LEGACY_ENV_MAP,
  OBJECT_SCHEMA,
  REDACT_DENY_KEYS,
  canonicalize,
  makeEnvelope,
  objectHash,
  resolveDeviceIdentity,
  validateConfig,
  validateObject,
} from '../src/protocol/index.mjs';

const NS = { deviceId: 'device-uuid-1', scope: 'shared', project: null };

function envelope(overrides = {}) {
  return makeEnvelope({
    kind: 'auto.next',
    namespace: NS,
    key: 'session-1',
    rev: { seq: 0, at: '2026-12-22T00:00:00.000Z', baseHash: null, origin: 'device-uuid-1' },
    value: { sessionId: 'session-1', next: 'ship', todo: [] },
    ...overrides,
  });
}

test('objects: canonicalize sorts keys recursively without whitespace', () => {
  const a = canonicalize({ b: 1, a: { y: 2, x: 1 }, list: [{ z: 1, a: 2 }] });
  assert.equal(a, '{"a":{"x":1,"y":2},"b":1,"list":[{"a":2,"z":1}]}');
  assert.equal(a.includes(' '), false);
  assert.equal(canonicalize({ a: [2, 1] }), '{"a":[2,1]}');
  assert.equal(canonicalize(null), 'null');
  assert.equal(canonicalize('x'), '"x"');
});

test('objects: objectHash is stable across key insertion order', () => {
  const h1 = objectHash({ b: 1, a: { y: 2, x: 1 } });
  const h2 = objectHash({ a: { x: 1, y: 2 }, b: 1 });
  assert.equal(h1, h2);
  assert.match(h1, /^sha256:[0-9a-f]{64}$/);
  assert.notEqual(objectHash({ a: 1 }), objectHash({ a: 2 }));
});

test('objects: makeEnvelope produces a valid envelope with matching hash', () => {
  const env = envelope();
  assert.equal(env.schema, OBJECT_SCHEMA);
  assert.equal(env.kind, 'auto.next');
  assert.equal(env.hash, objectHash(env.value));
  assert.equal(env.tombstone, false);
  assert.deepEqual(env.rev, { seq: 0, at: '2026-12-22T00:00:00.000Z', baseHash: null, origin: 'device-uuid-1' });
  const res = validateObject(env);
  assert.equal(res.ok, true, res.errors.join('; '));
  // makeEnvelope 默认 rev 由 namespace.deviceId 填 origin
  const auto = makeEnvelope({ kind: 'auto.next', namespace: NS, key: 'k', value: { a: 1 } });
  assert.equal(auto.rev.origin, 'device-uuid-1');
  assert.equal(validateObject(auto).ok, true);
});

test('objects: value key order does not affect hash or validity', () => {
  const v1 = { a: 1, nested: { b: 2, c: 3 } };
  const v2 = { nested: { c: 3, b: 2 }, a: 1 };
  const e1 = envelope({ value: v1 });
  const e2 = envelope({ value: v2 });
  assert.equal(e1.hash, e2.hash);
  assert.equal(validateObject(e1).ok, true);
  assert.equal(validateObject(e2).ok, true);
});

test('objects: validateObject rejects malformed envelopes (negative)', () => {
  const cases = [
    ['unknown kind', () => envelope({ kind: 'no.such.kind' })],
    ['wrong schema', () => ({ ...envelope(), schema: 'pi-workspace-sync/v2' })],
    ['missing schema', () => { const e = envelope(); delete e.schema; return e; }],
    ['hash mismatch', () => ({ ...envelope(), value: { sessionId: 'session-1', next: 'tampered' } })],
    ['missing hash', () => { const e = envelope(); delete e.hash; return e; }],
    ['missing namespace', () => { const e = envelope(); delete e.namespace; return e; }],
    ['missing namespace.deviceId', () => ({ ...envelope(), namespace: { scope: 'shared' } })],
    ['empty namespace.deviceId', () => ({ ...envelope(), namespace: { deviceId: '  ', scope: 'shared' } })],
    ['empty key', () => envelope({ key: '' })],
    ['key too long', () => envelope({ key: 'k'.repeat(201) })],
    ['value contains pid', () => envelope({ value: { pid: 1234, name: 'x' } })],
    ['value contains token', () => envelope({ value: { token: 'abc', name: 'x' } })],
    ['value contains nested denied key', () => envelope({ value: { meta: { inner: { fromPid: 7 } } } })],
    ['value contains denied key case-insensitively', () => envelope({ value: { Meta: { Token: 'abc' } } })],
    ['value contains dev/ino', () => envelope({ value: { dev: 66306, ino: 33444866 } })],
    ['value is not an object', () => envelope({ value: 'just-a-string' })],
    ['object is null', () => null],
  ];
  for (const [name, build] of cases) {
    const res = validateObject(build());
    assert.equal(res.ok, false, `${name} should be rejected`);
    assert.ok(Array.isArray(res.errors) && res.errors.length > 0, `${name} should carry errors`);
  }
  // 阴性对照：合法信封确实通过
  assert.equal(validateObject(envelope()).ok, true);
});

test('objects: size limit defaults to 256KB and honors opts.maxBytes', () => {
  const bigValue = { blob: 'x'.repeat(300 * 1024) };
  const big = envelope({ value: bigValue });
  const rejected = validateObject(big);
  assert.equal(rejected.ok, false);
  assert.ok(rejected.errors.some((e) => /too large/.test(e)), rejected.errors.join('; '));

  const midValue = { blob: 'x'.repeat(2048) };
  const mid = envelope({ value: midValue });
  assert.equal(validateObject(mid, { maxBytes: 1024 }).ok, false);
  assert.equal(validateObject(mid, { maxBytes: 4096 }).ok, true);
  assert.equal(validateObject(mid).ok, true);

  const limit = 256 * 1024;
  const overhead = Buffer.byteLength(canonicalize({ blob: '' }), 'utf8');
  const atLimit = { blob: 'x'.repeat(limit - overhead) };
  const overLimit = { blob: 'x'.repeat(limit - overhead + 1) };
  assert.equal(Buffer.byteLength(canonicalize(atLimit), 'utf8'), limit);
  assert.equal(validateObject(envelope({ value: atLimit })).ok, true);
  assert.equal(validateObject(envelope({ value: overLimit })).ok, false);
});

test('objects: REDACT_DENY_KEYS covers required volatile/secret fields', () => {
  for (const key of [
    'pid', 'procStart', 'proc_start', 'ownerPid', 'owner_pid', 'bootId', 'boot', 'startTicks',
    'startTime', 'token', 'last_token', 'secret', 'password', 'passwordHash', 'credential',
    'authorization', 'cookie', 'api_key', 'apiKey', 'private_key', 'secretKey', 'publicKeyPem',
    'tokenSha256', 'fingerprint', 'fromPid', 'dev', 'ino', 'instance', 'instanceId', 'tmux',
    'bootSession',
  ]) {
    assert.ok(REDACT_DENY_KEYS.includes(key), `missing deny key: ${key}`);
  }
});

test('protocol: KINDS table registers first-version kinds', () => {
  const expected = [
    'auto.next', 'auto.session', 'session.index', 'session.history.meta',
    'handoff.pointer', 'handoff.link', 'mailbox.presence',
    'taskboard.task', 'taskboard.lease', 'taskboard.dep',
  ];
  for (const kind of expected) {
    const entry = KINDS[kind];
    assert.ok(entry, `kind not registered: ${kind}`);
    assert.ok(['device', 'shared', 'project'].includes(entry.scope), `${kind} scope=${entry.scope}`);
    assert.equal(typeof entry.mergeStrategy, 'string', `${kind} mergeStrategy`);
    assert.equal(typeof entry.keyPolicy, 'string', `${kind} keyPolicy`);
    assert.equal(entry.canWriteLocal, false, `${kind} must be read-only mirror`);
  }
  assert.equal(Object.keys(KINDS).length, expected.length);
  assert.equal(KINDS['taskboard.task'].mergeStrategy, 'cas');
  assert.equal(KINDS['session.history.meta'].scope, 'device');
});

test('protocol: EXIT codes and COMMANDS side-effect tuples', () => {
  assert.equal(EXIT.OK, 0);
  assert.equal(EXIT.FAIL, 1);
  assert.equal(EXIT.USAGE, 2);
  assert.equal(EXIT.DEGRADED, 3);

  assert.deepEqual(COMMANDS.sync, { writesData: true, writesState: true, network: true, writesSystemd: false });
  assert.deepEqual(COMMANDS.export, { writesData: false, writesState: false, network: false, writesSystemd: false });
  assert.deepEqual(COMMANDS.import, { writesData: false, writesState: false, network: false, writesSystemd: false });
  assert.deepEqual(COMMANDS.resolve, { writesData: true, writesState: true, network: false, writesSystemd: false });
  assert.deepEqual(COMMANDS.rebuild, { writesData: true, writesState: true, network: false, writesSystemd: false });
  assert.deepEqual(COMMANDS.init, { writesData: false, writesState: true, network: false, writesSystemd: false });
  assert.deepEqual(COMMANDS.status, { writesData: false, writesState: false, network: true, writesSystemd: false });
  // 旧 relay 命令已从协议表移除
  for (const removed of ['save', 'harvest', 'take', 'close', 'inbox', 'install']) {
    assert.equal(COMMANDS[removed], undefined, `removed command: ${removed}`);
  }
});

test('protocol: DEFAULTS adds device/sync/writeback/legacy and pi paths', () => {
  assert.equal(DEFAULTS.device.id, '');
  assert.deepEqual(DEFAULTS.device.aliases, []);
  assert.equal(DEFAULTS.device.hub_device_id, '');
  assert.equal(DEFAULTS.sync.objects_max_kb, 256);
  assert.equal(DEFAULTS.sync.max_blob_mb, 0);
  assert.equal(DEFAULTS.sync.text_clip, 4000);
  assert.equal(DEFAULTS.sync.push_retries, 3);
  assert.equal(DEFAULTS.sync.stale_presence_min, 15);
  for (const adapter of [
    'auto-next', 'auto-session', 'session-index', 'session-history',
    'handoff-pointer', 'mailbox-presence', 'taskboard',
  ]) {
    assert.ok(DEFAULTS.sync.adapters_enabled.includes(adapter), `adapter missing: ${adapter}`);
  }
  assert.deepEqual(DEFAULTS.writeback.allow, []);
  assert.equal(DEFAULTS.legacy.repo_dir, '~/pi-relay');
  assert.equal(DEFAULTS.legacy.read_fallback, true);
  assert.equal(DEFAULTS.schedule.sync_every_min, 10);
  assert.equal(DEFAULTS.hub, undefined);
  assert.equal(DEFAULTS.take, undefined);
  assert.equal(DEFAULTS.save, undefined);
  for (const key of [
    'agent_dir', 'taskboard_db', 'session_history_dir', 'mailbox_dir', 'pi_hub_dir',
    'handoff_state_dir', 'session_locks_dir', 'session_integrity_dir',
  ]) {
    assert.equal(DEFAULTS.pi[key], '', `DEFAULTS.pi.${key}`);
  }
});

test('protocol: LEGACY_ENV_MAP maps new sync env vars', () => {
  assert.equal(LEGACY_ENV_MAP.PI_DEVICE_ID, 'device.id');
  assert.equal(LEGACY_ENV_MAP.PI_SYNC_DATA_DIR, 'sync.repo_dir');
  assert.equal(LEGACY_ENV_MAP.PI_SYNC_BRANCH, 'data.branch');
  assert.equal(LEGACY_ENV_MAP.PI_SYNC_LEGACY_DIR, 'legacy.repo_dir');
  assert.equal(LEGACY_ENV_MAP.PI_RELAY_DIR, 'data.repo_dir');
  assert.equal(ENV_MAP.PWS_DEVICE_ID, 'device.id');
  assert.equal(ENV_MAP.PWS_SYNC_DATA_DIR, 'sync.repo_dir');
  assert.equal(ENV_MAP.PWS_STATE_DIR, 'state.dir');
  assert.equal(ENV_MAP.PWS_BRANCH, 'data.branch');
});

test('protocol: validateConfig accepts new sections and legacy config without warnings', () => {
  const next = validateConfig({
    device: { id: 'device-uuid-1', aliases: ['pc', 'laptop'], hub_device_id: '' },
    data: { repo_dir: '~/.local/share/pi-workspace-sync/repo', remote: 'origin', branch: 'sync/v1' },
    sync: {
      objects_max_kb: 256,
      max_blob_mb: 0,
      text_clip: 4000,
      push_retries: 3,
      stale_presence_min: 15,
      adapters_enabled: ['auto-next', 'taskboard'],
    },
    writeback: { allow: [] },
    legacy: { repo_dir: '~/pi-relay', read_fallback: true },
    pi: {
      sessions_dir: '',
      auto_next_dir: '',
      mustdo_dir: '',
      agent_dir: '',
      taskboard_db: '',
      session_history_dir: '',
      mailbox_dir: '',
      pi_hub_dir: '',
      handoff_state_dir: '',
      session_locks_dir: '',
      session_integrity_dir: '',
    },
  });
  assert.equal(next.ok, true, next.errors.join('; '));
  assert.deepEqual(next.warnings, []);

  const legacy = validateConfig({ host: 'a', peer: 'b', hosts: { a: { aliases: [] }, b: {} } });
  assert.equal(legacy.ok, true, legacy.errors.join('; '));
  assert.ok(legacy.warnings.some((w) => w.startsWith('deprecated key: host')));
  assert.ok(legacy.warnings.some((w) => w.startsWith('deprecated key: hosts')));

  // 阴性：新段里的坏类型必须报错
  const badDevice = validateConfig({ device: { aliases: 'pc' } });
  assert.equal(badDevice.ok, false);
  assert.ok(badDevice.errors.some((e) => /device\.aliases/.test(e)));
  const badSync = validateConfig({ sync: { objects_max_kb: 0 } });
  assert.equal(badSync.ok, false);
  const badSyncStr = validateConfig({ sync: { objects_max_kb: 'big' } });
  assert.equal(badSyncStr.ok, false);
  const badWriteback = validateConfig({ writeback: { allow: 'memory.note' } });
  assert.equal(badWriteback.ok, false);
  const badLegacy = validateConfig({ legacy: { read_fallback: 'yes' } });
  assert.equal(badLegacy.ok, false);
  const badAdapters = validateConfig({ sync: { adapters_enabled: [1] } });
  assert.equal(badAdapters.ok, false);
  // 未知键仍只是 warning
  const unknown = validateConfig({ sync: { nope: 1 } });
  assert.equal(unknown.ok, true);
  assert.ok(unknown.warnings.some((w) => /sync\.nope/.test(w)));
});

test('protocol: resolveDeviceIdentity normalizes device aliases and host names', () => {
  const hosts = { pc: { aliases: ['host-alias'] }, tab: { aliases: [] } };

  const configured = resolveDeviceIdentity(hosts, 'host-alias.lan', {
    id: 'device-uuid-1',
    aliases: ['PC', 'pc', 'box.lan', '  '],
  });
  assert.equal(configured.deviceId, 'device-uuid-1');
  assert.equal(configured.resolvedId, 'device-uuid-1');
  assert.equal(configured.source, 'config');
  assert.deepEqual(configured.aliases, ['pc', 'box']);
  assert.equal(configured.hostId, 'pc');
  assert.deepEqual(configured.hostAliases, ['host-alias']);
  // 只读回溯候选包含 device.id、别名、host id 与原始 hostname
  for (const name of ['device-uuid-1', 'pc', 'box', 'host-alias']) {
    assert.ok(configured.readNames.includes(name), `readNames missing ${name}`);
  }

  // 无 device.id 时回退 host 归一；别名仍可作为只读回溯
  const aliasOnly = resolveDeviceIdentity(hosts, 'host-alias', { id: '', aliases: ['box'] });
  assert.equal(aliasOnly.deviceId, '');
  assert.equal(aliasOnly.resolvedId, 'pc');
  assert.equal(aliasOnly.source, 'host-alias');
  assert.ok(aliasOnly.readNames.includes('box'));

  const deviceAlias = resolveDeviceIdentity(hosts, 'box.localhost', { id: '', aliases: ['box'] });
  assert.equal(deviceAlias.source, 'device-alias');
  assert.equal(deviceAlias.resolvedId, 'box');

  const rawOnly = resolveDeviceIdentity({}, 'fresh-host', {});
  assert.equal(rawOnly.source, 'hostname');
  assert.equal(rawOnly.resolvedId, 'fresh-host');
  assert.deepEqual(rawOnly.readNames, ['fresh-host']);

  const empty = resolveDeviceIdentity({}, '', {});
  assert.equal(empty.resolvedId, '');
  assert.equal(empty.source, '');
  assert.deepEqual(empty.readNames, []);
});
