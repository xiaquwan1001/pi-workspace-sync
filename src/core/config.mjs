import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  DEFAULT_PATHS,
  DEFAULTS,
  ENV_MAP,
  LEGACY_ENV_MAP,
  resolveHostId,
  validateConfig,
} from '../protocol/index.mjs';
import { expandTilde, fileExists, readText } from './util.mjs';

export class ConfigError extends Error {
  constructor(message, details = []) {
    super(message);
    this.name = 'ConfigError';
    this.exitCode = 2;
    this.details = details;
  }
}

function splitTopLevel(text, sep) {
  const parts = [];
  let cur = '';
  let quote = null;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (quote) {
      cur += ch;
      if (ch === '\\' && quote === '"' && i + 1 < text.length) { cur += text[++i]; continue; }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") { quote = ch; cur += ch; continue; }
    if (ch === sep) { parts.push(cur); cur = ''; continue; }
    cur += ch;
  }
  parts.push(cur);
  return parts;
}

function stripInlineComment(line) {
  let quote = null;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (quote) {
      if (ch === '\\' && quote === '"') { i += 1; continue; }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") { quote = ch; continue; }
    if (ch === '#') return line.slice(0, i);
  }
  return line;
}

function parseTomlValue(raw) {
  const v = raw.trim();
  if (v === '') return '';
  if (v.startsWith('"') && v.endsWith('"')) {
    try { return JSON.parse(v); } catch { return v.slice(1, -1); }
  }
  if (v.startsWith("'") && v.endsWith("'")) return v.slice(1, -1);
  if (v === 'true') return true;
  if (v === 'false') return false;
  if (v.startsWith('[') && v.endsWith(']')) {
    const inner = v.slice(1, -1).trim();
    if (!inner) return [];
    return splitTopLevel(inner, ',').map((part) => parseTomlValue(part));
  }
  const n = Number(v);
  if (v !== '' && !Number.isNaN(n)) return n;
  return v;
}

// 极简 TOML 子集：支持 [section]/[a.b]、key = 标量/数组、# 注释。配置文件也支持 JSON。
export function parseToml(text) {
  const root = {};
  let cur = root;
  const lines = String(text || '').split(/\r?\n/);
  for (let idx = 0; idx < lines.length; idx += 1) {
    const line = stripInlineComment(lines[idx]).trim();
    if (!line) continue;
    if (line.startsWith('[')) {
      if (!line.endsWith(']')) throw new Error(`TOML 第 ${idx + 1} 行 section 未闭合`);
      const parts = line.slice(1, -1).trim().split('.').map((s) => s.trim()).filter(Boolean);
      if (!parts.length) throw new Error(`TOML 第 ${idx + 1} 行 section 为空`);
      cur = root;
      for (const part of parts) {
        if (typeof cur[part] !== 'object' || cur[part] === null) cur[part] = {};
        cur = cur[part];
      }
      continue;
    }
    const eq = (() => {
      let quote = null;
      for (let i = 0; i < line.length; i += 1) {
        const ch = line[i];
        if (quote) { if (ch === '\\' && quote === '"') i += 1; else if (ch === quote) quote = null; continue; }
        if (ch === '"' || ch === "'") { quote = ch; continue; }
        if (ch === '=') return i;
      }
      return -1;
    })();
    if (eq < 0) throw new Error(`TOML 第 ${idx + 1} 行缺少 =`);
    const key = line.slice(0, eq).trim().replace(/^"|"$/g, '');
    const val = parseTomlValue(line.slice(eq + 1));
    const keyParts = key.split('.').map((s) => s.trim());
    let target = cur;
    for (let i = 0; i < keyParts.length - 1; i += 1) {
      if (typeof target[keyParts[i]] !== 'object' || target[keyParts[i]] === null) target[keyParts[i]] = {};
      target = target[keyParts[i]];
    }
    target[keyParts[keyParts.length - 1]] = val;
  }
  return root;
}

