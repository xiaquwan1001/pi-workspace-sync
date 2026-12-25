// pi-workspace-sync-protocol：pi 工作状态同步（对象同步层）的契约真源（零依赖 ESM）。
// 所有路径只表达「相对某个基准目录」的结构，不含任何本机用户名 / IP / 绝对 home / 远端托管地址。

export const PROTOCOL_VERSION = 2;
export const SUPPORTED_SCHEMA_VERSIONS = Object.freeze([1]);

export const EXIT = Object.freeze({ OK: 0, FAIL: 1, USAGE: 2, DEGRADED: 3 });

export const DEFAULTS = Object.freeze({
  data: Object.freeze({ remote: 'origin', branch: 'sync/v1' }),
  state: Object.freeze({}),
  device: Object.freeze({ id: '', aliases: Object.freeze([]), hub_device_id: '' }),
  sync: Object.freeze({
    repo_dir: '',
    objects_max_kb: 256,
    max_blob_mb: 0,
    text_clip: 4000,
    push_retries: 3,
    stale_presence_min: 15,
    adapters_enabled: Object.freeze([
      'auto-next', 'auto-session', 'session-index', 'session-history',
      'handoff-pointer', 'mailbox-presence', 'taskboard',
    ]),
  }),
  writeback: Object.freeze({ allow: Object.freeze([]) }),
  legacy: Object.freeze({ repo_dir: '~/pi-relay', read_fallback: true }),
  pi: Object.freeze({
    sessions_dir: '',
    auto_next_dir: '',
    mustdo_dir: '',
    agent_dir: '',
    taskboard_db: '',
    session_history_dir: '',
    mailbox_dir: '',
    pi_hub_dir: '',
    handoff_state_dir: '',
    session_locks_dir: '',
    session_integrity_dir: '',
  }),
  schedule: Object.freeze({ sync_every_min: 10 }),
});

// v2 默认路径（XDG 目录在 core/config.mjs 中按环境变量展开）。
export const DEFAULT_PATHS = Object.freeze({
  config_dir: '~/.config/pi-workspace-sync',
  repo_dir: '~/.local/share/pi-workspace-sync/repo',
  state_dir: '~/.local/state/pi-workspace-sync',
  inbox_dir: '~/.cache/pi-workspace-sync/inbox',
});

// 每个子命令的副作用四元组（供 selftest / doctor / 用户审计）。
export const COMMANDS = Object.freeze({
  init: { writesData: false, writesState: true, network: false, writesSystemd: false },
  doctor: { writesData: false, writesState: false, network: false, writesSystemd: false },
  status: { writesData: false, writesState: false, network: true, writesSystemd: false },
  sync: { writesData: true, writesState: true, network: true, writesSystemd: false },
  export: { writesData: false, writesState: false, network: false, writesSystemd: false },
  import: { writesData: false, writesState: false, network: false, writesSystemd: false },
  resolve: { writesData: true, writesState: true, network: false, writesSystemd: false },
  rebuild: { writesData: true, writesState: true, network: false, writesSystemd: false },
  selftest: { writesData: false, writesState: false, network: false, writesSystemd: false },
  pullself: { writesData: false, writesState: true, network: true, writesSystemd: false },
});

// 正式环境变量 -> 配置键（PWS_* 优先）。
export const ENV_MAP = Object.freeze({
  PWS_CONFIG: 'config.file',
  PWS_CONFIG_DIR: 'config.dir',
  PWS_CONFIG_FILE: 'config.file',
  PWS_DATA_DIR: 'data.repo_dir',
  PWS_SYNC_DATA_DIR: 'sync.repo_dir',
  PWS_SYNC_REPO_DIR: 'sync.repo_dir',
  PWS_STATE_DIR: 'state.dir',
  PWS_INBOX_DIR: 'state.inbox_dir',
  PWS_DEVICE_ID: 'device.id',
  PWS_BRANCH: 'data.branch',
  PWS_REMOTE: 'data.remote',
  PWS_HOST: 'host',
  PWS_PEER: 'peer',
  PWS_LEGACY_DIR: 'legacy.repo_dir',
  PWS_SESSIONS_DIR: 'pi.sessions_dir',
  PWS_MUSTDO_DIR: 'pi.mustdo_dir',
  PWS_UNIT_DIR: 'schedule.unit_dir',
});

