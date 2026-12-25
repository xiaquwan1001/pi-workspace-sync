// session-index → kind session.index｜scope shared。
// 源：~/.pi/agent/sessions/**/*.jsonl；只流式读（>64MB 只读末 256KB），跳过 subagent-artifacts，
// 跳过 <project_instructions> 注入文本，文本截断 120/200。
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { isDeniedPath, pathInsideRoot } from '../lib/redact.mjs';
import {
  checkPath, makeEnvelope, mdCell, noteType, nowOf, resolveLimits, resolveRoots, textOfContent,
} from '../lib/scan.mjs';

export const id = 'session-index';
export const kinds = Object.freeze(['session.index']);
export const scope = 'shared';
export const canWriteLocal = false;

const EXCLUDED_DIRS = new Set(['subagent-artifacts', 'node_modules', '.git', '_archive', 'install']);

function walkJsonl(root, dir, ctx, out) {
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const ent of entries) {
    const p = path.join(dir, ent.name);
    if (ent.isSymbolicLink()) {
      noteType(ctx);
      continue;
    }
    if (ent.isDirectory()) {
      if (EXCLUDED_DIRS.has(ent.name.toLowerCase())) {
        noteType(ctx);
        continue;
      }
      if (!pathInsideRoot(root, p) || isDeniedPath(p)) {
        noteType(ctx);
        continue;
      }
      let st;
      try { st = fs.lstatSync(p); } catch { continue; }
      if (st.isSymbolicLink()) { noteType(ctx); continue; }
      walkJsonl(root, p, ctx, out);
    } else if (ent.isFile()) {
      if (!ent.name.endsWith('.jsonl')) {
        noteType(ctx);
        continue;
      }
      const chk = checkPath(root, p);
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
        name: ent.name,
        size: chk.stat.size,
        mtimeMs: chk.stat.mtimeMs,
      });
    }
  }
}

export async function listLocal(ctx = {}) {
  const roots = resolveRoots(ctx);
  const out = [];
  walkJsonl(roots.sessionsDir, roots.sessionsDir, ctx, out);
  return out.sort((a, b) => b.mtimeMs - a.mtimeMs || a.path.localeCompare(b.path));
}

function fallbackSessionId(file) {
  const stem = path.basename(file).replace(/\.jsonl$/, '');
  const idx = stem.lastIndexOf('_');
  const suffix = idx >= 0 ? stem.slice(idx + 1) : stem;
  return suffix || stem;
}

function parseLineInto(state, line) {
  if (!line || !line.startsWith('{')) return;
  let rec;
  try {
    rec = JSON.parse(line);
  } catch {
    return;
  }
  if (rec && typeof rec === 'object' && typeof rec.timestamp === 'string' && rec.timestamp) {
    state.lastActivity = rec.timestamp;
  }
  if (rec && rec.type === 'session') {
    if (rec.cwd !== undefined && rec.cwd !== null) state.cwd = rec.cwd;
    if (rec.id !== undefined && rec.id !== null) state.id = rec.id;
  } else if (rec && rec.type === 'message') {
    const msg = rec.message || {};
    state.messages += 1;
    if (msg.role === 'user') {
      const txt = textOfContent(msg.content);
      if (txt.trim() && !txt.trimStart().startsWith('<project_instructions')) {
        state.lastUser = txt;
        if (!state.firstUser) state.firstUser = txt;
      }
    } else if (msg.role === 'assistant') {
      const txt = textOfContent(msg.content);
      if (txt.trim()) state.lastAssistant = txt;
    }
  }
}

function readTailText(file, tailBytes) {
  const fd = fs.openSync(file, 'r');
  try {
    const st = fs.fstatSync(fd);
    const len = Math.min(st.size, tailBytes);
    const buf = Buffer.alloc(len);
    fs.readSync(fd, buf, 0, len, st.size - len);
    return { text: buf.toString('utf8'), truncatedHead: st.size > len };
  } finally {
    fs.closeSync(fd);
  }
}

async function summarizeSessionFile(entry, limits) {
  const state = {
    id: null,
    cwd: null,
    firstUser: null,
    lastUser: null,
    lastAssistant: null,
    lastActivity: null,
    messages: 0,
  };
  try {
    if (entry.size > limits.sessionFileMaxBytes) {
      const { text, truncatedHead } = readTailText(entry.path, limits.sessionTailBytes);
      let usable = text;
      if (truncatedHead) {
        const nl = usable.indexOf('\n');
        if (nl < 0) return null;
        usable = usable.slice(nl + 1);
      }
      for (const line of usable.split(/\r?\n/)) parseLineInto(state, line);
    } else {
      const stream = fs.createReadStream(entry.path, { encoding: 'utf8' });
      const rl = readline.createInterface({ input: stream, crlfDelay: Infinity });
      try {
        for await (const line of rl) parseLineInto(state, line);
      } finally {
        rl.close();
        stream.destroy();
      }
    }
  } catch {
    return null;
  }
  const sessionId = state.id ? String(state.id) : fallbackSessionId(entry.path);
  return { ...state, sessionId };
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
    const summary = await summarizeSessionFile(entry, limits);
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
