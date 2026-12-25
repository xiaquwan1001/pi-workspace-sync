import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DEFAULTS, validateConfig } from '../../protocol/index.mjs';
import { readAllObjects } from '../sync/store.mjs';
import { expandTilde, fileExists, isDir, isSafeId, sh } from '../util.mjs';

const HARDCODE_GATE = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..', 'scripts', 'check-hardcode.mjs',
);

function deviceReadout(cfgCtx) {
  const cfgDevice = cfgCtx.config.device || {};
  const id = String(cfgCtx.deviceId || cfgDevice.id || '').trim();
  const aliases = Array.isArray(cfgDevice.aliases) ? [...cfgDevice.aliases] : [];
  const source = id ? (cfgCtx.sources['device.id'] || 'config') : 'missing';
  return { id, aliases, hub_device_id: String(cfgDevice.hub_device_id || ''), source };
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

// 只读跑硬编码门禁（不写盘、不联网）；脚本不在（如打包安装）时视为跳过。
function hardcodeGate() {
  if (!fileExists(HARDCODE_GATE)) return { ok: true, detail: '（未找到 scripts/check-hardcode.mjs，跳过）' };
  const res = sh(['node', HARDCODE_GATE], { timeout: 30000 });
  const summary = (res.out || res.err || '').trim().split(/\r?\n/).slice(-1)[0] || '';
  return { ok: res.rc === 0, detail: summary || `rc=${res.rc}` };
}

export async function runDoctor({ cfgCtx, args = {}, say = console.log } = {}) {
  const validation = validateConfig(cfgCtx.config);
  const deprecated = (validation.warnings || []).filter((w) => w.startsWith('deprecated key:'));
  const device = deviceReadout(cfgCtx);
  const legacy = legacyReadout(cfgCtx);
  const adaptersEnabled = [...(cfgCtx.config.sync?.adapters_enabled || DEFAULTS.sync.adapters_enabled)];
  const legacyFallbackEnabled = cfgCtx.config.legacy?.read_fallback !== false;
  const hardcode = hardcodeGate();
  const syncDataDir = cfgCtx.paths.syncDataDir || cfgCtx.paths.dataDir;
  const objectsScan = readAllObjects(syncDataDir);
  const paths = {
    config_root: cfgCtx.configDir,
    config_path: cfgCtx.configPath,
    data_dir: cfgCtx.paths.dataDir,
    sync_data_dir: syncDataDir,
    state_dir: cfgCtx.paths.stateDir,
    inbox_dir: cfgCtx.paths.inboxDir,
    unit_dir: cfgCtx.paths.unitDir,
    legacy_dir: legacy.repo_dir,
  };
  const deviceIdSafe = Boolean(device.id) && isSafeId(device.id);
  const checks = [
    { name: 'config_file', ok: Boolean(cfgCtx.paths.configPath), detail: cfgCtx.paths.configPath || '（未配置，使用默认/环境变量）' },
    {
      name: 'legacy_config_migration',
      ok: !cfgCtx.configLegacy,
      detail: cfgCtx.configLegacy
        ? `使用旧配置 ${cfgCtx.legacyConfigPath || cfgCtx.configPath}（只读回退）；请迁移到 ${path.join(cfgCtx.configDir, 'config.toml')}`
        : '已使用新配置路径',
    },
    {
      name: 'device_id_set',
      ok: deviceIdSafe,
      detail: !device.id
        ? '（未设置 [device].id，请跑 `pws init` 生成稳定 UUID）'
        : (deviceIdSafe ? device.id : `${device.id}（格式非法：仅允许字母数字开头，含 . _ -，长度 1-128；请跑 \`pws init --force\` 重新生成）`),
    },
    { name: 'data_dir_exists', ok: isDir(cfgCtx.paths.dataDir), detail: cfgCtx.paths.dataDir },
    { name: 'sync_data_dir_exists', ok: isDir(syncDataDir), detail: syncDataDir },
    {
      name: 'state_dir_separate',
      ok: path.resolve(cfgCtx.paths.stateDir) !== path.resolve(cfgCtx.paths.dataDir)
        && path.resolve(cfgCtx.paths.stateDir) !== path.resolve(syncDataDir),
      detail: cfgCtx.paths.stateDir,
    },
    {
      name: 'legacy_fallback_ok',
      ok: legacy.readable || !legacyFallbackEnabled,
      detail: legacy.readable
        ? `${legacy.repo_dir}（可读）`
        : (legacyFallbackEnabled ? `${legacy.repo_dir}（不存在或不可读；只读回退不可用）` : `${legacy.repo_dir}（read_fallback=false，已关闭）`),
    },
    {
      name: 'object_schema',
      ok: objectsScan.skipped.legacySchema === 0,
      detail: objectsScan.skipped.legacySchema === 0
        ? `schema=pi-workspace-sync/v1（objects=${objectsScan.objects.length}）`
        : `跳过 ${objectsScan.skipped.legacySchema} 个旧 schema 对象（请重建数据仓或删除旧对象）`,
    },
    {
      name: 'config_deprecated',
      ok: deprecated.length === 0,
      detail: deprecated.length ? deprecated.join('; ') : '无 deprecated 配置键',
    },
    { name: 'hardcode_gate', ok: hardcode.ok, detail: hardcode.detail },
  ];
  const out = {
    version: 2,
    ok: validation.ok && deviceIdSafe && !cfgCtx.configLegacy,
    host: cfgCtx.host,
    host_raw: cfgCtx.hostRaw,
    host_source: cfgCtx.hostSource,
    device,
    hub_device_id: device.hub_device_id,
    config_dir: cfgCtx.configDir,
    config_path: cfgCtx.configPath,
    config_explicit: Boolean(cfgCtx.configExplicit),
    config_legacy: Boolean(cfgCtx.configLegacy),
    legacy_config_path: cfgCtx.legacyConfigPath || null,
    sources: cfgCtx.sources,
    validation,
    deprecated,
    paths,
    legacy,
    adapters: { enabled: adaptersEnabled, count: adaptersEnabled.length },
    checks,
    effective: {
      data: cfgCtx.config.data,
      state: cfgCtx.config.state,
      device: cfgCtx.config.device,
      sync: cfgCtx.config.sync,
      writeback: cfgCtx.config.writeback,
      legacy: cfgCtx.config.legacy,
      pi: cfgCtx.config.pi,
      schedule: cfgCtx.config.schedule,
    },
  };
  if (args.json) {
    say(JSON.stringify(out, null, 1));
    return 0;
  }
  say(`pws doctor  host=${out.host}${out.host_raw !== out.host ? ` (raw=${out.host_raw})` : ''}  source=${out.host_source}`);
  say(`device.id=${out.device.id || '（未设置）'}  source=${out.device.source}  aliases=${out.device.aliases.join(',') || '—'}`);
  say(`adapters=${out.adapters.count}（${out.adapters.enabled.join(',')}）`);
  say(`legacy=${out.legacy.repo_dir}（${out.legacy.readable ? '可读' : '不可读'}）`);
  say(`config=${out.config_path || '（未找到，使用默认/环境变量）'}`);
  say(`config_dir=${out.config_dir}`);
  say(`data=${out.paths.data_dir}`);
  say(`sync_data=${out.paths.sync_data_dir}`);
  say(`state=${out.paths.state_dir}`);
  say(`inbox=${out.paths.inbox_dir}`);
  for (const w of validation.warnings || []) say(`WARN ${w}`);
  for (const c of checks) say(`${c.ok ? 'OK  ' : 'WARN'} ${c.name}: ${c.detail}`);
  return 0;
}
