import fs from 'node:fs';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { EXIT } from '../protocol/index.mjs';

export function expandTilde(p, home) {
  const raw = String(p ?? '').trim();
  if (!raw) return '';
  if (raw === '~') return home;
  if (raw.startsWith('~/')) return path.join(home, raw.slice(2));
  return raw;
}

export function isDir(p) {
  try { return fs.statSync(p).isDirectory(); } catch { return false; }
}

export function isFile(p) {
  try { return fs.statSync(p).isFile(); } catch { return false; }
}

export function fileExists(p) {
  try { fs.statSync(p); return true; } catch { return false; }
}

export function readText(p, fallback = null) {
  try { return fs.readFileSync(p, 'utf8'); } catch { return fallback; }
}

export function readJson(p, fallback = null) {
  try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch { return fallback; }
}

export function writeTextAtomic(target, text) {
  fs.mkdirSync(path.dirname(target), { recursive: true });
  // 同目录短临时名，目标分量接近 NAME_MAX 时也能原子替换。
  const tmp = path.join(path.dirname(target), `.tmp-${randomUUID()}`);
  try {
    fs.writeFileSync(tmp, text, 'utf8');
    fs.renameSync(tmp, target);
  } catch (error) {
    try { fs.rmSync(tmp, { force: true }); } catch { /* 保留首次写入错误 */ }
    throw error;
  }
  return target;
}

export function writeJsonAtomic(target, obj) {
  return writeTextAtomic(target, JSON.stringify(obj, null, 1) + '\n');
}

export function nowDate() {
  return new Date();
}

export function isoNow(d = new Date()) {
  // 保持与旧实现一致的本地时区 ISO（秒精度）
  const pad = (n) => String(n).padStart(2, '0');
  const off = -d.getTimezoneOffset();
  const sign = off >= 0 ? '+' : '-';
  const oh = pad(Math.floor(Math.abs(off) / 60));
  const om = pad(Math.abs(off) % 60);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}${sign}${oh}:${om}`;
}

export function todayStr(d = new Date()) {
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

export function sh(cmd, { cwd, timeout = 120000, env, input } = {}) {
  const merged = { ...process.env, GIT_TERMINAL_PROMPT: '0', ...(env || {}) };
  const res = spawnSync(cmd[0], cmd.slice(1), {
    cwd: cwd || undefined,
    env: merged,
    input: input || undefined,
    encoding: 'utf8',
    timeout,
    maxBuffer: 64 * 1024 * 1024,
  });
  if (res.error) {
    const code = res.error.code === 'ENOENT' ? 127 : 1;
    return { rc: code, out: '', err: String(res.error.message || res.error) };
  }
  if (res.error === undefined && res.status === null && res.signal) {
    return { rc: 124, out: res.stdout || '', err: `timeout ${timeout}ms: ${cmd.join(' ')}` };
  }
  return { rc: res.status ?? 1, out: res.stdout || '', err: res.stderr || '' };
}

export function git(root, args, opts = {}) {
  return sh(['git', '-C', String(root), ...args], opts);
}

export function safeComponent(text, fallback = 'x') {
  const cleaned = String(text ?? '').trim().replace(/[^\w.-]+/gu, '_').replace(/^[._]+|[._]+$/g, '');
  return (cleaned || fallback).slice(0, 80);
}

export const SAFE_ID_MAX_LENGTH = 128;
const SAFE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

// 统一的路径分量白名单（deviceId / kind 等）：拒绝空值、点目录、分隔符与超长值。
export function isSafeId(value) {
  return typeof value === 'string'
    && value.length > 0
    && value.length <= SAFE_ID_MAX_LENGTH
    && value !== '.'
    && value !== '..'
    && SAFE_ID_RE.test(value);
}

export function assertSafeId(value, label = 'id') {
  if (!isSafeId(value)) {
    const err = new Error(`${label} 非法：${JSON.stringify(value)}（仅允许字母数字开头，含 . _ -，长度 1-${SAFE_ID_MAX_LENGTH}，且非 . / ..）`);
    err.exitCode = EXIT.USAGE;
    throw err;
  }
  return value;
}

export function assertSafeDeviceId(value) {
  return assertSafeId(value, 'device.id');
}

export function clip(text, limit = 320) {
  const v = String(text ?? '').replace(/\s+/g, ' ').trim();
  return v.length > limit ? v.slice(0, limit - 1) + '…' : v;
}

export function mdCell(text, limit = 120) {
  let v = String(text ?? '').replace(/\s+/g, ' ').trim();
  if (v.length > limit) v = v.slice(0, limit);
  return v.replace(/\|/g, '\\|');
}

export function textOfContent(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    const out = [];
    for (const part of content) {
      if (part && typeof part === 'object' && part.type === 'text') out.push(String(part.text ?? ''));
      else if (typeof part === 'string') out.push(part);
    }
    return out.join('\n');
  }
  return '';
}

export function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err && err.code === 'EPERM';
  }
}

export function parseHHMM(text, fallback) {
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(text || '').trim());
  if (!m) return fallback;
  return Number(m[1]) * 60 + Number(m[2]);
}
