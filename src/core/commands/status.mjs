// status 命令：纯本地离线状态（本机 manifest 水位 + 数据仓各设备 object/manifest 计数 + 待裁决冲突）。
// 不做 ssh 探测、不访问 hub；--pull 时可选调用 publish.pullData 拉数据仓。
import fs from 'node:fs';
import path from 'node:path';
import { DEFAULTS } from '../../protocol/index.mjs';
import { pullData } from '../publish.mjs';
import { LockBusyError } from '../locks.mjs';
import { listStateConflicts } from '../sync/views.mjs';
import { viewsDirFor } from '../sync/store.mjs';
import { expandTilde, fileExists, isDir, isoNow, readJson } from '../util.mjs';

function dirEntries(dir) {
  try { return fs.readdirSync(dir, { withFileTypes: true }); } catch { return []; }
}

// 数据仓 objects/<kind>/<deviceId>/*.json 的只读盘算；无仓/无目录时给空结构。
function scanObjects(repoRoot) {
  const byKind = {};
  const byDevice = {};
  let count = 0;
  const objectsRoot = path.join(repoRoot, 'objects');
  if (!isDir(objectsRoot)) return { by_kind: byKind, devices: [], count: 0, by_device: byDevice };
  for (const kindEntry of dirEntries(objectsRoot)) {
    if (!kindEntry.isDirectory()) continue;
    const kindDir = path.join(objectsRoot, kindEntry.name);
    let kindCount = 0;
    for (const devEntry of dirEntries(kindDir)) {
      if (!devEntry.isDirectory()) continue;
      const devDir = path.join(kindDir, devEntry.name);
      const n = dirEntries(devDir).filter((e) => e.isFile() && e.name.endsWith('.json')).length;
      if (!n) continue;
      kindCount += n;
      byDevice[devEntry.name] = (byDevice[devEntry.name] || 0) + n;
    }
    if (kindCount) byKind[kindEntry.name] = kindCount;
    count += kindCount;
  }
  const devices = Object.keys(byDevice).sort();
  return { by_kind: byKind, devices, count, by_device: byDevice };
}

function scanManifests(repoRoot) {
  const syncDir = path.join(repoRoot, 'sync');
  const byDevice = {};
  for (const entry of dirEntries(syncDir)) {
    if (!entry.isFile()) continue;
    const m = /^manifest-(.+)\.json$/.exec(entry.name);
    if (!m) continue;
    const deviceId = m[1];
    const manifest = readJson(path.join(syncDir, entry.name), null);
    const epochDoc = readJson(path.join(syncDir, `epoch-${deviceId}.json`), null);
    const seq = Number(manifest?.seq);
    const epoch = Number(epochDoc?.epoch) || Number(manifest?.epoch) || 0;
    byDevice[deviceId] = {
      seq: Number.isFinite(seq) ? seq : 0,
      epoch: Number.isFinite(epoch) ? epoch : 0,
      updated_at: manifest?.updatedAt || null,
    };
  }
  return { count: Object.keys(byDevice).length, by_device: byDevice };
}

function countJsonFiles(dir) {
  let n = 0;
  for (const entry of dirEntries(dir)) {
    if (entry.isDirectory()) n += countJsonFiles(path.join(dir, entry.name));
    else if (entry.isFile() && entry.name.endsWith('.json')) n += 1;
  }
  return n;
}

function legacyReadout(cfgCtx) {
  const raw = cfgCtx.config.legacy?.repo_dir || DEFAULTS.legacy.repo_dir;
  const repoDir = expandTilde(raw, cfgCtx.home);
  const readable = isDir(repoDir) && (
    fileExists(path.join(repoDir, '.git'))
    || ['status', 'next', 'sessions', 'notes'].some((d) => isDir(path.join(repoDir, d)))
  );
  return { repo_dir: repoDir, readable };
}

