// session-history → kind session.history.meta｜scope device。
// 源：~/.pi/agent/session-history/*/meta.json；只取 meta，剥离 dev/ino；shadow.jsonl 不传。
import path from 'node:path';
import {
  listDirSafe, makeEnvelope, noteBig, noteType, readJsonBounded, resolveLimits, resolveRoots,
} from '../lib/scan.mjs';

export const id = 'session-history';
export const kinds = Object.freeze(['session.history.meta']);
export const scope = 'device';
export const canWriteLocal = false;

export async function listLocal(ctx = {}) {
  const roots = resolveRoots(ctx);
  const dirs = listDirSafe(roots.sessionHistoryDir, { root: roots.sessionHistoryDir })
    .filter((e) => e.isDir);
  return dirs.map((dir) => ({
    name: dir.name,
    dir: dir.path,
    metaPath: path.join(dir.path, 'meta.json'),
  }));
}

export async function toObjects(ctx = {}) {
  const roots = resolveRoots(ctx);
  const limits = resolveLimits(ctx);
  const fallbackAt = new Date().toISOString();
  const objects = [];
  const dirs = (await listLocal(ctx)).slice(0, limits.sessionHistoryCap);
  for (const item of dirs) {
    const read = readJsonBounded(item.dir, item.metaPath, { maxBytes: limits.sessionHistoryFileBytes });
    if (!read.ok) {
      if (read.reason === 'big') noteBig(ctx);
      else if (['denied', 'symlink', 'escape'].includes(read.reason)) noteType(ctx);
      continue;
    }
    const src = read.json;
    if (!src || typeof src !== 'object' || Array.isArray(src)) continue;
    // 明确白名单字段；dev/ino 不进入对象（redact 也会兜底）。
    const value = {
      v: src.v ?? null,
      sessionFile: src.sessionFile ?? null,
      size: src.size ?? null,
      updatedAt: src.updatedAt ?? null,
    };
    const obj = makeEnvelope(ctx, {
      kind: 'session.history.meta',
      scope: 'device',
      key: item.name,
      value,
      at: value.updatedAt ?? fallbackAt,
    });
    if (obj) objects.push(obj);
  }
  return objects;
}

export default { id, kinds, scope, canWriteLocal, listLocal, toObjects };
