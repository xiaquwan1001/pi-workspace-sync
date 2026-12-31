// taskboard → taskboard.task / taskboard.lease / taskboard.dep（只读 SQLite，不复制不改写）。
// 源：~/.pi/agent/state/taskboard/board.db（node:sqlite readOnly，失败回退 sqlite3 -readonly）。
// 源契约：校验 PRAGMA user_version 在声明支持范围内，并核对已知 schema 列；未知版本/未知列报错且不删既有对象。
import path from 'node:path';
import {
  checkPath, makeEnvelope, noteType, nowOf, resolveLimits, resolveRoots,
} from '../lib/scan.mjs';
import { querySqliteReadOnly } from '../lib/sqlite.mjs';
import { TASKBOARD_SOURCE_SCHEMA } from '../../protocol/index.mjs';
import { COLLECTION_STATUS, buildCollection, collectionError, kindStatus } from '../lib/collect.mjs';

export const id = 'taskboard';
export const kinds = Object.freeze(['taskboard.task', 'taskboard.lease', 'taskboard.dep']);
export const scope = 'mixed';
export const kindScopes = Object.freeze({
  'taskboard.task': 'shared/project',
  'taskboard.lease': 'shared/project',
  'taskboard.dep': 'shared',
});
export const canWriteLocal = false;
export const TASKBOARD_SCHEMA_VERSION = TASKBOARD_SOURCE_SCHEMA.latestVersion;
export const SUPPORTED_SCHEMA_VERSIONS = TASKBOARD_SOURCE_SCHEMA.supportedVersions;

const TASK_COLUMNS = [
  'id', 'board', 'cwd', 'title', 'spec', 'model', 'role', 'state', 'priority', 'seq', 'progress',
  'max_attempts', 'attempt', 'version', 'idem_key', 'created_by', 'created_at', 'updated_at',
  'finished_at', 'result_summary', 'result_json', 'last_error', 'needs', 'queue_reason',
  'locks_json', 'level', 'due_at', 'expires_at', 'progress_note', 'archived_at', 'acceptance',
  'checkpoints_json', 'constraints_json',
];

// 大文本列截断上限（超出即截断并记入 truncatedFields）。
const TASK_CLIP = Object.freeze({
  spec: 2000,
  result_summary: 1000,
  result_json: 2000,
  locks_json: 2000,
  checkpoints_json: 2000,
  constraints_json: 2000,
  acceptance: 2000,
  last_error: 500,
});

// 明确白名单：token/pid/proc_start/host 以及 last_token 不进入对象。
const LEASE_COLUMNS = [
  'task_id', 'attempt', 'owner', 'session_id', 'claimed_at', 'heartbeat_at', 'expires_at', 'ttl_sec',
  'transport', 'run_id', 'agent', 'brief_path', 'dispatch_state', 'spawn_error', 'log_path',
];

// 已知 schema 列（含仅用于禁止导出的敏感/路径列）：出现未知列说明源 schema 漂移，不得静默漏采。
const KNOWN_TASK_COLUMNS = new Set([...TASK_COLUMNS, 'spec_path', 'last_token']);
const KNOWN_LEASE_COLUMNS = new Set([...LEASE_COLUMNS, 'token', 'pid', 'proc_start', 'host']);
const KNOWN_DEP_COLUMNS = new Set(['task_id', 'depends_on']);

const TABLE_SPECS = Object.freeze([
  { kind: 'taskboard.task', table: 'tasks', known: KNOWN_TASK_COLUMNS, required: ['id'] },
  { kind: 'taskboard.lease', table: 'leases', known: KNOWN_LEASE_COLUMNS, required: ['task_id'] },
  { kind: 'taskboard.dep', table: 'task_deps', known: KNOWN_DEP_COLUMNS, required: ['task_id', 'depends_on'] },
]);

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