function parseConfigFile(file) {
  const text = readText(file);
  if (text === null) throw new ConfigError(`配置文件不存在或不可读：${file}`);
  if (file.endsWith('.json')) {
    try { return JSON.parse(text); } catch (err) { throw new ConfigError(`配置 JSON 解析失败：${file}: ${err.message}`); }
  }
  try { return parseToml(text); } catch (err) { throw new ConfigError(`配置 TOML 解析失败：${file}: ${err.message}`); }
}

function getPath(obj, dotted) {
  return dotted.split('.').reduce((acc, k) => (acc && typeof acc === 'object' ? acc[k] : undefined), obj);
}

function setPath(obj, dotted, value) {
  const parts = dotted.split('.');
  let cur = obj;
  for (let i = 0; i < parts.length - 1; i += 1) {
    if (typeof cur[parts[i]] !== 'object' || cur[parts[i]] === null) cur[parts[i]] = {};
    cur = cur[parts[i]];
  }
  cur[parts[parts.length - 1]] = value;
}

function deepMerge(target, src, prefix, sources, sourceName) {
  for (const [key, value] of Object.entries(src || {})) {
    const dotted = prefix ? `${prefix}.${key}` : key;
    if (value && typeof value === 'object' && !Array.isArray(value)) {
      if (typeof target[key] !== 'object' || target[key] === null || Array.isArray(target[key])) target[key] = {};
      deepMerge(target[key], value, dotted, sources, sourceName);
    } else {
      target[key] = Array.isArray(value) ? [...value] : value;
      sources[dotted] = sourceName;
    }
  }
}

function coerceEnvValue(envName, raw, base) {
  if (envName === 'PI_RELAY_GITHUB') return raw === '1' || raw.toLowerCase() === 'true';
  if (base !== undefined && typeof base === 'number') {
    const n = Number(raw);
    if (Number.isNaN(n)) throw new ConfigError(`${envName} 必须是数字：${raw}`);
    return n;
  }
  if (envName === 'PI_RELAY_MAX_FILE_MB') {
    const n = Number(raw);
    if (Number.isNaN(n) || n < 0) throw new ConfigError(`${envName} 必须是数字：${raw}`);
    return n;
  }
  return raw;
}

function resolveMaybePath(value, baseDir, home) {
  const expanded = expandTilde(value, home);
  if (!expanded) return '';
  return path.isAbsolute(expanded) ? path.normalize(expanded) : path.resolve(baseDir, expanded);
}

function firstExisting(dir) {
  for (const name of ['config.toml', 'config.json']) {
    const candidate = path.join(dir, name);
    if (fileExists(candidate)) return candidate;
  }
  return null;
}

export function resolveConfigPath({ argv = {}, env = process.env, home = env.HOME ? path.resolve(env.HOME) : os.homedir() } = {}) {
  const xdgConfig = env.XDG_CONFIG_HOME ? path.resolve(env.XDG_CONFIG_HOME) : path.join(home, '.config');
  const defaultConfigDir = path.join(xdgConfig, 'pi-workspace-sync');
  const configDirRaw = argv.configDir || env.PWS_CONFIG_DIR || env.PI_RELAY_CONFIG_DIR || defaultConfigDir;
  const configDir = resolveMaybePath(configDirRaw, home, home);

  const explicitEnv = env.PWS_CONFIG || env.PWS_CONFIG_FILE || env.PI_RELAY_CONFIG;
  if (argv.config) {
    const explicit = resolveMaybePath(argv.config, process.cwd(), home);
    if (!fileExists(explicit)) throw new ConfigError(`--config 指定的文件不存在：${explicit}`);
    return { configDir, configPath: explicit, explicit: true, legacy: false };
  }
  if (explicitEnv) {
    const explicit = resolveMaybePath(explicitEnv, process.cwd(), home);
    if (!fileExists(explicit)) throw new ConfigError(`PWS_CONFIG 指定的文件不存在：${explicit}`);
    return { configDir, configPath: explicit, explicit: true, legacy: false };
  }
  const fresh = firstExisting(configDir);
  if (fresh) return { configDir, configPath: fresh, explicit: false, legacy: false };

  // 旧配置只读回退：新配置目录缺失时，读 ~/.config/pi-relay/config.toml（不自动搬文件）。
  const usingDefaultDir = !argv.configDir && !env.PWS_CONFIG_DIR && !env.PI_RELAY_CONFIG_DIR;
  if (usingDefaultDir) {
    const oldDir = path.join(xdgConfig, 'pi-relay');
    const legacyHit = firstExisting(oldDir);
    if (legacyHit) return { configDir, configPath: legacyHit, explicit: false, legacy: true };
  }
  return { configDir, configPath: null, explicit: false, legacy: false };
}

