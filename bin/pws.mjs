#!/usr/bin/env node
import fs from 'node:fs';
import process from 'node:process';
import { pathToFileURL } from 'node:url';
import manifest from '../package.json' with { type: 'json' };
import { COMMANDS, PROTOCOL_VERSION, validateConfig } from '../src/protocol/index.mjs';
import { ConfigError, loadConfig } from '../src/core/config.mjs';
import { runSelftest } from '../src/core/selftest.mjs';
import { runStatus } from '../src/core/commands/status.mjs';
import { runInit } from '../src/core/commands/init.mjs';
import { runDoctor } from '../src/core/commands/doctor.mjs';
import { runSync } from '../src/core/commands/sync.mjs';
import { runExport } from '../src/core/commands/export.mjs';
import { runImport } from '../src/core/commands/import.mjs';
import { runResolve } from '../src/core/commands/resolve.mjs';
import { runRebuild } from '../src/core/commands/rebuild.mjs';
import { pullData } from '../src/core/publish.mjs';

const COMMAND_FUNCS = {
  init: runInit,
  doctor: runDoctor,
  status: runStatus,
  sync: runSync,
  export: runExport,
  import: runImport,
  resolve: runResolve,
  rebuild: runRebuild,
  selftest: runSelftest,
};

function usage() {
  return `pws ${manifest.version} — pi 工作状态同步（对象同步层，协议 v${PROTOCOL_VERSION}）

用法: pws <command> [options]

命令:
  init       初始化配置（含稳定 device.id/epoch）/数据仓目录（不联网）；--install --dry-run 打印 pws-*.timer 单元
  doctor     打印有效配置、来源、路径与体检项（只读）
  status     本机同步水位 + 数据仓各设备 object/manifest 计数 + 冲突清单（纯本地；--pull 可选拉仓）
  sync       跑启用 adapter → 对象 → 重建 views → git publish（可 --no-net/--pull-only/--push-only）
  export     导出对象信封（不写数据仓、不联网）
  import     从对象写回本机（只读镜像：默认拒绝）
  resolve    查看/裁决 views 冲突（--list / --pick <local|remote|hash>）
  rebuild    从 objects/ 重新计算 views/ 与冲突清单（--kind 限定）
  pullself   仅拉取共享数据仓（供定时器）
  selftest   本地夹具自检（无网络）

通用选项:
  --config <file>  --config-dir <dir>  --json  --dry-run/-n  --quiet
  --host <id>  --state-dir <dir>  --sync-data-dir <dir>  --data-dir <dir>
  --inbox-dir <dir>  --unit-dir <dir>

对象同步选项:
  --kind <kind>  --adapter <id>  --out <dir|->  --from <dir>  --pick <hash|local|remote>
  --list  --all  --pull  --pull-only  --push-only  --no-net  --force  --install
`;
}

