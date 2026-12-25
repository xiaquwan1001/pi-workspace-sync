// auto-session → kind auto.session｜scope device。
// 源：~/.pi/agent/state/auto/session-*.json；跳过 0 字节与 >4KB；剥离 pid/procStart。
import {
  listDirSafe, makeEnvelope, noteBig, noteType, readJsonBounded, resolveLimits, resolveRoots,
} from '../lib/scan.mjs';

export const id = 'auto-session';
export const kinds = Object.freeze(['auto.session']);
export const scope = 'device';
export const canWriteLocal = false;

export async function listLocal(ctx = {}) {
  const roots = resolveRoots(ctx);
  return listDirSafe(roots.autoSessionDir, { root: roots.autoSessionDir })
    .filter((e) => e.isFile && /^session-.*\.json$/.test(e.name))
    .map((e) => ({ path: e.path, name: e.name, size: e.size, mtimeMs: e.mtimeMs }));
}

export async function toObjects(ctx = {}) {
  const roots = resolveRoots(ctx);
  const limits = resolveLimits(ctx);
  const fallbackAt = new Date().toISOString();
  const objects = [];
  for (const entry of await listLocal(ctx)) {
    const read = readJsonBounded(roots.autoSessionDir, entry.path, { maxBytes: limits.autoSessionFileBytes });
    if (!read.ok) {
      if (read.reason === 'big') noteBig(ctx);
      else if (['denied', 'symlink', 'escape', 'empty'].includes(read.reason)) noteType(ctx);
      continue;
    }
    const src = read.json;
    if (!src || typeof src !== 'object' || Array.isArray(src)) continue;
    const stem = entry.name.replace(/\.json$/, '');
    const sid = String(src.sessionId ?? '').trim();
    const key = sid || stem;
    const value = {
      sessionId: sid || key,
      cwd: src.cwd ?? '',
      keepAlive: src.keepAlive ?? null,
      rounds: src.rounds ?? null,
      outcome: src.outcome ?? null,
      phase: src.phase ?? null,
      startedAt: src.startedAt ?? null,
      updatedAt: src.updatedAt ?? null,
    };
    for (const optional of ['handoffPercent', 'contextPercentMax']) {
      if (Object.prototype.hasOwnProperty.call(src, optional)) value[optional] = src[optional];
    }
    const obj = makeEnvelope(ctx, {
      kind: 'auto.session',
      scope: 'device',
      key,
      value,
      at: value.updatedAt ?? value.startedAt ?? fallbackAt,
    });
    if (obj) objects.push(obj);
  }
  return objects;
}

export default { id, kinds, scope, canWriteLocal, listLocal, toObjects };
