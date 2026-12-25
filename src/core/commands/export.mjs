// export 命令：只读对象信封列表；不写数据仓、不联网。--out 支持目录或 '-'。
import path from 'node:path';
import { readAllObjects, atomicWriteJson, fileKeyOf } from '../sync/store.mjs';
import { isSafeId } from '../util.mjs';

function listOf(value) {
  if (value === undefined || value === null || value === '') return [];
  if (Array.isArray(value)) return value.flatMap(listOf);
  return String(value).split(',').map((s) => s.trim()).filter(Boolean);
}

async function adapterKinds(adapterIds) {
  if (!adapterIds.length) return [];
  try {
    const mod = await import('../../adapters/index.mjs');
    const kinds = [];
    for (const id of adapterIds) {
      const adapter = mod.getAdapter(id);
      if (adapter && Array.isArray(adapter.kinds)) kinds.push(...adapter.kinds);
    }
    return kinds;
  } catch {
    return [];
  }
}

export async function runExport({
  cfgCtx,
  args = {},
  say = console.log,
  warn = console.error,
  quiet = false,
} = {}) {
  const sourceDir = args.from ? path.resolve(String(args.from)) : (cfgCtx.paths.syncDataDir || cfgCtx.paths.dataDir);
  const kindFilter = listOf(args.kind ?? args.kinds);
  const adapterFilter = listOf(args.adapter ?? args.adapters);
  let kinds = kindFilter;
  if (!kinds.length && adapterFilter.length) kinds = await adapterKinds(adapterFilter);
  const { objects, skipped } = readAllObjects(sourceDir, { kinds: kinds.length ? kinds : null });
  const outArg = args.out;
  let outDir = null;
  let written = 0;
  if (outArg && outArg !== '-') {
    outDir = path.resolve(String(outArg));
    const outDirPrefix = outDir.endsWith(path.sep) ? outDir : outDir + path.sep;
    for (const obj of objects) {
      const deviceId = obj.namespace?.deviceId || 'unknown';
      let target = '';
      try {
        if (!isSafeId(obj.kind) || !isSafeId(deviceId) || typeof obj.key !== 'string' || !obj.key) {
          throw new Error('unsafe export path component');
        }
        target = path.join(outDir, 'objects', obj.kind, deviceId, fileKeyOf(obj.key));
        const resolvedTarget = path.resolve(target);
        const rel = path.relative(outDir, resolvedTarget);
        if (!rel || rel.startsWith('..') || path.isAbsolute(rel) || !resolvedTarget.startsWith(outDirPrefix)) {
          throw new Error('export target escapes out dir');
        }
      } catch (err) {
        skipped.invalid += 1;
        skipped.files.push(`${obj.kind}/${obj.key}: ${String(err.message || err)}`);
        continue;
      }
      atomicWriteJson(target, obj);
      written += 1;
    }
  }
  const payload = {
    ok: true,
    objects,
    count: objects.length,
    out: outArg === '-' ? '-' : (outDir || null),
    written,
    skipped,
  };
  if (args.json || outArg === '-') {
    say(JSON.stringify(payload, null, 1));
  } else if (!quiet) {
    for (const obj of objects) {
      say(`${obj.kind}\t${obj.namespace?.deviceId}\t${obj.key}\t${obj.hash}`);
    }
    say(`export: ${objects.length} objects (skipped empty=${skipped.empty} invalid=${skipped.invalid})`);
  }
  return 0;
}