async function tableInfo(dbPath, { table, known, required }) {
  const res = await querySqliteReadOnly(dbPath, `PRAGMA table_info(${table})`);
  if (!res.ok) return { ok: false, reason: 'query-error', error: res.error || 'query failed' };
  const cols = res.rows.map((row) => String(row?.name ?? '')).filter(Boolean);
  if (!cols.length) return { ok: false, reason: 'missing-table', error: `missing table: ${table}` };
  // 空表也要能确定对象键；旧库允许缺少非键列。
  const missing = required.filter((col) => !cols.includes(col));
  if (missing.length) {
    return { ok: false, reason: 'missing-columns', error: `missing columns in ${table}: ${missing.join(', ')}` };
  }
  const unknown = cols.filter((col) => !known.has(col));
  if (unknown.length) {
    return { ok: false, reason: 'unknown-columns', error: `unknown columns in ${table}: ${unknown.join(', ')}` };
  }
  return { ok: true, columns: cols };
}

export async function collect(ctx = {}) {
  const roots = resolveRoots(ctx);
  const limits = resolveLimits(ctx);
  const now = nowOf(ctx);
  const nowIso = now.toISOString();
  const objects = [];
  const errors = [];
  const statuses = {};
  const failAll = (status, reason, message) => {
    for (const kind of kinds) statuses[kind] = kindStatus(status, { reason });
    if (message) errors.push(collectionError(id, null, reason, message));
    return buildCollection({ adapter: id, kinds, objects, kindStatus: statuses, errors });
  };

  const target = roots.taskboardDb;
  const chk = checkPath(path.dirname(target), target);
  if (!chk.ok) {
    if (chk.reason === 'missing') return failAll(COLLECTION_STATUS.MISSING, 'missing', null);
    return failAll(COLLECTION_STATUS.ERROR, chk.reason, `taskboard source unavailable: ${chk.reason}`);
  }
  const dbPath = chk.abs;

  let versionRes;
  try {
    versionRes = await querySqliteReadOnly(dbPath, 'PRAGMA user_version');
  } catch (err) {
    return failAll(COLLECTION_STATUS.ERROR, 'query-error', `taskboard schema query failed: ${String(err?.message || err).slice(0, 160)}`);
  }
  if (!versionRes.ok) {
    return failAll(COLLECTION_STATUS.ERROR, 'query-error', `taskboard schema query failed: ${String(versionRes.error || '').slice(0, 160)}`);
  }
  const rawVersion = versionRes.rows?.[0]?.user_version ?? 0;
  const schemaVersion = Number(rawVersion);
  if (!Number.isInteger(schemaVersion) || !SUPPORTED_SCHEMA_VERSIONS.includes(schemaVersion)) {
    return failAll(
      COLLECTION_STATUS.UNSUPPORTED,
      'unsupported-schema',
      `unsupported schema version ${JSON.stringify(rawVersion)} for taskboard (supported: ${SUPPORTED_SCHEMA_VERSIONS.join(', ')})`,
    );
  }

  const rowCap = Math.max(1, Math.floor(Number(limits.taskboardRowCap) || 5000));
  const tableRows = {};
  let tableFailure = false;
  for (const spec of TABLE_SPECS) {
    const info = await tableInfo(dbPath, spec);
    if (!info.ok) {
      tableFailure = true;
      noteType(ctx);
      errors.push(collectionError(id, spec.kind, info.reason, `${spec.table}: ${info.error}`));
      statuses[spec.kind] = kindStatus(COLLECTION_STATUS.ERROR, { reason: info.reason });
      continue;
    }
    let res;
    try {
      res = await querySqliteReadOnly(dbPath, `SELECT * FROM ${spec.table} LIMIT ${rowCap}`);
    } catch (err) {
      res = { ok: false, rows: [], error: String(err?.message || err) };
    }
    if (!res.ok) {
      tableFailure = true;
      noteType(ctx);
      errors.push(collectionError(id, spec.kind, 'query-error', `${spec.table}: ${String(res.error || 'query failed').slice(0, 160)}`));
      statuses[spec.kind] = kindStatus(COLLECTION_STATUS.ERROR, { reason: 'query-error' });
      continue;
    }
    const problems = [];
    if (res.rows.length >= rowCap) {
      problems.push('row-cap-truncated');
      errors.push(collectionError(id, spec.kind, 'row-cap-truncated', `${spec.table}: row cap ${rowCap} reached`));
    }
    const rows = res.rows.filter((row) => spec.required.every((col) => {
      const key = row?.[col];
      return Number.isSafeInteger(key) || (typeof key === 'string' && key.trim() !== '');
    }));
    const skipped = res.rows.length - rows.length;
    if (skipped) {
      problems.push('missing-row-key');
      errors.push(collectionError(id, spec.kind, 'missing-row-key', `${spec.table}: ${skipped} rows without a valid key`));
    }
    tableRows[spec.kind] = { rows, problems };
  }

  const taskCwdById = new Map();
  const taskData = tableRows['taskboard.task'];
  if (taskData) {
    const { rows, problems } = taskData;
    for (const row of rows) {
      const taskId = String(row.id);
      const cwd = row.cwd ? String(row.cwd) : '';
      taskCwdById.set(taskId, cwd);
      const truncatedFields = [];
      const value = pickTaskValue(row, truncatedFields);
      const project = cwd ? path.basename(cwd) : null;
      const obj = makeEnvelope(ctx, {
        kind: 'taskboard.task',
        scope: project ? 'project' : 'shared',
        project,
        key: taskId,
        value,
        at: row.updated_at ?? row.created_at ?? undefined,
      });
      if (!obj) {
        problems.push('object-too-large');
        errors.push(collectionError(id, 'taskboard.task', 'object-too-large', `${taskId}: object-too-large`));
        continue;
      }
      objects.push(obj);
    }
    statuses['taskboard.task'] = problems.length
      ? kindStatus(COLLECTION_STATUS.PARTIAL, { reasons: [...new Set(problems)] })
      : kindStatus(COLLECTION_STATUS.COMPLETE);
  }

  const leaseData = tableRows['taskboard.lease'];
  if (leaseData) {
    const { rows, problems } = leaseData;
    for (const row of rows) {
      const key = String(row.task_id);
      const cwd = taskCwdById.get(key) || '';
      const project = cwd ? path.basename(cwd) : null;
      const value = pickLeaseValue(row);
      const expiresAt = value.expires_at ?? null;
      value.declarations = [{
        deviceId: ctx.deviceId ?? null,
        owner: row.owner ?? null,
        expiresAt,
      }];
      const obj = makeEnvelope(ctx, {
        kind: 'taskboard.lease',
        scope: project ? 'project' : 'shared',
        project,
        key,
        value,
        at: row.heartbeat_at ?? row.claimed_at ?? undefined,
      });
      if (!obj) {
        problems.push('object-too-large');
        errors.push(collectionError(id, 'taskboard.lease', 'object-too-large', `${key}: object-too-large`));
        continue;
      }
      objects.push(obj);
    }
    statuses['taskboard.lease'] = problems.length
      ? kindStatus(COLLECTION_STATUS.PARTIAL, { reasons: [...new Set(problems)] })
      : kindStatus(COLLECTION_STATUS.COMPLETE);
  }

  const depData = tableRows['taskboard.dep'];
  if (depData) {
    const { rows, problems } = depData;
    const seen = new Set();
    for (const row of rows) {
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
        at: nowIso,
      });
      if (!obj) {
        problems.push('object-too-large');
        errors.push(collectionError(id, 'taskboard.dep', 'object-too-large', `${key}: object-too-large`));
        continue;
      }
      objects.push(obj);
    }
    statuses['taskboard.dep'] = problems.length
      ? kindStatus(COLLECTION_STATUS.PARTIAL, { reasons: [...new Set(problems)] })
      : kindStatus(COLLECTION_STATUS.COMPLETE);
  }

  if (tableFailure) {
    // 多表同源：任一表缺失/漂移都表示数据库 schema 不完整，禁止为任何 taskboard kind 推断删除。
    for (const kind of kinds) {
      const cur = statuses[kind];
      if (cur && cur.status !== COLLECTION_STATUS.ERROR) {
        statuses[kind] = kindStatus(COLLECTION_STATUS.PARTIAL, {
          reasons: [...(cur.reasons || []), 'partial-tables'],
        });
      }
    }
  }
  return buildCollection({ adapter: id, kinds, objects, kindStatus: statuses, errors });
}

export async function toObjects(ctx = {}) {
  return (await collect(ctx)).objects;
}

export default {
  id, kinds, scope, kindScopes, canWriteLocal,
  TASKBOARD_SCHEMA_VERSION, SUPPORTED_SCHEMA_VERSIONS,
  schemaVersion: TASKBOARD_SCHEMA_VERSION,
  supportedSchemaVersions: SUPPORTED_SCHEMA_VERSIONS,
  listLocal, collect, toObjects,
};
