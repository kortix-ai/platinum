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

/** `vms`: an app's route to more than one VM, all of which it is cached for. */
export type CachedRoute = { sbxId: string; appAccess?: { appId: string }; vms?: { sbxId: string }[] };
/** The short ids of every VM a route may send to. None for a static site's, or an app's that has no VM (sbxId ''): only its app or its key can make it stale. */
export const routeShortIds = (row: CachedRoute): string[] => (row.vms ?? [row]).filter((v) => v.sbxId).map((v) => routeShortId(v.sbxId));
export type RouteCacheEntry<R extends CachedRoute = CachedRoute> = { row: R | null; until: number };

/** What a custom domain's key begins with. */
const CUSTOM = 'custom:';
/** Keyed by the preview's short id (the lowercase ULID of `sbx_<ULID>`), `app:<slug>` or `custom:<hostname>`. */
export const routeCache = new Map<string, RouteCacheEntry<any>>();

/**
 * The route query running for a cache key: concurrent requests for one id share
 * it. Forgetting the route drops it too: a request that arrives after the write
 * starts a new one instead of joining a read that may predate it.
 */
export const routeQueries = new Map<string, Promise<any>>();

/** The `app:` and `custom:` keys cached for each sandbox, so a forget reaches them without a scan. A key is here exactly while its route is cached (dropKey), so nothing else bounds it. */
const appKeysBySandbox = new Map<string, Set<string>>();
/** Each forget's place in order. A counter, not a clock: two in one millisecond still order. */
let forgets = 0;
/**
 * The last forget of each sandbox, by short id, of each app, by its id and by its cache key (a read that found no app
 * knows no id), of each key forgotten on its own (forgetRouteKey), and, as CUSTOM, of every custom domain's miss.
 */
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
  const isApp = key.startsWith('app:') || key.startsWith(CUSTOM);
  const shortIds = value.row ? routeShortIds(value.row) : isApp ? [] : [key];
  const appId = (value.row as CachedRoute | null)?.appAccess?.appId;
  if (readSeq !== undefined) {
    if (shortIds.some((id) => forgottenSince(id, readSeq))) return;
    if (isApp && forgottenSince(key, readSeq)) return;
    if (appId !== undefined && forgottenSince(appId, readSeq)) return;
    if (!value.row && key.startsWith(CUSTOM) && forgottenSince(CUSTOM, readSeq)) return;
  }
  dropKey(key);
  routeCache.set(key, value);
  if (isApp) for (const shortId of shortIds) {
    let keys = appKeysBySandbox.get(shortId);
    if (!keys) appKeysBySandbox.set(shortId, keys = new Set());
    keys.add(key);
  }
  while (routeCache.size > ROUTE_CACHE_MAX_ENTRIES) {
    const oldest = routeCache.keys().next();
    if (oldest.done) break;
    dropKey(oldest.value);
  }
}

/** Remove a cached route, and an app key's place in the index of each of its sandboxes. */
function dropKey(key: string): void {
  const row = routeCache.get(key)?.row as CachedRoute | null | undefined;
  routeCache.delete(key);
  if (!row) return;
  for (const shortId of routeShortIds(row)) {
    const keys = appKeysBySandbox.get(shortId);
    if (keys?.delete(key) && keys.size === 0) appKeysBySandbox.delete(shortId);
  }
}
/** Sandboxes that app keys are indexed for (tests). */
export const __indexedSandboxes = (): number => appKeysBySandbox.size;
/** App keys indexed for a sandbox (tests). */
export const __appKeysOf = (sbxId: string): string[] => [...appKeysBySandbox.get(routeShortId(sbxId)) ?? []];

/**
 * Drop every cached route to this sandbox. Call it after the write that changed
 * the sandbox's state, address or placement has committed.
 */
export function forgetPreviewRoute(sbxId: string, now = Date.now()): void {
  const shortId = routeShortId(sbxId);
  routeCache.delete(shortId);
  routeQueries.delete(shortId);
  for (const key of [...appKeysBySandbox.get(shortId) ?? []]) dropKey(key);
  markForgotten(shortId, now);
}

/**
 * Drop one key now, and keep a read that began before from caching over it.
 * For a route that changes without its sandbox changing: a custom domain
 * deleted, or verified after a miss was cached.
 */
export function forgetRouteKey(key: string, now = Date.now()): void {
  dropKey(key);
  routeQueries.delete(key);
  markForgotten(key, now);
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
 * Drop the app's cached route, by its slug and by each custom domain, and the
 * lookups of it still running. As with a sandbox, a read that began before this
 * is not cached over it. Called after a write that changed what the app's
 * addresses answer: a release went live, it was stopped or started. A change to
 * who may open it calls apps/accessChange.ts, which also covers sockets already
 * open and other processes.
 *
 * A custom domain that answered nothing, and one still being looked up, do not
 * say whose they are: each may be this app's, so all of them are asked again.
 */
export function forgetAppRoute(app: { id: string; slug: string }, now = Date.now()): void {
  forgetRouteKey(appRouteKey(app.slug), now);
  for (const [key, e] of routeCache) {
    if (key.startsWith(CUSTOM) && (!e.row || (e.row as CachedRoute).appAccess?.appId === app.id)) dropKey(key);
  }
  for (const key of routeQueries.keys()) if (key.startsWith(CUSTOM)) routeQueries.delete(key);
  markForgotten(app.id, now);
  markForgotten(CUSTOM, now);
}

/** Tells the other control-plane processes; set by apps/accessChange.ts. Unset, or lost, their own second is what bounds it. */
let tellOthers: (app: { id: string; slug: string }) => void = () => {};
export const onAppRouteChanged = (f: typeof tellOthers): void => { tellOthers = f; };
/** What the app's addresses answer changed, and is committed: a release went live, it was stopped, or another of its VMs serves, or can no longer. Forgotten here and everywhere. */
export function appRouteChanged(app: { id: string; slug: string }): void {
  forgetAppRoute(app);
  tellOthers({ id: app.id, slug: app.slug });
}
