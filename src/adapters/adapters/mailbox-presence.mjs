// mailbox-presence → kind mailbox.presence｜scope device。
// 源：~/.pi/agent/mailbox/presence/*.json；key=sessionId（绝不用 pid），剥离 pid/procStart/token/tmux/boot。
import path from 'node:path';
import {
  listDirSafe, makeEnvelope, noteBig, noteType, nowOf, readJsonBounded, resolveLimits, resolveRoots, scanDir,
} from '../lib/scan.mjs';
import { COLLECTION_STATUS, buildCollection, collectionError, kindStatus } from '../lib/collect.mjs';

export const id = 'mailbox-presence';
export const kinds = Object.freeze(['mailbox.presence']);
export const scope = 'device';
export const canWriteLocal = false;

function presenceDir(roots) {
  return path.join(roots.mailboxDir, 'presence');
}

export async function listLocal(ctx = {}) {
  const roots = resolveRoots(ctx);
  const dir = presenceDir(roots);
  return listDirSafe(dir, { root: dir })
    .filter((e) => e.isFile && e.name.endsWith('.json'))
    .map((e) => ({ path: e.path, name: e.name, size: e.size, mtimeMs: e.mtimeMs }));
}

export async function collect(ctx = {}) {
  const roots = resolveRoots(ctx);
  const limits = resolveLimits(ctx);
  const dir = presenceDir(roots);
  const fallbackAt = nowOf(ctx).toISOString();
  const objects = [];
  const errors = [];
  const statuses = {};
  const kind = 'mailbox.presence';
  const scan = scanDir(dir);
  if (!scan.ok) {
    const status = scan.reason === 'missing' ? COLLECTION_STATUS.MISSING : COLLECTION_STATUS.ERROR;
    if (status === COLLECTION_STATUS.ERROR) {
      errors.push(collectionError(id, kind, scan.reason, `mailbox-presence source unavailable: ${scan.reason}`));
    }
    statuses[kind] = kindStatus(status, { reason: scan.reason });
    return buildCollection({ adapter: id, kinds, objects, kindStatus: statuses, errors });
  }
  const candidates = scan.entries
    .filter((e) => !e.isDirectory() && e.name.endsWith('.json'))
    .sort((a, b) => a.name.localeCompare(b.name));
  const cap = Math.max(1, Math.floor(Number(limits.mailboxPresenceCap) || 1000));
  const problems = [];
  if (candidates.length > cap) problems.push({ name: '*', reason: 'cap-truncated' });
  const byKey = new Map();
  for (const ent of candidates.slice(0, cap)) {
    const entryPath = path.join(dir, ent.name);
    const read = readJsonBounded(dir, entryPath, { maxBytes: limits.mailboxPresenceFileBytes });
    if (!read.ok) {
      if (read.reason === 'big') noteBig(ctx);
      else if (['denied', 'symlink', 'escape', 'not-file', 'unreadable', 'invalid', 'empty', 'missing'].includes(read.reason)) noteType(ctx);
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
    const sid = String(src.sessionId ?? '').trim();
    if (!sid) {
      // 无 sessionId 的 presence 不予采（禁止回退成 pid 主键）。
      noteType(ctx);
      problems.push({ name: ent.name, reason: 'missing-session-id' });
      errors.push(collectionError(id, kind, 'missing-session-id', `${ent.name}: missing-session-id`));
      continue;
    }
    // 白名单字段；pid/procStart/token/tmux/boot/bootSession/host 均不进入对象。
    const value = {
      sessionId: sid,
      contractVersion: src.contractVersion ?? null,
      sessionFile: src.sessionFile ?? null,
      cwd: src.cwd ?? '',
      name: src.name ?? null,
      mode: src.mode ?? null,
      busy: typeof src.busy === 'boolean' ? src.busy : null,
      startedAt: src.startedAt ?? null,
      heartbeatAt: src.heartbeatAt ?? null,
    };
    const at = value.heartbeatAt ?? value.startedAt ?? fallbackAt;
    const obj = makeEnvelope(ctx, {
      kind,
      scope: 'device',
      key: sid,
      value,
      at,
    });
    if (!obj) {
      problems.push({ name: ent.name, reason: 'object-too-large' });
      errors.push(collectionError(id, kind, 'object-too-large', `${ent.name}: object-too-large`));
      continue;
    }
    const prev = byKey.get(sid);
    if (!prev || String(prev.rev.at || '') <= String(obj.rev.at || '')) byKey.set(sid, obj);
  }
  objects.push(...byKey.values());
  statuses[kind] = problems.length
    ? kindStatus(COLLECTION_STATUS.PARTIAL, { reasons: problems.map((p) => p.reason) })
    : kindStatus(COLLECTION_STATUS.COMPLETE);
  return buildCollection({ adapter: id, kinds, objects, kindStatus: statuses, errors });
}

export async function toObjects(ctx = {}) {
  return (await collect(ctx)).objects;
}

export default { id, kinds, scope, canWriteLocal, listLocal, collect, toObjects };
