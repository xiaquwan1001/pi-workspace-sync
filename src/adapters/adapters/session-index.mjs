// session-index → kind session.index｜scope shared。
// 源：~/.pi/agent/sessions/**/*.jsonl；只流式读（>64MB 只读末 256KB），跳过 subagent-artifacts，
// 跳过 <project_instructions> 注入文本，文本截断 120/200。
// 会话 JSONL 的列举与摘要归约由零依赖库 pi-session-jsonl 提供（含尾部窗口读与文件名回退 sessionId）；
// 本模块保留路径安全过滤（denylist/防逃逸/不跟 symlink）、对象信封与展示截断。
import path from 'node:path';
import { listSessionFiles, reduceSessionSummary } from 'pi-session-jsonl';
import { isDeniedPath, pathInsideRoot } from '../lib/redact.mjs';
import {
  checkPath, makeEnvelope, mdCell, noteType, nowOf, resolveLimits, resolveRoots, scanDir,
} from '../lib/scan.mjs';
import { COLLECTION_STATUS, buildCollection, collectionError, kindStatus } from '../lib/collect.mjs';

export const id = 'session-index';
export const kinds = Object.freeze(['session.index']);
export const scope = 'shared';
export const canWriteLocal = false;

const EXCLUDED_DIRS = ['subagent-artifacts', 'node_modules', '.git', '_archive', 'install'];
// 旧实现递归无深度上限；给 listSessionFiles 一个足够大的上限保持遍历范围一致。
const MAX_WALK_DEPTH = 64;

function isProjectInstructions(text) {
  return String(text ?? '').trimStart().startsWith('<project_instructions');
}

function walkJsonlDetailed(root, ctx) {
  const out = [];
  const problems = [];
  const files = listSessionFiles(root, {
    excludedDirNames: EXCLUDED_DIRS,
    maxDepth: MAX_WALK_DEPTH,
  });
  for (const file of files) {
    const name = path.basename(file);
    if (!name.endsWith('.jsonl')) {
      noteType(ctx);
      continue;
    }
    if (!pathInsideRoot(root, file) || isDeniedPath(file)) {
      noteType(ctx);
      problems.push({ name, reason: 'denied' });
      continue;
    }
    const chk = checkPath(root, file);
    if (!chk.ok) {
      noteType(ctx);
      problems.push({ name, reason: chk.reason });
      continue;
    }
    if (chk.stat.size === 0) {
      noteType(ctx);
      problems.push({ name, reason: 'empty' });
      continue;
    }
    out.push({
      path: chk.abs,
      name,
      size: chk.stat.size,
      mtimeMs: chk.stat.mtimeMs,
    });
  }
  return { entries: out, problems };
}

export async function listLocal(ctx = {}) {
  const roots = resolveRoots(ctx);
  const { entries } = walkJsonlDetailed(roots.sessionsDir, ctx);
  return entries.sort((a, b) => b.mtimeMs - a.mtimeMs || a.path.localeCompare(b.path));
}

export async function collect(ctx = {}) {
  const roots = resolveRoots(ctx);
  const limits = resolveLimits(ctx);
  const now = nowOf(ctx);
  const cutoffMs = now.getTime() - limits.sessionWindowHours * 3600 * 1000;
  const objects = [];
  const errors = [];
  const statuses = {};
  const kind = 'session.index';
  const scan = scanDir(roots.sessionsDir);
  if (!scan.ok) {
    const status = scan.reason === 'missing' ? COLLECTION_STATUS.MISSING : COLLECTION_STATUS.ERROR;
    if (status === COLLECTION_STATUS.ERROR) {
      errors.push(collectionError(id, kind, scan.reason, `session-index source unavailable: ${scan.reason}`));
    }
    statuses[kind] = kindStatus(status, { reason: scan.reason });
    return buildCollection({ adapter: id, kinds, objects, kindStatus: statuses, errors });
  }

  const { entries, problems: walkProblems } = walkJsonlDetailed(roots.sessionsDir, ctx);
  const all = entries.sort((a, b) => b.mtimeMs - a.mtimeMs || a.path.localeCompare(b.path));
  const problems = [];
  for (const p of walkProblems) {
    problems.push(p);
    errors.push(collectionError(id, kind, p.reason, `${p.name}: ${p.reason}`));
  }
  const inWindow = all.filter((entry) => entry.mtimeMs >= cutoffMs);
  if (inWindow.length !== all.length) problems.push({ name: '*', reason: 'window-limited' });
  const cap = Math.max(1, Math.floor(Number(limits.sessionCap) || 200));
  if (inWindow.length > cap) problems.push({ name: '*', reason: 'cap-truncated' });
  const candidates = inWindow.slice(0, cap);
  const byKey = new Map();
  for (const entry of candidates) {
    let summary = null;
    try {
      summary = await reduceSessionSummary(entry.path, {
        maxBytes: limits.sessionFileMaxBytes,
        tailBytes: limits.sessionTailBytes,
        skipUserText: isProjectInstructions,
      });
    } catch (err) {
      problems.push({ name: entry.name, reason: 'unreadable' });
      errors.push(collectionError(id, kind, 'unreadable', `${entry.name}: ${String(err?.message || err).slice(0, 120)}`));
      continue;
    }
    if (!summary || !summary.sessionId) {
      noteType(ctx);
      problems.push({ name: entry.name, reason: 'unparseable' });
      errors.push(collectionError(id, kind, 'unparseable', `${entry.name}: unparseable`));
      continue;
    }
    const lastActivity = summary.lastActivity || new Date(entry.mtimeMs).toISOString();
    const value = {
      sessionId: summary.sessionId,
      cwd: summary.cwd ? String(summary.cwd) : '',
      status: 'inactive',
      lastActivity,
      live: false,
      firstUserText: mdCell(summary.firstUser || summary.lastUser || '', 120),
      last_user: mdCell(summary.lastUser || '', 120),
      last_assistant: mdCell(summary.lastAssistant || '', 200),
      messages: summary.messages,
    };
    const obj = makeEnvelope(ctx, {
      kind,
      scope: 'shared',
      key: summary.sessionId,
      value,
      at: lastActivity,
    });
    if (!obj) {
      problems.push({ name: entry.name, reason: 'object-too-large' });
      errors.push(collectionError(id, kind, 'object-too-large', `${entry.name}: object-too-large`));
      continue;
    }
    const prev = byKey.get(summary.sessionId);
    if (!prev || String(prev.value.lastActivity || '') <= String(lastActivity)) {
      byKey.set(summary.sessionId, obj);
    }
  }
  objects.push(...byKey.values());
  statuses[kind] = problems.length
    ? kindStatus(COLLECTION_STATUS.PARTIAL, { reasons: problems.map((p) => p.reason) })
    : kindStatus(COLLECTION_STATUS.COMPLETE);
  return buildCollection({ adapter: id, kinds, objects, kindStatus: statuses, errors });
}

export async function toObjects(ctx = {}) {
  return (await collect(ctx)).objects;
}

export default { id, kinds, scope, canWriteLocal, listLocal, collect, toObjects };
