// auto-next → kind auto.next｜scope shared（cwd 派生 value.project）。
// 源：~/.pi/agent/state/auto/next/*.json；跳过 next.archived-*、0 字节、>64KB。
import path from 'node:path';
import {
  clipText, listDirSafe, makeEnvelope, noteBig, noteType, nowOf, readJsonBounded, resolveLimits,
  resolveRoots, scanDir, statInside,
} from '../lib/scan.mjs';
import { COLLECTION_STATUS, buildCollection, collectionError, kindStatus } from '../lib/collect.mjs';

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

const BAD_READ_REASONS = new Set(['denied', 'symlink', 'escape', 'not-file', 'unreadable', 'invalid', 'empty', 'missing']);

export async function collect(ctx = {}) {
  const roots = resolveRoots(ctx);
  const limits = resolveLimits(ctx);
  const fallbackAt = nowOf(ctx).toISOString();
  const objects = [];
  const errors = [];
  const statuses = {};
  const kind = 'auto.next';
  const scan = scanDir(roots.autoNextDir);
  if (!scan.ok) {
    const status = scan.reason === 'missing' ? COLLECTION_STATUS.MISSING : COLLECTION_STATUS.ERROR;
    if (status === COLLECTION_STATUS.ERROR) {
      errors.push(collectionError(id, kind, scan.reason, `auto-next source unavailable: ${scan.reason}`));
    }
    statuses[kind] = kindStatus(status, { reason: scan.reason });
    return buildCollection({ adapter: id, kinds, objects, kindStatus: statuses, errors });
  }

  const entries = scan.entries
    .filter((e) => !e.isDirectory() && e.name.endsWith('.json') && !/^next\.archived-/.test(e.name))
    .sort((a, b) => a.name.localeCompare(b.name));
  const problems = [];
  for (const ent of entries) {
    const entryPath = path.join(roots.autoNextDir, ent.name);
    const read = readJsonBounded(roots.autoNextDir, entryPath, { maxBytes: limits.autoNextFileBytes });
    if (!read.ok) {
      if (read.reason === 'big') noteBig(ctx);
      else if (BAD_READ_REASONS.has(read.reason)) noteType(ctx);
      problems.push({ name: ent.name, reason: read.reason });
      errors.push(collectionError(id, kind, read.reason, `${ent.name}: ${read.reason}`));
      continue;
    }
    const src = read.json;
    if (!src || typeof src !== 'object' || Array.isArray(src)) {
      problems.push({ name: ent.name, reason: 'invalid-shape' });
      errors.push(collectionError(id, kind, 'invalid-shape', `${ent.name}: invalid-shape`));
      noteType(ctx);
      continue;
    }
    const stat = statInside(roots.autoNextDir, entryPath);
    const itemAt = src.at ?? (stat.ok ? new Date(stat.mtimeMs).toISOString() : fallbackAt);
    const stem = ent.name.replace(/\.json$/, '');
    const sid = String(src.sessionId ?? '').trim();
    const key = sid || stem;
    const cwd = String(src.cwd ?? '');
    const project = cwd ? path.basename(cwd) : '';
    const value = {
      version: src.version ?? 1,
      at: itemAt,
      sessionId: sid || key,
      cwd,
      project,
      next: clipMaybe(src.next, limits.textClip),
      todo: clipMaybe(src.todo, limits.textClip),
      human: clipMaybe(src.human, limits.textClip),
    };
    if (!sid) value.keySource = 'filename';
    const obj = makeEnvelope(ctx, {
      kind,
      scope: 'shared',
      key,
      value,
      at: value.at,
    });
    if (!obj) {
      problems.push({ name: ent.name, reason: 'object-too-large' });
      errors.push(collectionError(id, kind, 'object-too-large', `${ent.name}: object-too-large`));
      continue;
    }
    objects.push(obj);
  }
  statuses[kind] = problems.length
    ? kindStatus(COLLECTION_STATUS.PARTIAL, { reasons: problems.map((p) => p.reason) })
    : kindStatus(COLLECTION_STATUS.COMPLETE);
  return buildCollection({ adapter: id, kinds, objects, kindStatus: statuses, errors });
}

export async function toObjects(ctx = {}) {
  return (await collect(ctx)).objects;
}

export default { id, kinds, scope, canWriteLocal, listLocal, collect, toObjects };
