// 数据仓内部远端操作：调用方已持有写锁。每轮只执行一次 push，不叠加 gitops.pushRef 的内部重试。
import fs from 'node:fs';
import path from 'node:path';
import { git } from './util.mjs';
import { BASELINE_REASON, reviewMessage } from './sync/device-base.mjs';

// 重放沿用原作者。只查配置键名，按字段补齐本次 pull 缺失的提交者身份。
function rebaseEnv(root) {
  const keys = git(root, ['config', '--name-only', '--get-regexp', '^(user|committer)\\.(name|email)$']);
  if (keys.rc !== 0 && keys.rc !== 1) return {}; // 1 表示无匹配；查询异常时交回 Git 处理。
  const env = {};
  if (process.env.GIT_COMMITTER_NAME === undefined && !/\.name$/m.test(keys.out)) {
    env.GIT_COMMITTER_NAME = 'pi-workspace-sync';
  }
  if (process.env.GIT_COMMITTER_EMAIL === undefined && !/\.email$/m.test(keys.out)) {
    env.GIT_COMMITTER_EMAIL = process.env.EMAIL || 'pws@localhost';
  }
  return env;
}

// 暂存区非空时，rebase --autostash 会混合暂存/未暂存版本。只验证无需整合远端的情形。
export function pullForSync(root, remote, branch, guard) {
  const staged = git(root, ['diff', '--cached', '--quiet', '--ita-visible-in-index']);
  if (staged.rc > 1) return { rc: staged.rc, detail: '无法检查暂存区' };
  const args = staged.rc === 1 ? ['fetch'] : ['pull', '--no-rebase', '--ff-only', '--no-autostash'];
  // 仅对要解析缺失引用诊断的 pull/fetch 固定语言。
  const ff = git(root, [...args, '--quiet', remote, branch], { timeout: 120000, env: { LC_ALL: 'C' } });
  if (/couldn't find remote ref/i.test(ff.err)) return { rc: 0, skipped: true, reason: 'remote-ref-missing' };
  if (staged.rc === 1) {
    if (ff.rc !== 0) return { rc: ff.rc, detail: ff.err.trim().slice(-400) };
    if (git(root, ['merge-base', '--is-ancestor', 'FETCH_HEAD', 'HEAD']).rc !== 0) {
      return { rc: 1, detail: '远端需要整合，请先处理暂存变更后重试' };
    }
    return { rc: 0, skipped: true, reason: 'up-to-date' };
  }
  if (ff.rc === 0) return { rc: 0, strategy: 'ff-only' };
  // ff-only 失败时 FETCH_HEAD 可能陈旧；重新取一次，核对后只重放到刚检查的版本。
  const fetched = git(root, ['fetch', '--quiet', remote, branch], { timeout: 120000 });
  if (fetched.rc !== 0) return { rc: fetched.rc, strategy: 'failed', detail: fetched.err.trim().slice(-400) };
  if (git(root, ['merge-base', 'HEAD', 'FETCH_HEAD']).rc !== 0) {
    return { rc: ff.rc, strategy: 'failed', detail: '无法确认公共历史，拒绝重放' };
  }
  const baseline = guard?.check({ rc: 0 });
  if (baseline) return { rc: ff.rc, strategy: 'failed', detail: reviewMessage, baseline };
  const rb = git(root, ['rebase', '--no-autostash', '--quiet', 'FETCH_HEAD'], {
    timeout: 180000, env: rebaseEnv(root),
  });
  if (rb.rc === 0) return { rc: 0, strategy: 'rebase' };
  for (const marker of ['rebase-merge', 'rebase-apply']) {
    if (fs.existsSync(path.join(root, '.git', marker))) git(root, ['rebase', '--abort'], { timeout: 60000 });
  }
  return { rc: rb.rc, strategy: 'failed', detail: (rb.err || ff.err).trim().slice(-400) };
}

function retryablePush({ rc, out, err }) {
  // 先看未裁剪的 porcelain 状态，不把 hook 拒绝、保护分支或提示文本当成对端抢先更新。
  const rejection = out.match(/^!\t[^\t\n]+\t(.+)$/m)?.[1];
  if (rejection) {
    return /^\[(?:remote )?rejected\] \((?:fetch first|non-fast-forward|incorrect old value provided|failed to update ref|reference already exists)\)$/i.test(rejection);
  }
  return rc === 124 || /ETIMEDOUT|timed out|connection reset|temporary failure in name resolution|could not resolve host|network is unreachable/i.test(err);
}

// attempts 统计拉取开始的轮次（包括拉取失败的那轮）。只有异步 sync 传入 pause，publish 须同步返回。
export function pushWithRetries(root, remote, branch, { retries = 3, pause, detailLimit = 400, guard } = {}) {
  const limit = Number.isFinite(retries) ? Math.max(1, Math.floor(retries)) : 3;
  function attempt(attempts) {
    const meta = { attempts, remote, remotes: [remote] };
    const pull = pullForSync(root, remote, branch, guard);
    const baseline = pull.baseline || (pull.rc === 0 && guard.check(pull));
    if (baseline) return { ...meta, rc: 1, skipped: true, stage: 'pull', reason: BASELINE_REASON, detail: reviewMessage, baseline };
    if (pull.rc !== 0) return { ...meta, rc: pull.rc, detail: pull.detail, stage: 'pull' };
    const push = git(root, ['push', '--porcelain', remote, `HEAD:refs/heads/${branch}`], {
      timeout: 180000, env: { LC_ALL: 'C' },
    });
    if (push.rc === 0) {
      guard.published();
      return { ...meta, rc: 0, detail: '' };
    }
    if (attempts < limit && retryablePush(push)) {
      const next = () => attempt(attempts + 1);
      return pause ? pause().then(next) : next();
    }
    const detail = (push.out + push.err).trim().slice(-detailLimit);
    return { ...meta, rc: push.rc, detail };
  }
  return attempt(1);
}
