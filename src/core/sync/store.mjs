// 对象仓库存储：objects/<kind>/<deviceId>/<fileKey>.json、views/<kind>/<fileKey>.json、
// sync/manifest-<deviceId>.json、sync/epoch-<deviceId>.json；journal/lock/conflicts 只在 state 目录。
import fs from 'node:fs';
import path from 'node:path';
import {
  KINDS,
  OBJECT_KEY_MAX_LENGTH,
  OBJECT_SCHEMA,
  canonicalize,
  validateObject,
} from '../../protocol/index.mjs';
import { assertSafeDeviceId, fileExists, readJson, writeTextAtomic } from '../util.mjs';

// 文件名按 encodeURIComponent 编码后全为 ASCII；为 .json 后缀预留空间。
const MAX_FILENAME_BYTES = 255;

export function fileKeyOf(key) {
  const raw = String(key ?? '');
  if (!raw) throw new Error('object key 不能为空');
  if (raw.length > OBJECT_KEY_MAX_LENGTH) throw new Error(`object key 过长：${raw.length} > ${OBJECT_KEY_MAX_LENGTH}`);
  if (raw === '.' || raw === '..') throw new Error(`object key 非法：${raw}`);
  const encoded = encodeURIComponent(raw);
  if (!encoded || encoded === '.' || encoded === '..' || encoded.includes('/')) {
    throw new Error(`object key 无法编码为单路径分量：${raw}`);
  }
  const name = `${encoded}.json`;
  if (name.length > MAX_FILENAME_BYTES) throw new Error(`编码后文件名过长：${name.length} > ${MAX_FILENAME_BYTES} bytes`);
  return name;
}

export function objectDir(repoRoot, kind, deviceId) {
  assertSafeDeviceId(deviceId);
  return path.join(repoRoot, 'objects', kind, deviceId);
}

export function objectPath(repoRoot, kind, deviceId, key) {
  return path.join(objectDir(repoRoot, kind, deviceId), fileKeyOf(key));
}

export function atomicWriteJson(target, obj) {
  const text = JSON.stringify(obj, null, 1) + '\n';
  if (fileExists(target)) {
    try {
      if (fs.readFileSync(target, 'utf8') === text) return { written: false, path: target };
    } catch { /* rewrite */ }
  }
  writeTextAtomic(target, text);
  return { written: true, path: target };
}

// 只写本设备命名空间；同 key+hash 幂等跳过（不写不计数）。
export function writeObjects(repoRoot, deviceId, objects = [], { maxBytes } = {}) {
  const result = {
    written: 0,
    unchanged: 0,
    invalid: 0,
    errors: [],
    paths: [],
  };
  if (!deviceId) throw new Error('writeObjects 需要 deviceId');
  assertSafeDeviceId(deviceId);
  for (const obj of objects) {
    if (!obj || typeof obj !== 'object') {
      result.invalid += 1;
      result.errors.push('object must be an object');
      continue;
    }
    if (!obj.namespace || typeof obj.namespace !== 'object') {
      result.invalid += 1;
      result.errors.push('namespace missing');
      continue;
    }
    if (obj.namespace.deviceId !== deviceId) {
      result.invalid += 1;
      result.errors.push(`namespace.deviceId mismatch: ${JSON.stringify(obj.namespace.deviceId)} != ${deviceId}`);
      continue;
    }
    const check = validateObject(obj, maxBytes === undefined ? {} : { maxBytes });
    if (!check.ok) {
      result.invalid += 1;
      result.errors.push(...check.errors);
      continue;
    }
    let target;
    try {
      target = objectPath(repoRoot, obj.kind, deviceId, obj.key);
    } catch (err) {
      result.invalid += 1;
      result.errors.push(String(err.message || err));
      continue;
    }
    const existing = readJson(target, null);
    if (existing && existing.kind === obj.kind && existing.key === obj.key
      && existing.hash === obj.hash && existing.namespace?.deviceId === deviceId) {
      result.unchanged += 1;
      continue;
    }
    atomicWriteJson(target, obj);
    result.written += 1;
    result.paths.push(path.relative(repoRoot, target));
  }
  return result;
}

function listObjectFiles(repoRoot) {
  const root = path.join(repoRoot, 'objects');
  const files = [];
  if (!fs.existsSync(root)) return files;
  const walk = (dir, depth) => {
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      // 原子写残片不以 .json 结尾；合法设备名和对象键可以包含 .tmp-。
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        if (depth < 2) walk(full, depth + 1);
      } else if (ent.isFile() && ent.name.endsWith('.json')) {
        files.push(full);
      }
    }
  };
  walk(root, 0);
  files.sort();
  return files;
}

