// 本机写者连续性：本机采集的版本和已确认发布的版本可因离线提交而不同。
// 只存摘要，不从 pull、视图、journal 或一次无差分采集学习新的基线。
import fs from 'node:fs';
import path from 'node:path';
import { isTombstoneObject, KINDS, objectHash, validateObject } from '../../protocol/index.mjs';
import { readDeviceObjects } from './store.mjs';
import { assertSafeDeviceId, git, isDir, readJson, writeJsonAtomic } from '../util.mjs';

const EMPTY = objectHash([]);
export const BASELINE_REASON = 'device-baseline';
export const reviewMessage = '本设备输入与本机采集/发布基线不符或缺证，已停写。请人工核对唯一写者、源、逐键版本和删除及待推提交，按 README「同设备恢复」处理；重试不能解除。';

// 只识别只读追赶/人工核对候选，绝不因此更新基线。采集时生成的 rev.at 可能每次不同。
export function compareSource(root, deviceId, collected, requested) {
  if (!collected || collected.errors.length || collected.skipped_big || collected.skipped_type) return null;
  const { objects, skipped } = readDeviceObjects(root, deviceId);
  if (Object.values(collected.kindStatus).some((entry) => ['partial', 'error', 'unsupported'].includes(entry.status))) return null;
  if (skipped.files.length) return null;
  const fingerprint = ({ kind, key, namespace, hash }) => objectHash({ kind, key, namespace, hash });
  const live = new Set();
  const seen = new Set();
  for (const obj of objects) {
    const id = JSON.stringify([obj.kind, obj.key]);
    if (seen.has(id)) return null;
    seen.add(id);
    if (requested.length && !requested.includes(obj.kind)) return null;
    if (!isTombstoneObject(obj)) live.add(fingerprint(obj));
  }
  if (live.size !== collected.objects.length || collected.objects.some((obj) =>
    !validateObject(obj).ok || isTombstoneObject(obj) || !live.delete(fingerprint(obj)))) return null;
  if (collected.completeKinds.size && objects.every((obj) => collected.completeKinds.has(obj.kind))) return 'complete';
  // 旧数组接口没有完整性声明，只允许非空且逐项相同的只读成功，不出具确认候选。
  if (objects.length && objects.length === collected.objects.length
    && Object.values(collected.adapterStatus).every((s) => s.status === 'legacy')) return 'legacy';
  return null;
}

// 匹配提交范围，不含另一个设备、派生视图或无关提交。Git 以路径、模式、完整 blob id 计入版本。
function committed(root, dirs, ref) {
  const tree = git(root, ['ls-tree', '-r', '-z', ref, '--', ...dirs]);
  if (tree.rc !== 0) throw new Error('无法核对设备树');
  return tree.out.split('\0').filter((entry) => entry.endsWith('.json'));
}

function localFiles(root, dirs) {
  const files = [];
  for (const dir of dirs) {
    const full = path.join(root, dir);
    const stat = fs.lstatSync(full, { throwIfNoEntry: false });
    if (!stat) continue;
    const names = stat.isDirectory() ? fs.readdirSync(full).sort().map((name) => path.join(dir, name)) : [dir];
    for (const name of names) {
      if (!name.endsWith('.json')) continue;
      const file = path.join(root, name);
      if (!fs.lstatSync(file).isFile()) throw new Error('无法核对设备文件');
      files.push(`${objectHash(fs.readFileSync(file, 'utf8'))}\t${name}`);
    }
  }
  return files;
}

