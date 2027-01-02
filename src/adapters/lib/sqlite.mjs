import fs from 'node:fs';

// read 同步读取同一份 SQLite 快照，不在表之间重开连接或另起 sqlite3 进程。
export async function withReadOnlySnapshot(dbPath, read) {
  const { DatabaseSync } = await import('node:sqlite');
  const st = fs.lstatSync(dbPath, { throwIfNoEntry: false });
  if (!st) throw new Error('missing');
  if (!st.isFile()) throw new Error('not-regular-file');
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    db.exec('BEGIN');
    return read(db);
  } finally {
    db.close(); // 关闭只读事务，释放快照。
  }
}

// 保留旧的单查询导出和结果格式。
export async function querySqliteReadOnly(dbPath, sql) {
  if (!/^\s*(?:SELECT|PRAGMA|WITH)\b/i.test(String(sql || ''))) {
    return { ok: false, source: 'none', rows: [], error: 'refused: read-only SELECT required' };
  }
  try {
    const rows = await withReadOnlySnapshot(dbPath, (db) => db.prepare(sql).all());
    return { ok: true, source: 'node:sqlite', rows: rows.map((row) => ({ ...row })), error: null };
  } catch (err) {
    return { ok: false, source: 'none', rows: [], error: err.message };
  }
}