// 读取全部设备 objects；跳过 0 字节文件与非法/截断 JSON 并计数。
export function readAllObjects(repoRoot, { kinds = null } = {}) {
  const kindFilter = kinds && kinds.length ? new Set(kinds) : null;
  const objects = [];
  const skipped = { empty: 0, invalid: 0, legacySchema: 0, files: [] };
  for (const file of listObjectFiles(repoRoot)) {
    const rel = path.relative(repoRoot, file);
    const parts = rel.split(path.sep);
    const kind = parts[1];
    if (kindFilter && !kindFilter.has(kind)) continue;
    let stat;
    try { stat = fs.statSync(file); } catch { continue; }
    if (stat.size === 0) {
      skipped.empty += 1;
      skipped.files.push(`${rel}: empty`);
      continue;
    }
    let parsed;
    try {
      parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch {
      skipped.invalid += 1;
      skipped.files.push(`${rel}: invalid-json`);
      continue;
    }
    const check = validateObject(parsed);
    // 目录用于 --kind 预筛；信封不匹配时不能按另一个 kind 派生视图。
    if (!check.ok || parsed.kind !== kind || !Object.prototype.hasOwnProperty.call(KINDS, parsed.kind)) {
      const isOldSchema = parsed && typeof parsed === 'object'
        && typeof parsed.schema === 'string' && parsed.schema !== OBJECT_SCHEMA;
      if (isOldSchema) {
        skipped.legacySchema += 1;
        skipped.files.push(`${rel}: legacy-schema:${parsed.schema}`);
      } else {
        skipped.invalid += 1;
        skipped.files.push(`${rel}: invalid-object`);
      }
      continue;
    }
    // 外部导入的对象即使通过信封校验，也可能无法派生合法的视图文件名。
    try { fileKeyOf(parsed.key); } catch {
      skipped.invalid += 1;
      skipped.files.push(`${rel}: invalid-file-key`);
      continue;
    }
    objects.push(parsed);
  }
  return { objects, skipped };
}

// 剔除 objects/ 下 0 字节 .json（返回相对路径列表）；只动数据仓 objects，不动 .git。
export function pruneEmptyFiles(repoRoot) {
  const removed = [];
  for (const file of listObjectFiles(repoRoot)) {
    try {
      if (fs.statSync(file).size === 0) {
        fs.unlinkSync(file);
        removed.push(path.relative(repoRoot, file));
      }
    } catch { /* ignore */ }
  }
  return removed;
}

export function pruneEmptyObjects(repoRoot) {
  return pruneEmptyFiles(repoRoot);
}

export function viewPath(repoRoot, kind, key) {
  return path.join(repoRoot, 'views', kind, fileKeyOf(key));
}

export function writeView(repoRoot, kind, key, view) {
  const target = viewPath(repoRoot, kind, key);
  const text = JSON.stringify(view, null, 1) + '\n';
  if (fileExists(target)) {
    try {
      if (fs.readFileSync(target, 'utf8') === text) return { written: false, path: target };
    } catch { /* rewrite */ }
  }
  writeTextAtomic(target, text);
  return { written: true, path: target };
}

export function readView(repoRoot, kind, key) {
  return readJson(viewPath(repoRoot, kind, key), null);
}

export function manifestPath(repoRoot, deviceId) {
  assertSafeDeviceId(deviceId);
  return path.join(repoRoot, 'sync', `manifest-${deviceId}.json`);
}

export function epochPath(repoRoot, deviceId) {
  assertSafeDeviceId(deviceId);
  return path.join(repoRoot, 'sync', `epoch-${deviceId}.json`);
}

export function readManifestFile(repoRoot, deviceId) {
  return readJson(manifestPath(repoRoot, deviceId), null);
}

export function writeManifestFile(repoRoot, deviceId, manifest) {
  return atomicWriteJson(manifestPath(repoRoot, deviceId), manifest);
}

export function readEpoch(repoRoot, deviceId) {
  return readJson(epochPath(repoRoot, deviceId), null);
}

export function writeEpoch(repoRoot, deviceId, epochObj) {
  return atomicWriteJson(epochPath(repoRoot, deviceId), epochObj);
}

export function conflictPath(stateDir, kind, key) {
  return path.join(stateDir, 'conflicts', kind, fileKeyOf(key));
}

export function writeConflict(stateDir, kind, key, meta) {
  const target = conflictPath(stateDir, kind, key);
  return atomicWriteJson(target, meta);
}

export function readConflict(stateDir, kind, key) {
  return readJson(conflictPath(stateDir, kind, key), null);
}

export function clearConflict(stateDir, kind, key) {
  const target = conflictPath(stateDir, kind, key);
  try { fs.unlinkSync(target); return true; } catch { return false; }
}

export function listConflicts(stateDir) {
  const root = path.join(stateDir, 'conflicts');
  const out = [];
  if (!fs.existsSync(root)) return out;
  const walk = (dir, depth) => {
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const ent of entries) {
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        if (depth < 1) walk(full, depth + 1);
      } else if (ent.isFile() && ent.name.endsWith('.json')) {
        const data = readJson(full, null);
        if (data) out.push({ ...data, _file: full });
      }
    }
  };
  walk(root, 0);
  out.sort((a, b) => `${a.kind}/${a.key}`.localeCompare(`${b.kind}/${b.key}`));
  return out;
}

export { OBJECT_SCHEMA, canonicalize };