// 旧环境变量 -> 配置键（只读兼容映射；PWS_* 优先）。
export const LEGACY_ENV_MAP = Object.freeze({
  PI_RELAY_DIR: 'data.repo_dir',
  PI_RELAY_HOST: 'host',
  PI_RELAY_PEER: 'peer',
  PI_RELAY_INBOX: 'state.inbox_dir',
  PI_RELAY_SSH_KEY: 'ssh.key',
  PI_RELAY_MAX_FILE_MB: 'save.max_file_mb',
  PI_RELAY_TAKE_WINDOW: 'take.window',
  PI_RELAY_GITHUB: 'save.push_github',
  PI_RELAY_UNIT_DIR: 'schedule.unit_dir',
  PI_RELAY_STATE_DIR: 'state.dir',
  PI_RELAY_CONFIG: 'config.file',
  PI_RELAY_CONFIG_DIR: 'config.dir',
  PI_RELAY_DATA_DIR: 'data.repo_dir',
  PI_RELAY_REMOTE: 'data.remote',
  PI_SESSIONS_DIR: 'pi.sessions_dir',
  PI_BOOT_AGENTS_MUSTDO: 'pi.mustdo_dir',
  PI_HUB_CONFIG_DIR: 'hub.config_dir',
  PI_HUB_URL: 'hub.url',
  PI_DEVICE_ID: 'device.id',
  PI_SYNC_DATA_DIR: 'sync.repo_dir',
  PI_SYNC_BRANCH: 'data.branch',
  PI_SYNC_LEGACY_DIR: 'legacy.repo_dir',
});

const DEPRECATED_TOP_LEVEL = new Set([
  'host', 'peer', 'hosts', 'registry', 'lanes', 'ssh', 'hub', 'take', 'save', 'harvest',
]);
const TOP_LEVEL_KEYS = new Set([
  'data', 'state', 'device', 'sync', 'writeback', 'legacy', 'pi', 'schedule',
  ...DEPRECATED_TOP_LEVEL,
]);

const DEPRECATED_SECTION_KEYS = {
  registry: new Set(['path', 'flavor_default']),
  lanes: new Set(['path', 'probe_timeout']),
  ssh: new Set(['key', 'options']),
  hub: new Set(['url', 'config_dir', 'token_file', 'token_env', 'host', 'port']),
  take: new Set(['window', 'limit']),
  save: new Set(['max_file_mb', 'push_github', 'remote', 'remotes', 'remote_candidates', 'config_sync_bin']),
  harvest: new Set(['remote_entry', 'remote_relay_dir', 'remote_hub_url', 'timeout']),
  schedule: new Set([
    'role', 'unit_dir', 'working_dir', 'entry', 'save_every_min', 'harvest_at', 'take_at',
    'close_at', 'inbox_boot_delay', 'inbox_every',
  ]),
};

const SECTION_KEYS = {
  data: new Set(['repo_dir', 'remote', 'branch']),
  state: new Set(['dir', 'inbox_dir']),
  device: new Set(['id', 'aliases', 'hub_device_id']),
  sync: new Set([
    'repo_dir', 'objects_max_kb', 'max_blob_mb', 'text_clip', 'push_retries', 'stale_presence_min',
    'adapters_enabled',
  ]),
  writeback: new Set(['allow']),
  legacy: new Set(['repo_dir', 'read_fallback']),
  pi: new Set([
    'sessions_dir', 'auto_next_dir', 'mustdo_dir', 'agent_dir', 'taskboard_db',
    'session_history_dir', 'mailbox_dir', 'pi_hub_dir', 'handoff_state_dir',
    'session_locks_dir', 'session_integrity_dir',
  ]),
  schedule: new Set(['sync_every_min']),
};

export function hostAliasesOf(hosts, id) {
  const entry = hosts && hosts[id];
  return entry && Array.isArray(entry.aliases) ? entry.aliases : [];
}

export function parseLanesText(text) {
  const lanes = [];
  for (const line of String(text || '').split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const parts = line.split('\t').map((s) => s.trim());
    if (parts.length >= 3 && parts[0] && parts[1] && parts[2]) {
      lanes.push({ peer: parts[0], lane: parts[1], dest: parts[2] });
    }
  }
  return lanes;
}

