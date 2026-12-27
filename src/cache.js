const store = new Map();

// Caches the promise, so simultaneous requests share one database query.
export function cached(key, ttlMs, loader) {
  const now = Date.now();
  const hit = store.get(key);
  if (hit && hit.exp > now) return hit.p;
  if (store.size > 500) store.clear();
  const p = loader().then(
    (v) => {
      if ((v === null || v === undefined) && store.get(key)?.p === p) store.delete(key);
      return v;
    },
    (e) => {
      if (store.get(key)?.p === p) store.delete(key);
      throw e;
    }
  );
  store.set(key, { p, exp: now + ttlMs });
  return p;
}

export const clearCache = () => store.clear();