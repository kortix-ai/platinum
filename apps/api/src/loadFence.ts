// An invalidation must win over a read that was already in flight.
//
// The read-through memos on the request path (org tombstone, org suspension,
// the sandbox row cache) all had the same race: a load reads the old row, the
// write commits and invalidates the memo, then the load finishes and stores the
// row it read before the write — undoing the invalidation for a full TTL. The
// fence tracks loads in flight per key; invalidate() marks them stale and a
// stale load answers its own caller but stores nothing. authCache.ts carries
// the same rule in its own shape (its note 3a).
//
// Bounded by concurrent loads: every entry is removed when its load settles.

export type LoadFence<K> = {
  /** Run `loader` and pass its value to `store`, unless invalidate(key) ran
   *  while it was in flight. The value is returned either way. A throw from
   *  `loader` propagates and stores nothing. */
  load<T>(key: K, loader: () => Promise<T>, store: (value: T) => void): Promise<T>;
  invalidate(key: K): void;
  invalidateAll(): void;
};

export function newLoadFence<K>(): LoadFence<K> {
  const loading = new Map<K, Set<{ stale: boolean }>>();
  return {
    async load(key, loader, store) {
      const l = { stale: false };
      let set = loading.get(key);
      if (!set) { set = new Set(); loading.set(key, set); }
      set.add(l);
      try {
        const value = await loader();
        if (!l.stale) store(value);
        return value;
      } finally {
        set.delete(l);
        if (set.size === 0 && loading.get(key) === set) loading.delete(key);
      }
    },
    invalidate(key) {
      const set = loading.get(key);
      if (set) for (const l of set) l.stale = true;
    },
    invalidateAll() {
      for (const set of loading.values()) for (const l of set) l.stale = true;
    },
  };
}
