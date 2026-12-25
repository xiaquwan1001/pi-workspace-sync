// views 派生与冲突元数据：从全部设备 objects 重建，确定性可重放；冲突双留 + winner + conflicts 数组。
import {
  clearConflict,
  listConflicts,
  readAllObjects,
  readConflict,
  readView,
  writeConflict,
  writeView,
} from './store.mjs';
import { CONFLICT_SCHEMA, VIEW_SCHEMA, compareLww, mergeGroup, normalizeEntry } from './merge.mjs';

function resolutionMap(stateDir) {
  const map = new Map();
  for (const item of listConflicts(stateDir)) {
    if (!item || !item.resolved || !item.picked || !item.picked.hash) continue;
    map.set(`${item.kind}\u0000${item.key}`, item.picked.hash);
  }
  return map;
}

export function buildViews({
  repoRoot,
  stateDir,
  now = Date.now(),
  write = true,
  kinds = null,
} = {}) {
  const { objects, skipped } = readAllObjects(repoRoot, { kinds });
  const resolutions = stateDir ? resolutionMap(stateDir) : new Map();
  const groups = new Map();
  for (const obj of objects) {
    const kindMap = groups.get(obj.kind) || new Map();
    groups.set(obj.kind, kindMap);
    const list = kindMap.get(obj.key) || [];
    list.push(obj);
    kindMap.set(obj.key, list);
  }
  const stats = { views: 0, written: 0, conflicts: [], conflictFiles: 0, skipped };
  const kindNames = [...groups.keys()].sort();
  for (const kind of kindNames) {
    const kindMap = groups.get(kind);
    for (const key of [...kindMap.keys()].sort()) {
      const list = kindMap.get(key);
      const preferred = resolutions.get(`${kind}\u0000${key}`) || null;
      const { view, conflict } = mergeGroup(kind, key, list, { now, preferred });
      stats.views += 1;
      if (write) {
        const res = writeView(repoRoot, kind, key, view);
        if (res.written) stats.written += 1;
        if (conflict && stateDir) {
          const prev = readConflict(stateDir, kind, key);
          if (!prev || !prev.resolved) {
            const res2 = writeConflict(stateDir, kind, key, conflict);
            if (res2.written) stats.conflictFiles += 1;
          } else {
            // 已裁决后再次分歧：覆盖为新冲突（未解决），保留上次 picked 作为历史。
            const nextMeta = { ...conflict, resolved: false };
            if (prev.picked) nextMeta.picked = prev.picked;
            const res2 = writeConflict(stateDir, kind, key, nextMeta);
            if (res2.written) stats.conflictFiles += 1;
          }
          stats.conflicts.push(conflict);
        } else if (stateDir) {
          const prev = readConflict(stateDir, kind, key);
          if (prev && !prev.resolved) clearConflict(stateDir, kind, key);
        }
      } else if (conflict) {
        stats.conflicts.push(conflict);
      }
    }
  }
  return stats;
}

function pickEntry(entries, pick, deviceId) {
  if (pick === 'local' || pick === 'remote') {
    const pool = entries.filter((e) => (pick === 'local' ? e.deviceId === deviceId : e.deviceId !== deviceId));
    if (!pool.length) return null;
    return pool.reduce((best, e) => (!best || compareLww(e, best) > 0 ? e : best), null);
  }
  const raw = String(pick || '').trim();
  if (!raw) return null;
  const exact = entries.filter((e) => e.hash === raw);
  if (exact.length) return exact[0];
  const matches = entries.filter((e) => e.hash.startsWith(raw) || e.hash.slice(7).startsWith(raw));
  if (matches.length === 1) return matches[0];
  return null;
}

export function resolveConflict({
  repoRoot,
  stateDir,
  kind,
  key,
  pick,
  deviceId,
  now = Date.now(),
} = {}) {
  const { objects } = readAllObjects(repoRoot, { kinds: [kind] });
  const list = objects.filter((o) => o.kind === kind && o.key === key);
  if (!list.length) return { ok: false, error: `未找到对象：${kind}/${key}` };
  const entries = list.map(normalizeEntry);
  const existing = readConflict(stateDir, kind, key);
  const view = readView(repoRoot, kind, key);
  const hasConflict = Boolean(existing) || Boolean(view && Array.isArray(view.conflicts) && view.conflicts.length);
  if (!hasConflict) return { ok: false, error: `没有冲突需要解决：${kind}/${key}` };
  const chosen = pickEntry(entries, pick, deviceId);
  if (!chosen) return { ok: false, error: `--pick 无法匹配版本：${pick}` };
  const { view: nextView } = mergeGroup(kind, key, list, { now, preferred: chosen.hash });
  const resolvedAt = new Date(now).toISOString();
  const meta = {
    ...(existing || {
      schema: CONFLICT_SCHEMA,
      kind,
      key,
      strategy: nextView.strategy,
      createdAt: resolvedAt,
      conflicts: view?.conflicts || [],
    }),
    resolved: true,
    picked: { hash: chosen.hash, deviceId: chosen.deviceId, at: chosen.at },
    resolvedAt,
  };
  writeConflict(stateDir, kind, key, meta);
  const res = writeView(repoRoot, kind, key, nextView);
  return {
    ok: true,
    kind,
    key,
    picked: { hash: chosen.hash, deviceId: chosen.deviceId, at: chosen.at },
    view: nextView,
    viewWritten: res.written,
  };
}

export function listStateConflicts(stateDir) {
  return listConflicts(stateDir).map(({ _file, ...rest }) => rest);
}

export { readView };
