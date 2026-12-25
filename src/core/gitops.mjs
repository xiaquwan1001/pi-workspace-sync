// 对象同步数据仓的最小 git 操作（发布/拉取所需）；旧 relay 快照/登记表逻辑已移除。
import { git } from './util.mjs';

const TRANSIENT_MARKERS = [
  'Temporary failure in name resolution', 'Could not resolve host', 'Connection timed out',
  'Connection reset', 'timeout', 'Network is unreachable', 'ssl', 'SSL',
];

function sleepMs(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

export function currentBranch(root) {
  const r = git(root, ['rev-parse', '--abbrev-ref', 'HEAD'], { timeout: 20000 });
  const br = (r.out || '').trim();
  if (r.rc !== 0 || !br || br === 'HEAD') return null;
  return br;
}

export function remoteNames(root) {
  const r = git(root, ['remote'], { timeout: 20000 });
  if (r.rc !== 0) return [];
  return r.out.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
}

export function pushRef(root, remote, refspec, { forceLease = false, timeout = 180000 } = {}) {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const args = ['push', '--porcelain'];
    if (forceLease) args.push('--force-with-lease');
    args.push(remote, refspec);
    const r = git(root, args, { timeout });
    const text = `${r.out}${r.err}`.trim();
    if (r.rc === 0) return { ok: true, detail: text.slice(-300) };
    if (attempt === 0 && TRANSIENT_MARKERS.some((k) => text.includes(k))) {
      sleepMs(3000);
      continue;
    }
    return { ok: false, detail: text.slice(-600) };
  }
  return { ok: false, detail: 'unreachable' };
}