export function parseRegistryText(text) {
  const rows = [];
  for (const line of String(text || '').split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const parts = line.split('\t').map((s) => s.trim());
    if (parts.length < 2 || !parts[0] || !parts[1]) continue;
    const row = {
      name: parts[0],
      rawPath: parts[1],
      flavor: parts[2] || 'git',
      hostPath: '',
    };
    if (parts[3]) row.hostPath = parts[3];
    if (parts[4]) row.hostPathAlt = parts[4];
    rows.push(row);
  }
  return rows;
}

export function validateConfig(config) {
  const errors = [];
  const warnings = [];
  if (!config || typeof config !== 'object' || Array.isArray(config)) {
    return { ok: false, errors: ['config must be an object'], warnings };
  }
  for (const key of Object.keys(config)) {
    if (DEPRECATED_TOP_LEVEL.has(key)) {
      warnings.push(`deprecated key: ${key}`);
    } else if (!TOP_LEVEL_KEYS.has(key)) {
      warnings.push(`unknown top-level key: ${key}`);
    }
  }
  for (const [section, depKeys] of Object.entries(DEPRECATED_SECTION_KEYS)) {
    const value = config[section];
    if (value === undefined) continue;
    if (typeof value !== 'object' || value === null || Array.isArray(value)) {
      errors.push(`${section} must be an object`);
      continue;
    }
    for (const key of Object.keys(value)) {
      if (depKeys.has(key)) warnings.push(`deprecated key: ${section}.${key}`);
      else warnings.push(`unknown key: ${section}.${key}`);
    }
  }
  for (const [section, allowed] of Object.entries(SECTION_KEYS)) {
    const value = config[section];
    if (value === undefined) continue;
    if (typeof value !== 'object' || value === null || Array.isArray(value)) {
      errors.push(`${section} must be an object`);
      continue;
    }
    for (const key of Object.keys(value)) {
      if (!allowed.has(key)) warnings.push(`unknown key: ${section}.${key}`);
    }
  }
  const num = (val, name, { min = -Infinity } = {}) => {
    if (val === undefined || val === null || val === '') return;
    if (typeof val !== 'number' || Number.isNaN(val) || val < min) {
      errors.push(`${name} must be a number >= ${min}`);
    }
  };
  if (config.device?.id !== undefined && typeof config.device.id !== 'string') {
    errors.push('device.id must be string');
  }
  if (config.device?.hub_device_id !== undefined && typeof config.device.hub_device_id !== 'string') {
    errors.push('device.hub_device_id must be string');
  }
  if (config.device?.aliases !== undefined && (!Array.isArray(config.device.aliases) || config.device.aliases.some((x) => typeof x !== 'string'))) {
    errors.push('device.aliases must be string[]');
  }
  if (config.sync?.repo_dir !== undefined && typeof config.sync.repo_dir !== 'string') {
    errors.push('sync.repo_dir must be string');
  }
  num(config.sync?.objects_max_kb, 'sync.objects_max_kb', { min: 1 });
  num(config.sync?.max_blob_mb, 'sync.max_blob_mb', { min: 0 });
  num(config.sync?.text_clip, 'sync.text_clip', { min: 0 });
  num(config.sync?.push_retries, 'sync.push_retries', { min: 0 });
  num(config.sync?.stale_presence_min, 'sync.stale_presence_min', { min: 0 });
  if (config.sync?.adapters_enabled !== undefined && (!Array.isArray(config.sync.adapters_enabled) || config.sync.adapters_enabled.some((x) => typeof x !== 'string'))) {
    errors.push('sync.adapters_enabled must be string[]');
  }
  if (config.writeback?.allow !== undefined && (!Array.isArray(config.writeback.allow) || config.writeback.allow.some((x) => typeof x !== 'string'))) {
    errors.push('writeback.allow must be string[]');
  }
  if (config.legacy?.repo_dir !== undefined && typeof config.legacy.repo_dir !== 'string') {
    errors.push('legacy.repo_dir must be string');
  }
  if (config.legacy?.read_fallback !== undefined && typeof config.legacy.read_fallback !== 'boolean') {
    errors.push('legacy.read_fallback must be boolean');
  }
  num(config.schedule?.sync_every_min, 'schedule.sync_every_min', { min: 1 });
  if (config.data?.remote !== undefined && typeof config.data.remote !== 'string') {
    errors.push('data.remote must be string');
  }
  if (config.data?.branch !== undefined && typeof config.data.branch !== 'string') {
    errors.push('data.branch must be string');
  }
  if (config.state?.dir !== undefined && typeof config.state.dir !== 'string') {
    errors.push('state.dir must be string');
  }
  if (config.state?.inbox_dir !== undefined && typeof config.state.inbox_dir !== 'string') {
    errors.push('state.inbox_dir must be string');
  }
  if (config.hosts !== undefined) {
    if (typeof config.hosts !== 'object' || config.hosts === null || Array.isArray(config.hosts)) {
      errors.push('hosts must be an object');
    } else {
      for (const [id, entry] of Object.entries(config.hosts)) {
        if (!entry || typeof entry !== 'object') { errors.push(`hosts.${id} must be an object`); continue; }
        if (entry.aliases !== undefined && (!Array.isArray(entry.aliases) || entry.aliases.some((x) => typeof x !== 'string'))) {
          errors.push(`hosts.${id}.aliases must be string[]`);
        }
        if (entry.home !== undefined && typeof entry.home !== 'string') {
          errors.push(`hosts.${id}.home must be string`);
        }
      }
    }
  }
  return { ok: errors.length === 0, errors, warnings };
}

