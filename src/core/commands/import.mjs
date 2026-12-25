// import 命令：v1 默认只读镜像 —— writableKinds=[]，非 dry-run 一律拒绝（rc=1）；不写本机、不写数据仓。
import path from 'node:path';
import { EXIT } from '../../protocol/index.mjs';
import { readAllObjects, fileKeyOf } from '../sync/store.mjs';

export const WRITABLE_KINDS = Object.freeze([]);

function listOf(value) {
  if (value === undefined || value === null || value === '') return [];
  if (Array.isArray(value)) return value.flatMap(listOf);
  return String(value).split(',').map((s) => s.trim()).filter(Boolean);
}

function targetFor(cfgCtx, kind, key) {
  const paths = cfgCtx.paths || {};
  switch (kind) {
    case 'auto.next': return path.join(paths.autoNextDir || '', `${key}.json`);
    case 'auto.session': return path.join(paths.autoNextDir ? path.dirname(paths.autoNextDir) : '', `session-${key}.json`);
    case 'session.index': return path.join(paths.sessionsDir || '', `${key}.jsonl`);
    case 'session.history.meta': return path.join(paths.sessionHistoryDir || '', key, 'meta.json');
    case 'handoff.pointer': return path.join(paths.handoffStateDir || '', 'last-handoff.json');
    case 'handoff.link': return path.join(paths.piHubDir || '', 'handoffs.json');
    case 'mailbox.presence': return path.join(paths.mailboxDir || '', 'presence', `${key}.json`);
    case 'taskboard.task':
    case 'taskboard.lease':
    case 'taskboard.dep':
      return paths.taskboardDb || '';
    default: return path.join(paths.stateDir || '', 'import', kind, fileKeyOf(key));
  }
}

export async function runImport({
  cfgCtx,
  args = {},
  say = console.log,
  warn = console.error,
  quiet = false,
} = {}) {
  const sourceDir = args.from ? path.resolve(String(args.from)) : (cfgCtx.paths.syncDataDir || cfgCtx.paths.dataDir);
  const kindFilter = listOf(args.kind ?? args.kinds);
  const keyFilter = listOf(args.key ?? args.keys);
  const { objects } = readAllObjects(sourceDir, { kinds: kindFilter.length ? kindFilter : null });
  const selected = keyFilter.length ? objects.filter((o) => keyFilter.includes(o.key)) : objects;
  const writable = new Set(WRITABLE_KINDS);
  const wouldApply = selected.map((obj) => ({
    kind: obj.kind,
    key: obj.key,
    target: targetFor(cfgCtx, obj.kind, obj.key),
    writable: writable.has(obj.kind),
    hash: obj.hash,
  }));

  if (args.dryRun) {
    const payload = {
      ok: true,
      dry_run: true,
      refused: false,
      reason: 'read-only-mirror',
      writableKinds: [...WRITABLE_KINDS],
      would_apply: wouldApply,
    };
    if (args.json) say(JSON.stringify(payload, null, 1));
    else if (!quiet) {
      for (const item of wouldApply) say(`DRY ${item.kind}\t${item.key}\t-> ${item.target} (read-only-mirror)`);
      say(`import dry-run: ${wouldApply.length} 项（v1 全部只读镜像，实际不写回）`);
    }
    return EXIT.OK;
  }

  const payload = {
    ok: false,
    refused: true,
    reason: 'read-only-mirror',
    writableKinds: [...WRITABLE_KINDS],
    would_apply: wouldApply,
  };
  if (args.json) say(JSON.stringify(payload, null, 1));
  else {
    if (!quiet) warn(`import 已拒绝：v1 为只读镜像（writableKinds=[]），不会写本地运行态`);
    for (const item of wouldApply) say(`WOULD-APPLY ${item.kind}\t${item.key}\t-> ${item.target}`);
  }
  return EXIT.FAIL;
}
