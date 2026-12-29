import fs from 'node:fs';
import path from 'node:path';
import { isoNow, isSafeId, pidAlive } from './util.mjs';

// 同一数据仓的所有写者（sync/rebuild/resolve/publish/pullself）共用这一把锁，
// 避免不同名字的锁互相穿透。状态目录按设备/用户隔离，锁文件不进数据仓。
export const DATA_REPO_WRITE_LOCK = 'sync';

export class LockBusyError extends Error {
  constructor(name, lockPath, holder) {
    const who = holder && holder.pid ? `pid=${holder.pid}` : '未知进程';
    super(`另一个 pws ${name} 正在跑（${lockPath}，${who}），本次跳过`);
    this.name = 'LockBusyError';
    this.exitCode = 0;
    this.skip = true;
    this.lockName = name;
    this.lockPath = lockPath;
  }
}

// 基于 state 目录的独占锁文件（O_EXCL 原子创建），不依赖外部 flock。
// 锁文件只落在 state 目录，绝不进入数据仓。
export function acquireLock(stateDir, name, command = '') {
  fs.mkdirSync(stateDir, { recursive: true });
  const lockPath = path.join(stateDir, `${name}.lock`);
  const payload = JSON.stringify({ pid: process.pid, at: isoNow(), command });
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const fd = fs.openSync(lockPath, 'wx');
      fs.writeSync(fd, payload + '\n');
      fs.closeSync(fd);
      return function release() {
        try { fs.unlinkSync(lockPath); } catch { /* already gone */ }
      };
    } catch (err) {
      if (!err || err.code !== 'EEXIST') throw err;
      let holder = null;
      try { holder = JSON.parse(fs.readFileSync(lockPath, 'utf8')); } catch { holder = null; }
      if (holder && holder.pid && !pidAlive(holder.pid)) {
        try { fs.unlinkSync(lockPath); } catch { /* raced */ }
        continue;
      }
      throw new LockBusyError(name, lockPath, holder);
    }
  }
  throw new LockBusyError(name, lockPath, null);
}

export function withLock(stateDir, name, command, fn) {
  const release = acquireLock(stateDir, name, command);
  let result;
  try {
    result = fn();
  } catch (err) {
    release();
    throw err;
  }
  if (result && typeof result.then === 'function') return result.finally(release);
  release();
  return result;
}

export function journal(stateDir, host, event, fields = {}) {
  try {
    if (!isSafeId(host)) throw new Error(`journal host 非法：${JSON.stringify(host)}`);
    fs.mkdirSync(stateDir, { recursive: true });
    const line = JSON.stringify({ at: isoNow(), host, event, ...fields });
    fs.appendFileSync(path.join(stateDir, `journal-${host}.jsonl`), line + '\n', 'utf8');
  } catch {
    // journal 失败不阻塞主流程
  }
}
