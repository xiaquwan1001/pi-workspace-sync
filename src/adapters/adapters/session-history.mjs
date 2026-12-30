// session-history → kind session.history.meta｜scope device。
// 源：~/.pi/agent/session-history/*/meta.json；只取 meta，剥离 dev/ino；shadow.jsonl 不传。
import path from 'node:path';
import {
  listDirSafe, makeEnvelope, noteBig, noteType, nowOf, readJsonBounded, resolveLimits, resolveRoots, scanDir,
} from '../lib/scan.mjs';
import { COLLECTION_STATUS, buildCollection, collectionError, kindStatus } from '../lib/collect.mjs';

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

export async function collect(ctx = {}) {
  const roots = resolveRoots(ctx);
  const limits = resolveLimits(ctx);
  const fallbackAt = nowOf(ctx).toISOString();
  const objects = [];
  const errors = [];
  const statuses = {};
  const kind = 'session.history.meta';
  const scan = scanDir(roots.sessionHistoryDir);
  if (!scan.ok) {
    const status = scan.reason === 'missing' ? COLLECTION_STATUS.MISSING : COLLECTION_STATUS.ERROR;
    if (status === COLLECTION_STATUS.ERROR) {
      errors.push(collectionError(id, kind, scan.reason, `session-history source unavailable: ${scan.reason}`));
    }
    statuses[kind] = kindStatus(status, { reason: scan.reason });
    return buildCollection({ adapter: id, kinds, objects, kindStatus: statuses, errors });
  }
  const dirCandidates = scan.entries
    .filter((e) => e.isDirectory() || e.isSymbolicLink())
    .sort((a, b) => a.name.localeCompare(b.name));
  const cap = Math.max(1, Math.floor(Number(limits.sessionHistoryCap) || 1000));
  const problems = [];
  if (dirCandidates.length > cap) {
    problems.push({ name: '*', reason: 'cap-truncated' });
  }
  const dirs = dirCandidates.slice(0, cap);
  for (const ent of dirs) {
    if (ent.isSymbolicLink()) {
      problems.push({ name: ent.name, reason: 'symlink' });
      errors.push(collectionError(id, kind, 'symlink', `${ent.name}: symlink`));
      noteType(ctx);
      continue;
    }
    const itemDir = path.join(roots.sessionHistoryDir, ent.name);
    const metaPath = path.join(itemDir, 'meta.json');
    const read = readJsonBounded(itemDir, metaPath, { maxBytes: limits.sessionHistoryFileBytes });
    if (!read.ok) {
      if (read.reason === 'big') noteBig(ctx);
      else if (['denied', 'symlink', 'escape', 'not-file', 'unreadable', 'invalid', 'empty', 'missing'].includes(read.reason)) noteType(ctx);
      problems.push({ name: ent.name, reason: read.reason });
      errors.push(collectionError(id, kind, read.reason, `${ent.name}/meta.json: ${read.reason}`));
      continue;
    }
    const src = read.json;
    if (!src || typeof src !== 'object' || Array.isArray(src)) {
      noteType(ctx);
      problems.push({ name: ent.name, reason: 'invalid-shape' });
      errors.push(collectionError(id, kind, 'invalid-shape', `${ent.name}/meta.json: invalid-shape`));
      continue;
    }
    const value = {
      v: src.v ?? null,
      sessionFile: src.sessionFile ?? null,
      size: src.size ?? null,
      updatedAt: src.updatedAt ?? null,
    };
    const obj = makeEnvelope(ctx, {
      kind,
      scope: 'device',
      key: ent.name,
      value,
      at: value.updatedAt ?? fallbackAt,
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
