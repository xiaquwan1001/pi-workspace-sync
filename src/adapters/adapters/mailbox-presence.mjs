// mailbox-presence → kind mailbox.presence｜scope device。
// 源：~/.pi/agent/mailbox/presence/*.json；key=sessionId（绝不用 pid），剥离 pid/procStart/token/tmux/boot。
import path from 'node:path';
import {
  listDirSafe, makeEnvelope, noteBig, noteType, readJsonBounded, resolveLimits, resolveRoots,
} from '../lib/scan.mjs';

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

export async function toObjects(ctx = {}) {
  const roots = resolveRoots(ctx);
  const limits = resolveLimits(ctx);
  const dir = presenceDir(roots);
  const fallbackAt = new Date().toISOString();
  const byKey = new Map();
  const entries = (await listLocal(ctx)).slice(0, limits.mailboxPresenceCap);
  for (const entry of entries) {
    const read = readJsonBounded(dir, entry.path, { maxBytes: limits.mailboxPresenceFileBytes });
    if (!read.ok) {
      if (read.reason === 'big') noteBig(ctx);
      else if (['denied', 'symlink', 'escape'].includes(read.reason)) noteType(ctx);
      continue;
    }
    const src = read.json;
    if (!src || typeof src !== 'object' || Array.isArray(src)) continue;
    const sid = String(src.sessionId ?? '').trim();
    if (!sid) {
      // 无 sessionId 的 presence 不予采（禁止回退成 pid 主键）。
      noteType(ctx);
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
      kind: 'mailbox.presence',
      scope: 'device',
      key: sid,
      value,
      at,
    });
    if (!obj) continue;
    const prev = byKey.get(sid);
    if (!prev || String(prev.rev.at || '') <= String(obj.rev.at || '')) byKey.set(sid, obj);
  }
  return [...byKey.values()];
}

export default { id, kinds, scope, canWriteLocal, listLocal, toObjects };
