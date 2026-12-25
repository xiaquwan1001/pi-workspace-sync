// handoff-pointer → handoff.pointer(device) + handoff.link(shared)。
// 源 A：state/agent-handoff/last-handoff.json + agent-handoff.json（剥离 fromPid）。
// 源 B：~/.config/pi-hub/handoffs.json 的 links 字典/数组。
import path from 'node:path';
import {
  makeEnvelope, noteBig, noteType, readJsonBounded, resolveLimits, resolveRoots, statInside,
} from '../lib/scan.mjs';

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

function handleRead(read, ctx) {
  if (read.ok) return read.json;
  if (read.reason === 'big') noteBig(ctx);
  else if (['denied', 'symlink', 'escape'].includes(read.reason)) noteType(ctx);
  return null;
}

export async function toObjects(ctx = {}) {
  const roots = resolveRoots(ctx);
  const limits = resolveLimits(ctx);
  const paths = pointerPaths(roots);
  const objects = [];

  const last = handleRead(
    readJsonBounded(roots.handoffStateDir, paths.lastHandoff, { maxBytes: limits.handoffFileBytes }),
    ctx,
  );
  const cfg = handleRead(
    readJsonBounded(path.dirname(paths.agentHandoff), paths.agentHandoff, { maxBytes: limits.handoffFileBytes }),
    ctx,
  );
  if (last || cfg) {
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
      kind: 'handoff.pointer',
      scope: 'device',
      key: 'last',
      value,
      at: value.at ?? undefined,
    });
    if (obj) objects.push(obj);
  }

  const handoffs = handleRead(
    readJsonBounded(roots.piHubDir, paths.handoffs, { maxBytes: limits.handoffsFileBytes }),
    ctx,
  );
  if (handoffs && typeof handoffs === 'object') {
    const links = handoffs.links;
    let pairs = [];
    if (Array.isArray(links)) {
      pairs = links.map((item, index) => [String(item?.id ?? item?.linkId ?? index), item]);
    } else if (links && typeof links === 'object') {
      pairs = Object.entries(links);
    }
    pairs = pairs.slice(0, limits.handoffLinksCap);
    for (const [linkId, link] of pairs) {
      if (!link || typeof link !== 'object' || Array.isArray(link)) continue;
      const key = String(linkId);
      if (!key) continue;
      const value = {
        parentId: link.parentId ?? null,
        parentRelation: link.parentRelation ?? null,
        relation: link.relation ?? null,
        at: link.at ?? null,
      };
      const obj = makeEnvelope(ctx, {
        kind: 'handoff.link',
        scope: 'shared',
        key,
        value,
        at: value.at ?? undefined,
      });
      if (obj) objects.push(obj);
    }
  }

  return objects;
}

export default { id, kinds, scope, kindScopes, canWriteLocal, listLocal, toObjects };
