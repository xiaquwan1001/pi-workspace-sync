import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DEFAULTS } from '../../protocol/index.mjs';
import { parseToml } from '../config.mjs';
import { epochPath } from '../sync/store.mjs';
import { assertSafeDeviceId, expandTilde, fileExists, isoNow, readJson, readText, sh, writeJsonAtomic, writeTextAtomic } from '../util.mjs';

// 对象同步层数据仓的 orphan 分支名。
export const SYNC_BRANCH = 'sync/v1';

// 仓库内的 CLI bin（打包安装布局无关，不存在则回退到命令名 pws）。
const CLI_BIN_CANDIDATE = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..', 'bin', 'pws.mjs',
);

function tomlString(value) {
  return JSON.stringify(String(value ?? ''));
}

function tomlArray(values) {
  return `[${values.map((v) => tomlString(v)).join(', ')}]`;
}

export function configTemplate(cfgCtx, { deviceId = '', syncRepoDir = '' } = {}) {
  const cfg = cfgCtx.config;
  const sync = cfg.sync || DEFAULTS.sync;
  const writeback = cfg.writeback || DEFAULTS.writeback;
  const pi = cfg.pi || DEFAULTS.pi;
  const repoDir = syncRepoDir || cfgCtx.paths.syncDataDir || cfgCtx.paths.dataDir;
  const legacyDefault = DEFAULTS.legacy.repo_dir;
  const legacyConfigured = cfg.legacy?.repo_dir || '';
  const legacyRepoDir = legacyConfigured
    && path.resolve(expandTilde(legacyConfigured, cfgCtx.home)) !== path.resolve(expandTilde(legacyDefault, cfgCtx.home))
    ? legacyConfigured
    : legacyDefault;
  const legacyReadFallback = cfg.legacy?.read_fallback !== false;
  const lines = [
    '# pi-workspace-sync 本机配置（由 `pws init` 生成；配置只放路径/引用，不放凭据原文）',
    '',
    '[device]',
    '# 稳定设备身份（init 生成一次，勿手改）；换机/重装请重新 init 或换新 id',
    `id = ${tomlString(deviceId)}`,
    'aliases = []',
    'hub_device_id = ""',
    '',
    '[data]',
    `remote = ${tomlString(cfg.data?.remote || 'origin')}`,
    `branch = ${tomlString(cfg.data?.branch || SYNC_BRANCH)}`,
    '',
    '[state]',
    `dir = ${tomlString(cfgCtx.paths.stateDir)}`,
    `inbox_dir = ${tomlString(cfgCtx.paths.inboxDir)}`,
    '',
    '[sync]',
    `repo_dir = ${tomlString(repoDir)}`,
    `objects_max_kb = ${Number(sync.objects_max_kb ?? 256)}`,
    `max_blob_mb = ${Number(sync.max_blob_mb ?? 0)}`,
    `text_clip = ${Number(sync.text_clip ?? 4000)}`,
    `push_retries = ${Number(sync.push_retries ?? 3)}`,
    `stale_presence_min = ${Number(sync.stale_presence_min ?? 15)}`,
    `adapters_enabled = ${tomlArray(sync.adapters_enabled || DEFAULTS.sync.adapters_enabled)}`,
    '',
    '[writeback]',
    `allow = ${tomlArray(writeback.allow || [])}`,
    '',
    '[pi]',
    `sessions_dir = ${tomlString(pi.sessions_dir || '')}`,
    `auto_next_dir = ${tomlString(pi.auto_next_dir || '')}`,
    `mustdo_dir = ${tomlString(pi.mustdo_dir || '')}`,
    `agent_dir = ${tomlString(pi.agent_dir || '')}`,
    `taskboard_db = ${tomlString(pi.taskboard_db || '')}`,
    `session_history_dir = ${tomlString(pi.session_history_dir || '')}`,
    `mailbox_dir = ${tomlString(pi.mailbox_dir || '')}`,
    `pi_hub_dir = ${tomlString(pi.pi_hub_dir || '')}`,
    `handoff_state_dir = ${tomlString(pi.handoff_state_dir || '')}`,
    `session_locks_dir = ${tomlString(pi.session_locks_dir || '')}`,
    `session_integrity_dir = ${tomlString(pi.session_integrity_dir || '')}`,
    '',
    '[legacy]',
    `repo_dir = ${tomlString(legacyRepoDir)}`,
    `read_fallback = ${legacyReadFallback}`,
    '',
    '[schedule]',
    `sync_every_min = ${Number(cfg.schedule?.sync_every_min ?? 10)}`,
    '',
  ];
  return lines.join('\n');
}

