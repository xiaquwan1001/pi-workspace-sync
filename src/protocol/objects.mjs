// pi-workspace-sync-protocol/objects.mjs：对象同步层 v1 的契约真源（零依赖 ESM）。
// 对象信封、kind 合并策略表、规范序列化/哈希、校验与脱敏字段黑名单。
import { createHash } from 'node:crypto';

export const OBJECT_SCHEMA = 'pi-workspace-sync/v1';

// 单个对象 value 的默认上限（字节）；opts.maxBytes 可覆盖。
export const OBJECT_MAX_BYTES = 256 * 1024;
export const OBJECT_KEY_MAX_LENGTH = 200;

// 首版 kind 表：scope / mergeStrategy / keyPolicy / canWriteLocal。
// 所有首版 kind 都是只读镜像（canWriteLocal=false），写回只走显式 import 白名单。
export const KINDS = Object.freeze({
  'auto.next': Object.freeze({
    scope: 'shared', mergeStrategy: 'lww', keyPolicy: 'sessionId', canWriteLocal: false,
  }),
  'auto.session': Object.freeze({
    scope: 'device', mergeStrategy: 'device-scoped', keyPolicy: 'sessionId', canWriteLocal: false,
  }),
  'session.index': Object.freeze({
    scope: 'shared', mergeStrategy: 'lww', keyPolicy: 'sessionId', canWriteLocal: false,
  }),
  'session.history.meta': Object.freeze({
    scope: 'device', mergeStrategy: 'device-scoped', keyPolicy: 'dirHash', canWriteLocal: false,
  }),
  'handoff.pointer': Object.freeze({
    scope: 'device', mergeStrategy: 'lww', keyPolicy: 'fixed-last', canWriteLocal: false,
  }),
  'handoff.link': Object.freeze({
    scope: 'shared', mergeStrategy: 'or-set', keyPolicy: 'linkId', canWriteLocal: false,
  }),
  'mailbox.presence': Object.freeze({
    scope: 'device', mergeStrategy: 'lww', keyPolicy: 'stableId', canWriteLocal: false,
  }),
  'taskboard.task': Object.freeze({
    scope: 'shared', mergeStrategy: 'cas', keyPolicy: 'taskId', canWriteLocal: false,
  }),
  'taskboard.lease': Object.freeze({
    scope: 'shared', mergeStrategy: 'or-set-ttl', keyPolicy: 'taskId', canWriteLocal: false,
  }),
  'taskboard.dep': Object.freeze({
    scope: 'shared', mergeStrategy: 'append-only', keyPolicy: 'taskId__dependsOn', canWriteLocal: false,
  }),
});

// import 和同步清单共享同一能力表；配置不能为只读 kind 增加写权限。
export const WRITABLE_KINDS = Object.freeze(Object.keys(KINDS).filter((kind) => KINDS[kind].canWriteLocal === true));

// 源契约：taskboard SQLite schema 版本（只读适配层声明支持范围，不迁移、不回收）。
export const TASKBOARD_SOURCE_SCHEMA = Object.freeze({
  id: 'pi-taskboard',
  latestVersion: 11,
  // 0 表示未写 user_version 的旧库（与 taskboard 的迁移兼容范围一致，仅按已知列读取）。
  supportedVersions: Object.freeze([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]),
});

// tombstone / 失效对象判定：v1 对象已带 tombstone 字段；rev.deleted 为兼容扩展（旧对象缺省按 false）。
export function isTombstoneObject(obj) {
  return Boolean(obj && typeof obj === 'object' && (obj.tombstone === true || obj.rev?.deleted === true));
}

// 出口脱敏：这些字段名（递归、大小写不敏感）不允许出现在对象 value 里。
export const REDACT_DENY_KEYS = Object.freeze([
  'pid', 'procStart', 'proc_start', 'ownerPid', 'owner_pid', 'bootId', 'boot', 'startTicks',
  'startTime', 'token', 'last_token', 'secret', 'password', 'passwordHash', 'credential',
  'authorization', 'cookie', 'api_key', 'apiKey', 'private_key', 'secretKey', 'publicKeyPem',
  'tokenSha256', 'fingerprint', 'fromPid', 'dev', 'ino', 'instance', 'instanceId', 'tmux',
  'bootSession',
]);

const REDACT_DENY_KEY_SET = new Set(REDACT_DENY_KEYS.map((k) => k.toLowerCase()));

