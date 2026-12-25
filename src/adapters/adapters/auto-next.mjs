// auto-next → kind auto.next｜scope shared（cwd 派生 value.project）。
// 源：~/.pi/agent/state/auto/next/*.json；跳过 next.archived-*、0 字节、>64KB。
import path from 'node:path';
import {
  clipText, listDirSafe, makeEnvelope, noteBig, noteType, readJsonBounded, resolveLimits, resolveRoots,
} from '../lib/scan.mjs';

export const id = 'auto-next';
export const kinds = Object.freeze(['auto.next']);
export const scope = 'shared';
export const canWriteLocal = false;

function clipMaybe(value, limit) {
  if (value === null || value === undefined) return null;
  if (typeof value === 'string') return clipText(value, limit);
  return value;
}

export async function listLocal(ctx = {}) {
  const roots = resolveRoots(ctx);
  return listDirSafe(roots.autoNextDir, { root: roots.autoNextDir })
    .filter((e) => e.isFile && e.name.endsWith('.json') && !/^next\.archived-/.test(e.name))
    .map((e) => ({ path: e.path, name: e.name, size: e.size, mtimeMs: e.mtimeMs }));
}

export async function toObjects(ctx = {}) {
  const roots = resolveRoots(ctx);
  const limits = resolveLimits(ctx);
  const fallbackAt = new Date().toISOString();
  const objects = [];
  const entries = await listLocal(ctx);
  for (const entry of entries) {
    const read = readJsonBounded(roots.autoNextDir, entry.path, { maxBytes: limits.autoNextFileBytes });
    if (!read.ok) {
      if (read.reason === 'big') noteBig(ctx);
      else if (['denied', 'symlink', 'escape'].includes(read.reason)) noteType(ctx);
      continue;
    }
    const src = read.json;
    if (!src || typeof src !== 'object' || Array.isArray(src)) continue;
    const stem = entry.name.replace(/\.json$/, '');
    const sid = String(src.sessionId ?? '').trim();
    const key = sid || stem;
    const cwd = String(src.cwd ?? '');
    const project = cwd ? path.basename(cwd) : '';
    const value = {
      version: src.version ?? 1,
      at: src.at ?? fallbackAt,
      sessionId: sid || key,
      cwd,
      project,
      next: clipMaybe(src.next, limits.textClip),
      todo: clipMaybe(src.todo, limits.textClip),
      human: clipMaybe(src.human, limits.textClip),
    };
    if (!sid) value.keySource = 'filename';
    const obj = makeEnvelope(ctx, {
      kind: 'auto.next',
      scope: 'shared',
      key,
      value,
      at: value.at,
    });
    if (obj) objects.push(obj);
  }
  return objects;
}

export default { id, kinds, scope, canWriteLocal, listLocal, toObjects };
