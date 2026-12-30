// 只读扫描与对象信封工具：默认根由 home 推导，绝不写死本机路径。
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { textOfContent } from 'pi-session-jsonl';
import { OBJECT_SCHEMA } from '../../protocol/index.mjs';
import { isDeniedPath, pathInsideRoot, redact } from './redact.mjs';

export const SCHEMA = OBJECT_SCHEMA;
export { textOfContent };

export const DEFAULT_LIMITS = Object.freeze({
  autoNextFileBytes: 64 * 1024,
  autoSessionFileBytes: 4 * 1024,
  sessionFileMaxBytes: 64 * 1024 * 1024,
  sessionTailBytes: 256 * 1024,
  sessionWindowHours: 72,
  sessionCap: 200,
  sessionHistoryCap: 1000,
  sessionHistoryFileBytes: 1024,
  handoffFileBytes: 64 * 1024,
  handoffsFileBytes: 512 * 1024,
  handoffLinksCap: 1000,
  mailboxPresenceFileBytes: 64 * 1024,
  mailboxPresenceCap: 1000,
  taskboardRowCap: 5000,
  objectMaxBytes: 256 * 1024,
  textClip: 4000,
});

export function defaultRoots(home = os.homedir()) {
  const base = path.resolve(String(home));
  const agentDir = path.join(base, '.pi', 'agent');
  return {
    home: base,
    agentDir,
    piConfigDir: path.join(base, '.pi'),
    wechatDir: path.join(base, '.pi', 'wechat'),
    piHubDir: path.join(base, '.config', 'pi-hub'),
    autoNextDir: path.join(agentDir, 'state', 'auto', 'next'),
    autoSessionDir: path.join(agentDir, 'state', 'auto'),
    sessionsDir: path.join(agentDir, 'sessions'),
    sessionHistoryDir: path.join(agentDir, 'session-history'),
    handoffStateDir: path.join(agentDir, 'state', 'agent-handoff'),
    agentHandoffFile: path.join(agentDir, 'agent-handoff.json'),
    mailboxDir: path.join(agentDir, 'mailbox'),
    taskboardDb: path.join(agentDir, 'state', 'taskboard', 'board.db'),
  };
}

export function resolveRoots(ctx = {}) {
  const provided = (ctx && ctx.roots && typeof ctx.roots === 'object') ? ctx.roots : {};
  const home = path.resolve(String(provided.home || ctx.home || os.homedir()));
  const piConfigDir = path.resolve(String(provided.piConfigDir || path.join(home, '.pi')));
  const agentDir = path.resolve(String(provided.agentDir || path.join(piConfigDir, 'agent')));
  const pick = (key, fallback) => path.resolve(String(provided[key] || fallback));
  return {
    home,
    piConfigDir,
    agentDir,
    wechatDir: pick('wechatDir', path.join(piConfigDir, 'wechat')),
    piHubDir: pick('piHubDir', path.join(home, '.config', 'pi-hub')),
    autoNextDir: pick('autoNextDir', path.join(agentDir, 'state', 'auto', 'next')),
    autoSessionDir: pick('autoSessionDir', path.join(agentDir, 'state', 'auto')),
    sessionsDir: pick('sessionsDir', path.join(agentDir, 'sessions')),
    sessionHistoryDir: pick('sessionHistoryDir', path.join(agentDir, 'session-history')),
    handoffStateDir: pick('handoffStateDir', path.join(agentDir, 'state', 'agent-handoff')),
    agentHandoffFile: pick('agentHandoffFile', path.join(agentDir, 'agent-handoff.json')),
    mailboxDir: pick('mailboxDir', path.join(agentDir, 'mailbox')),
    taskboardDb: pick('taskboardDb', path.join(agentDir, 'state', 'taskboard', 'board.db')),
  };
}

export function resolveLimits(ctx = {}) {
  const provided = ctx && ctx.limits && typeof ctx.limits === 'object' ? ctx.limits : {};
  return { ...DEFAULT_LIMITS, ...provided };
}

