import fs from 'node:fs';
import path from 'node:path';
import { KINDS } from '../protocol/index.mjs';
import { assertSafeDeviceId, git, isDir } from './util.mjs';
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

// 用固定 kind 和校验后的 deviceId 构造 Git 范围；glob 的 * 不跨目录，也能找到已删除的文件。
export function ownSyncPaths(root, deviceId) {
  assertSafeDeviceId(deviceId);
  return [
    ...Object.keys(KINDS).map((kind) => `:(glob)objects/${kind}/${deviceId}/*.json`),
    `sync/manifest-${deviceId}.json`,
    `sync/epoch-${deviceId}.json`,
  ];
}

// 先于采集和清理检查，不能让写对象覆盖用户正在暂存的版本。
export function deviceWriteError(root, deviceId) {
  const specs = ownSyncPaths(root, deviceId);
  for (const dir of ['objects', 'sync', ...Object.keys(KINDS).flatMap((kind) => [
    `objects/${kind}`, `objects/${kind}/${deviceId}`,
  ])]) {
    if (fs.lstatSync(path.join(root, dir), { throwIfNoEntry: false })?.isSymbolicLink()) {
      return '设备目录含符号链接，拒绝写入';
    }
  }
  for (const file of [`sync/manifest-${deviceId}.json`, `sync/epoch-${deviceId}.json`]) {
    const stat = fs.lstatSync(path.join(root, file), { throwIfNoEntry: false });
    if (stat && !stat.isFile()) return '本设备水位路径不是普通文件，拒绝写入';
  }
  if (!isDir(path.join(root, '.git'))) return null;
  for (const marker of ['index.lock', 'MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'rebase-merge', 'rebase-apply']) {
    if (fs.existsSync(path.join(root, '.git', marker))) return `Git 操作未结束（${marker}），拒绝写入`;
  }
  const unmerged = git(root, ['ls-files', '--unmerged', '-z']);
  if (unmerged.rc !== 0 || unmerged.out) return '无法确认暂存区无合并冲突，拒绝写入';
  const staged = git(root, ['diff', '--cached', '--quiet', '--ita-visible-in-index', '--', ...specs]);
  if (staged.rc === 1) return '本设备路径已有暂存变更，请先处理后重试';
  if (staged.rc !== 0) return '无法检查本设备暂存区，拒绝写入';
  return null;
}

export function commitOwn(root, deviceId, message, { dry = false } = {}) {
  const error = deviceWriteError(root, deviceId);
  if (error) return { committed: false, error };
  const stat = git(root, ['--no-optional-locks', 'status', '--porcelain=v1', '-z', '--no-renames', '-uall',
    '--', ...ownSyncPaths(root, deviceId)], { timeout: 30000 });
  if (stat.rc !== 0) return { committed: false, error: '无法读取本设备路径状态' };
  const changes = stat.out.split('\0').filter(Boolean);
  if (dry) return { committed: false, detail: `[dry] 待提交：\n${changes.join('\n') || '（无）'}` };
  if (!changes.length) return { committed: false, reason: 'clean' };
  // 首次提交也必须显式 --only。逐文件传递 NUL 分隔的字面路径，避免键名中的 * 扩大范围。
  const pathInput = (lines) => lines.map((line) => line.slice(3)).join('\0') + '\0';
  const paths = ['--pathspec-from-file=-', '--pathspec-file-nul'];
  // --only 直接读取工作树。仅为未跟踪文件登记 intent-to-add，失败时只撤销本次登记。
  const fresh = changes.filter((line) => line.startsWith('?? '));
  if (fresh.length) {
    const add = git(root, ['--literal-pathspecs', 'add', '-N', ...paths], { input: pathInput(fresh), timeout: 60000 });
    if (add.rc !== 0) return { committed: false, error: `git add 失败：${add.err.trim().slice(0, 200)}` };
  }
  const commit = git(root, ['--literal-pathspecs', '-c', 'user.name=pi-workspace-sync', '-c', 'user.email=pws@localhost',
    'commit', '--only', '-q', '-m', message, ...paths], { input: pathInput(changes), timeout: 120000 });
  if (commit.rc !== 0) {
    let detail = commit.err.trim().slice(0, 200);
    if (fresh.length) {
      const undo = git(root, ['--literal-pathspecs', 'rm', '--cached', '--quiet', ...paths], { input: pathInput(fresh) });
      if (undo.rc !== 0) detail += '；无法撤销本次 intent-to-add，请检查暂存区';
    }
    return { committed: false, error: `commit 失败：${detail}` };
  }
  return { committed: true };
}

// 暂存区非空时，rebase --autostash 会混合暂存/未暂存版本。只验证无需整合远端的情形。
export function pullForSync(root, remote, branch) {
  const staged = git(root, ['diff', '--cached', '--quiet', '--ita-visible-in-index']);
  if (staged.rc > 1) return { rc: staged.rc, detail: '无法检查暂存区' };
  const args = staged.rc === 1 ? ['fetch'] : ['pull', '--no-rebase', '--ff-only', '--no-autostash'];
  const ff = git(root, [...args, '--quiet', remote, branch], { timeout: 120000 });
  if (/couldn't find remote ref/i.test(ff.err)) return { rc: 0, skipped: true, reason: 'remote-ref-missing' };
  if (staged.rc === 1) {
    if (ff.rc !== 0) return { rc: ff.rc, detail: ff.err.trim().slice(-400) };
    if (git(root, ['merge-base', '--is-ancestor', 'FETCH_HEAD', 'HEAD']).rc !== 0) {
      return { rc: 1, detail: '远端需要整合，请先处理暂存变更后重试' };
    }
    return { rc: 0, skipped: true, reason: 'up-to-date' };
  }
  if (ff.rc === 0) return { rc: 0, strategy: 'ff-only' };
  const rb = git(root, ['pull', '--rebase', '--no-autostash', '--quiet', remote, branch], { timeout: 180000 });
  if (rb.rc === 0) return { rc: 0, strategy: 'rebase' };
  for (const marker of ['rebase-merge', 'rebase-apply']) {
    if (fs.existsSync(path.join(root, '.git', marker))) git(root, ['rebase', '--abort'], { timeout: 60000 });
  }
  return { rc: rb.rc, strategy: 'failed', detail: (rb.err || ff.err).trim().slice(-400) };
}

function rebasePush(root, remote, branch, attempts = 3) {
  let last = '';
  for (let i = 0; i < attempts; i += 1) {
    const pull = pullForSync(root, remote, branch);
    if (pull.rc !== 0) return { ok: false, detail: pull.detail };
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
  const deviceId = String(cfgCtx.deviceId ?? cfgCtx.config?.device?.id ?? '').trim();
  try { assertSafeDeviceId(deviceId); } catch (err) { return { rc: 1, error: err.message }; }
  const commit = commitOwn(root, deviceId, message, { dry });
  if (commit.error) return { rc: 1, error: commit.error };
  if (dry) return { rc: 0, dry, detail: commit.detail };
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
  if (!commit.committed) {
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
