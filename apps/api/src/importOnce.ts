/**
 * A module the code imports lazily (`import()`, usually to break an import
 * cycle), loaded on the first call and the same module after it.
 *
 * Every `import()` of an already-loaded module still costs Bun a specifier
 * resolution and a registry lookup on the main thread: about 15 us each, three
 * per create in a local 100-create burst (2026-12-16, scripts/cp-cpu-burst.ts,
 * 1.4-1.9% of the create's main-thread CPU). A load that fails is not kept: the
 * next call tries again, as a bare `import()` would.
 */
export function importOnce<T>(load: () => Promise<T>): () => Promise<T> {
  let loaded: Promise<T> | undefined;
  return () => (loaded ??= load().catch((e) => {
    loaded = undefined;
    throw e;
  }));
}
