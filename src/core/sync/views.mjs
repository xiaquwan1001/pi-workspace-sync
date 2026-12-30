// views 派生与冲突元数据：从全部设备 objects 重建，确定性可重放；视图写本机 stateDir/views（不进数据仓 git 合并面），冲突双留 + winner + conflicts 数组。
import { isDeepStrictEqual } from 'node:util';
import {
  clearConflict,
  listConflicts,
  readAllObjects,
  readConflict,
  readView,
  writeConflict,
  writeView,
} from './store.mjs';
import { compareLww, mergeGroup, normalizeEntry } from './merge.mjs';
import { DATA_REPO_WRITE_LOCK, withLock } from '../locks.mjs';

function sameConflict(prev, current) {
  return Boolean(prev && current) && isDeepStrictEqual(prev.versions, current.versions)
    && isDeepStrictEqual(prev.conflicts, current.conflicts);
}

function mergeWithResolution(kind, key, objects, now, prev) {
  const current = mergeGroup(kind, key, objects, { now });
  // 裁决只适用于当时的版本和冲突集合（例如租约到期后争抢者会改变）。
  if (!prev?.resolved || !prev.picked?.hash || !sameConflict(prev, current.conflict)) return current;
  return mergeGroup(kind, key, objects, { now, preferred: prev.picked });
}

export function buildViews(opts = {}) {
  const { stateDir, write = true, lockHeld = false } = opts;
  // 写 views/冲突的调用方若未持数据仓写锁，就在此串行化；sync/rebuild 已在
  // 外层持锁时传 lockHeld，避免同进程二次加锁。
  if (write && stateDir && !lockHeld) {
    return withLock(stateDir, DATA_REPO_WRITE_LOCK, 'rebuild', () => buildViewsLocked(opts));
  }
  return buildViewsLocked(opts);
}

function buildViewsLocked({
  repoRoot,
  stateDir,
  now = Date.now(),
  write = true,
  kinds = null,
} = {}) {
  const { objects, skipped } = readAllObjects(repoRoot, { kinds });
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
      const prev = stateDir ? readConflict(stateDir, kind, key) : null;
      const { view, conflict } = mergeWithResolution(kind, key, list, now, prev);
      stats.views += 1;
      if (conflict) {
        // 未解决的同一冲突重放时保留首次发现时间，避免无变化也反复写盘。
        if (prev?.createdAt && !prev.resolved && sameConflict(prev, conflict)) conflict.createdAt = prev.createdAt;
        stats.conflicts.push(conflict);
      }
      if (write) {
        const res = writeView(repoRoot, kind, key, view, { stateDir });
        if (res.written) stats.written += 1;
        if (conflict && stateDir) {
          // 再次分歧时保留上次 picked 作为历史，不再用它决定赢家。
          const meta = prev?.picked ? { ...conflict, resolved: false, picked: prev.picked } : conflict;
          if (writeConflict(stateDir, kind, key, meta).written) stats.conflictFiles += 1;
        } else if (prev && !prev.resolved) {
          clearConflict(stateDir, kind, key);
        }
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

export function resolveConflict(opts = {}) {
  const { stateDir } = opts;
  if (!stateDir) return resolveConflictLocked(opts);
  return withLock(stateDir, DATA_REPO_WRITE_LOCK, 'resolve', () => resolveConflictLocked(opts));
}

function resolveConflictLocked({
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
  const view = readView(repoRoot, kind, key, { stateDir });
  const hasConflict = Boolean(existing) || Boolean(view && Array.isArray(view.conflicts) && view.conflicts.length);
  const { conflict } = mergeGroup(kind, key, list, { now });
  if (!hasConflict || !conflict) return { ok: false, error: `没有冲突需要解决：${kind}/${key}` };
  // remote 可能匹配多台设备，先排除过期租约，再按 LWW 选取；显式选中的失效版本仍报错。
  const lease = conflict.conflicts.find((item) => item.reason === 'lease-contention');
  const candidates = pick === 'remote' && lease
    ? entries.filter((entry) => lease.hashes.includes(entry.hash)) : entries;
  const chosen = pickEntry(candidates, pick, deviceId);
  if (!chosen) return { ok: false, error: `--pick 无法匹配版本：${pick}` };
  const { view: nextView } = mergeGroup(kind, key, list, { now, preferred: chosen });
  if (!nextView.resolved) return { ok: false, error: `--pick 版本已失效：${pick}` };
  const resolvedAt = new Date(now).toISOString();
  const meta = {
    ...conflict,
    createdAt: existing?.createdAt && sameConflict(existing, conflict) ? existing.createdAt : conflict.createdAt,
    resolved: true,
    picked: { hash: chosen.hash, deviceId: chosen.deviceId, at: chosen.at },
    resolvedAt,
  };
  writeConflict(stateDir, kind, key, meta);
  const res = writeView(repoRoot, kind, key, nextView, { stateDir });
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
