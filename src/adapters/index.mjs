// pi-workspace-sync-adapters：pi 工作状态同步只读适配层（只读镜像，canWriteLocal=false）。
import autoNext from './adapters/auto-next.mjs';
import autoSession from './adapters/auto-session.mjs';
import sessionIndex from './adapters/session-index.mjs';
import sessionHistory from './adapters/session-history.mjs';
import handoffPointer from './adapters/handoff-pointer.mjs';
import mailboxPresence from './adapters/mailbox-presence.mjs';
import taskboard from './adapters/taskboard.mjs';
import { newStats, nowOf, resolveLimits, resolveRoots } from './lib/scan.mjs';
import { redact } from './lib/redact.mjs';

export const ADAPTERS = Object.freeze([
  autoNext,
  autoSession,
  sessionIndex,
  sessionHistory,
  handoffPointer,
  mailboxPresence,
  taskboard,
]);

export function listAdapterIds() {
  return ADAPTERS.map((adapter) => adapter.id);
}

export function getAdapter(id) {
  return ADAPTERS.find((adapter) => adapter.id === id) || null;
}

export async function collectObjects(ctx = {}) {
  const roots = resolveRoots(ctx);
  const limits = resolveLimits(ctx);
  const now = nowOf(ctx);
  const stats = newStats();
  const sctx = { ...ctx, roots, limits, now, stats };
  const objects = [];
  const ran = [];
  for (const adapter of ADAPTERS) {
    const produced = await adapter.toObjects(sctx);
    if (Array.isArray(produced) && produced.length) objects.push(...produced);
    ran.push(adapter.id);
  }
  return {
    objects,
    skipped_big: stats.skipped_big,
    skipped_type: stats.skipped_type,
    redacted_fields: [...new Set(stats.redacted_fields)],
    ran,
  };
}

export { redact };
export default { ADAPTERS, getAdapter, listAdapterIds, collectObjects, redact };