function quoteExec(entry) {
  return /\s/.test(entry) ? `"${entry}"` : entry;
}

function serviceText({ desc, entry, args, workingDir, host }) {
  const lines = [
    '[Unit]',
    `Description=pi-workspace-sync ${desc}`,
    '',
    '[Service]',
    'Type=oneshot',
    `Environment=PWS_HOST=${host}`,
    `WorkingDirectory=${workingDir}`,
    `ExecStartPre=-${quoteExec(entry)} pullself`,
    `ExecStart=${quoteExec(entry)} ${args}`,
    'Nice=10',
    '',
  ];
  return lines.join('\n');
}

function timerText({ desc, timer }) {
  return [
    '[Unit]',
    `Description=pi-workspace-sync ${desc} 定时器`,
    '',
    '[Timer]',
    timer,
    'Persistent=false',
    'AccuracySec=30s',
    '',
    '[Install]',
    'WantedBy=timers.target',
    '',
  ].join('\n');
}

export function renderUnits(cfgCtx, { entry, host } = {}) {
  const h = host || cfgCtx.host;
  const resolvedEntry = entry
    || (fileExists(CLI_BIN_CANDIDATE) ? CLI_BIN_CANDIDATE : 'pws');
  const workingDir = cfgCtx.home;
  const syncEvery = Number(cfgCtx.config.schedule?.sync_every_min ?? 10);
  return [{
    name: 'pws-sync',
    service: serviceText({ desc: '对象同步', entry: resolvedEntry, args: 'sync', workingDir, host: h }),
    timer: timerText({ desc: '对象同步', timer: `OnCalendar=*:0/${syncEvery}` }),
  }];
}

function existingDeviceId(configPath) {
  const text = readText(configPath);
  if (!text) return '';
  try {
    const doc = configPath.endsWith('.json') ? JSON.parse(text) : parseToml(text);
    return String(doc?.device?.id || '').trim();
  } catch {
    return '';
  }
}

function existingEpoch(dataDir, deviceId) {
  const doc = readJson(epochPath(dataDir, deviceId), null);
  const n = Number(doc?.epoch);
  return Number.isFinite(n) && n >= 1 ? n : 0;
}

