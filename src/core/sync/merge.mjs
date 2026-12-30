// 合并策略：LWW / device-scoped / 行级 CAS / OR-Set+TTL / 只增。
// 输入是同一 (kind,key) 的全部设备对象；输出确定性 view + 冲突元数据（冲突时双版永留 objects/）。
import { KINDS } from '../../protocol/index.mjs';

export const VIEW_SCHEMA = 'pi-workspace-sync/view/v1';
export const CONFLICT_SCHEMA = 'pi-workspace-sync/conflict/v1';
const TERMINAL_STATES = new Set(['done', 'cancelled', 'canceled', 'archived']);

function timeValue(value) {
  if (!value) return 0;
  const t = Date.parse(String(value));
  return Number.isNaN(t) ? 0 : t;
}

function objAtValue(obj) {
  return obj?.rev?.at || obj?.value?.at || obj?.value?.lastActivity
    || obj?.value?.updated_at || obj?.value?.heartbeat_at || obj?.value?.claimed_at || '';
}

function objTime(obj) {
  return timeValue(objAtValue(obj));
}

function versionOf(obj) {
  const n = Number(obj?.value?.version);
  return Number.isFinite(n) ? n : 0;
}

function normalizeEntry(obj) {
  return {
    hash: obj.hash,
    deviceId: obj.namespace?.deviceId || '',
    at: objAtValue(obj),
    time: objTime(obj),
    rev: obj.rev || null,
    version: versionOf(obj),
    state: obj.value?.state ?? null,
    tombstone: Boolean(obj.tombstone === true || obj.rev?.deleted === true),
    obj,
  };
}

// LWW 比较：先时间，再 deviceId 字典序（同 at 用 deviceId 破平）。
export function compareLww(a, b) {
  if (a.time !== b.time) return a.time - b.time;
  if (a.deviceId !== b.deviceId) return a.deviceId < b.deviceId ? -1 : 1;
  if (a.hash !== b.hash) return a.hash < b.hash ? -1 : 1;
  return 0;
}

function sortEntries(entries) {
  return [...entries].sort((a, b) => {
    if (a.deviceId !== b.deviceId) return a.deviceId < b.deviceId ? -1 : 1;
    if (a.time !== b.time) return a.time - b.time;
    return a.hash < b.hash ? -1 : (a.hash > b.hash ? 1 : 0);
  });
}

function pickMax(entries, cmp = compareLww) {
  let best = null;
  for (const e of entries) {
    if (!best || cmp(e, best) > 0) best = e;
  }
  return best;
}

function publicVersion(e) {
  return {
    hash: e.hash,
    deviceId: e.deviceId,
    at: e.at,
    version: e.version,
    state: e.state,
    tombstone: Boolean(e.tombstone),
  };
}

function makeBaseView(kind, key, entries) {
  return {
    schema: VIEW_SCHEMA,
    kind,
    key,
    strategy: KINDS[kind]?.mergeStrategy || 'unknown',
    scope: KINDS[kind]?.scope || 'shared',
    updatedAt: pickMax(entries)?.at || '',
    versions: sortEntries(entries).map(publicVersion),
    winner: null,
    value: null,
    deleted: false,
    conflicts: [],
  };
}

function applyWinner(view, winner) {
  if (winner.tombstone) {
    view.deleted = true;
    view.value = null;
    view.winner = { hash: winner.hash, deviceId: winner.deviceId, at: winner.at };
    return;
  }
  view.deleted = false;
  view.value = winner.obj.value;
  view.winner = { hash: winner.hash, deviceId: winner.deviceId, at: winner.at };
}

function distinctHashes(entries) {
  return [...new Set(entries.map((e) => e.hash))];
}

function distinctDevices(entries) {
  return [...new Set(entries.map((e) => e.deviceId))];
}

function findPreferred(entries, preferred) {
  if (!preferred) return null;
  // hash 只覆盖 value，多个设备可以拥有相同内容。兼容旧的纯 hash 调用。
  const { hash, deviceId } = typeof preferred === 'string' ? { hash: preferred } : preferred;
  return entries.find((e) => e.hash === hash && (!deviceId || e.deviceId === deviceId)) || null;
}

function buildConflict(kind, key, entries, { winner, conflicts, now = Date.now() }) {
  return {
    schema: CONFLICT_SCHEMA,
    kind,
    key,
    strategy: KINDS[kind]?.mergeStrategy || 'unknown',
    createdAt: new Date(now).toISOString(),
    winner: winner ? { hash: winner.hash, deviceId: winner.deviceId, at: winner.at } : null,
    conflicts,
    versions: sortEntries(entries).map(publicVersion),
  };
}

