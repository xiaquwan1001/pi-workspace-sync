// rebuild 命令：从 objects/ 重新计算全部 views/ 与冲突清单（可丢弃重建；--kind 限定）。
import { EXIT } from '../../protocol/index.mjs';
import { DATA_REPO_WRITE_LOCK, LockBusyError, withLock } from '../locks.mjs';
import { buildViews } from '../sync/views.mjs';

function listOf(value) {
  if (value === undefined || value === null || value === '') return [];
  if (Array.isArray(value)) return value.flatMap(listOf);
  return String(value).split(',').map((s) => s.trim()).filter(Boolean);
}

export async function runRebuild({
  cfgCtx,
  args = {},
  say = console.log,
  warn = console.error,
  quiet = false,
} = {}) {
  const repoRoot = cfgCtx.paths?.syncDataDir || cfgCtx.paths?.dataDir;
  const stateDir = cfgCtx.paths?.stateDir;
  const kinds = listOf(args.kind ?? args.kinds);
  const dryRun = Boolean(args.dryRun);
  try {
    return withLock(stateDir, DATA_REPO_WRITE_LOCK, 'rebuild', () => {
      const stats = buildViews({
        repoRoot,
        stateDir,
        kinds: kinds.length ? kinds : null,
        write: !dryRun,
        lockHeld: true,
      });
      const payload = {
        ok: true,
        dry_run: dryRun,
        kinds: kinds.length ? kinds : null,
        views: stats.views,
        written: stats.written,
        conflicts: stats.conflicts.length,
        conflict_files: stats.conflictFiles,
        skipped: stats.skipped,
      };
      if (args.json) say(JSON.stringify(payload, null, 1));
      else if (!quiet) {
        const tag = dryRun ? 'DRY' : 'OK';
        say(`${tag} rebuild views=${payload.views} written=${payload.written} conflicts=${payload.conflicts} `
          + `conflict_files=${payload.conflict_files} skipped_invalid=${stats.skipped.invalid} legacy_schema=${stats.skipped.legacySchema}`);
      }
      return EXIT.OK;
    });
  } catch (err) {
    if (err instanceof LockBusyError || err?.name === 'LockBusyError') {
      if (!quiet) warn(String(err.message || err));
      return EXIT.OK;
    }
    throw err;
  }
}
