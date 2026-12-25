// 每设备清单：seq 水位（单调递增）、adapter cursor、能力位。
import { KINDS } from '../../protocol/index.mjs';
import { readManifestFile, writeManifestFile } from './store.mjs';

export const MANIFEST_SCHEMA = 'pi-workspace-sync/sync-manifest/v1';

export function defaultManifest(deviceId, { epoch = 1 } = {}) {
  return {
    schema: MANIFEST_SCHEMA,
    deviceId,
    epoch,
    seq: 0,
    adapters: {},
    capabilities: {
      objects: true,
      blobs: false,
      writeback: false,
      kinds: Object.keys(KINDS).sort(),
    },
    updatedAt: '',
  };
}

export function readManifest(repoRoot, deviceId, { epoch = 1 } = {}) {
  const existing = readManifestFile(repoRoot, deviceId);
  if (!existing || typeof existing !== 'object' || Array.isArray(existing)) {
    return defaultManifest(deviceId, { epoch });
  }
  const base = defaultManifest(deviceId, { epoch });
  return {
    ...base,
    ...existing,
    schema: MANIFEST_SCHEMA,
    deviceId,
    epoch: Number.isFinite(existing.epoch) ? existing.epoch : epoch,
    seq: Number.isFinite(existing.seq) && existing.seq >= 0 ? existing.seq : 0,
    adapters: existing.adapters && typeof existing.adapters === 'object' && !Array.isArray(existing.adapters)
      ? { ...existing.adapters }
      : {},
    capabilities: {
      ...base.capabilities,
      ...(existing.capabilities && typeof existing.capabilities === 'object' ? existing.capabilities : {}),
    },
  };
}

// 幂等更新：seq 只增不减；相同 key+hash 不写不计数（调用方只把 written>0 传进来）。
export function updateManifest(prev, {
  deviceId,
  written = 0,
  ran = [],
  adapterStats = {},
  capabilities,
  at = new Date().toISOString(),
} = {}) {
  const before = prev.seq;
  const nextSeq = written > 0 ? Math.max(prev.seq + 1, before + 1) : prev.seq;
  const adapters = { ...(prev.adapters || {}) };
  let adaptersChanged = false;
  for (const id of ran) {
    const stats = adapterStats[id] || {};
    const produced = Number.isFinite(stats.produced) ? stats.produced : (adapters[id]?.lastProduced ?? 0);
    const cursor = stats.cursor && typeof stats.cursor === 'object' ? stats.cursor : (adapters[id]?.cursor ?? {});
    const prevEntry = adapters[id];
    if (prevEntry && prevEntry.lastProduced === produced
      && JSON.stringify(prevEntry.cursor || {}) === JSON.stringify(cursor)) {
      continue;
    }
    adaptersChanged = true;
    adapters[id] = { lastRunAt: at, lastProduced: produced, cursor };
  }
  const changed = nextSeq !== prev.seq || adaptersChanged;
  return {
    manifest: {
      ...prev,
      schema: MANIFEST_SCHEMA,
      deviceId,
      seq: nextSeq,
      adapters,
      capabilities: {
        ...(prev.capabilities || {}),
        ...(capabilities || {}),
        kinds: Object.keys(KINDS).sort(),
      },
      updatedAt: changed ? at : (prev.updatedAt || at),
    },
    before,
    after: nextSeq,
  };
}

export function writeManifest(repoRoot, deviceId, manifest) {
  return writeManifestFile(repoRoot, deviceId, manifest);
}