function mergeLww(kind, key, entries, { preferred = null, now } = {}) {
  const view = makeBaseView(kind, key, entries);
  let winner = pickMax(entries);
  const hashes = distinctHashes(entries);
  const devices = distinctDevices(entries);
  const conflictEntries = [];
  if (hashes.length > 1 && devices.length > 1) {
    conflictEntries.push({
      reason: 'lww',
      winnerHash: winner.hash,
      hashes: [...hashes].sort(),
      devices: [...devices].sort(),
    });
  }
  const picked = findPreferred(entries, preferred);
  if (picked) {
    winner = picked;
    view.resolved = true;
  }
  applyWinner(view, winner);
  if (!picked) view.conflicts = conflictEntries;
  return {
    view,
    conflict: conflictEntries.length && !picked
      ? buildConflict(kind, key, entries, { winner, conflicts: conflictEntries, now })
      : null,
  };
}

function mergeDeviceScoped(kind, key, entries) {
  const view = makeBaseView(kind, key, entries);
  // 同设备内按 LWW 取最新；不跨设备合并。设备的最新对象为 tombstone 时该设备声明失效。
  const byDevice = new Map();
  for (const e of entries) {
    const prev = byDevice.get(e.deviceId);
    if (!prev || compareLww(e, prev) > 0) byDevice.set(e.deviceId, e);
  }
  view.deviceScoped = true;
  view.devices = {};
  const live = [];
  for (const [devId, e] of [...byDevice.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
    if (e.tombstone) continue;
    live.push(e);
    view.devices[devId] = {
      hash: e.hash,
      at: e.at,
      rev: e.rev,
      value: e.obj.value,
    };
  }
  if (!live.length) {
    view.deleted = true;
    view.winner = null;
    view.value = null;
    return { view, conflict: null };
  }
  const winner = pickMax(live);
  view.winner = { hash: winner.hash, deviceId: winner.deviceId, at: winner.at };
  view.value = winner.obj.value;
  return { view, conflict: null };
}

function mergeSetLike(kind, key, entries) {
  // or-set / append-only：同 key 全部版本保留在 versions；winner 取最新，不丢历史。
  // 删除以带修订时间的 tombstone 参与同一 key 的 LWW 比较，删除后旧值不再作为 winner。
  const view = makeBaseView(kind, key, entries);
  const winner = pickMax(entries);
  applyWinner(view, winner);
  return { view, conflict: null };
}

function mergeCas(kind, key, entries, { preferred = null, now } = {}) {
  const view = makeBaseView(kind, key, entries);
  view.strategy = 'cas';
  const cmpCas = (a, b) => {
    if (a.version !== b.version) return a.version - b.version;
    return compareLww(a, b);
  };
  const isTerminal = (e) => e.tombstone || TERMINAL_STATES.has(String(e.state ?? ''));
  const terminal = entries.filter(isTerminal);
  const nonTerminal = entries.filter((e) => !isTerminal(e));
  const conflictEntries = [];
  let winner;
  if (terminal.length) {
    winner = pickMax(terminal, cmpCas);
    const sameMaxTerminal = terminal.filter((e) => e.version === winner.version && e.hash !== winner.hash);
    if (sameMaxTerminal.length) {
      conflictEntries.push({
        reason: 'cas',
        detail: `terminal version ${winner.version} has divergent hashes`,
        hashes: distinctHashes(terminal.filter((e) => e.version === winner.version)).sort(),
      });
    }
    const override = nonTerminal.filter((e) => e.version >= winner.version);
    if (override.length) {
      conflictEntries.push({
        reason: 'terminal-protection',
        detail: `non-terminal version >= terminal version ${winner.version}`,
        hashes: override.map((e) => e.hash).sort(),
      });
    }
  } else {
    winner = pickMax(entries, cmpCas);
    const sameMax = entries.filter((e) => e.version === winner.version);
    const hashesAtMax = distinctHashes(sameMax);
    const devicesAtMax = distinctDevices(sameMax);
    if (hashesAtMax.length > 1 && devicesAtMax.length > 1) {
      conflictEntries.push({
        reason: 'cas',
        detail: `same task version ${winner.version} modified on multiple devices`,
        hashes: hashesAtMax.sort(),
        devices: devicesAtMax.sort(),
      });
    }
  }
  const picked = findPreferred(entries, preferred);
  if (picked) { winner = picked; view.resolved = true; }
  if (winner.tombstone) {
    view.deleted = true;
    view.value = null;
  } else {
    view.deleted = false;
    view.value = winner.obj.value;
  }
  view.winner = {
    hash: winner.hash,
    deviceId: winner.deviceId,
    at: winner.at,
    version: winner.version,
    ...(winner.tombstone ? { tombstone: true } : {}),
  };
  view.terminal = terminal.length > 0;
  if (!picked) view.conflicts = conflictEntries;
  return {
    view,
    conflict: conflictEntries.length && !picked
      ? buildConflict(kind, key, entries, { winner, conflicts: conflictEntries, now })
      : null,
  };
}

function mergeLease(kind, key, entries, { now = Date.now(), preferred = null } = {}) {
  const view = makeBaseView(kind, key, entries);
  const liveEntries = entries.filter((e) => !e.tombstone);
  const tombstoneEntries = entries.filter((e) => e.tombstone);
  if (!liveEntries.length && tombstoneEntries.length) {
    let taskId = key;
    for (const e of tombstoneEntries) {
      const val = e.obj.value || {};
      if (val.task_id !== undefined) taskId = String(val.task_id);
    }
    view.deleted = true;
    view.winner = null;
    view.value = { task_id: taskId, owner: null, declarations: [], contention: false };
    view.conflicts = [];
    return { view, conflict: null };
  }
  const declarations = new Map();
  let taskId = key;
  for (const e of liveEntries) {
    const val = e.obj.value || {};
    if (val.task_id !== undefined) taskId = String(val.task_id);
    const raws = Array.isArray(val.declarations) && val.declarations.length
      ? val.declarations
      : [{ deviceId: e.deviceId, owner: val.owner ?? null, expiresAt: val.expires_at ?? null }];
    for (const d of raws) {
      const devId = String(d?.deviceId ?? e.deviceId ?? '');
      const owner = d?.owner ?? val.owner ?? null;
      const expiresAt = d?.expiresAt ?? val.expires_at ?? null;
      const keyId = `${devId}|${owner}|${expiresAt}`;
      const expiresMs = expiresAt == null ? NaN : timeValue(expiresAt);
      const hasExpiry = expiresAt !== null && expiresAt !== undefined && Number.isFinite(expiresMs);
      const active = hasExpiry && expiresMs > now;
      if (!declarations.has(keyId)) {
        declarations.set(keyId, {
          deviceId: devId,
          owner,
          expiresAt,
          heartbeatAt: val.heartbeat_at ?? null,
          claimedAt: val.claimed_at ?? null,
          attempt: val.attempt ?? null,
          active,
          validity: active ? 'active' : (hasExpiry ? 'expired' : 'unknown-expiry'),
          observedAt: val.observedAt ?? e.at ?? null,
          sourceHash: e.hash,
        });
      }
    }
  }
  const all = [...declarations.values()].sort((a, b) => (
    `${a.deviceId}|${a.owner}`.localeCompare(`${b.deviceId}|${b.owner}`)
  ));
  const active = all.filter((d) => d.active);
  const conflictEntries = [];
  if (active.length > 1) {
    conflictEntries.push({
      reason: 'lease-contention',
      detail: `${active.length} active declarations on task ${key}; not stealing lock`,
      devices: [...new Set(active.map((d) => d.deviceId))].sort(),
      hashes: [...new Set(active.map((d) => d.sourceHash))].sort(),
    });
  }
  let winner = null;
  if (active.length === 1) {
    winner = liveEntries.find((e) => e.hash === active[0].sourceHash) || pickMax(liveEntries);
  }
  // TTL 会在对象版本未变时淘汰声明；历史裁决也不能复活已过期的租约。
  const preferredEntry = findPreferred(liveEntries, preferred);
  const picked = preferredEntry && active.some((d) => d.sourceHash === preferredEntry.hash)
    ? preferredEntry : null;
  if (picked) { winner = picked; view.resolved = true; }
  view.winner = winner
    ? { hash: winner.hash, deviceId: winner.deviceId, at: winner.at }
    : null;
  view.value = {
    task_id: taskId,
    owner: active.length === 1 ? active[0].owner : (winner ? winner.obj.value?.owner ?? null : null),
    declarations: all,
    contention: active.length > 1,
  };
  if (!picked) view.conflicts = conflictEntries;
  return {
    view,
    conflict: conflictEntries.length && !picked
      ? buildConflict(kind, key, entries, { winner, conflicts: conflictEntries, now })
      : null,
  };
}

export function mergeGroup(kind, key, objects, opts = {}) {
  const entries = objects.map(normalizeEntry);
  const strategy = KINDS[kind]?.mergeStrategy || 'unknown';
  switch (strategy) {
    case 'lww': return mergeLww(kind, key, entries, opts);
    case 'device-scoped': return mergeDeviceScoped(kind, key, entries, opts);
    case 'or-set':
    case 'append-only': return mergeSetLike(kind, key, entries, opts);
    case 'cas': return mergeCas(kind, key, entries, opts);
    case 'or-set-ttl': return mergeLease(kind, key, entries, opts);
    default: return mergeSetLike(kind, key, entries, opts);
  }
}

export { normalizeEntry, objAtValue, timeValue, TERMINAL_STATES };