export function loadConfig({
  argv = {},
  env = process.env,
  home = env.HOME ? path.resolve(env.HOME) : os.homedir(),
  hostname = os.hostname(),
  cwd = process.cwd(),
} = {}) {
  const homeDir = path.resolve(home);
  const { configDir, configPath, explicit, legacy: configLegacy } = resolveConfigPath({ argv, env, home: homeDir });

  const cfg = {
    device: { ...DEFAULTS.device, aliases: [...DEFAULTS.device.aliases] },
    data: { repo_dir: '', ...DEFAULTS.data },
    state: { dir: '', inbox_dir: '' },
    sync: { ...DEFAULTS.sync, adapters_enabled: [...DEFAULTS.sync.adapters_enabled] },
    writeback: { allow: [...DEFAULTS.writeback.allow] },
    legacy: { ...DEFAULTS.legacy },
    pi: { ...DEFAULTS.pi },
    schedule: { ...DEFAULTS.schedule },
  };
  const sources = {};
  for (const dotted of [
    'host', 'peer', 'data.repo_dir', 'data.remote', 'data.branch', 'state.dir', 'state.inbox_dir',
    'device.id', 'device.aliases', 'device.hub_device_id',
    'sync.repo_dir', 'sync.objects_max_kb', 'sync.max_blob_mb', 'sync.text_clip', 'sync.push_retries',
    'sync.stale_presence_min', 'sync.adapters_enabled',
    'writeback.allow', 'legacy.repo_dir', 'legacy.read_fallback',
    'pi.sessions_dir', 'pi.auto_next_dir', 'pi.mustdo_dir', 'pi.agent_dir', 'pi.taskboard_db',
    'pi.session_history_dir', 'pi.mailbox_dir', 'pi.pi_hub_dir', 'pi.handoff_state_dir',
    'pi.session_locks_dir', 'pi.session_integrity_dir',
    'schedule.sync_every_min',
  ]) sources[dotted] = 'default';

  let fileObj = null;
  if (configPath) {
    fileObj = parseConfigFile(configPath);
    if (!fileObj || typeof fileObj !== 'object' || Array.isArray(fileObj)) {
      throw new ConfigError(`配置文件顶层必须是对象：${configPath}`);
    }
    deepMerge(cfg, fileObj, '', sources, 'config');
  }

  // 环境变量：旧映射只读兼容，PWS_* 覆盖旧映射（正式优先）。
  const applyEnvMap = (map) => {
    for (const [envName, dotted] of Object.entries(map)) {
      // 路径覆盖单独解析；不要把有效的 PWS_UNIT_DIR 变成旧 [schedule].unit_dir 配置。
      if (dotted === 'config.file' || dotted === 'config.dir' || dotted === 'schedule.unit_dir') continue;
      const raw = env[envName];
      if (raw === undefined || raw === '') continue;
      const value = coerceEnvValue(envName, raw, getPath(cfg, dotted));
      setPath(cfg, dotted, value);
      sources[dotted] = 'env';
    }
  };
  applyEnvMap(LEGACY_ENV_MAP);
  applyEnvMap(ENV_MAP);

  // CLI 参数（最高优先级）
  const cliMap = {
    host: 'host', peer: 'peer', dataDir: 'data.repo_dir', syncDataDir: 'sync.repo_dir',
    stateDir: 'state.dir', inboxDir: 'state.inbox_dir',
  };
  for (const [argKey, dotted] of Object.entries(cliMap)) {
    const val = argv[argKey];
    if (val === undefined || val === null || val === '') continue;
    setPath(cfg, dotted, val);
    sources[dotted] = 'cli';
  }
  // --data-dir 是旧通用数据仓选项；未显式给 --sync-data-dir 时，sync 对象仓沿用该 CLI 覆盖。
  if (argv.dataDir && !argv.syncDataDir) {
    cfg.sync.repo_dir = argv.dataDir;
    sources['sync.repo_dir'] = 'cli';
  }
  // 旧配置仅作只读回退：不沿用其中旧 [data]/[sync].repo_dir 作为写入目标。
  if (configLegacy) {
    if (sources['data.repo_dir'] === 'config') {
      cfg.data.repo_dir = '';
      sources['data.repo_dir'] = 'default';
    }
    if (sources['sync.repo_dir'] === 'config') {
      cfg.sync.repo_dir = '';
      sources['sync.repo_dir'] = 'default';
    }
  }

  const xdgRoot = (envName, fallbackRel) => (env[envName] ? path.resolve(env[envName]) : path.join(homeDir, fallbackRel));
  const dataDefault = path.join(xdgRoot('XDG_DATA_HOME', path.join('.local', 'share')), 'pi-workspace-sync', 'repo');
  if (sources['data.repo_dir'] === 'default' || !cfg.data.repo_dir) {
    cfg.data.repo_dir = dataDefault;
    sources['data.repo_dir'] = 'default';
  }
  if (sources['sync.repo_dir'] === 'default' || !cfg.sync.repo_dir) {
    const dataSrc = sources['data.repo_dir'];
    if (dataSrc && dataSrc !== 'default') {
      cfg.sync.repo_dir = cfg.data.repo_dir;
      sources['sync.repo_dir'] = dataSrc;
    } else {
      cfg.sync.repo_dir = dataDefault;
      sources['sync.repo_dir'] = 'default';
    }
  }
  if (!cfg.state.dir) {
    cfg.state.dir = path.join(xdgRoot('XDG_STATE_HOME', path.join('.local', 'state')), 'pi-workspace-sync');
    sources['state.dir'] = 'default';
  }
  if (!cfg.state.inbox_dir) {
    cfg.state.inbox_dir = path.join(xdgRoot('XDG_CACHE_HOME', path.join('.cache')), 'pi-workspace-sync', 'inbox');
    sources['state.inbox_dir'] = 'default';
  }

  // 路径字段统一展开（~ / 相对路径）
  const resolveField = (dotted) => {
    const val = getPath(cfg, dotted);
    if (!val) return '';
    const base = sources[dotted] === 'config' ? configDir : cwd;
    const resolved = resolveMaybePath(val, base, homeDir);
    setPath(cfg, dotted, resolved);
    return resolved;
  };
  resolveField('data.repo_dir');
  resolveField('sync.repo_dir');
  resolveField('state.dir');
  resolveField('state.inbox_dir');
  resolveField('legacy.repo_dir');
  resolveField('pi.sessions_dir');
  resolveField('pi.auto_next_dir');
  resolveField('pi.mustdo_dir');
  resolveField('pi.agent_dir');
  resolveField('pi.taskboard_db');
  resolveField('pi.session_history_dir');
  resolveField('pi.mailbox_dir');
  resolveField('pi.pi_hub_dir');
  resolveField('pi.handoff_state_dir');
  resolveField('pi.session_locks_dir');
  resolveField('pi.session_integrity_dir');

  if (!cfg.legacy.repo_dir) cfg.legacy.repo_dir = path.join(homeDir, 'pi-relay');
  if (!cfg.pi.agent_dir) cfg.pi.agent_dir = path.join(homeDir, '.pi', 'agent');
  if (!cfg.pi.sessions_dir) cfg.pi.sessions_dir = path.join(cfg.pi.agent_dir, 'sessions');
  if (!cfg.pi.auto_next_dir) cfg.pi.auto_next_dir = path.join(cfg.pi.agent_dir, 'state', 'auto', 'next');
  if (!cfg.pi.mustdo_dir) cfg.pi.mustdo_dir = path.join(homeDir, '.pi', 'boot-agents', 'must-do');
  if (!cfg.pi.taskboard_db) cfg.pi.taskboard_db = path.join(cfg.pi.agent_dir, 'state', 'taskboard', 'board.db');
  if (!cfg.pi.session_history_dir) cfg.pi.session_history_dir = path.join(cfg.pi.agent_dir, 'session-history');
  if (!cfg.pi.mailbox_dir) cfg.pi.mailbox_dir = path.join(cfg.pi.agent_dir, 'mailbox');
  if (!cfg.pi.pi_hub_dir) cfg.pi.pi_hub_dir = path.join(xdgRoot('XDG_CONFIG_HOME', '.config'), 'pi-hub');
  if (!cfg.pi.handoff_state_dir) cfg.pi.handoff_state_dir = path.join(cfg.pi.agent_dir, 'state', 'agent-handoff');

  const unitDirRaw = argv.unitDir || env.PWS_UNIT_DIR || env.PI_RELAY_UNIT_DIR
    || path.join(xdgRoot('XDG_CONFIG_HOME', '.config'), 'systemd', 'user');
  const unitDir = resolveMaybePath(unitDirRaw, cwd, homeDir);

  const validation = validateConfig(cfg);
  if (!validation.ok) throw new ConfigError(`配置校验失败：${validation.errors.join('; ')}`, validation.errors);

  // host 归一（旧 [hosts] 别名兼容；新配置以 device.id 为准）
  const hostnameShort = String(hostname || '').toLowerCase().split('.')[0];
  const legacyHosts = cfg.hosts && typeof cfg.hosts === 'object' ? cfg.hosts : {};
  const rawHost = cfg.host || hostnameShort;
  const host = resolveHostId({ raw: rawHost, hosts: legacyHosts });
  sources.host = sources.host && sources.host !== 'default' ? sources.host : 'hostname';
  const peer = cfg.peer ? resolveHostId({ raw: cfg.peer, hosts: legacyHosts }) : '';
  if (cfg.peer) cfg.peer = peer;

  const deviceId = String(cfg.device?.id || '').trim();
  const deviceAliases = Array.isArray(cfg.device?.aliases)
    ? cfg.device.aliases.map((a) => String(a).trim()).filter(Boolean)
    : [];
  return {
    config: cfg,
    home: homeDir,
    sources,
    warnings: validation.warnings,
    configDir,
    configPath,
    configExplicit: explicit,
    configLegacy,
    legacyConfigPath: configLegacy ? configPath : null,
    host,
    hostRaw: rawHost,
    hostSource: sources.host,
    peer,
    peerSource: cfg.peer ? (sources.peer || 'config') : '',
    deviceId,
    deviceAliases,
    paths: {
      dataDir: cfg.data.repo_dir,
      syncDataDir: cfg.sync.repo_dir,
      defaultDataDir: dataDefault,
      stateDir: cfg.state.dir,
      inboxDir: cfg.state.inbox_dir,
      configDir,
      configPath,
      unitDir,
      sessionsDir: cfg.pi.sessions_dir,
      autoNextDir: cfg.pi.auto_next_dir,
      mustdoDir: cfg.pi.mustdo_dir,
      agentDir: cfg.pi.agent_dir,
      taskboardDb: cfg.pi.taskboard_db,
      sessionHistoryDir: cfg.pi.session_history_dir,
      mailboxDir: cfg.pi.mailbox_dir,
      piHubDir: cfg.pi.pi_hub_dir,
      handoffStateDir: cfg.pi.handoff_state_dir,
      legacyDir: cfg.legacy.repo_dir,
      defaultConfigDir: DEFAULT_PATHS.config_dir,
    },
  };
}

export { getPath, setPath };
