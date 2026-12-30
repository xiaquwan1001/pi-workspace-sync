// sync 引擎：lock → pull → adapters → objects → views → manifest → git add（仅自身路径）→ push（重试/降级）。
import fs from 'node:fs';
import path from 'node:path';
import { EXIT, KINDS, validateObject } from '../../protocol/index.mjs';
import { assertSafeDeviceId, git, isDir, readJson } from '../util.mjs';
import { DATA_REPO_WRITE_LOCK, journal, withLock } from '../locks.mjs';
import { emptyObjects } from '../publish.mjs';
import {
  buildTombstone,
  objectPath,
  pruneEmptyObjects,
  readDeviceObjects,
  readEpoch,
  viewsDirFor,
  writeEpoch,
  writeObjects,
} from './store.mjs';
import { readManifest, updateManifest, writeManifest } from './manifest.mjs';
import { buildViews } from './views.mjs';

function listOf(value) {
  if (value === undefined || value === null || value === '') return [];
  if (Array.isArray(value)) return value.flatMap(listOf);
  return String(value).split(',').map((s) => s.trim()).filter(Boolean);
}

function sleep(ms) {
  return new Promise((resolve) => { setTimeout(resolve, ms); });
}

function adapterCtx(cfgCtx, deviceId, now) {
  const cfg = cfgCtx.config;
  const pi = cfg.pi || {};
  const paths = cfgCtx.paths || {};
  const agentDir = pi.agent_dir || paths.agentDir || path.join(cfgCtx.home, '.pi', 'agent');
  const autoNextDir = pi.auto_next_dir || paths.autoNextDir || path.join(agentDir, 'state', 'auto', 'next');
  const roots = {
    home: cfgCtx.home,
    agentDir,
    piConfigDir: path.dirname(agentDir),
    wechatDir: path.join(path.dirname(agentDir), 'wechat'),
    piHubDir: pi.pi_hub_dir || paths.piHubDir || path.join(cfgCtx.home, '.config', 'pi-hub'),
    autoNextDir,
    autoSessionDir: path.dirname(autoNextDir),
    sessionsDir: pi.sessions_dir || paths.sessionsDir || path.join(agentDir, 'sessions'),
    sessionHistoryDir: pi.session_history_dir || paths.sessionHistoryDir || path.join(agentDir, 'session-history'),
    handoffStateDir: pi.handoff_state_dir || paths.handoffStateDir || path.join(agentDir, 'state', 'agent-handoff'),
    agentHandoffFile: path.join(agentDir, 'agent-handoff.json'),
    mailboxDir: pi.mailbox_dir || paths.mailboxDir || path.join(agentDir, 'mailbox'),
    taskboardDb: pi.taskboard_db || paths.taskboardDb || path.join(agentDir, 'state', 'taskboard', 'board.db'),
  };
  const objectMaxBytes = Math.max(1, Number(cfg.sync?.objects_max_kb) || 256) * 1024;
  return {
    deviceId,
    home: cfgCtx.home,
    roots,
    limits: {
      objectMaxBytes,
      textClip: Number(cfg.sync?.text_clip ?? 4000) || 4000,
    },
    now,
    stats: { skipped_big: 0, skipped_type: 0, redacted_fields: [] },
  };
}

function filterObjectsByKind(objects, kindFilter) {
  if (!kindFilter.length) return objects;
  const set = new Set(kindFilter);
  return objects.filter((o) => set.has(o.kind));
}

