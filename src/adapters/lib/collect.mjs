// adapter 采集完整性契约：完整/部分/缺失/错误/不支持；只有 complete 允许推断删除。
export const COLLECTION_STATUS = Object.freeze({
  COMPLETE: 'complete',
  PARTIAL: 'partial',
  MISSING: 'missing',
  ERROR: 'error',
  UNSUPPORTED: 'unsupported',
});

export function collectionError(adapter, kind, reason, message) {
  return {
    adapter,
    kind: kind || null,
    reason: String(reason || 'error'),
    message: String(message || reason || 'error'),
  };
}

export function kindStatus(status, extra = {}) {
  return {
    status,
    complete: status === COLLECTION_STATUS.COMPLETE,
    ...extra,
  };
}

export function buildCollection({
  adapter,
  kinds = [],
  objects = [],
  kindStatus: statuses = {},
  errors = [],
}) {
  const list = Object.values(statuses);
  let status = COLLECTION_STATUS.COMPLETE;
  if (!list.length || list.some((s) => s.status !== COLLECTION_STATUS.COMPLETE)) {
    if (list.length && list.every((s) => s.status === COLLECTION_STATUS.MISSING)) {
      status = COLLECTION_STATUS.MISSING;
    } else if (list.some((s) => s.status === COLLECTION_STATUS.UNSUPPORTED)) {
      status = COLLECTION_STATUS.UNSUPPORTED;
    } else if (list.some((s) => s.status === COLLECTION_STATUS.ERROR)) {
      status = COLLECTION_STATUS.ERROR;
    } else {
      status = COLLECTION_STATUS.PARTIAL;
    }
  }
  const completeKinds = kinds.filter((kind) => statuses[kind]?.complete === true);
  return {
    adapter,
    kinds: [...kinds],
    objects,
    kindStatus: statuses,
    completeKinds,
    status,
    errors,
  };
}

export default { COLLECTION_STATUS, collectionError, kindStatus, buildCollection };
