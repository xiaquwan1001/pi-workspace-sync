// taskboard → taskboard.task / taskboard.lease / taskboard.dep（只读 SQLite，不复制不改写）。
// 源：~/.pi/agent/state/taskboard/board.db（node:sqlite readOnly，失败回退 sqlite3 -readonly）。
import path from 'node:path';
import { checkPath, makeEnvelope, noteBig, noteType, nowOf, resolveLimits, resolveRoots } from '../lib/scan.mjs';
import { querySqliteReadOnly } from '../lib/sqlite.mjs';

export const id = 'taskboard';
export const kinds = Object.freeze(['taskboard.task', 'taskboard.lease', 'taskboard.dep']);
export const scope = 'mixed';
export const kindScopes = Object.freeze({
  'taskboard.task': 'shared/project',
  'taskboard.lease': 'shared/project',
  'taskboard.dep': 'shared',
});
export const canWriteLocal = false;

const TASK_COLUMNS = [
  'id', 'board', 'cwd', 'title', 'spec', 'role', 'state', 'priority', 'seq', 'progress',
  'max_attempts', 'attempt', 'version', 'idem_key', 'created_by', 'created_at', 'updated_at',
  'finished_at', 'result_summary', 'result_json', 'last_error', 'needs', 'queue_reason',
  'locks_json', 'level', 'due_at', 'expires_at', 'progress_note', 'archived_at', 'acceptance',
  'checkpoints_json',
];

// 大文本列截断上限（超出即截断并记入 truncatedFields）。
const TASK_CLIP = Object.freeze({
  spec: 2000,
  result_summary: 1000,
  result_json: 2000,
  locks_json: 2000,
  checkpoints_json: 2000,
  acceptance: 2000,
  last_error: 500,
});

// 明确白名单：token/pid/proc_start/host 以及 last_token 不进入对象。
const LEASE_COLUMNS = [
  'task_id', 'attempt', 'owner', 'session_id', 'claimed_at', 'heartbeat_at', 'expires_at', 'ttl_sec',
];

function pickTaskValue(row, truncatedFields) {
  const value = {};
  for (const col of TASK_COLUMNS) {
    if (!Object.prototype.hasOwnProperty.call(row, col)) continue;
    let v = row[col];
    const limit = TASK_CLIP[col];
    if (limit && typeof v === 'string' && v.length > limit) {
      v = v.slice(0, limit);
      truncatedFields.push(col);
    }
    value[col] = v;
  }
  value.truncatedFields = truncatedFields;
  return value;
}

function pickLeaseValue(row) {
  const value = {};
  for (const col of LEASE_COLUMNS) {
    if (!Object.prototype.hasOwnProperty.call(row, col)) continue;
    value[col] = row[col];
  }
  return value;
}

export async function listLocal(ctx = {}) {
  const roots = resolveRoots(ctx);
  const target = roots.taskboardDb;
  const chk = checkPath(path.dirname(target), target);
  if (!chk.ok) return [];
  return [{
    path: chk.abs,
    name: path.basename(chk.abs),
    size: chk.stat.size,
    mtimeMs: chk.stat.mtimeMs,
  }];
}

export async function toObjects(ctx = {}) {
  const roots = resolveRoots(ctx);
  const limits = resolveLimits(ctx);
  const now = nowOf(ctx);
  const local = await listLocal(ctx);
  if (!local.length) return [];
  const dbPath = local[0].path;
  const rowCap = Math.max(1, Math.floor(Number(limits.taskboardRowCap) || 5000));
  const objects = [];
  let anyOk = false;

  let taskRes = { ok: false, rows: [] };
  let leaseRes = { ok: false, rows: [] };
  let depRes = { ok: false, rows: [] };
  try {
    taskRes = await querySqliteReadOnly(dbPath, `SELECT * FROM tasks LIMIT ${rowCap}`);
    leaseRes = await querySqliteReadOnly(dbPath, `SELECT * FROM leases LIMIT ${rowCap}`);
    depRes = await querySqliteReadOnly(dbPath, `SELECT * FROM task_deps LIMIT ${rowCap}`);
  } catch (err) {
    noteType(ctx);
    return [];
  }
  if (taskRes.ok) anyOk = true;
  if (leaseRes.ok) anyOk = true;
  if (depRes.ok) anyOk = true;
  if (!anyOk) {
    noteType(ctx);
    return [];
  }

  const taskCwdById = new Map();
  if (taskRes.ok) {
    for (const row of taskRes.rows) {
      if (!row || row.id === undefined || row.id === null) continue;
      const id = String(row.id);
      const cwd = row.cwd ? String(row.cwd) : '';
      taskCwdById.set(id, cwd);
      const truncated = [];
      const value = pickTaskValue(row, truncated);
      const project = cwd ? path.basename(cwd) : null;
      const obj = makeEnvelope(ctx, {
        kind: 'taskboard.task',
        scope: project ? 'project' : 'shared',
        project,
        key: id,
        value,
        at: row.updated_at ?? row.created_at ?? undefined,
      });
      if (obj) objects.push(obj);
    }
  }

  if (leaseRes.ok) {
    for (const row of leaseRes.rows) {
      if (!row || row.task_id === undefined || row.task_id === null) continue;
      const key = String(row.task_id);
      const cwd = taskCwdById.get(key) || '';
      const project = cwd ? path.basename(cwd) : null;
      const value = pickLeaseValue(row);
      value.declarations = [{
        deviceId: ctx.deviceId ?? null,
        owner: row.owner ?? null,
        expiresAt: row.expires_at ?? null,
      }];
      const obj = makeEnvelope(ctx, {
        kind: 'taskboard.lease',
        scope: project ? 'project' : 'shared',
        project,
        key,
        value,
        at: row.heartbeat_at ?? row.claimed_at ?? undefined,
      });
      if (obj) objects.push(obj);
    }
  }

  if (depRes.ok) {
    const seen = new Set();
    for (const row of depRes.rows) {
      if (!row || row.task_id === undefined || row.task_id === null
        || row.depends_on === undefined || row.depends_on === null) continue;
      const taskId = String(row.task_id);
      const dependsOn = String(row.depends_on);
      const key = `${taskId}__${dependsOn}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const obj = makeEnvelope(ctx, {
        kind: 'taskboard.dep',
        scope: 'shared',
        key,
        value: { task_id: taskId, depends_on: dependsOn },
        at: now.toISOString(),
      });
      if (obj) objects.push(obj);
    }
  }

  return objects;
}

export default { id, kinds, scope, kindScopes, canWriteLocal, listLocal, toObjects };