async function collectObjectsWith({ adapters, sctx, args, cfgCtx, deviceId }) {
  const adapterFilter = listOf(args.adapter ?? args.adapters);
  const kindFilter = listOf(args.kind ?? args.kinds);
  const result = {
    objects: [],
    ran: [],
    adapterStats: {},
    adapterStatus: {},
    skipped_big: 0,
    skipped_type: 0,
    redacted_fields: [],
    errors: [],
    kindStatus: {},
    completeKinds: new Set(),
  };

  const recordLegacy = (res, ranIds, list) => {
    result.objects.push(...list);
    const ids = ranIds.length ? ranIds : ['fake'];
    for (const id of ids) {
      if (!result.ran.includes(id)) result.ran.push(id);
      result.adapterStats[id] = { produced: list.length };
      result.adapterStatus[id] = { status: 'legacy' };
    }
    result.skipped_big += Number(res?.skipped_big) || 0;
    result.skipped_type += Number(res?.skipped_type) || 0;
    result.redacted_fields.push(...(res?.redacted_fields || []));
  };

  const consume = (produced, ranId) => {
    if (Array.isArray(produced)) {
      result.objects.push(...produced);
      if (!result.ran.includes(ranId)) result.ran.push(ranId);
      result.adapterStats[ranId] = { produced: produced.length };
      result.adapterStatus[ranId] = { status: 'legacy' };
      return;
    }
    const payload = produced && typeof produced === 'object' ? produced : {};
    const list = Array.isArray(payload.objects) ? payload.objects : [];
    result.objects.push(...list);
    if (!result.ran.includes(ranId)) result.ran.push(ranId);
    const stats = { produced: list.length };
    if (payload.status) stats.status = payload.status;
    result.adapterStats[ranId] = stats;
    if (payload.kindStatus && typeof payload.kindStatus === 'object') {
      for (const [kind, st] of Object.entries(payload.kindStatus)) {
        const entry = (st && typeof st === 'object') ? st : { status: String(st) };
        result.kindStatus[kind] = entry;
        if (entry.complete === true || entry.status === 'complete') result.completeKinds.add(kind);
        else result.completeKinds.delete(kind);
      }
    } else if (Array.isArray(payload.completeKinds)) {
      for (const kind of payload.completeKinds) result.completeKinds.add(kind);
    }
    if (Array.isArray(payload.errors)) result.errors.push(...payload.errors);
    if (payload.adapterStatus && typeof payload.adapterStatus === 'object') {
      result.adapterStatus[ranId] = payload.adapterStatus;
    } else {
      result.adapterStatus[ranId] = {
        status: payload.status || (Array.isArray(payload.completeKinds) ? null : 'legacy'),
      };
    }
    result.skipped_big += Number(payload.skipped_big) || 0;
    result.skipped_type += Number(payload.skipped_type) || 0;
    if (Array.isArray(payload.redacted_fields)) result.redacted_fields.push(...payload.redacted_fields);
  };

  if (adapters) {
    if (typeof adapters === 'function') {
      const res = await adapters({ ...sctx, cfgCtx, args });
      if (Array.isArray(res)) {
        consume(res, 'fake');
      } else if (res && typeof res === 'object' && Array.isArray(res.ran)
        && !res.kindStatus && !Array.isArray(res.completeKinds)) {
        recordLegacy(res, listOf(res.ran), Array.isArray(res.objects) ? res.objects : []);
      } else {
        consume(res, 'fake');
      }
    } else if (Array.isArray(adapters)) {
      for (const adapter of adapters) {
        const id = adapter?.id || (typeof adapter === 'function' ? adapter.name || 'fake' : 'fake');
        if (typeof adapter === 'function') {
          consume(await adapter(sctx), id);
        } else if (typeof adapter?.collect === 'function') {
          consume(await adapter.collect(sctx), id);
        } else if (typeof adapter?.toObjects === 'function') {
          consume(await adapter.toObjects(sctx), id);
        }
      }
    } else if (typeof adapters.collectObjects === 'function') {
      const res = await adapters.collectObjects(sctx);
      recordLegacy(res, listOf(res?.ran), Array.isArray(res?.objects) ? res.objects : []);
    }
    result.objects = filterObjectsByKind(result.objects, kindFilter);
    return result;
  }

  const mod = await import('../../adapters/index.mjs');
  const configured = listOf(cfgCtx.config.sync?.adapters_enabled);
  const ids = adapterFilter.length
    ? adapterFilter
    : (configured.length ? configured : mod.listAdapterIds());
  for (const id of ids) {
    const adapter = mod.getAdapter(id);
    if (!adapter) {
      const err = new Error(`未知 adapter：${id}`);
      err.exitCode = EXIT.USAGE;
      throw err;
    }
    const produced = typeof adapter.collect === 'function'
      ? await adapter.collect(sctx)
      : await adapter.toObjects(sctx);
    consume(produced, id);
  }
  result.skipped_big = Number(sctx.stats.skipped_big) || 0;
  result.skipped_type = Number(sctx.stats.skipped_type) || 0;
  result.redacted_fields = [...new Set(sctx.stats.redacted_fields || [])];
  result.objects = filterObjectsByKind(result.objects, kindFilter);
  return result;
}

