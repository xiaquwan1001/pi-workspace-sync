// handoff-pointer → handoff.pointer(device) + handoff.link(shared)。
// 源 A：state/agent-handoff/last-handoff.json + agent-handoff.json（剥离 fromPid）。
// 源 B：~/.config/pi-hub/handoffs.json 的 links 字典/数组。
import path from 'node:path';
import {
  makeEnvelope, noteBig, noteType, readJsonBounded, resolveLimits, resolveRoots, scanDir, statInside,
} from '../lib/scan.mjs';
import { COLLECTION_STATUS, buildCollection, collectionError, kindStatus } from '../lib/collect.mjs';

export const id = 'handoff-pointer';
export const kinds = Object.freeze(['handoff.pointer', 'handoff.link']);
export const scope = 'mixed';
export const kindScopes = Object.freeze({ 'handoff.pointer': 'device', 'handoff.link': 'shared' });
export const canWriteLocal = false;

function pointerPaths(roots) {
  return {
    lastHandoff: path.join(roots.handoffStateDir, 'last-handoff.json'),
    agentHandoff: roots.agentHandoffFile,
    handoffs: path.join(roots.piHubDir, 'handoffs.json'),
  };
}

export async function listLocal(ctx = {}) {
  const roots = resolveRoots(ctx);
  const paths = pointerPaths(roots);
  const out = [];
  const add = (source, rootDir, target) => {
    const stat = statInside(rootDir, target);
    if (stat.ok) out.push({ source, path: stat.path, size: stat.size, mtimeMs: stat.mtimeMs });
  };
  add('last-handoff', roots.handoffStateDir, paths.lastHandoff);
  add('agent-handoff', path.dirname(paths.agentHandoff), paths.agentHandoff);
  add('handoffs', roots.piHubDir, paths.handoffs);
  return out;
}

function readNote(read, ctx) {
  if (read.ok) return;
  if (read.reason === 'big') noteBig(ctx);
  else if (['denied', 'symlink', 'escape', 'not-file', 'unreadable', 'invalid', 'empty'].includes(read.reason)) noteType(ctx);
}