export function nowOf(ctx = {}) {
  const raw = ctx ? ctx.now : undefined;
  if (raw instanceof Date && !Number.isNaN(raw.getTime())) return raw;
  if (typeof raw === 'number' && Number.isFinite(raw)) return new Date(raw);
  if (typeof raw === 'string' && raw) {
    const d = new Date(raw);
    if (!Number.isNaN(d.getTime())) return d;
  }
  return new Date();
}

export function isoAt(value, fallback = new Date().toISOString()) {
  if (value instanceof Date && !Number.isNaN(value.getTime())) return value.toISOString();
  if (typeof value === 'number' && Number.isFinite(value)) return new Date(value).toISOString();
  if (typeof value === 'string' && value.trim()) return value.trim();
  return fallback;
}

export function clipText(text, limit = 4000) {
  const v = String(text ?? '').replace(/\s+/g, ' ').trim();
  const cap = Math.max(1, Number(limit) || 4000);
  return v.length > cap ? v.slice(0, cap - 1) + '…' : v;
}

export function mdCell(text, limit = 120) {
  const cap = Math.max(1, Number(limit) || 120);
  let v = String(text ?? '').replace(/\s+/g, ' ').trim();
  if (v.length > cap) v = v.slice(0, cap);
  return v.replace(/\|/g, '\\|');
}

export function canonicalStringify(value) {
  return JSON.stringify(sortValue(value));
}

function sortValue(value) {
  if (Array.isArray(value)) return value.map(sortValue);
  if (value && typeof value === 'object') {
    const out = {};
    for (const key of Object.keys(value).sort()) {
      const v = value[key];
      if (v === undefined || typeof v === 'function') continue;
      out[key] = sortValue(v);
    }
    return out;
  }
  return value;
}

export function objectHash(value) {
  const hex = crypto.createHash('sha256').update(canonicalStringify(value), 'utf8').digest('hex');
  return `sha256:${hex}`;
}

export function newStats() {
  return { skipped_big: 0, skipped_type: 0, redacted_fields: [] };
}

export function noteBig(ctx) {
  if (ctx && ctx.stats && typeof ctx.stats.skipped_big === 'number') ctx.stats.skipped_big += 1;
}

export function noteType(ctx) {
  if (ctx && ctx.stats && typeof ctx.stats.skipped_type === 'number') ctx.stats.skipped_type += 1;
}

export function noteRedacted(ctx, fields) {
  if (!ctx || !ctx.stats || !Array.isArray(ctx.stats.redacted_fields)) return;
  for (const field of fields || []) ctx.stats.redacted_fields.push(field);
}

export function makeEnvelope(ctx, spec) {
  const { kind, scope, project = null, key, value, at, baseHash = null } = spec;
  const { value: redactedValue, redactedFields } = redact(value, { extraFields: spec.extraRedactFields });
  noteRedacted(ctx, redactedFields);
  const limits = resolveLimits(ctx);
  const serialized = JSON.stringify(redactedValue ?? null);
  if (Buffer.byteLength(serialized, 'utf8') > limits.objectMaxBytes) {
    noteBig(ctx);
    return null;
  }
  const atIso = isoAt(at, nowOf(ctx).toISOString());
  const deviceId = ctx && ctx.deviceId !== undefined ? ctx.deviceId : null;
  return {
    schema: SCHEMA,
    kind,
    namespace: {
      deviceId,
      scope,
      project: scope === 'project' ? project : null,
    },
    key: String(key),
    rev: { seq: 0, at: atIso, baseHash, origin: deviceId },
    value: redactedValue,
    tombstone: false,
    hash: objectHash(redactedValue),
  };
}