// 规范序列化：对象键递归排序、无空白 JSON；数组保持原序。
export function canonicalize(value) {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value === undefined ? null : value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalize(item)).join(',')}]`;
  }
  const keys = Object.keys(value).filter((k) => value[k] !== undefined).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalize(value[k])}`).join(',')}}`;
}

// 对象 value 的内容哈希：'sha256:<hex(canonical(value))>'。
export function objectHash(value) {
  const hex = createHash('sha256').update(canonicalize(value), 'utf8').digest('hex');
  return `sha256:${hex}`;
}

function collectDeniedKeys(value, path, hits, seen) {
  if (!value || typeof value !== 'object') return;
  if (seen.has(value)) return;
  seen.add(value);
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i += 1) {
      collectDeniedKeys(value[i], `${path}[${i}]`, hits, seen);
    }
    return;
  }
  for (const [key, child] of Object.entries(value)) {
    const lower = key.toLowerCase();
    const childPath = path ? `${path}.${key}` : key;
    if (REDACT_DENY_KEY_SET.has(lower)) hits.push(childPath);
    collectDeniedKeys(child, childPath, hits, seen);
  }
}

export function findDeniedKeys(value) {
  const hits = [];
  collectDeniedKeys(value, '', hits, new Set());
  return hits;
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

// 校验对象信封；返回 { ok, errors }。opts.maxBytes 可覆盖默认 256KB 上限。
export function validateObject(obj, opts = {}) {
  const errors = [];
  const maxBytes = Number.isFinite(opts.maxBytes) ? opts.maxBytes : OBJECT_MAX_BYTES;
  if (!isPlainObject(obj)) {
    return { ok: false, errors: ['object must be an object'] };
  }
  if (obj.schema !== OBJECT_SCHEMA) {
    errors.push(`schema must be ${OBJECT_SCHEMA}: got ${JSON.stringify(obj.schema)}`);
  }
  if (typeof obj.kind !== 'string' || !Object.prototype.hasOwnProperty.call(KINDS, obj.kind)) {
    errors.push(`unknown kind: ${JSON.stringify(obj.kind)}`);
  }
  if (!isPlainObject(obj.namespace)) {
    errors.push('namespace must be an object');
  } else if (typeof obj.namespace.deviceId !== 'string' || !obj.namespace.deviceId.trim()) {
    errors.push('namespace.deviceId required');
  }
  if (typeof obj.key !== 'string' || !obj.key) {
    errors.push('key must be a non-empty string');
  } else if (obj.key.length > OBJECT_KEY_MAX_LENGTH) {
    errors.push(`key too long: ${obj.key.length} > ${OBJECT_KEY_MAX_LENGTH}`);
  }
  if (obj.rev !== undefined && !isPlainObject(obj.rev)) {
    errors.push('rev must be an object');
  }
  if (obj.tombstone !== undefined && typeof obj.tombstone !== 'boolean') {
    errors.push('tombstone must be boolean');
  }

  if (!isPlainObject(obj.value)) {
    errors.push('value must be an object');
  } else {
    const canonical = canonicalize(obj.value);
    const size = Buffer.byteLength(canonical, 'utf8');
    if (size > maxBytes) {
      errors.push(`value too large: ${size} > ${maxBytes} bytes`);
    }
    const denied = findDeniedKeys(obj.value);
    if (denied.length) {
      errors.push(`value contains denied keys: ${denied.join(', ')}`);
    }
    const expected = objectHash(obj.value);
    if (typeof obj.hash !== 'string' || !obj.hash) {
      errors.push('hash required');
    } else if (obj.hash !== expected) {
      errors.push(`hash mismatch: expected ${expected}`);
    }
  }

  return { ok: errors.length === 0, errors };
}

// 生成对象信封并自动计算 hash（hash 只覆盖 value）。
export function makeEnvelope({ kind, namespace, key, rev, value, tombstone = false } = {}) {
  const ns = namespace;
  const resolvedRev = isPlainObject(rev)
    ? rev
    : {
      seq: 0,
      at: new Date().toISOString(),
      baseHash: null,
      origin: isPlainObject(ns) && typeof ns.deviceId === 'string' ? ns.deviceId : '',
    };
  return {
    schema: OBJECT_SCHEMA,
    kind,
    namespace: ns,
    key,
    rev: resolvedRev,
    value,
    tombstone: Boolean(tombstone),
    hash: objectHash(value),
  };
}