export function validateStatus(state) {
  const errors = [];
  if (!state || typeof state !== 'object') return { ok: false, errors: ['status must be object'] };
  if (!SUPPORTED_SCHEMA_VERSIONS.includes(state.version)) errors.push(`unsupported status version: ${state.version}`);
  if (!state.host || typeof state.host !== 'string') errors.push('status.host required');
  if (!state.at || typeof state.at !== 'string') errors.push('status.at required');
  if (!Array.isArray(state.repos)) errors.push('status.repos must be array');
  return { ok: errors.length === 0, errors };
}

export function validateSummary(summary) {
  const errors = [];
  if (!summary || typeof summary !== 'object') return { ok: false, errors: ['summary must be object'] };
  if (!SUPPORTED_SCHEMA_VERSIONS.includes(summary.version)) errors.push(`unsupported summary version: ${summary.version}`);
  if (!summary.peer || typeof summary.peer !== 'string') errors.push('summary.peer required');
  if (!summary.date || typeof summary.date !== 'string') errors.push('summary.date required');
  return { ok: errors.length === 0, errors };
}

function normalizeAliasToken(value) {
  return String(value || '').trim().toLowerCase().split('.')[0];
}

// 设备身份归一：写命名空间只用 device.id；别名/host 名仅用于只读回溯旧命名空间。
export function resolveDeviceIdentity(hosts, hostRaw, device = {}) {
  const rawFull = String(hostRaw || '').trim().toLowerCase();
  const raw = rawFull.split('.')[0];
  const hostId = resolveHostId({ raw: rawFull, hosts });
  const deviceId = String((device && device.id) || '').trim();
  const aliases = [];
  for (const alias of (device && Array.isArray(device.aliases) ? device.aliases : [])) {
    const normalized = normalizeAliasToken(alias);
    if (normalized && !aliases.includes(normalized)) aliases.push(normalized);
  }
  const hostAliases = hostAliasesOf(hosts, hostId)
    .map(normalizeAliasToken)
    .filter(Boolean);
  const readNames = [];
  const addName = (name) => {
    const value = String(name || '').trim();
    if (value && !readNames.includes(value)) readNames.push(value);
  };
  addName(deviceId);
  for (const alias of aliases) addName(alias);
  addName(hostId);
  for (const alias of hostAliases) addName(alias);
  addName(raw);
  let source = '';
  if (deviceId) source = 'config';
  else if (aliases.includes(raw)) source = 'device-alias';
  else if (hostId && hostId !== raw) source = 'host-alias';
  else if (raw) source = 'hostname';
  return {
    deviceId,
    resolvedId: deviceId || hostId || raw,
    aliases,
    hostId,
    hostAliases,
    readNames,
    source,
  };
}

// 运行时 host 归一：raw 命中别名时映射到规范 host id。
export function resolveHostId({ raw, hosts }) {
  const original = String(raw || '').trim().toLowerCase();
  if (!original) return '';
  const value = original.split('.')[0];
  if (hosts && Object.prototype.hasOwnProperty.call(hosts, value)) return value;
  if (hosts) {
    for (const [id, entry] of Object.entries(hosts)) {
      const aliases = (entry && entry.aliases) || [];
      if (aliases.map((a) => String(a).toLowerCase()).includes(value)) return id;
    }
  }
  return value;
}

export * from './objects.mjs';
