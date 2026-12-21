// THE CONTROL PLANE'S PREVIEW ROUTE CACHE, AND THE WAY A SANDBOX LEAVES IT.
//
// sandboxProxy.ts resolves every preview request (sandbox id -> host, guest
// address, state, auto_resume) through this 1 s cache and signs what it found
// into the route hint the host edge trusts. Nothing removed an entry when the
// sandbox changed. A stop commits `stopping` and answers; for up to a second
// after that, previews still went out to the edge as `running`, and the edge
// forwarded them to the guest the stop was freezing. Prod 2026-11-16, docs
// verification: the first preview request after a stop of an `auto_resume:
// false` sandbox hung ~36 s and answered `502 upstream-closed-before-headers`;
// every later one was `404 auto-resume-disabled` at once.
//
// A lifecycle write now forgets the sandbox here (sandboxStopAdmission.ts for
// every stop, invalidateSbx for the rest), and a route read that began before
// the write is not cached over it. Other control-plane processes keep their own
// cache for at most ROUTE_CACHE_TTL_MS; the host edge re-checks a guest that
// does not answer (apps/edge/src/staleRoute.ts), which covers them.

/** How long a route read serves later requests. */
export const ROUTE_CACHE_TTL_MS = 1000;
export const ROUTE_CACHE_MAX_ENTRIES = 50_000;

export type CachedRoute = { sbxId: string; appAccess?: { appId: string } };
export type RouteCacheEntry<R extends CachedRoute = CachedRoute> = { row: R | null; until: number };

/** Keyed by the preview's short id (the lowercase ULID of `sbx_<ULID>`) or `app:<slug>`. */
export const routeCache = new Map<string, RouteCacheEntry<any>>();

/**
 * The route query running for a cache key: concurrent requests for one id share
 * it. Forgetting the route drops it too: a request that arrives after the write
 * starts a new one instead of joining a read that may predate it.
 */
export const routeQueries = new Map<string, Promise<any>>();

/** The `app:<slug>` keys that resolved to each sandbox, so a forget reaches them without a scan. */
const appKeysBySandbox = new Map<string, Set<string>>();
/** Each forget's place in order. A counter, not a clock: two in one millisecond still order. */
let forgets = 0;
/** The last forget of each sandbox, by short id, and of each app, by its id and by its cache key (a read that found no app knows no id). */
const forgottenAt = new Map<string, { seq: number; at: number }>();
/** A route read never takes this long; older forget marks are pruned. */
const FORGET_FENCE_MS = 60_000;
const FORGET_MARKS_MAX = 10_000;

export const routeShortId = (sbxId: string) => sbxId.replace(/^sbx_/i, '').toLowerCase();

/** Take this before a route read begins and hand it to cacheRoute. */
export function routeReadSeq(): number { return forgets; }

/** Whether the sandbox (by short id) or the app (by id) was forgotten after `readSeq` (routeReadSeq() taken before a read began). */
export function forgottenSince(id: string, readSeq: number): boolean {
  const forgot = forgottenAt.get(id);
  return forgot !== undefined && forgot.seq > readSeq;
}

/**
 * Cache a route read. With `readSeq` (routeReadSeq() taken before the read
 * began), the read is dropped when the sandbox or the app was forgotten after
 * that: it may hold the state from before the write that forgot it.
 */
export function cacheRoute(key: string, value: RouteCacheEntry<any>, readSeq?: number): void {
  const isApp = key.startsWith('app:');
  const shortId = value.row ? routeShortId(value.row.sbxId) : isApp ? null : key;
  const appId = (value.row as CachedRoute | null)?.appAccess?.appId;
  if (readSeq !== undefined) {
    if (shortId !== null && forgottenSince(shortId, readSeq)) return;
    if (isApp && forgottenSince(key, readSeq)) return;
    if (appId !== undefined && forgottenSince(appId, readSeq)) return;
  }
  routeCache.delete(key);
  routeCache.set(key, value);
  if (isApp && shortId !== null) {
    if (appKeysBySandbox.size >= ROUTE_CACHE_MAX_ENTRIES) appKeysBySandbox.clear();
    let keys = appKeysBySandbox.get(shortId);
    if (!keys) appKeysBySandbox.set(shortId, keys = new Set());
    keys.add(key);
  }
  while (routeCache.size > ROUTE_CACHE_MAX_ENTRIES) {
    const oldest = routeCache.keys().next();
    if (oldest.done) break;
    routeCache.delete(oldest.value);
  }
}

/**
 * Drop every cached route to this sandbox. Call it after the write that changed
 * the sandbox's state, address or placement has committed.
 */
export function forgetPreviewRoute(sbxId: string, now = Date.now()): void {
  const shortId = routeShortId(sbxId);
  routeCache.delete(shortId);
  routeQueries.delete(shortId);
  const apps = appKeysBySandbox.get(shortId);
  if (apps) {
    for (const key of apps) {
      const e = routeCache.get(key);
      if (e?.row && routeShortId(e.row.sbxId) === shortId) routeCache.delete(key);
    }
    appKeysBySandbox.delete(shortId);
  }
  markForgotten(shortId, now);
}

function markForgotten(id: string, now: number): void {
  if (forgottenAt.size >= FORGET_MARKS_MAX) {
    for (const [k, mark] of forgottenAt) if (now - mark.at > FORGET_FENCE_MS) forgottenAt.delete(k);
    if (forgottenAt.size >= FORGET_MARKS_MAX) forgottenAt.clear();
  }
  forgottenAt.delete(id);
  forgottenAt.set(id, { seq: ++forgets, at: now });
}

/** The cache key of the app at `<slug>`. */
export const appRouteKey = (slug: string) => 'app:' + slug.toLowerCase();

/**
 * Drop the app's cached route, and the lookup of it still running. As with a
 * sandbox, a read that began before this is not cached over it. Called after a
 * write that changed what the app's address answers: a release went live, it was
 * stopped or started. A change to who may open it calls apps/accessChange.ts,
 * which also covers sockets already open and other processes.
 */
export function forgetAppRoute(app: { id: string; slug: string }, now = Date.now()): void {
  const key = appRouteKey(app.slug);
  routeCache.delete(key);
  routeQueries.delete(key);
  markForgotten(app.id, now);
  markForgotten(key, now);
}