export function deviceGuard({ root, stateDir, deviceId, remote, branch, hasRemote, cfgCtx }) {
  assertSafeDeviceId(deviceId);
  const file = path.join(stateDir, `device-base-${deviceId}.json`);
  const repo = isDir(path.join(root, '.git'));
  const epoch = `sync/epoch-${deviceId}.json`;
  const dirs = [...Object.keys(KINDS).map((k) => `objects/${k}/${deviceId}`), `sync/manifest-${deviceId}.json`, epoch];
  let saved;
  const { agentDir, autoNextDir, sessionsDir, sessionHistoryDir, handoffStateDir, mailboxDir, taskboardDb, piHubDir } = cfgCtx.paths;
  const sources = { home: cfgCtx.home, pi: cfgCtx.config?.pi, agentDir, autoNextDir, sessionsDir,
    sessionHistoryDir, handoffStateDir, mailboxDir, taskboardDb, piHubDir };
  let base;
  let observed = false;

  function target() {
    let url = '';
    if (hasRemote) {
      const fetch = git(root, ['remote', 'get-url', '--all', remote]);
      const push = git(root, ['remote', 'get-url', '--push', '--all', remote]);
      if (fetch.rc || push.rc || fetch.out !== push.out || !/^[^\n]+\n?$/.test(fetch.out)) {
        throw new Error('需要唯一且一致的拉取和推送目标');
      }
      url = fetch.out;
    }
    return objectHash({ root, repo, remote, branch, url, sources });
  }

  function snapshot() {
    if (!repo) return localFiles(root, dirs);
    const head = git(root, ['rev-parse', '-q', '--verify', 'HEAD']);
    if (head.rc === 1) return [];
    return committed(root, dirs, 'HEAD');
  }

  // 不能把曾有正式输入、当前整棵设备树已删除的旧仓当成新设备。
  function hadInputs() {
    if (!repo || git(root, ['rev-parse', '-q', '--verify', 'HEAD']).rc === 1) return false;
    const log = git(root, ['log', '-1', '--format=%H', '--', ...dirs.filter((dir) => dir !== epoch)]);
    return log.rc !== 0 || Boolean(log.out);
  }

  function atFetchedTip() {
    const tips = git(root, ['rev-parse', 'HEAD', 'FETCH_HEAD']);
    const [head, incoming] = tips.out.trim().split('\n');
    return tips.rc === 0 && Boolean(head) && head === incoming;
  }

  // index/工作树里不应有另一批未确认的设备输入。仅正常采集会清理空残片。
  function dirty(initial, allowPrune) {
    if (!repo) return false;
    const status = git(root, ['--no-optional-locks', 'status', '--porcelain=v1', '-z', '--no-renames', '-uall', '--', ...dirs]);
    if (status.rc !== 0) return true;
    return status.out.split('\0').some((line) => {
      if (!line.endsWith('.json')) return false;
      if (!line.startsWith('?? ')) return true;
      const name = line.slice(3);
      if (initial && name === epoch) return false; // init 先生成 epoch
      const s = fs.lstatSync(path.join(root, name));
      return !allowPrune || !name.startsWith('objects/') || !s.isFile() || s.size !== 0;
    });
  }

  function check(pull, { prepare = false, review = false } = {}) {
    try {
      const scope = target();
      const entries = snapshot();
      const local = objectHash(entries);
      const stat = fs.lstatSync(file, { throwIfNoEntry: false });
      saved = stat?.isFile() ? readJson(file) : null;
      const initial = !stat && !base && entries.every((line) => line.endsWith(`\t${epoch}`)) && !hadInputs();
      const expected = base || saved;
      if (base && observed && objectHash(saved) !== objectHash(base)) return { reason: 'checkpoint-changed' };
      let reason;
      if (!initial && (!expected || expected.version !== 1 || expected.deviceId !== deviceId
        || ![expected.local, expected.remote, expected.target].every((s) => /^sha256:[0-9a-f]{64}$/.test(s)))) {
        reason = 'missing-or-invalid';
      } else if (!initial && expected.target !== scope) reason = 'target-changed';
      else if (!initial && expected.local !== local) reason = 'local-changed';
      const fetched = hasRemote && pull && (!pull.skipped || pull.reason === 'up-to-date');
      const upstream = initial ? EMPTY : expected?.remote;
      if (hasRemote) {
        // rebase 后的 HEAD 可能仍是本地版本；必须单独检查实际取回的树。
        const tracking = `refs/remotes/${remote}/${branch}`;
        const missing = pull?.reason === 'remote-ref-missing';
        const known = !missing && (fetched || git(root, ['rev-parse', '-q', '--verify', tracking]).rc === 0);
        const incoming = known ? objectHash(committed(root, dirs, fetched ? 'FETCH_HEAD' : tracking)) : EMPTY;
        if (upstream !== incoming) reason ||= 'remote-changed';
      }
      // publishData 的首次调用可提交调用方已备好的新设备文件，但不据此建立采集基线。
      const modified = dirty(initial, review && !reason);
      if (modified && !(initial && prepare)) reason = 'dirty-inputs';
      if (repo && git(root, ['symbolic-ref', '-q', 'HEAD']).out.trim() !== `refs/heads/${branch}`) {
        return { reason: 'wrong-branch' };
      }
      if (reason) {
        const blocked = { reason };
        // 只给人工复核用；程序不自动采用。在线时不为本地领先或分叉的 HEAD 出具候选。
        if (review && !modified && (!hasRemote || (fetched && atFetchedTip()))) {
          blocked.review = { version: 1, deviceId, target: scope, local, remote: hasRemote ? local : EMPTY };
        }
        return blocked;
      }
      base = { version: 1, deviceId, target: scope, local, remote: upstream };
      return null;
    } catch {
      return { reason: 'unverifiable' };
    }
  }

  // 先保留本机提交；推送失败或进程中断时绝不把它当作远端已经接收的版本。
  function checkpoint(collected) {
    base.local = objectHash(snapshot());
    observed = collected;
    if (observed && (saved?.local !== base.local || saved?.target !== base.target)) writeJsonAtomic(file, base);
  }

  function published() {
    if ((observed || saved) && base.remote !== base.local) {
      base.remote = base.local;
      writeJsonAtomic(file, base);
    }
  }
  return { check, checkpoint, published };
}
