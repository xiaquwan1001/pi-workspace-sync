import fs from 'node:fs';
import path from 'node:path';
import { git, isDir } from './util.mjs';
import { currentBranch, pushRef } from './gitops.mjs';
import { DATA_REPO_WRITE_LOCK, withLock } from './locks.mjs';

export function emptyObjects(root) {
  const objdir = path.join(root, '.git', 'objects');
  const bad = [];
  if (!isDir(objdir)) return bad;
  for (const sub of fs.readdirSync(objdir, { withFileTypes: true })) {
    if (!sub.isDirectory() || sub.name.length !== 2) continue;
    const subPath = path.join(objdir, sub.name);
    for (const f of fs.readdirSync(subPath, { withFileTypes: true })) {
      if (!f.isFile()) continue;
      const fp = path.join(subPath, f.name);
      try {
        if (fs.statSync(fp).size === 0) bad.push(`${sub.name}/${f.name}`);
      } catch { /* ignore */ }
    }
  }
  return bad;
}

function dataRepoRoot(cfgCtx) {
  return cfgCtx.paths.syncDataDir || cfgCtx.paths.dataDir;
}

// 对象同步数据仓只跟踪权威输入 objects/ 与水位 sync/；派生 views 只在本机 stateDir，不进提交/合并面。
export function ownSyncPaths(dataDir) {
  const specs = [];
  for (const d of ['objects', 'sync']) {
    if (isDir(path.join(dataDir, d))) specs.push(d);
  }
  return specs;
}

function rebasePush(root, remote, branch, attempts = 3) {
  let last = '';
  for (let i = 0; i < attempts; i += 1) {
    const pull = git(root, ['pull', '--rebase', '--autostash', '--quiet', remote, branch], { timeout: 180000 });
    if (pull.rc !== 0) {
      const text = `${pull.err || pull.out}`.trim();
      if (!/couldn't find remote ref/i.test(text)) {
        for (const marker of ['rebase-merge', 'rebase-apply']) {
          if (fs.existsSync(path.join(root, '.git', marker))) git(root, ['rebase', '--abort'], { timeout: 60000 });
        }
        return { ok: false, detail: `pull --rebase: ${text.slice(-300)}` };
      }
    }
    const pushed = pushRef(root, remote, `HEAD:refs/heads/${branch}`, { timeout: 180000 });
    if (pushed.ok) return pushed;
    last = pushed.detail;
    if (['[rejected]', 'non-fast-forward', 'fetch first', '[remote rejected]'].some((k) => pushed.detail.includes(k))) continue;
    return { ok: false, detail: pushed.detail };
  }
  return { ok: false, detail: last };
}

function publishLocked(cfgCtx, message, { dry = false } = {}) {
  const root = dataRepoRoot(cfgCtx);
  if (!isDir(path.join(root, '.git'))) return { rc: 0, skipped: `${root} 不是 git 仓库，跳过发布` };
  git(root, ['rev-parse', '--verify', '-q', 'HEAD'], { timeout: 20000 });
  const specs = ownSyncPaths(root);
  if (dry) {
    const stat = git(root, ['status', '--porcelain', '--', ...(specs.length ? specs : ['.'])], { timeout: 30000 });
    return { rc: 0, dry: true, detail: `[dry] 待提交：\n${stat.out.trim() || '（无）'}` };
  }
  if (specs.length) {
    const add = git(root, ['add', '-A', '--', ...specs], { timeout: 60000 });
    if (add.rc !== 0) return { rc: 1, error: `git add 失败：${(add.err || '').trim().slice(0, 200)}` };
  }
  const staged = git(root, ['diff', '--cached', '--name-only'], { timeout: 30000 });
  const hasStaged = Boolean(staged.out.trim());
  if (hasStaged) {
    let commit = git(root, ['commit', '-q', '-m', message], { timeout: 120000 });
    if (commit.rc !== 0) {
      git(root, ['config', 'user.name', 'pi-workspace-sync']);
      git(root, ['config', 'user.email', 'pws@localhost']);
      commit = git(root, ['commit', '-q', '-m', message], { timeout: 120000 });
    }
    if (commit.rc !== 0) return { rc: 1, error: `commit 失败：${(commit.err || '').trim().slice(0, 200)}` };
  }
  const branch = currentBranch(root);
  if (!branch) return { rc: 1, error: '数据仓不在分支上，跳过发布' };
  const remote = cfgCtx.config.data?.remote || 'origin';
  const remotes = git(root, ['remote'], { timeout: 20000 });
  const names = remotes.rc === 0
    ? remotes.out.split(/\r?\n/).map((s) => s.trim()).filter(Boolean)
    : [];
  if (!names.includes(remote)) {
    return { rc: 2, error: `data.remote "${remote}" 在 ${root} 中不存在（现有 remote: ${names.join(', ') || '无'}）` };
  }
  let ok = true;
  let detail = '';
  if (!hasStaged) {
    const ref = `refs/remotes/${remote}/${branch}`;
    const rcv = git(root, ['rev-parse', '--verify', '-q', ref], { timeout: 15000 });
    if (rcv.rc === 0) {
      const ahead = git(root, ['rev-list', '--count', `${ref}..HEAD`], { timeout: 30000 });
      if (ahead.rc === 0 && ahead.out.trim() === '0') return { rc: 0, detail: '', remotes: [remote] };
    }
  }
  const res = rebasePush(root, remote, branch);
  if (!res.ok) { ok = false; detail = `${remote}: ${res.detail}`; }
  return { rc: ok ? 0 : 1, detail, remotes: [remote] };
}

export function publishData(cfgCtx, message, opts = {}) {
  return withLock(cfgCtx.paths.stateDir, DATA_REPO_WRITE_LOCK, 'publish', () => publishLocked(cfgCtx, message, opts));
}

export function pullData(cfgCtx, { timeout = 90000 } = {}) {
  const root = dataRepoRoot(cfgCtx);
  if (!isDir(path.join(root, '.git'))) return { rc: 0, skipped: true };
  return withLock(cfgCtx.paths.stateDir, DATA_REPO_WRITE_LOCK, 'pullself', () => {
    const r = git(root, ['pull', '--ff-only', '--quiet'], { timeout: Number(timeout) * 1000 });
    return { rc: r.rc, detail: `${r.err || r.out}`.trim().slice(0, 300) };
  });
}
