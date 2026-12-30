// auto-session → kind auto.session｜scope device。
// 源：~/.pi/agent/state/auto/session-*.json；跳过 0 字节与 >4KB；剥离 pid/procStart。
import path from 'node:path';
import {
  listDirSafe, makeEnvelope, noteBig, noteType, nowOf, readJsonBounded, resolveLimits, resolveRoots, scanDir,
} from '../lib/scan.mjs';
import { COLLECTION_STATUS, buildCollection, collectionError, kindStatus } from '../lib/collect.mjs';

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

export async function collect(ctx = {}) {
  const roots = resolveRoots(ctx);
  const limits = resolveLimits(ctx);
  const fallbackAt = nowOf(ctx).toISOString();
  const objects = [];
  const errors = [];
  const statuses = {};
  const kind = 'auto.session';
  const scan = scanDir(roots.autoSessionDir);
  if (!scan.ok) {
    const status = scan.reason === 'missing' ? COLLECTION_STATUS.MISSING : COLLECTION_STATUS.ERROR;
    if (status === COLLECTION_STATUS.ERROR) {
      errors.push(collectionError(id, kind, scan.reason, `auto-session source unavailable: ${scan.reason}`));
    }
    statuses[kind] = kindStatus(status, { reason: scan.reason });
    return buildCollection({ adapter: id, kinds, objects, kindStatus: statuses, errors });
  }
  const entries = scan.entries
    .filter((e) => !e.isDirectory() && /^session-.*\.json$/.test(e.name))
    .sort((a, b) => a.name.localeCompare(b.name));
  const problems = [];
  for (const ent of entries) {
    const entryPath = path.join(roots.autoSessionDir, ent.name);
    const read = readJsonBounded(roots.autoSessionDir, entryPath, { maxBytes: limits.autoSessionFileBytes });
    if (!read.ok) {
      if (read.reason === 'big') noteBig(ctx);
      else if (['denied', 'symlink', 'escape', 'empty', 'not-file', 'unreadable', 'invalid', 'missing'].includes(read.reason)) noteType(ctx);
      problems.push({ name: ent.name, reason: read.reason });
      errors.push(collectionError(id, kind, read.reason, `${ent.name}: ${read.reason}`));
      continue;
    }
    const src = read.json;
    if (!src || typeof src !== 'object' || Array.isArray(src)) {
      noteType(ctx);
      problems.push({ name: ent.name, reason: 'invalid-shape' });
      errors.push(collectionError(id, kind, 'invalid-shape', `${ent.name}: invalid-shape`));
      continue;
    }
    const stem = ent.name.replace(/\.json$/, '');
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
      kind,
      scope: 'device',
      key,
      value,
      at: value.updatedAt ?? value.startedAt ?? fallbackAt,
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