export async function runInit({ cfgCtx, args = {}, say = console.log, warn = console.error } = {}) {
  const configPath = cfgCtx.configPath && !cfgCtx.configLegacy
    ? cfgCtx.configPath
    : path.join(cfgCtx.configDir, 'config.toml');
  const legacyDir = expandTilde(cfgCtx.config.legacy?.repo_dir || DEFAULTS.legacy.repo_dir, cfgCtx.home);
  const configuredSyncDir = cfgCtx.paths.syncDataDir || cfgCtx.paths.dataDir;
  const defaultSyncDir = cfgCtx.paths.defaultDataDir
    || path.join(cfgCtx.home, '.local', 'share', 'pi-workspace-sync', 'repo');
  const newDataDir = path.resolve(configuredSyncDir) === path.resolve(legacyDir)
    ? defaultSyncDir
    : configuredSyncDir;

  // 已存在 config 里的 [device].id 一律保留（重复 init 幂等）；没有才生成新 UUID。
  const existingConfigId = existingDeviceId(configPath);
  const configExists = fileExists(configPath);
  const deviceId = existingConfigId
    || String(cfgCtx.config.device?.id || cfgCtx.deviceId || '').trim()
    || crypto.randomUUID();
  // device.id 会拼进 epoch/manifest 文件名：在拼路径与写盘之前白名单校验（非法直接 rc=2）。
  assertSafeDeviceId(deviceId);
  const epoch = existingEpoch(newDataDir, deviceId) || 1;
  const configKeptWithoutDeviceId = configExists && !existingConfigId && !args.force;

  const gitDir = path.join(newDataDir, '.git');
  const epochFile = epochPath(newDataDir, deviceId);
  const initDataRepo = !fileExists(gitDir);
  const writeEpoch = !configKeptWithoutDeviceId && !fileExists(epochFile);

  const files = [{
    path: configPath,
    content: configTemplate(cfgCtx, { deviceId, syncRepoDir: newDataDir }),
    kind: 'config',
  }];
  const dirs = [cfgCtx.configDir, newDataDir, cfgCtx.paths.stateDir, cfgCtx.paths.inboxDir];
  const planned = [];
  for (const dir of dirs) {
    planned.push({ path: dir, kind: 'dir', action: fileExists(dir) ? 'exists' : 'create' });
  }
  for (const f of files) {
    const exists = fileExists(f.path);
    if (exists && !args.force) {
      planned.push({ path: f.path, kind: f.kind, action: 'exists' });
      continue;
    }
    planned.push({ path: f.path, kind: f.kind, action: exists ? 'overwrite' : 'create' });
  }
  planned.push({ path: gitDir, kind: 'data_repo', action: initDataRepo ? 'create' : 'exists' });
  planned.push({ path: epochFile, kind: 'epoch', action: writeEpoch ? 'create' : 'exists' });

  const configAction = planned.find((item) => item.kind === 'config').action;
  const created = { config: configAction !== 'exists', data: initDataRepo || writeEpoch };
  const units = args.install ? renderUnits(cfgCtx, { entry: args.entry }) : [];
  const out = {
    version: 2,
    ok: true,
    dry_run: Boolean(args.dryRun),
    device_id: deviceId,
    epoch,
    config_path: configPath,
    config_dir: cfgCtx.configDir,
    config_legacy: Boolean(cfgCtx.configLegacy),
    data_dir: newDataDir,
    branch: SYNC_BRANCH,
    legacy_dir: legacyDir,
    created,
    planned,
    install: args.install
      ? { dry_run: Boolean(args.dryRun), print_only: true, units: units.map((u) => ({ name: u.name })) }
      : null,
  };
  if (cfgCtx.configLegacy) {
    warn(`检测到旧配置 ${cfgCtx.legacyConfigPath || cfgCtx.configPath}（只读回退）；请迁移到 ${path.join(cfgCtx.configDir, 'config.toml')}`);
  }
  if (configKeptWithoutDeviceId) {
    warn('配置已存在但缺少 [device].id（未覆写）：保留现有配置；需要写入 device.id 请跑 pws init --force（会重建模板）');
  }
  if (!args.json) {
    for (const item of planned) {
      say(`${item.action === 'exists' ? 'SKIP' : (args.dryRun ? 'DRY ' : 'WRITE')} ${item.kind} ${item.path}`);
    }
  }
  if (args.install) {
    if (!args.json) {
      for (const u of units) {
        say(`===== ${u.name}.service =====\n${u.service}`);
        say(`===== ${u.name}.timer =====\n${u.timer}`);
      }
      say(`systemd 单元仅打印（pws init --install；dry_run=${Boolean(args.dryRun)}）`);
    }
  }
  if (args.dryRun) {
    if (args.json) say(JSON.stringify(out, null, 1));
    return 0;
  }

  for (const dir of dirs) fs.mkdirSync(dir, { recursive: true });
  for (const f of files) {
    if (fileExists(f.path) && !args.force) continue;
    writeTextAtomic(f.path, f.content);
  }
  if (initDataRepo) {
    const r = sh(['git', 'init', '-q', '-b', SYNC_BRANCH], { cwd: newDataDir, timeout: 60000 });
    if (r.rc !== 0) warn(`数据仓 git init 失败（已跳过）：${(r.err || r.out || '').trim()}`);
  }
  if (writeEpoch) {
    writeJsonAtomic(epochFile, { version: 2, deviceId, epoch, at: isoNow() });
  }
  if (args.json) {
    say(JSON.stringify(out, null, 1));
    return 0;
  }
  say(`init 完成：device.id=${deviceId} epoch=${epoch}；配置 ${configPath}；对象同步仓 ${newDataDir}（分支 ${SYNC_BRANCH}）`);
  return 0;
}