// 路径检查：归一化 + 防逃逸 + 不跟随符号链接 + 默认拒绝黑名单。
export function checkPath(rootDir, targetPath) {
  if (!rootDir) return { ok: false, reason: 'no-root' };
  const absRoot = path.resolve(String(rootDir));
  const absTarget = path.resolve(String(targetPath));
  if (!(absTarget === absRoot || absTarget.startsWith(absRoot + path.sep))) {
    return { ok: false, reason: 'escape' };
  }
  if (isDeniedPath(absTarget)) return { ok: false, reason: 'denied' };
  const rel = path.relative(absRoot, absTarget);
  if (!rel) return { ok: false, reason: 'root' };
  const parts = rel.split(path.sep).filter(Boolean);
  let cur = absRoot;
  for (let i = 0; i < parts.length; i += 1) {
    cur = path.join(cur, parts[i]);
    let st;
    try {
      st = fs.lstatSync(cur);
    } catch {
      return { ok: false, reason: 'missing' };
    }
    if (st.isSymbolicLink()) return { ok: false, reason: 'symlink' };
    if (i === parts.length - 1) {
      if (!st.isFile()) return { ok: false, reason: 'not-file' };
      return { ok: true, abs: absTarget, stat: st };
    }
    if (!st.isDirectory()) return { ok: false, reason: 'not-dir' };
  }
  return { ok: false, reason: 'bad' };
}

// 目录扫描（区分不存在/不可读/非目录/symlink），供 adapter 判断采集完整性；不改既有 listDirSafe 行为。
export function scanDir(dir) {
  const target = String(dir ?? '');
  if (!target) return { ok: false, reason: 'missing', entries: [] };
  let st;
  try {
    st = fs.lstatSync(target);
  } catch (err) {
    const code = err && err.code;
    const reason = (code === 'ENOENT' || code === 'ENOTDIR') ? 'missing'
      : ((code === 'EACCES' || code === 'EPERM') ? 'denied' : 'unreadable');
    return { ok: false, reason, error: String(code || err?.message || err), entries: [] };
  }
  if (st.isSymbolicLink()) return { ok: false, reason: 'symlink', error: 'symlink', entries: [] };
  if (!st.isDirectory()) return { ok: false, reason: 'not-dir', error: 'not-directory', entries: [] };
  try {
    return { ok: true, reason: null, entries: fs.readdirSync(target, { withFileTypes: true }) };
  } catch (err) {
    const code = err && err.code;
    const reason = (code === 'EACCES' || code === 'EPERM') ? 'denied' : 'unreadable';
    return { ok: false, reason, error: String(code || err?.message || err), entries: [] };
  }
}

export function listDirSafe(dir, { root = dir } = {}) {
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  const out = [];
  for (const ent of entries) {
    const p = path.join(dir, ent.name);
    if (ent.isSymbolicLink()) continue;
    if (ent.isDirectory()) {
      if (!pathInsideRoot(root, p) || isDeniedPath(p)) continue;
      let st;
      try { st = fs.lstatSync(p); } catch { continue; }
      if (st.isSymbolicLink() || !st.isDirectory()) continue;
      out.push({ name: ent.name, path: p, isDir: true, isFile: false });
    } else if (ent.isFile()) {
      const chk = checkPath(root, p);
      if (!chk.ok) continue;
      out.push({
        name: ent.name,
        path: p,
        isDir: false,
        isFile: true,
        size: chk.stat.size,
        mtimeMs: chk.stat.mtimeMs,
      });
    }
  }
  return out.sort((a, b) => a.name.localeCompare(b.name));
}

export function readJsonBounded(rootDir, targetPath, { maxBytes = 64 * 1024, allowEmpty = false } = {}) {
  const chk = checkPath(rootDir, targetPath);
  if (!chk.ok) return { ok: false, reason: chk.reason };
  if (!allowEmpty && chk.stat.size === 0) return { ok: false, reason: 'empty', size: 0 };
  if (chk.stat.size > maxBytes) return { ok: false, reason: 'big', size: chk.stat.size };
  let text;
  try {
    text = fs.readFileSync(chk.abs, 'utf8');
  } catch {
    return { ok: false, reason: 'unreadable' };
  }
  try {
    return { ok: true, json: JSON.parse(text), size: chk.stat.size, text };
  } catch {
    return { ok: false, reason: 'invalid', size: chk.stat.size };
  }
}

export function statInside(rootDir, targetPath) {
  const chk = checkPath(rootDir, targetPath);
  if (!chk.ok) return { ok: false, reason: chk.reason };
  return { ok: true, path: chk.abs, size: chk.stat.size, mtimeMs: chk.stat.mtimeMs, stat: chk.stat };
}
