// 只读 SQLite 访问：优先 node:sqlite DatabaseSync(readOnly)，失败回退 sqlite3 -readonly。
// 不复制、不改写 .db/.db-wal/.db-shm。
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';

const READ_ONLY_SQL = /^\s*(?:SELECT|PRAGMA|WITH)\b/i;

function sqlite3CliReadOnly(dbPath, sql, timeout) {
  const res = spawnSync('sqlite3', ['-readonly', '-json', dbPath, sql], {
    encoding: 'utf8',
    timeout,
    maxBuffer: 32 * 1024 * 1024,
  });
  if (res.error) return { ok: false, rows: [], error: String(res.error.message || res.error) };
  if (res.status !== 0) return { ok: false, rows: [], error: String(res.stderr || `sqlite3 exit ${res.status}`).trim() };
  const out = String(res.stdout || '').trim();
  if (!out) return { ok: true, rows: [], error: null };
  try {
    const parsed = JSON.parse(out);
    return { ok: true, rows: Array.isArray(parsed) ? parsed : [], error: null };
  } catch (err) {
    return { ok: false, rows: [], error: `sqlite3 invalid json: ${err.message}` };
  }
}

export async function querySqliteReadOnly(dbPath, sql, { timeout = 10000 } = {}) {
  if (!READ_ONLY_SQL.test(String(sql || ''))) {
    return { ok: false, source: 'none', rows: [], error: 'refused: read-only SELECT required' };
  }
  let st;
  try {
    st = fs.lstatSync(dbPath);
  } catch {
    return { ok: false, source: 'none', rows: [], error: 'missing' };
  }
  if (st.isSymbolicLink() || !st.isFile()) {
    return { ok: false, source: 'none', rows: [], error: 'not-regular-file' };
  }

  try {
    const { DatabaseSync } = await import('node:sqlite');
    const db = new DatabaseSync(dbPath, { readOnly: true });
    try {
      const rows = db.prepare(sql).all();
      return {
        ok: true,
        source: 'node:sqlite',
        rows: rows.map((row) => ({ ...row })),
        error: null,
      };
    } finally {
      try { db.close(); } catch { /* ignore */ }
    }
  } catch (nodeErr) {
    const cli = sqlite3CliReadOnly(dbPath, sql, timeout);
    if (cli.ok) return { ok: true, source: 'sqlite3', rows: cli.rows, error: null };
    return {
      ok: false,
      source: 'none',
      rows: [],
      error: `node:sqlite: ${nodeErr.message}; sqlite3: ${cli.error}`,
    };
  }
}
