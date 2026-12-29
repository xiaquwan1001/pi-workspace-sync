// resolve 命令：--list 列 state/conflicts；--kind/--key/--pick 选胜者重算 view 并标记冲突已解决。
import { EXIT } from '../../protocol/index.mjs';
import { LockBusyError } from '../locks.mjs';
import { listStateConflicts, resolveConflict } from '../sync/views.mjs';

function formatVersion(v) {
  return `${v.deviceId || '?'}@${v.at || '?'} ${String(v.hash || '').slice(0, 19)}`
    + `${v.version !== undefined && v.version !== null ? ` v${v.version}` : ''}`;
}

export async function runResolve({
  cfgCtx,
  args = {},
  say = console.log,
  warn = console.error,
  quiet = false,
} = {}) {
  const stateDir = cfgCtx.paths.stateDir;
  if (args.list) {
    const conflicts = listStateConflicts(stateDir);
    const resolved = conflicts.filter((c) => c.resolved).length;
    const payload = { ok: true, conflicts, resolved };
    if (args.json) say(JSON.stringify(payload, null, 1));
    else if (!quiet) {
      for (const c of conflicts) {
        const versions = (c.versions || []).map((v) => `${v.deviceId}:${String(v.hash).slice(7, 19)}`).join(', ');
        say(`${c.resolved ? 'RESOLVED' : 'CONFLICT'} ${c.kind}/${c.key} strategy=${c.strategy} versions=[${versions}]`
          + ` winner=${c.winner ? String(c.winner.hash).slice(7, 19) : '-'}`
          + `${c.resolved && c.picked ? ` picked=${String(c.picked.hash).slice(7, 19)}` : ''}`);
      }
      say(`resolve: ${conflicts.length} 条冲突（已解决 ${resolved}）`);
    }
    return EXIT.OK;
  }
  const kind = args.kind;
  const key = args.key;
  const pick = args.pick;
  if (!kind || !key || !pick) {
    warn('用法：resolve --list | --kind <k> --key <k> --pick <hash|local|remote> [--json]');
    return EXIT.USAGE;
  }
  let res;
  try {
    res = resolveConflict({
      repoRoot: cfgCtx.paths.syncDataDir || cfgCtx.paths.dataDir,
      stateDir,
      kind,
      key,
      pick: String(pick),
      deviceId: cfgCtx.deviceId,
    });
  } catch (err) {
    if (err instanceof LockBusyError || err?.name === 'LockBusyError') {
      if (!quiet) warn(String(err.message || err));
      return EXIT.OK;
    }
    throw err;
  }
  if (!res.ok) {
    if (args.json) say(JSON.stringify({ ok: false, error: res.error }, null, 1));
    else warn(`resolve 失败：${res.error}`);
    return EXIT.FAIL;
  }
  const payload = {
    ok: true,
    kind,
    key,
    picked: res.picked,
    resolved: true,
    winner: res.view?.winner || res.picked,
  };
  if (args.json) say(JSON.stringify(payload, null, 1));
  else if (!quiet) {
    say(`RESOLVED ${kind}/${key} pick=${String(res.picked.hash).slice(7, 19)} device=${res.picked.deviceId}`);
    if (res.picked) say(`winner: ${formatVersion({ ...res.picked, version: res.view?.winner?.version })}`);
  }
  return EXIT.OK;
}
