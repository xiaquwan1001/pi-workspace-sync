// session-index → kind session.index｜scope shared。
// 源：~/.pi/agent/sessions/**/*.jsonl；只流式读（>64MB 只读末 256KB），跳过 subagent-artifacts，
// 跳过 <project_instructions> 注入文本，文本截断 120/200。
// 会话 JSONL 的列举与摘要归约由零依赖库 pi-session-jsonl 提供（含尾部窗口读与文件名回退 sessionId）；
// 本模块保留路径安全过滤（denylist/防逃逸/不跟 symlink）、对象信封与展示截断。
import path from 'node:path';
import { listSessionFiles, reduceSessionSummary } from 'pi-session-jsonl';
import { isDeniedPath, pathInsideRoot } from '../lib/redact.mjs';
import {
  checkPath, makeEnvelope, mdCell, noteType, nowOf, resolveLimits, resolveRoots,
} from '../lib/scan.mjs';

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

function walkJsonl(root, ctx, out) {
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
      continue;
    }
    const chk = checkPath(root, file);
    if (!chk.ok) {
      noteType(ctx);
      continue;
    }
    if (chk.stat.size === 0) {
      noteType(ctx);
      continue;
    }
    out.push({
      path: chk.abs,
      name,
      size: chk.stat.size,
      mtimeMs: chk.stat.mtimeMs,
    });
  }
}

export async function listLocal(ctx = {}) {
  const roots = resolveRoots(ctx);
  const out = [];
  walkJsonl(roots.sessionsDir, ctx, out);
  return out.sort((a, b) => b.mtimeMs - a.mtimeMs || a.path.localeCompare(b.path));
}

export async function toObjects(ctx = {}) {
  const roots = resolveRoots(ctx);
  const limits = resolveLimits(ctx);
  const now = nowOf(ctx);
  const cutoffMs = now.getTime() - limits.sessionWindowHours * 3600 * 1000;
  const candidates = (await listLocal(ctx))
    .filter((entry) => entry.mtimeMs >= cutoffMs)
    .slice(0, limits.sessionCap);
  const byKey = new Map();
  for (const entry of candidates) {
    const summary = await reduceSessionSummary(entry.path, {
      maxBytes: limits.sessionFileMaxBytes,
      tailBytes: limits.sessionTailBytes,
      skipUserText: isProjectInstructions,
    });
    if (!summary || !summary.sessionId) continue;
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
      kind: 'session.index',
      scope: 'shared',
      key: summary.sessionId,
      value,
      at: lastActivity,
    });
    if (!obj) continue;
    const prev = byKey.get(summary.sessionId);
    if (!prev || String(prev.value.lastActivity || '') <= String(lastActivity)) {
      byKey.set(summary.sessionId, obj);
    }
  }
  return [...byKey.values()];
}

export default { id, kinds, scope, canWriteLocal, listLocal, toObjects };