export function parseArgv(argv) {
  const out = { _: [] };
  const takesValue = new Set([
    'config', 'config-dir', 'host', 'peer', 'data-dir', 'sync-data-dir', 'state-dir', 'inbox-dir', 'unit-dir',
    'role', 'reason', 'repo', 'lane', 'window', 'limit', 'only', 'entry',
    'kind', 'adapter', 'out', 'from', 'pick', 'key',
  ]);
  const bools = new Set([
    'json', 'dry-run', 'quiet', 'force', 'help', 'version', 'pull', 'install', 'enable',
    'pull-only', 'push-only', 'no-net', 'list', 'all',
    // 旧选项兼容解析（v2 不再使用）
    'auto', 'publish', 'github', 'probe', 'raise-cap', 'no-pull', 'inject-mustdo', 'no-night', 'with-sync',
  ]);
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '-n') { out.dryRun = true; continue; }
    if (arg === '-h') { out.help = true; continue; }
    if (arg === '-q') { out.quiet = true; continue; }
    if (arg === '--') { out._.push(...argv.slice(i + 1)); break; }
    if (!arg.startsWith('--')) { out._.push(arg); continue; }
    const eq = arg.indexOf('=');
    const rawKey = eq >= 0 ? arg.slice(2, eq) : arg.slice(2);
    const inlineVal = eq >= 0 ? arg.slice(eq + 1) : undefined;
    const key = rawKey;
    if (takesValue.has(key)) {
      const val = inlineVal !== undefined ? inlineVal : argv[++i];
      if (val === undefined) throw new ConfigError(`选项 --${key} 缺少值`);
      const camel = key.replace(/-([a-z])/g, (_, c) => c.toUpperCase());
      if (['repo', 'only'].includes(key)) {
        if (!out[camel]) out[camel] = [];
        out[camel].push(val);
      } else {
        out[camel] = val;
      }
      continue;
    }
    const camel = key.replace(/-([a-z])/g, (_, c) => c.toUpperCase());
    if (bools.has(key)) {
      out[camel] = inlineVal === undefined ? true : !(inlineVal === '0' || inlineVal === 'false');
      continue;
    }
    if (inlineVal !== undefined) { out[camel] = inlineVal; continue; }
    out[camel] = true;
  }
  if (out.limit !== undefined && out.limit !== '') {
    const n = Number(out.limit);
    if (Number.isNaN(n) || n < 0) throw new ConfigError(`--limit 必须是非负数字：${out.limit}`);
    out.limit = n;
  }
  return out;
}

function exitCodeOf(err) {
  if (err && Number.isInteger(err.exitCode)) return err.exitCode;
  if (err && err.name === 'LockBusyError') return 0;
  return 1;
}

export async function main(argv = process.argv.slice(2), { say = console.log, warn = console.error, env = process.env } = {}) {
  let args;
  try {
    args = parseArgv(argv);
  } catch (err) {
    warn(String(err.message || err));
    return 2;
  }
  const command = args._[0];
  if (args.version) { say(`pi-workspace-sync ${manifest.version}`); return 0; }
  if (!command || args.help) { say(usage()); return args.help ? 0 : 2; }
  if (command === 'selftest') {
    try { return await runSelftest({ say, args }); } catch (err) { warn(String(err.message || err)); return 1; }
  }
  if (!Object.prototype.hasOwnProperty.call(COMMAND_FUNCS, command) && command !== 'pullself') {
    warn(`未知命令：${command}\n\n${usage()}`);
    return 2;
  }
  if (COMMANDS[command] === undefined) {
    // 允许未登记在协议表的子命令继续执行；不阻断（审计由 selftest 负责）
  }
  let cfgCtx;
  try {
    cfgCtx = loadConfig({ argv: args, env });
  } catch (err) {
    warn(`配置错误：${err.message || err}`);
    return exitCodeOf(err);
  }
  const validation = validateConfig(cfgCtx.config);
  if (!validation.ok) {
    warn(`配置校验失败：${validation.errors.join('; ')}`);
    return 2;
  }
  try {
    if (command === 'pullself') {
      const res = pullData(cfgCtx);
      if (args.json) say(JSON.stringify(res, null, 1));
      else say(res.rc === 0 ? 'pullself: OK' : `pullself: FAIL ${res.detail || ''}`);
      return res.rc === 0 ? 0 : 1;
    }
    const fn = COMMAND_FUNCS[command];
    const rc = await fn({ cfgCtx, args, say, warn, quiet: Boolean(args.quiet) });
    return Number.isInteger(rc) ? rc : 0;
  } catch (err) {
    if (err && err.name === 'LockBusyError') {
      if (!args.quiet) warn(String(err.message || err));
      return 0;
    }
    warn(`${command} 失败：${err && err.message ? err.message : err}`);
    return exitCodeOf(err);
  }
}

let isDirect = false;
try {
  isDirect = Boolean(process.argv[1])
    && pathToFileURL(fs.realpathSync(process.argv[1])).href === import.meta.url;
} catch {
  isDirect = false;
}
if (isDirect) {
  main().then((code) => { process.exitCode = code; }).catch((err) => {
    console.error(String(err && err.stack ? err.stack : err));
    process.exitCode = 1;
  });
}
