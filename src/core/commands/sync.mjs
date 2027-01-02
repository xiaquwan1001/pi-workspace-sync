// sync 命令：包装 syncEngine，输出 JSON/文本；LockBusyError 视为跳过（退出 0）。
import { EXIT } from '../../protocol/index.mjs';
import { LockBusyError } from '../locks.mjs';
import { syncEngine } from '../sync/engine.mjs';
import { reviewMessage } from '../sync/device-base.mjs';

export async function runSync({
  cfgCtx,
  args = {},
  say = console.log,
  warn = console.error,
  quiet = false,
} = {}) {
  try {
    const res = await syncEngine({
      cfgCtx,
      args,
      dryRun: Boolean(args.dryRun),
      noNet: Boolean(args.noNet || args['no-net']),
      pullOnly: Boolean(args.pullOnly),
      pushOnly: Boolean(args.pushOnly),
    });
    if (args.json) {
      say(JSON.stringify(res, null, 1));
    } else if (!quiet) {
      const incomplete = Object.entries(res.adapter_status)
        .filter(([, info]) => ['partial', 'error', 'unsupported'].includes(info.status))
        .map(([id, info]) => id + '=' + info.status);
      const tag = res.dry_run ? 'DRY' : res.degraded ? 'DEGRADED' : res.baseline ? 'READ-ONLY' : incomplete.length ? 'PARTIAL' : 'OK';
      if (incomplete.length) warn('采集不完整：' + incomplete.join(', ') + '；详情见 sync --json');
      say(`${tag} sync device=${res.device_id} written=${res.written} views=${res.views_written} `
        + `conflicts=${res.conflicts.length} seq=${res.manifest.after} pull=${res.pull?.rc ?? '-'} push=${res.push?.rc ?? '-'}`);
      if (res.baseline) warn(`device-baseline (${res.baseline.reason})：${reviewMessage}`);
      else if (res.degraded) say(`sync 降级：本地进度已保留（push=${res.push?.detail || res.pull?.detail || ''}）`);
    }
    return Number.isInteger(res.rc) ? res.rc : (res.degraded ? EXIT.DEGRADED : EXIT.OK);
  } catch (err) {
    if (err instanceof LockBusyError || err?.name === 'LockBusyError') {
      if (!quiet) warn(String(err.message || err));
      return EXIT.OK;
    }
    throw err;
  }
}