export async function runStatus({ cfgCtx, args = {}, say = console.log, warn = console.error } = {}) {
  const host = cfgCtx.host;
  const repoRoot = cfgCtx.paths.syncDataDir || cfgCtx.paths.dataDir;
  const deviceId = String(cfgCtx.deviceId || cfgCtx.config.device?.id || '').trim();
  const label = deviceId || host;

  const out = {
    version: 2,
    host,
    host_raw: cfgCtx.hostRaw,
    host_source: cfgCtx.hostSource,
    device_id: deviceId || null,
    at: isoNow(),
    config_path: cfgCtx.paths.configPath,
    config_legacy: Boolean(cfgCtx.configLegacy),
    sync_data_dir: repoRoot,
    state_dir: cfgCtx.paths.stateDir,
  };

  if (args.pull) {
    try {
      const pulled = pullData(cfgCtx);
      out.pull = pulled;
      if (pulled.rc !== 0) warn(`pull 失败（继续用本地副本）：${String(pulled.detail || '').slice(0, 200)}`);
    } catch (err) {
      if (err instanceof LockBusyError || err?.name === 'LockBusyError') {
        // 另一写者持有数据仓写锁：只读状态继续输出，不抢锁也不写回宿主。
        out.pull = { rc: 0, skipped: true, reason: 'busy', detail: String(err.message || err) };
        warn(String(err.message || err));
      } else {
        throw err;
      }
    }
  }

  const objects = scanObjects(repoRoot);
  const manifests = scanManifests(repoRoot);
  const ownManifestRaw = readJson(path.join(repoRoot, 'sync', `manifest-${label}.json`), null);
  const ownEpochRaw = readJson(path.join(repoRoot, 'sync', `epoch-${label}.json`), null);
  const ownSeq = Number(ownManifestRaw?.seq);
  const ownEpoch = Number(ownEpochRaw?.epoch) || Number(ownManifestRaw?.epoch) || 0;
  const ownManifest = manifests.by_device[label] || {
    seq: Number.isFinite(ownSeq) ? ownSeq : 0,
    epoch: Number.isFinite(ownEpoch) ? ownEpoch : 0,
    updated_at: ownManifestRaw?.updatedAt || null,
  };
  const conflicts = listStateConflicts(cfgCtx.paths.stateDir);
  const viewsDir = viewsDirFor(repoRoot, cfgCtx.paths.stateDir);
  const deviceIds = [...new Set([...objects.devices, ...Object.keys(manifests.by_device)])].sort();
  const devices = deviceIds.map((id) => ({
    device_id: id,
    objects: objects.by_device[id] || 0,
    manifest: manifests.by_device[id] || { seq: 0, epoch: 0, updated_at: null },
  }));

  out.manifest = { seq: ownManifest.seq, epoch: ownManifest.epoch, updated_at: ownManifest.updated_at };
  out.objects = objects;
  out.manifests = manifests;
  out.devices = devices;
  out.views_dir = viewsDir;
  out.views = { dir: viewsDir, count: countJsonFiles(viewsDir), conflicts: conflicts.length };
  out.conflicts = conflicts;
  out.legacy = legacyReadout(cfgCtx);
  out.adapters = {
    enabled: [...(cfgCtx.config.sync?.adapters_enabled || DEFAULTS.sync.adapters_enabled)],
  };

  if (args.json) {
    say(JSON.stringify(out, null, 1));
    return 0;
  }
  say(`主机 ${host}${deviceId ? ` / device ${deviceId}` : ''}   ${out.at}`);
  say(`配置 ${out.config_path || '（默认/环境）'}${out.config_legacy ? '（旧配置只读回退）' : ''}`);
  say(`对象仓 ${out.sync_data_dir}  state ${out.state_dir}`);
  say(`对象 ${objects.count}（${Object.keys(objects.by_kind).length} kind / ${objects.devices.length} 设备）  `
    + `views ${out.views.count}  冲突 ${conflicts.length}  manifest seq=${out.manifest.seq} epoch=${out.manifest.epoch}`);
  for (const d of devices) {
    say(`  设备 ${d.device_id}: objects=${d.objects} manifest seq=${d.manifest.seq} epoch=${d.manifest.epoch}`);
  }
  for (const c of conflicts) {
    const tag = c.resolved ? 'RESOLVED' : 'CONFLICT';
    say(`  ${tag} ${c.kind}/${c.key} strategy=${c.strategy}`);
  }
  say(`legacy ${out.legacy.repo_dir}（${out.legacy.readable ? '可读' : '不可读'}）`);
  if (out.pull) say(`pull rc=${out.pull.rc}${out.pull.skipped ? ' (skipped)' : ''}`);
  return 0;
}