function isGitRepo(repoRoot) {
  return isDir(path.join(repoRoot, '.git'));
}

function remoteNameList(repoRoot) {
  const r = git(repoRoot, ['remote'], { timeout: 20000 });
  if (r.rc !== 0) return [];
  return r.out.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
}

function abortRebase(repoRoot) {
  for (const marker of ['rebase-merge', 'rebase-apply']) {
    if (fs.existsSync(path.join(repoRoot, '.git', marker))) {
      git(repoRoot, ['rebase', '--abort'], { timeout: 60000 });
    }
  }
}

function pullFromRemote(repoRoot, remote, branch) {
  const ff = git(repoRoot, ['pull', '--ff-only', '--quiet', remote, branch], { timeout: 120000 });
  if (ff.rc === 0) return { rc: 0, strategy: 'ff-only' };
  const ffText = `${ff.err || ''}${ff.out || ''}`;
  // 远端尚无该分支（首次发布）不算失败：后续 push 会创建分支。
  if (/couldn't find remote ref/i.test(ffText)) return { rc: 0, skipped: true, reason: 'remote-ref-missing' };
  const rb = git(repoRoot, ['pull', '--rebase', '--autostash', '--quiet', remote, branch], { timeout: 180000 });
  if (rb.rc === 0) return { rc: 0, strategy: 'rebase' };
  const rbText = `${rb.err || ''}${rb.out || ''}`;
  abortRebase(repoRoot);
  if (/couldn't find remote ref/i.test(rbText)) return { rc: 0, skipped: true, reason: 'remote-ref-missing' };
  return { rc: rb.rc || ff.rc || 1, strategy: 'failed', detail: `${rbText || ffText}`.trim().slice(-400) };
}

function planObjectWrites(repoRoot, deviceId, objects, maxBytes) {
  let wouldWrite = 0;
  let unchanged = 0;
  let invalid = 0;
  const errors = [];
  for (const obj of objects) {
    if (!obj || typeof obj !== 'object' || !obj.namespace || obj.namespace.deviceId !== deviceId) {
      invalid += 1;
      errors.push('invalid namespace/deviceId');
      continue;
    }
    const check = validateObject(obj, maxBytes ? { maxBytes } : {});
    if (!check.ok) {
      invalid += 1;
      errors.push(...check.errors);
      continue;
    }
    let target;
    try { target = objectPath(repoRoot, obj.kind, deviceId, obj.key); } catch (err) {
      invalid += 1;
      errors.push(String(err.message || err));
      continue;
    }
    const existing = readJson(target, null);
    if (existing && existing.hash === obj.hash && existing.namespace?.deviceId === deviceId) {
      unchanged += 1;
    } else {
      wouldWrite += 1;
    }
  }
  return { wouldWrite, unchanged, invalid, errors };
}

function ownPathspecs(repoRoot, deviceId) {
  const specs = [];
  const base = path.join(repoRoot, 'objects');
  if (isDir(base)) {
    for (const kind of fs.readdirSync(base).sort()) {
      if (isDir(path.join(base, kind, deviceId))) specs.push(`objects/${kind}/${deviceId}`);
    }
  }
  // 派生 views 只写本机 stateDir，不纳入提交；旧仓已有 views/ 兼容忽略（不 add、不删）。
  if (isDir(path.join(repoRoot, 'sync'))) specs.push('sync');
  return specs;
}

function commitOwn(cfgCtx, repoRoot, deviceId, specs, message) {
  if (!specs.length) return { committed: false, reason: 'no-paths' };
  const add = git(repoRoot, ['add', '--', ...specs], { timeout: 60000 });
  if (add.rc !== 0) {
    return { committed: false, error: `git add 失败：${(add.err || '').trim().slice(0, 200)}` };
  }
  const staged = git(repoRoot, ['diff', '--cached', '--name-only', '--', ...specs], { timeout: 30000 });
  if (staged.rc !== 0) return { committed: false, error: (staged.err || '').trim().slice(0, 200) };
  if (!staged.out.trim()) return { committed: false, reason: 'clean' };
  let commit = git(repoRoot, ['commit', '-q', '-m', message, '--', ...specs], { timeout: 120000 });
  if (commit.rc !== 0) {
    git(repoRoot, ['config', 'user.name', 'pi-workspace-sync']);
    git(repoRoot, ['config', 'user.email', 'pws@localhost']);
    commit = git(repoRoot, ['commit', '-q', '-m', message, '--', ...specs], { timeout: 120000 });
  }
  if (commit.rc !== 0) return { committed: false, error: `commit 失败：${(commit.err || '').trim().slice(0, 200)}` };
  return { committed: true };
}

async function pushWithRetries(repoRoot, remote, branch, retries) {
  const attempts = Math.max(1, Math.floor(Number(retries) || 1));
  let last = { rc: 1, detail: '' };
  for (let i = 1; i <= attempts; i += 1) {
    const pull = git(repoRoot, ['pull', '--rebase', '--autostash', '--quiet', remote, branch], { timeout: 180000 });
    if (pull.rc !== 0) {
      const txt = `${pull.err || pull.out}`.trim();
      if (!/couldn't find remote ref/i.test(txt)) {
        abortRebase(repoRoot);
        // 拉取失败后不得继续推送：返回失败由调用方降级并保留本地提交。
        return {
          rc: pull.rc || 1,
          attempts: i,
          remote,
          remotes: [remote],
          detail: `pull --rebase: ${txt.slice(-300)}`,
          stage: 'pull',
        };
      }
    }
    const push = git(repoRoot, ['push', '--porcelain', remote, `HEAD:refs/heads/${branch}`], { timeout: 180000 });
    if (push.rc === 0) return { rc: 0, attempts: i, remote, remotes: [remote], detail: '' };
    const detail = `${push.out || ''}${push.err || ''}`.trim().slice(-400);
    last = { rc: push.rc, detail };
    const retryable = ['[rejected]', 'non-fast-forward', 'fetch first', '[remote rejected]', 'already non-fast-forward']
      .some((k) => detail.includes(k));
    if (!retryable && i >= attempts) break;
    if (i < attempts) await sleep(50);
  }
  return { rc: last.rc || 1, attempts, remote, remotes: [remote], detail: last.detail };
}

export async function syncEngine({
  cfgCtx,
  args = {},
  dryRun = false,
  noNet = false,
  pullOnly = false,
  pushOnly = false,
  adapters = null,
  now = new Date(),
} = {}) {
  if (!cfgCtx) throw new Error('syncEngine 需要 cfgCtx');
  const cfg = cfgCtx.config || {};
  const deviceId = String(cfgCtx.deviceId ?? cfg.device?.id ?? '').trim();
  if (!deviceId) {
    const err = new Error('device.id 未配置：请设置 [device].id 或 PWS_DEVICE_ID（可跑 pws init）');
    err.exitCode = EXIT.FAIL;
    throw err;
  }
  assertSafeDeviceId(deviceId);
  const repoRoot = cfgCtx.paths?.syncDataDir || cfgCtx.paths?.dataDir || cfg.sync?.repo_dir || cfg.data?.repo_dir;
  const legacyDir = cfgCtx.paths?.legacyDir || cfg.legacy?.repo_dir || '';
  if (legacyDir && path.resolve(repoRoot) === path.resolve(legacyDir)) {
    const err = new Error(`数据仓指向旧只读回退目录（${legacyDir}）：sync 不写旧仓，请先运行 pws init 生成新数据仓`);
    err.exitCode = EXIT.USAGE;
    throw err;
  }
  const stateDir = cfgCtx.paths?.stateDir || cfg.state?.dir;
  const branch = cfg.data?.branch || 'sync/v1';
  const remote = cfg.data?.remote || 'origin';
  const retries = Number.isFinite(cfg.sync?.push_retries) ? cfg.sync.push_retries : 3;
  const nowMs = now instanceof Date ? now.getTime() : Date.now();
  const nowIso = new Date(nowMs).toISOString();

  return withLock(stateDir, DATA_REPO_WRITE_LOCK, 'sync', async () => {
    const gitRepo = isGitRepo(repoRoot);
    const remotes = gitRepo ? remoteNameList(repoRoot) : [];
    const hasRemote = remotes.includes(remote);

    // 1) pull 后再读水位，避免旧副本用拉取前的 manifest/epoch 覆盖刚取回的进度。
    let pull = { rc: 0, skipped: true };
    if (!pushOnly && !noNet && !dryRun) {
      pull = gitRepo && hasRemote
        ? pullFromRemote(repoRoot, remote, branch)
        : { rc: 0, skipped: true, reason: gitRepo ? `no-remote:${remote}` : 'not-git' };
    }
    const existingEpoch = readEpoch(repoRoot, deviceId);
    const epoch = Number.isFinite(existingEpoch?.epoch) ? existingEpoch.epoch : 1;
    const manifestPrev = readManifest(repoRoot, deviceId, { epoch });
    const out = {
      ok: pull.rc === 0,
      degraded: pull.rc !== 0,
      rc: EXIT.OK,
      dry_run: Boolean(dryRun),
      no_net: Boolean(noNet),
      device_id: deviceId,
      epoch,
      views_dir: viewsDirFor(repoRoot, stateDir),
      ran: [],
      written: 0,
      unchanged: 0,
      invalid: 0,
      invalid_objects: [],
      views: 0,
      views_written: 0,
      skipped_big: 0,
      skipped_type: 0,
      redacted_fields: [],
      conflicts: [],
      pruned: [],
      git_empty_objects: [],
      deleted: 0,
      deleted_keys: [],
      errors: [],
      adapter_status: {},
      complete_kinds: [],
      manifest: { seq: manifestPrev.seq, before: manifestPrev.seq, after: manifestPrev.seq },
      pull,
      push: { rc: 0, skipped: true, remotes: [] },
    };

    // 真正尝试拉取且失败：中止在写对象/重建/提交/推送之前，保留本地原状态并返回可重试降级。
    if (pull.rc !== 0) {
      out.ok = false;
      out.degraded = true;
      out.rc = EXIT.DEGRADED;
      out.aborted = true;
      out.abort_reason = 'pull-failed';
      out.retryable = true;
      out.push = { rc: 0, skipped: true, reason: 'pull-failed', remotes: [] };
      // 不写任何本地状态（含 journal/views/conflicts/manifest），严格保留原状态等待重试。
      return out;
    }

    if (pullOnly) {
      out.rc = EXIT.OK;
      if (!dryRun && stateDir) journal(stateDir, deviceId, 'sync', { mode: 'pull-only', rc: out.rc, pull: out.pull });
      return out;
    }

    // 2) adapters → objects（区分完整/部分/缺失/错误；只有完整源的 kind 才推断删除）
    let objects = [];
    let collected = null;
    if (!pushOnly) {
      const sctx = adapterCtx(cfgCtx, deviceId, now instanceof Date ? now : new Date(nowMs));
      collected = await collectObjectsWith({ adapters, sctx, args, cfgCtx, deviceId });
      objects = collected.objects;
      out.ran = collected.ran;
      out.skipped_big = collected.skipped_big;
      out.skipped_type = collected.skipped_type;
      out.redacted_fields = collected.redacted_fields;
      out.errors = collected.errors;
      out.adapter_status = collected.adapterStatus;
      out.complete_kinds = [...collected.completeKinds].sort();
      out._adapterStats = collected.adapterStats;
    }

    // 2b) 比较本设备已提交观测集合与当前完整集合，为消失的 key 生成 tombstone。
    let tombstones = [];
    if (!pushOnly && collected) {
      const requestedKinds = listOf(args.kind ?? args.kinds);
      const requestedSet = requestedKinds.length ? new Set(requestedKinds) : null;
      const completeKinds = [...collected.completeKinds]
        .filter((kind) => !requestedSet || requestedSet.has(kind));
      if (completeKinds.length) {
        const currentByKind = new Map();
        for (const obj of objects) {
          if (!obj || typeof obj !== 'object' || typeof obj.kind !== 'string' || typeof obj.key !== 'string') continue;
          if (!currentByKind.has(obj.kind)) currentByKind.set(obj.kind, new Set());
          currentByKind.get(obj.kind).add(obj.key);
        }
        const completeSet = new Set(completeKinds);
        const prev = readDeviceObjects(repoRoot, deviceId, { kinds: completeKinds });
        const prevLive = prev.objects.filter((obj) => obj.tombstone !== true && obj.rev?.deleted !== true);
        for (const oldObj of prevLive) {
          if (!completeSet.has(oldObj.kind)) continue;
          const current = currentByKind.get(oldObj.kind) || new Set();
          if (current.has(oldObj.key)) continue;
          tombstones.push(buildTombstone(oldObj, { deviceId, at: nowIso, reason: 'source-removed' }));
        }
      }
    }
    const objectsToWrite = tombstones.length ? [...objects, ...tombstones] : objects;
    out.deleted = tombstones.length;
    out.deleted_keys = tombstones.map((obj) => ({ kind: obj.kind, key: obj.key }));

    const maxBytes = Math.max(1, Number(cfg.sync?.objects_max_kb) || 256) * 1024;
    if (dryRun) {
      const plan = planObjectWrites(repoRoot, deviceId, objectsToWrite, maxBytes);
      out.written = plan.wouldWrite;
      out.unchanged = plan.unchanged;
      out.invalid = plan.invalid;
      out.invalid_objects = plan.errors.slice(0, 20);
      out.would_write = plan.wouldWrite;
    } else if (!pushOnly) {
      out.pruned = pruneEmptyObjects(repoRoot);
      out.git_empty_objects = gitRepo ? emptyObjects(repoRoot) : [];
      const wr = writeObjects(repoRoot, deviceId, objectsToWrite, { maxBytes });
      out.written = wr.written;
      out.unchanged = wr.unchanged;
      out.invalid = wr.invalid;
      out.invalid_objects = wr.errors.slice(0, 20);
    }

    // 3) views（从全部设备 objects 重建；冲突写 state/conflicts，不入仓）
    if (!pushOnly) {
      const vstats = buildViews({
        repoRoot,
        stateDir,
        now: nowMs,
        write: !dryRun,
        lockHeld: true,
      });
      out.views = vstats.views;
      out.views_written = vstats.written;
      out.conflicts = vstats.conflicts.map((c) => ({
        kind: c.kind,
        key: c.key,
        strategy: c.strategy,
        winner: c.winner,
        conflicts: c.conflicts,
      }));

      // 4) manifest / epoch
      if (!dryRun) {
        const updated = updateManifest(manifestPrev, {
          deviceId,
          written: out.written,
          ran: out.ran,
          adapterStats: out._adapterStats || {},
          capabilities: {
            blobs: Number(cfg.sync?.max_blob_mb) > 0,
            writeback: Array.isArray(cfg.writeback?.allow) && cfg.writeback.allow.length > 0,
            kinds: Object.keys(KINDS).sort(),
          },
          at: nowIso,
        });
        writeManifest(repoRoot, deviceId, updated.manifest);
        out.manifest = { seq: updated.after, before: updated.before, after: updated.after };
        if (!existingEpoch) {
          writeEpoch(repoRoot, deviceId, {
            schema: 'pi-workspace-sync/sync-epoch/v1',
            deviceId,
            epoch,
            updatedAt: nowIso,
          });
        }
      } else {
        out.manifest = {
          seq: manifestPrev.seq,
          before: manifestPrev.seq,
          after: manifestPrev.seq + (out.written > 0 ? 1 : 0),
        };
      }
    }

    // 5) commit（只 add 自身 deviceId 的 objects 目录 + sync；派生 views 留在本机 stateDir）
    if (!dryRun && gitRepo) {
      const specs = ownPathspecs(repoRoot, deviceId);
      const message = `sync(${deviceId}): objects ${out.written}`;
      out.commit = commitOwn(cfgCtx, repoRoot, deviceId, specs, message);
      if (out.commit.error) out.degraded = true;
    }

    // 6) push（3 次重试；断网/远端不可达降级 rc=3 且本地进度保留）
    if (!dryRun && !noNet) {
      if (!gitRepo) {
        out.push = { rc: 0, skipped: true, reason: 'not-git' };
      } else if (!hasRemote) {
        out.push = { rc: 0, skipped: true, reason: `no-remote:${remote}` };
      } else {
        const pushed = await pushWithRetries(repoRoot, remote, branch, retries);
        out.push = pushed;
        if (pushed.rc !== 0) out.degraded = true;
      }
    }

    out.rc = out.degraded ? EXIT.DEGRADED : EXIT.OK;
    out.ok = !out.degraded;
    delete out._adapterStats;
    if (!dryRun && stateDir) {
      journal(stateDir, deviceId, 'sync', {
        mode: pushOnly ? 'push-only' : 'sync',
        rc: out.rc,
        written: out.written,
        views_written: out.views_written,
        conflicts: out.conflicts.length,
        pull_rc: out.pull?.rc,
        push_rc: out.push?.rc,
      });
    }
    return out;
  });
}
