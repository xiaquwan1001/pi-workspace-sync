// 出口脱敏与默认拒绝路径：所有 adapter 对象在离开本包前统一过这里。
// 只做纯函数转换，不读写真实文件（路径判断只用字符串/lstat 辅助函数）。
import fs from 'node:fs';
import path from 'node:path';

const REDACTED = '[redacted]';

function normField(name) {
  return String(name ?? '').toLowerCase().replace(/[^a-z0-9]/g, '');
}

// 字段黑名单（大小写/下划线/连字符不敏感）。命中即从对象中剥除，并记入 redactedFields。
const FIELD_BLACKLIST = new Set([
  'pid', 'procstart', 'ownerpid', 'frompid', 'bootid', 'boot', 'startticks', 'starttime',
  'host', 'token', 'lasttoken', 'secret', 'password', 'passwordhash', 'credential',
  'credentials', 'authorization', 'cookie', 'apikey', 'privatekey', 'secretkey',
  'publickeypem', 'tokensha256', 'fingerprint', 'initialid', 'ino', 'dev', 'instance',
  'instanceid', 'tmux', 'bootsession',
]);

// 值模式黑名单：命中片段替换为 [redacted]，并记入 redactedFields。
const VALUE_PATTERNS = [
  {
    name: 'private-key',
    re: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/g,
  },
  { name: 'sk-token', re: /(?<![A-Za-z0-9_-])sk-[A-Za-z0-9_-]{20,}/g },
  { name: 'gh-token', re: /\bgh[pousr]_[A-Za-z0-9]{20,}\b/g },
  { name: 'aws-akia', re: /\bAKIA[0-9A-Z]{16}\b/g },
  { name: 'hex32-token', re: /\b[0-9a-fA-F]{32}\b/g },
];

const JSON_STRING_MAX = 16 * 1024;

function record(redactedFields, seen, fieldPath) {
  const label = fieldPath || 'value';
  if (!seen.has(label)) {
    seen.add(label);
    redactedFields.push(label);
  }
}

function redactString(text, fieldPath, state) {
  const trimmed = text.trim();
  // 形如 JSON 的字符串（例如 taskboard 的 locks_json）先按对象递归脱敏，避免漏掉嵌套 token 键。
  if (
    text.length <= JSON_STRING_MAX
    && ((trimmed.startsWith('{') && trimmed.endsWith('}'))
      || (trimmed.startsWith('[') && trimmed.endsWith(']')))
  ) {
    try {
      const parsed = JSON.parse(text);
      if (parsed && typeof parsed === 'object') {
        const before = JSON.stringify(parsed);
        const inner = redactNode(parsed, fieldPath, state);
        const after = JSON.stringify(inner);
        if (after !== before) return after;
        return text;
      }
    } catch {
      // 不是合法 JSON，继续走字符串模式匹配。
    }
  }
  let out = text;
  for (const pattern of VALUE_PATTERNS) {
    const replaced = out.replace(pattern.re, REDACTED);
    if (replaced !== out) {
      out = replaced;
      record(state.redactedFields, state.seen, fieldPath);
    }
  }
  return out;
}

// extraFields 只对本次 redact 调用生效。
function redactNode(node, fieldPath, state) {
  if (node === null || node === undefined) return node;
  if (typeof node === 'string') return redactString(node, fieldPath, state);
  if (typeof node !== 'object') return node;
  if (Array.isArray(node)) {
    return node.map((item, index) => {
      const childPath = fieldPath ? `${fieldPath}[${index}]` : `[${index}]`;
      return redactNode(item, childPath, state);
    });
  }
  const out = {};
  for (const [key, value] of Object.entries(node)) {
    const childPath = fieldPath ? `${fieldPath}.${key}` : key;
    const normalized = normField(key);
    if (FIELD_BLACKLIST.has(normalized) || state.extraFields.has(normalized)) {
      record(state.redactedFields, state.seen, childPath);
      continue;
    }
    out[key] = redactNode(value, childPath, state);
  }
  return out;
}

export function redact(input, { extraFields = [] } = {}) {
  const state = {
    redactedFields: [],
    seen: new Set(),
    extraFields: new Set(extraFields.map(normField)),
  };
  const value = redactNode(input, '', state);
  return { value, redactedFields: state.redactedFields };
}

// 默认拒绝路径：凭据、运行时锁/套接字、日志、依赖与大件目录。
const DENY_BASENAMES = new Set([
  'auth.json', 'trust.json', 'mcp.json', 'settings.json', 'models-store.json',
  'admin.json', 'ops-auth.json', 'hub.env', 'fresh-login.json', 'login.json', 'login.fifo',
]);
const DENY_BASENAME_PREFIXES = [/^credentials/i];
const DENY_EXTENSIONS = ['.bank', '.sqlite', '.db-wal', '.db-shm', '.sock', '.fifo', '.log'];
const DENY_SEGMENTS = new Set(['node_modules', '.git', 'subagent-artifacts', '_archive', 'install']);

export function isDeniedPath(inputPath) {
  const normalized = path.resolve(String(inputPath ?? ''));
  const segments = normalized.split(path.sep).filter(Boolean).map((s) => s.toLowerCase());
  if (!segments.length) return false;
  const base = segments[segments.length - 1];
  if (DENY_BASENAMES.has(base)) return true;
  if (DENY_BASENAME_PREFIXES.some((re) => re.test(base))) return true;
  if (DENY_EXTENSIONS.some((ext) => base.endsWith(ext))) return true;
  if (segments.some((seg) => DENY_SEGMENTS.has(seg))) return true;
  if (base === 'token' && segments.some((seg) => seg === 'pi-hub' || seg === 'pihub')) return true;
  return false;
}

export function pathInsideRoot(root, target) {
  const absRoot = path.resolve(String(root ?? ''));
  const absTarget = path.resolve(String(target ?? ''));
  return absTarget === absRoot || absTarget.startsWith(absRoot + path.sep);
}

export function isSymlinkPath(target) {
  try {
    return fs.lstatSync(target).isSymbolicLink();
  } catch {
    return false;
  }
}

export { FIELD_BLACKLIST, VALUE_PATTERNS, REDACTED };