export async function collect(ctx = {}) {
  const roots = resolveRoots(ctx);
  const limits = resolveLimits(ctx);
  const paths = pointerPaths(roots);
  const objects = [];
  const errors = [];
  const statuses = {};

  // A) handoff.pointer：来源目录可访问时，文件缺失视为有效空集合；目录本身缺失不猜测删除。
  {
    const kind = 'handoff.pointer';
    const handoffScan = scanDir(roots.handoffStateDir);
    const agentScan = scanDir(path.dirname(paths.agentHandoff));
    if ((!handoffScan.ok && handoffScan.reason !== 'missing')
      || (!agentScan.ok && agentScan.reason !== 'missing')) {
      const bad = !handoffScan.ok && handoffScan.reason !== 'missing' ? handoffScan : agentScan;
      errors.push(collectionError(id, kind, bad.reason, `handoff pointer source unavailable: ${bad.reason}`));
      statuses[kind] = kindStatus(COLLECTION_STATUS.ERROR, { reason: bad.reason });
    } else if (!handoffScan.ok || !agentScan.ok) {
      // 任一来源目录不存在意味着来源路径不可确认，不猜测删除也不发对象。
      statuses[kind] = kindStatus(COLLECTION_STATUS.MISSING, { reason: 'missing' });
    } else {
      let partial = false;
      const problems = [];
      const lastRead = readJsonBounded(roots.handoffStateDir, paths.lastHandoff, { maxBytes: limits.handoffFileBytes });
      const cfgRead = readJsonBounded(path.dirname(paths.agentHandoff), paths.agentHandoff, { maxBytes: limits.handoffFileBytes });
      let last = null;
      let cfg = null;
      for (const [name, read] of [['last-handoff.json', lastRead], ['agent-handoff.json', cfgRead]]) {
        if (read.ok) continue;
        if (read.reason === 'missing') continue;
        readNote(read, ctx);
        partial = true;
        problems.push({ name, reason: read.reason });
        errors.push(collectionError(id, kind, read.reason, `${name}: ${read.reason}`));
      }
      if (!partial) {
        if (lastRead.ok) last = lastRead.json;
        if (cfgRead.ok) cfg = cfgRead.json;
        if ((lastRead.ok && (!last || typeof last !== 'object' || Array.isArray(last)))
          || (cfgRead.ok && (!cfg || typeof cfg !== 'object' || Array.isArray(cfg)))) {
          partial = true;
          problems.push({ name: 'invalid-shape', reason: 'invalid-shape' });
          errors.push(collectionError(id, kind, 'invalid-shape', 'handoff pointer: invalid-shape'));
          noteType(ctx);
        }
      }
      if (!partial && (lastRead.ok || cfgRead.ok)) {
        const lastObj = last && typeof last === 'object' && !Array.isArray(last) ? last : {};
        const cfgObj = cfg && typeof cfg === 'object' && !Array.isArray(cfg) ? cfg : {};
        const value = {
          at: lastObj.at ?? null,
          fromSessionId: lastObj.fromSessionId ?? null,
          cwd: lastObj.cwd ?? '',
          kickoffMode: cfgObj.kickoffMode ?? null,
          minBriefChars: cfgObj.minBriefChars ?? null,
        };
        const obj = makeEnvelope(ctx, {
          kind,
          scope: 'device',
          key: 'last',
          value,
          at: value.at ?? undefined,
        });
        if (!obj) {
          partial = true;
          problems.push({ name: 'object-too-large', reason: 'object-too-large' });
          errors.push(collectionError(id, kind, 'object-too-large', 'handoff pointer: object-too-large'));
        } else {
          objects.push(obj);
        }
      }
      statuses[kind] = partial
        ? kindStatus(COLLECTION_STATUS.PARTIAL, { reasons: problems.map((p) => p.reason) })
        : kindStatus(COLLECTION_STATUS.COMPLETE);
    }
  }

  // B) handoff.link：handoffs.json 必须存在且结构可解析；文件不存在不猜测删除。
  {
    const kind = 'handoff.link';
    const hubScan = scanDir(roots.piHubDir);
    if (!hubScan.ok) {
      const status = hubScan.reason === 'missing' ? COLLECTION_STATUS.MISSING : COLLECTION_STATUS.ERROR;
      if (status === COLLECTION_STATUS.ERROR) {
        errors.push(collectionError(id, kind, hubScan.reason, `handoff links source unavailable: ${hubScan.reason}`));
      }
      statuses[kind] = kindStatus(status, { reason: hubScan.reason });
    } else {
      const read = readJsonBounded(roots.piHubDir, paths.handoffs, { maxBytes: limits.handoffsFileBytes });
      if (!read.ok) {
        if (read.reason === 'missing') {
          statuses[kind] = kindStatus(COLLECTION_STATUS.MISSING, { reason: 'missing' });
        } else {
          readNote(read, ctx);
          errors.push(collectionError(id, kind, read.reason, `handoffs.json: ${read.reason}`));
          statuses[kind] = kindStatus(COLLECTION_STATUS.ERROR, { reason: read.reason });
        }
      } else {
        const handoffs = read.json;
        let problems = [];
        if (!handoffs || typeof handoffs !== 'object' || Array.isArray(handoffs)) {
          noteType(ctx);
          problems.push({ name: 'handoffs.json', reason: 'invalid-shape' });
          errors.push(collectionError(id, kind, 'invalid-shape', 'handoffs.json: invalid-shape'));
          statuses[kind] = kindStatus(COLLECTION_STATUS.PARTIAL, { reasons: problems.map((p) => p.reason) });
        } else {
          const links = handoffs.links;
          let pairs = [];
          if (Array.isArray(links)) {
            // 数组下标不是稳定的 linkId，缺键时不能用它替代。
            pairs = links.map((item) => [item?.id ?? item?.linkId, item]);
          } else if (links && typeof links === 'object') {
            pairs = Object.entries(links);
          } else if (links !== undefined) {
            problems.push({ name: 'links', reason: 'invalid-links' });
            errors.push(collectionError(id, kind, 'invalid-links', 'handoffs.json: invalid-links'));
          } else {
            problems.push({ name: 'links', reason: 'unknown-schema' });
            errors.push(collectionError(id, kind, 'unknown-schema', 'handoffs.json: missing links map'));
          }
          const cap = Math.max(1, Math.floor(Number(limits.handoffLinksCap) || 1000));
          if (pairs.length > cap) problems.push({ name: '*', reason: 'cap-truncated' });
          let invalidLinks = 0;
          for (const [linkId, link] of pairs.slice(0, cap)) {
            const validKey = Number.isSafeInteger(linkId) || (typeof linkId === 'string' && linkId.trim() !== '');
            if (!link || typeof link !== 'object' || Array.isArray(link) || !validKey) {
              noteType(ctx);
              invalidLinks += 1;
              continue;
            }
            const key = String(linkId);
            const value = {
              parentId: link.parentId ?? null,
              parentRelation: link.parentRelation ?? null,
              relation: link.relation ?? null,
              at: link.at ?? null,
            };
            const obj = makeEnvelope(ctx, {
              kind,
              scope: 'shared',
              key,
              value,
              at: value.at ?? undefined,
            });
            if (!obj) {
              problems.push({ name: key, reason: 'object-too-large' });
              errors.push(collectionError(id, kind, 'object-too-large', `${key}: object-too-large`));
              continue;
            }
            objects.push(obj);
          }
          if (invalidLinks) {
            problems.push({ name: 'links', reason: 'invalid-link' });
            errors.push(collectionError(id, kind, 'invalid-link', `handoffs.json: ${invalidLinks} invalid link objects or keys`));
          }
          statuses[kind] = problems.length
            ? kindStatus(COLLECTION_STATUS.PARTIAL, { reasons: problems.map((p) => p.reason) })
            : kindStatus(COLLECTION_STATUS.COMPLETE);
        }
      }
    }
  }

  return buildCollection({ adapter: id, kinds, objects, kindStatus: statuses, errors });
}

export async function toObjects(ctx = {}) {
  return (await collect(ctx)).objects;
}

export default { id, kinds, scope, kindScopes, canWriteLocal, listLocal, collect, toObjects };
