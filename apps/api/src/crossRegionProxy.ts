// Forward a request to the control plane that owns the sandbox.
//
// WHY THIS EXISTS
// api.platinum.dev is one anycast endpoint. ~18 sandbox routes are pure DB and
// correct from any CP, but 14 routes plus the terminal WebSocket, the preview
// gateway and the envd compat path DIAL THE HOST — and a host may only be
// dialled by its own region's CP (invmAgent.ts refuses otherwise). So a request
// that lands on the wrong CP has to get to the right one.
//
// WHY NOT A REDIRECT — measured, not assumed:
//   - a cross-origin 307/308 STRIPS the Authorization header. Both SDKs follow
//     redirects by default, so every SDK and CLI user would silently lose their
//     bearer token and see a 401.
//   - WebSocket clients refuse redirects outright (the WHATWG algorithm sets
//     redirect mode to 'error'); observed as close code 1002. /terminal, the
//     preview tunnel and Tabs would all break.
// So the hop happens server-side, where we control it.
//
// WHY NO SIGNED ASSERTION
// The original design had this CP resolve the credential and hand the target a
// signed AuthCtx, so the target would not re-authenticate. That was to avoid a
// second auth round trip — which, before the auth cache, cost 28 ms. With the
// cache it costs ~0.03 ms, so we simply FORWARD THE CALLER'S OWN CREDENTIAL and
// the target authenticates it exactly as it would any direct request.
//
// That is not merely simpler, it is safer: no new trust primitive, no signing
// key to rotate or leak, no way for a compromised CP to mint authority it was
// not given. Global identities are replicated into each regional database;
// the target checks the credential against its own copy. If it was revoked
// between hops, the target rejects it — which is the correct answer.
//
// BROWSERS: a browser's row lives where its sandbox is (db/ownership.ts) and its
// id names no region, so /v1/browsers/brw_… needs the same routing. It uses the
// same discovery and the same remembered owner (browserRegionRouter below).
//
// VOLUMES: a volume's row lives in one region too, but the global volume
// directory (vol/directory.ts) already says which, so /v1/volumes/vol_… needs no
// discovery: volumeRegionRouter reads the directory row and forwards (only with
// flags.volumes_follow_placement on for the caller's org).
//
// SCOPE: HTTP only. WebSocket and streaming upgrades are NOT tunnelled here —
// see the note on shouldProxy(). They need a socket-level relay, which is a
// separate piece of work; until it exists the client reaches those endpoints
// via the api_url it was given (regions.ts apiOriginForRegion), which is why
// that field ships first.

import type { Context, Next } from 'hono';
import { markCreateSent } from './createCommit';
import { db } from './db/client';
import { sql } from 'drizzle-orm';
import { sandboxes, hosts, browsers, volumeDirectory, volumes } from './db/schema';
import { myDatacenters, publicRegionForDatacenter, apiOriginForRegion, resolveRegionToDatacenters, listRegions } from './regions';
import { suspendServerIdleTimeout } from './responseStream';
import { volumesFollowPlacementEnabled } from './config';
import { internalAuth } from './internalRequest';
import { isCrossOrgActor } from './api/_helpers';
import { VOLUME_ID_RE } from './vol/paths';
import type { AuthCtx } from './auth';

/** Marks a request as already proxied, so two CPs cannot bounce it forever. */
export const PROXY_HEADER = 'x-pt-proxied';

/** Headers that describe THIS hop and must not be replayed to the next one. */
const HOP_BY_HOP = new Set([
  'connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization',
  'te', 'trailer', 'transfer-encoding', 'upgrade', 'host', 'content-length',
]);

type ProxyDecision =
  | { kind: 'local' }
  | { kind: 'proxy'; origin: string; region: string;
      /** The owner came from memory, not from this caller's discovery: deliver it with forwardRemembered(). */
      remembered?: true }
  | { kind: 'loop'; region: string }
  | { kind: 'unavailable' }
  | { kind: 'ambiguous' };

/**
 * Where should this sandbox's request be served?
 *
 * Local rows and single-region deployments stay local. With regional routing
 * enabled, a missing local row is checked on peers using the caller's identity.
 * Only an exact, authorized ownership response can select a remote mutation:
 * this caller's own, or a recent one remembered by LOCATION only, which the
 * owner re-authenticates and forwardRemembered() re-checks on every use.
 */
// sandbox → the datacenter of the host that runs it, remembered briefly.
//
// This decision runs in FRONT of every /v1/sandboxes/:id/* request on a
// multi-region control plane. Remember local index results briefly to avoid a
// database round trip on every operation. A sandbox never changes region
// (migration.ts refuses it). Peer answers are not cached HERE (see ownerOf):
//   - placed sandbox → its host's region, held PLACED_TTL_MS;
//   - unplaced (pending, no host yet) → null, held UNPLACED_TTL_MS, because the
//     next call is likely the one right after placement.
// Bounded like every other in-process cache here.
const PLACED_TTL_MS = 30_000;
const UNPLACED_TTL_MS = 1_000;
const REGION_CACHE_CAP = 10_000;
const regionOf = new Map<string, { region: string | null; exists: boolean; expires: number }>();

// sandbox → the peer control plane that PROVED it owns it, remembered briefly.
//
// Regional rows are not replicated, so a sandbox that lives in another region
// has no row here and every call for it used to pay two trips to the owner:
// the discovery GET, then the forwarded request. Measured 2026-10-02: one
// Kortix Dev session in us-east sent 35 calls to the EU control plane and the
// US control plane served 70 of them; a GET of a US sandbox through
// api.platinum.dev took 329 ms from New York against 26 ms sent to its owner.
//
// What is remembered is WHERE the sandbox lives, never WHO may touch it. The
// owner re-authenticates every forwarded request with the caller's own
// credential, so no authorization verdict is reused across callers. Only a
// verified discovery is remembered: a 200 that named this sandbox and the
// peer's own region. Absent, unavailable and ambiguous answers never are.
// A remembered route is still checked on every use: when the owner answers
// 401/403/404, forwardRemembered() drops the entry and lets this caller's own
// discovery decide, exactly as if nothing had been remembered.
let ownerTtlMs = PLACED_TTL_MS;
const ownerOf = new Map<string, { region: string; origin: string; expires: number }>();
/**
 * A remembered route may need to deliver the request a second time (to a
 * re-discovered owner) or hand it to the local handler untouched, so its body
 * is held in memory. Bodies above this, or streamed without a length, take the
 * per-call discovery path instead.
 */
const REMEMBERED_BODY_MAX = 1024 * 1024;

function rememberOwner(sandboxId: string, region: string, origin: string): void {
  if (ownerOf.size >= REGION_CACHE_CAP) {
    const now = Date.now();
    for (const [k, v] of ownerOf) { if (v.expires < now) ownerOf.delete(k); if (ownerOf.size < REGION_CACHE_CAP / 2) break; }
    if (ownerOf.size >= REGION_CACHE_CAP) ownerOf.clear();
  }
  ownerOf.set(sandboxId, { region, origin, expires: Date.now() + ownerTtlMs });
}

function rememberedOwner(sandboxId: string): { region: string; origin: string } | null {
  const hit = ownerOf.get(sandboxId);
  if (!hit) return null;
  if (hit.expires <= Date.now()) { ownerOf.delete(sandboxId); return null; }
  return hit;
}

/** Whether this request's body can be held for a second delivery (see REMEMBERED_BODY_MAX). */
function bodyIsHoldable(req: Request): boolean {
  if (req.method === 'GET' || req.method === 'HEAD' || req.body === null) return true;
  const length = Number(req.headers.get('content-length') ?? NaN);
  return Number.isFinite(length) && length >= 0 && length <= REMEMBERED_BODY_MAX;
}

// The read in flight per sandbox: a prefetch and the router's own call share one query.
const regionInflight = new Map<string, Promise<{ region: string | null; exists: boolean }>>();

/**
 * Starts the host-region read for a request sandboxRegionRouter will decide
 * (/v1/sandboxes/sbx_… and anything under it, not a WebSocket upgrade: Hono's
 * `/:id/*` matches the bare id too) as soon as the request is
 * authenticated, so it overlaps the org gates instead of waiting behind them: on
 * prod each was its own ~14 ms round trip to the database, one after the other.
 * The router's own call then reuses the result (or the error). Single-region
 * control planes never read it, so they skip this too. Never throws.
 */
export function prefetchSandboxRegion(req: Request): void {
  if (!myDatacenters()) return;
  const m = /^\/v1\/sandboxes\/([^/]+)(?:\/.|$)/.exec(new URL(req.url).pathname);
  if (!m || !m[1].startsWith('sbx_') || !isProxyableRequest(req)) return;
  hostRegionOf(m[1]).catch(() => {});
}

function hostRegionOf(sandboxId: string): Promise<{ region: string | null; exists: boolean }> {
  const hit = regionOf.get(sandboxId);
  if (hit && hit.expires > Date.now()) return Promise.resolve(hit);
  const pending = regionInflight.get(sandboxId);
  if (pending) return pending;
  const read = readHostRegion(sandboxId).finally(() => regionInflight.delete(sandboxId));
  regionInflight.set(sandboxId, read);
  return read;
}

async function readHostRegion(sandboxId: string): Promise<{ region: string | null; exists: boolean }> {
  const rows = await db.execute(sql`
    SELECT COALESCE(h.region, s.region) AS host_region
      FROM ${sandboxes} s
      LEFT JOIN ${hosts} h ON h.id = s.host_id
     WHERE s.id = ${sandboxId}
     LIMIT 1
  `) as Array<{ host_region: string | null }>;
  const region = rows[0]?.host_region ?? null;
  const exists = rows.length > 0;
  if (regionOf.size >= REGION_CACHE_CAP) {
    const now = Date.now();
    for (const [k, v] of regionOf) { if (v.expires < now) regionOf.delete(k); if (regionOf.size < REGION_CACHE_CAP / 2) break; }
    if (regionOf.size >= REGION_CACHE_CAP) regionOf.clear();
  }
  regionOf.set(sandboxId, { region, exists, expires: Date.now() + (region ? PLACED_TTL_MS : UNPLACED_TTL_MS) });
  return { region, exists };
}

/**
 * Store the host region a sandbox's row and host carried at a commit this
 * process just made (api/sandboxes.ts armExecRoutePrime): exactly what
 * readHostRegion would have read then, for the same TTL. It replaces an older
 * entry: the commit is the newest word on where the sandbox runs. Never throws.
 */
export function primeSandboxRegion(sandboxId: string, region: string | null): void {
  if (!region || !myDatacenters()) return;
  if (regionOf.size >= REGION_CACHE_CAP && !regionOf.has(sandboxId)) return;
  regionOf.set(sandboxId, { region, exists: true, expires: Date.now() + PLACED_TTL_MS });
}

/** Test-only. */
export function __resetProxyDecisionCacheForTests(): void { regionOf.clear(); regionInflight.clear(); ownerOf.clear(); browserHere.clear(); volumeHome.clear(); ownerTtlMs = PLACED_TTL_MS; }

/** Test-only: shorten how long a discovered owner is remembered. */
export function __setRememberedOwnerTtlForTests(ms: number): void { ownerTtlMs = ms; }

export async function decideProxy(sandboxId: string, alreadyProxied: boolean, request?: Request): Promise<ProxyDecision> {
  const dcs = myDatacenters();
  if (!dcs) return { kind: 'local' };            // single-region: never proxy

  const { region: hostRegion, exists } = await hostRegionOf(sandboxId);
  if (!exists && !alreadyProxied && request && process.env.PT_REGIONAL_API === '1') {
    // Regional sandbox rows are NOT replicated. An absent local row is not
    // proof of a fleet-wide 404. Discover via a bounded, caller-authenticated
    // GET before forwarding the original mutation to exactly one owner, unless
    // a recent discovery already proved where it lives.
    const known = rememberedOwner(sandboxId);
    if (known && bodyIsHoldable(request)) return { kind: 'proxy', origin: known.origin, region: known.region, remembered: true };
    return discoverOwner(sandboxId, request, dcs);
  }
  if (!hostRegion) return { kind: 'local' };     // local unplaced or unknown at the final hop
  if (dcs.includes(hostRegion)) return { kind: 'local' };

  const pub = publicRegionForDatacenter(hostRegion);
  if (!pub) return { kind: 'local' };

  // A request that has ALREADY been proxied must never be proxied again. If we
  // are the second hop and still do not own the sandbox, something is
  // misconfigured (a stale region map, a mis-tagged host) and bouncing it back
  // would loop between two control planes until one of them fell over.
  if (alreadyProxied) return { kind: 'loop', region: pub };

  return { kind: 'proxy', origin: apiOriginForRegion(pub), region: pub };
}

/** Ask every peer region, as this caller, and remember a verified owner's location. */
async function discoverOwner(sandboxId: string, request: Request, dcs: string[]): Promise<ProxyDecision> {
  const here = new URL(request.url).origin;
  const seen = new Set([here]);
  const peers = listRegions().filter(r => !r.datacenters.some(dc => dcs.includes(dc)))
    .map(r => ({ region: r.key, origin: apiOriginForRegion(r.key) }))
    .filter(p => { if (seen.has(p.origin)) return false; seen.add(p.origin); return true; });
  const decision = await discoverSandboxProxy(sandboxId, request, peers, isBrowserId(sandboxId) ? BROWSER_DISCOVERY_TIMEOUT_MS : undefined);
  if (decision.kind === 'proxy') rememberOwner(sandboxId, decision.region, decision.origin);
  return decision;
}

/** A browser id (brw_…): routed like a sandbox, discovered at /v1/browsers/:id. */
const isBrowserId = (id: string) => id.startsWith('brw_');

// The owner's GET /v1/browsers/:id asks Chromium once (browsers/service.ts
// checkedView: one exec, up to 6 s when the guest does not answer it), so a
// peer gets long enough to finish that read before it counts as unreachable.
const BROWSER_DISCOVERY_TIMEOUT_MS = 8_000;

/** Read-only ownership discovery; never fan out the caller's mutation. Sandbox
 * write scopes imply read. Each peer re-authenticates the original
 * bearer/cookie and enforces ownership. The caller (discoverOwner) may remember
 * WHERE a verified owner lives; nothing about the caller's authority is kept.
 * A browser id is asked at /v1/browsers/:id (browsers:write implies read too).
 */
export async function discoverSandboxProxy(
  sandboxId: string, request: Request,
  peers: Array<{ region: string; origin: string }>, timeoutMs = 3000,
): Promise<ProxyDecision> {
  if (request.headers.get(PROXY_HEADER) === '1') return { kind: 'local' };
  const headers = new Headers({ [PROXY_HEADER]: '1', accept: 'application/json' });
  for (const name of ['authorization', 'cookie']) {
    const value = request.headers.get(name);
    if (value) headers.set(name, value);
  }
  if (!headers.has('authorization') && !headers.has('cookie')) return { kind: 'local' };
  const browser = isBrowserId(sandboxId);
  const asks = peers.map(async (peer): Promise<PeerReply> => {
    try {
      const collection = browser ? 'browsers' : 'sandboxes';
      const response = await fetch(new URL(`/v1/${collection}/${encodeURIComponent(sandboxId)}`, peer.origin), {
        method: 'GET', headers, redirect: 'manual', signal: AbortSignal.timeout(timeoutMs),
      });
      // No existence disclosure for another tenant or rejected credential.
      if ([401, 403, 404].includes(response.status)) {
        await response.body?.cancel();
        return { kind: 'absent' as const };
      }
      if (response.status !== 200) {
        await response.body?.cancel();
        return { kind: 'unavailable' as const };
      }
      const body = await response.json() as { id?: string; region?: string };
      // A browser's `region` is the one its create asked for until its sandbox
      // exists (browsers/service.ts view), so it may be null. Its row is
      // regional and the peer answered from its own table (the hop header stops
      // it forwarding), so the id it names is the proof.
      if (body.id !== sandboxId || (!browser && body.region !== peer.region)) return { kind: 'unavailable' as const };
      return { kind: 'proxy' as const, ...peer };
    } catch {
      return { kind: 'unavailable' as const };
    }
  });
  // A browser id (brw_<ulid>) is minted once, by the region that writes its row,
  // and the row never leaves that region (browsers are regional, a browser never
  // changes region). So a peer that named it from its own table is its owner,
  // whatever a region that failed or hangs would have said: the first verified
  // owner ends the wait, and a down region costs the browsers it holds, not the
  // ones every other region holds. A sandbox keeps the stricter rule it shipped
  // with (#1306): every peer answers, and any that cannot fails the call closed.
  const replies = browser ? await untilFirstOwner(asks) : await Promise.all(asks);
  const owners = replies.filter(r => r.kind === 'proxy');
  if (owners.length > 1) return { kind: 'ambiguous' };
  if (browser && owners.length === 1) return owners[0];
  if (replies.some(r => r.kind === 'unavailable')) return { kind: 'unavailable' };
  return owners[0] ?? { kind: 'local' };
}

type PeerReply = { kind: 'absent' } | { kind: 'unavailable' } | { kind: 'proxy'; region: string; origin: string };

/** The replies so far, as soon as one names an owner; otherwise all of them. A peer still
 *  pending is left to finish (or hit its own deadline) unread. */
function untilFirstOwner(asks: Array<Promise<PeerReply>>): Promise<PeerReply[]> {
  return new Promise(resolve => {
    const got: PeerReply[] = [];
    if (!asks.length) return resolve(got);
    for (const ask of asks) {
      void ask.then(reply => {
        got.push(reply);
        if (reply.kind === 'proxy' || got.length === asks.length) resolve(got.slice());
      });
    }
  });
}

/**
 * Whether this request can be forwarded as plain HTTP.
 *
 * WebSocket upgrades cannot: forwarding the handshake with fetch() would return
 * the 101 without the underlying socket, leaving the client connected to us and
 * nothing behind it. They need a real relay. Until that exists they are served
 * locally and fail at the dial guard with a clear cross_region_dial error,
 * which is a legible failure rather than a silent hang.
 */
export function isProxyableRequest(req: Request): boolean {
  const upgrade = req.headers.get('upgrade');
  return !upgrade || upgrade.toLowerCase() !== 'websocket';
}

/**
 * Forward the request verbatim to `origin`, preserving method, path, query,
 * body and — critically — the caller's own Authorization header, which the
 * target re-authenticates itself.
 */
/** Can THIS control plane place a sandbox in `region`?
 *
 *  True for a single-region deployment whatever is asked for: myDatacenters() is
 *  null there and the scheduler places on every host it can see, which is the
 *  behaviour every caller had before a second region existed.
 */
export function servedHere(region: string | null | undefined): boolean {
  const mine = myDatacenters();
  if (!mine) return true;                 // single-region: this CP serves everything
  if (!region) return true;               // no region asked for: placement decides locally
  const target = resolveRegionToDatacenters(region);
  if (!target || !target.length) return true;   // unknown region: let the normal 400 explain it
  return target.some((dc: string) => mine.includes(dc));
}

/** Forward a create to the region that owns it, exactly as the caller sent it.
 *
 *  A create cannot reuse forwardToRegion: by the time the region is known the
 *  handler has read the body, and the raw stream is spent. Hono keeps what it
 *  read, so c.req.text() hands back the caller's bytes (or the cached JSON,
 *  re-encoded), and that is what goes upstream.
 *
 *  Never the handler's parsed body. That is the create schema's OUTPUT, and the
 *  target parses it again as INPUT: the transform turns an absent template into
 *  `template: null`, which the input schema refuses, so every default-template
 *  and inline-image create sent through api.platinum.dev to us-east came back
 *  400 (2026-10-04). Sending what the caller sent makes a forwarded create the
 *  same request as a direct call to that region. The loop guard is the same
 *  header the per-sandbox proxy uses, and the target authenticates the caller's
 *  own credential exactly as it would a direct call.
 */
/** A forwarded browser create's answer is read whole up to this, for the new browser's id (rememberCreated). */
const CREATED_BODY_MAX = 64 * 1024;
const BROWSER_ID = /^brw_[0-9A-Z]{26}$/;

/**
 * A browser create forwarded to its region learns where the new browser lives from the owner's own 2xx
 * answer: the fact a discovery proves, from the same control plane, so it is remembered the same way
 * (rememberOwner: where, never who; forwardRemembered checks it again on every use and falls back to
 * discovery when the owner says 401/403/404). Without it, the browser's first call here (its DELETE,
 * its cdp-url) paid a discovery GET to every peer before the forward. Prod, 2026-12-07, a us-east
 * browser released through api.platinum.dev: 310-344 ms on the EU control plane, of which the
 * discovery GET took 119-133 ms on the US one and the DELETE itself 18-25 ms.
 */
function rememberCreated(region: string, origin: string, body: Uint8Array, orgId?: string | null): void {
  let id: unknown;
  try { id = (JSON.parse(new TextDecoder().decode(body)) as { id?: unknown } | null)?.id; } catch { return; }
  if (typeof id === 'string' && BROWSER_ID.test(id)) rememberOwner(id, region, origin);
  // A volume made in another region (POST /v1/volumes, or PUT /v1/volumes/{name} that made or opened it):
  // its region, from the owner's own answer, so the volume's next call here forwards without waiting for
  // the owner's directory write (vol/directory.ts publishVolume, made after its commit) to reach this database.
  else if (typeof id === 'string' && orgId && VOLUME_ID_RE.test(id)) rememberVolumeHome(orgId, id, region);
}

/**
 * The first `max` bytes of a body, and whether that was all of it. When it was not, `rest` is the
 * whole body again (what was read, then the remainder), so nothing is lost.
 */
async function readUpTo(body: ReadableStream<Uint8Array>, max: number): Promise<{ bytes: Uint8Array; rest: ReadableStream<Uint8Array> | null }> {
  const reader = body.getReader();
  const parts: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    parts.push(value); size += value.length;
    if (size > max) {
      const head = parts.slice();
      return { bytes: new Uint8Array(0), rest: new ReadableStream<Uint8Array>({
        start(ctl) { for (const p of head) ctl.enqueue(p); },
        async pull(ctl) { const r = await reader.read(); if (r.done) ctl.close(); else ctl.enqueue(r.value); },
        cancel(why) { return reader.cancel(why); },
      }) };
    }
  }
  const bytes = new Uint8Array(size);
  let at = 0;
  for (const p of parts) { bytes.set(p, at); at += p.length; }
  return { bytes, rest: null };
}

export async function forwardCreateToRegion(c: Context, origin: string, region?: string | null): Promise<Response> {
  // Never an in-process create (compat/core/dispatch.ts: the browsers service and its warm-pool fills,
  // the vendor layers). It carries no caller's credential and a dispatcher-local URL, so the hop reached
  // the other region as an unauthenticated `POST /`, which that region answers 404 "no such route":
  // Prod us-east 2026-12-07, every warm-pool fill. Refused here instead, naming the region; such a
  // caller makes its create in the region it means, at the API that serves it.
  if ((c.env as { __auth?: unknown } | undefined)?.__auth) {
    return c.json({
      error: `this create lands in region '${region ?? origin}', which this control plane does not serve, and an in-process create cannot be forwarded`,
      code: 'cross_region_in_process', ...(region ? { region } : {}),
    }, 409);
  }
  // From here the create is the other region's to make: a failure on the way back (a reset
  // fetch, a timeout) says nothing of whether it did, so it is never answered retryable
  // (createCommit.ts).
  markCreateSent(c);
  const url = new URL(c.req.raw.url);
  const headers = new Headers();
  c.req.raw.headers.forEach((v, k) => { if (!HOP_BY_HOP.has(k.toLowerCase())) headers.set(k, v); });
  headers.set(PROXY_HEADER, '1');
  headers.set('content-type', 'application/json');
  headers.delete('content-length');       // a re-encoded JSON body may differ in length
  // A browser or volume create's answer (a few KB) is asked for as it is, so its id can be read (rememberCreated).
  // The edge in front of this control plane still compresses what it sends the caller.
  const browserCreate = !!region && /^\/v1\/browsers\/?$/.test(url.pathname);
  // A volume's only for an org whose volumes follow placement: no one else's next call reads what is remembered.
  const volumeCreate = !!region && /^\/v1\/volumes(?:\/[^/]+)?\/?$/.test(url.pathname)
    && volumesFollowPlacementEnabled((c.get('auth') as AuthCtx | undefined)?.orgId);
  if (browserCreate || volumeCreate) headers.set('accept-encoding', 'identity');
  const upstream = await fetch(`${origin}${url.pathname}${url.search}`, {
    // The caller's own method: a create is a POST, but PUT /v1/volumes/{name} opens or makes one.
    method: c.req.method === 'PUT' ? 'PUT' : 'POST', headers, body: await c.req.text(), redirect: 'manual',
    // Preserve wire bytes with their Content-Encoding. Bun otherwise decodes
    // the body but retains the header, so the caller tries to decode it twice.
    decompress: false,
    // A caller that disconnects closes the hop too, so the owner region sees its
    // own request end: a browser create there stops and cleans up (browsers/service.ts
    // abandon) instead of making a browser no one can reach.
    signal: c.req.raw.signal,
  });
  const out = new Headers();
  upstream.headers.forEach((v, k) => { if (!HOP_BY_HOP.has(k.toLowerCase())) out.set(k, v); });
  out.set('x-pt-served-by', origin);
  // The owner region's API answered, so its handler (or its own safety net) recorded the create:
  // the net here must not add an unaudited_mutation row for it. A 5xx may be a gateway between
  // the regions that the owner never saw, so that one is still recorded here.
  if (upstream.status < 500) c.set('audited' as never, true as never);
  // The new browser's owner, remembered from its answer: a plain (unencoded) 2xx read whole up to
  // CREATED_BODY_MAX. Anything else streams on as it came, and the browser's first call discovers.
  if ((browserCreate || volumeCreate) && upstream.ok && upstream.body && !upstream.headers.has('content-encoding')) {
    const { bytes, rest } = await readUpTo(upstream.body, CREATED_BODY_MAX);
    if (rest) return new Response(rest, { status: upstream.status, headers: out });
    rememberCreated(region!, origin, bytes, (c.get('auth') as AuthCtx | undefined)?.orgId);
    return new Response(bytes, { status: upstream.status, headers: out });
  }
  return new Response(upstream.body, { status: upstream.status, headers: out });
}

/** How a forward treats the hop beyond the defaults (ownerRouter's forwardOpts). */
type ForwardOpts = {
  /**
   * Keep the caller's Content-Length on the way there and the owner's on the way back, for a body passed
   * through unchanged. A volume's files API reads it: a shared volume refuses a single PUT over 64 MiB
   * without one, and a block volume's write reserves its in-flight budget by it (64 MiB when absent).
   */
  keepLength?: boolean;
};

export async function forwardToRegion(
  c: Context, origin: string, signal?: AbortSignal,
  /** A body already read into memory (forwardRemembered), sent instead of streaming the original. */
  held?: { body: ArrayBuffer | undefined },
  opts: ForwardOpts = {},
): Promise<Response> {
  const src = c.req.raw;
  const url = new URL(src.url);
  const target = `${origin}${url.pathname}${url.search}`;

  const headers = new Headers();
  src.headers.forEach((v, k) => { if (!HOP_BY_HOP.has(k.toLowerCase())) headers.set(k, v); });
  headers.set(PROXY_HEADER, '1');
  const length = src.headers.get('content-length');
  if (opts.keepLength && length && /^\d+$/.test(length) && src.method !== 'GET' && src.method !== 'HEAD') headers.set('content-length', length);

  const init: RequestInit = {
    method: src.method,
    headers,
    signal,
    // GET/HEAD must not carry a body; everything else streams through.
    body: src.method === 'GET' || src.method === 'HEAD' ? undefined : held ? held.body : src.body,
    redirect: 'manual',
    decompress: false,
    // Required to stream a request body rather than buffering it.
    duplex: 'half',
  } as RequestInit & { duplex: 'half' };

  const upstream = await fetch(target, init);
  const out = new Headers();
  upstream.headers.forEach((v, k) => { if (!HOP_BY_HOP.has(k.toLowerCase())) out.set(k, v); });
  // So an operator reading a response can tell it travelled.
  out.set('x-pt-served-by', origin);
  // The bytes come back as the owner sent them (decompress: false), so its length still holds. Not for a
  // HEAD or a bodiless status, whose length describes a body that is not sent.
  const backLength = upstream.headers.get('content-length');
  if (opts.keepLength && backLength && upstream.body && src.method !== 'HEAD' && upstream.status !== 204 && upstream.status !== 304) out.set('content-length', backLength);
  return new Response(upstream.body, { status: upstream.status, headers: out });
}

/** Owner answers that a remembered route must re-check with the caller's own discovery. */
const OWNERSHIP_MISS = new Set([401, 403, 404]);

function regionRefusal(c: Context, d: Extract<ProxyDecision, { kind: 'unavailable' | 'ambiguous' | 'loop' }>, id: string): Response {
  const noun = isBrowserId(id) ? 'browser' : 'sandbox';
  if (d.kind === 'loop') {
    // Second hop and we still do not own it — a stale region map or a mis-tagged
    // host. Bouncing it back would loop two control planes until one fell over.
    return c.json({
      error: `sandbox ${id} routed here as region '${d.region}', which this control plane does not serve`,
      code: 'cross_region_loop',
    }, 502);
  }
  return c.json({
    error: d.kind === 'unavailable' ? `${noun} region could not be reached` : `${noun} has ambiguous regional ownership`,
    code: d.kind === 'unavailable' ? 'region_unavailable' : 'cross_region_ambiguous',
  }, d.kind === 'unavailable' ? 503 : 502);
}

/**
 * Deliver a request along a REMEMBERED route, then make sure memory did not
 * change the answer.
 *
 * The owner re-authenticates the caller, so a successful answer is final. A
 * 401/403/404 may mean this caller has no business with the sandbox, or that it
 * is gone. Either way the entry is dropped and this caller's own discovery
 * decides, which is what would have happened with nothing remembered:
 *   - the same owner again: the refusal was the owner's real answer, return it;
 *   - a different owner: deliver the held request there, once;
 *   - no owner for this caller: the local handler answers, as for any miss,
 *     with the original request body untouched (only a clone was read).
 */
async function forwardRemembered(c: Context, id: string, d: Extract<ProxyDecision, { kind: 'proxy' }>, next: Next): Promise<Response | void> {
  const src = c.req.raw;
  const held = { body: src.method === 'GET' || src.method === 'HEAD' || src.body === null ? undefined : await src.clone().arrayBuffer() };
  let first: Response;
  try {
    first = await forwardToRegion(c, d.origin, undefined, held);
  } catch {
    ownerOf.delete(id);
    return regionRefusal(c, { kind: 'unavailable' }, id);
  }
  if (!OWNERSHIP_MISS.has(first.status)) return first;
  ownerOf.delete(id);
  const again = await discoverOwner(id, src, myDatacenters() ?? []);
  if (again.kind === 'proxy' && again.origin === d.origin) return first;
  await first.body?.cancel();
  if (again.kind === 'proxy') return forwardToRegion(c, again.origin, undefined, held);
  if (again.kind === 'local') return next();
  return regionRefusal(c, again, id);
}

/** One router per id-addressed collection: the decision differs, the delivery does not. */
function ownerRouter(prefix: string, decide: (id: string, alreadyProxied: boolean, request: Request, c: Context) => Promise<ProxyDecision>,
  deliver: (c: Context, forward: () => Promise<Response | void>) => Promise<Response | void> = (_c, forward) => forward(),
  /** callerSignal: the hop ends when the caller goes (no idle timeout stands behind a long delivery). */
  forwardOpts: ForwardOpts & { callerSignal?: boolean } = {}) {
  return async (c: Context, next: Next): Promise<Response | void> => {
    const id = c.req.param('id');
    if (!id || !id.startsWith(prefix)) return next();
    if (!isProxyableRequest(c.req.raw)) return next();   // WS: served locally, fails legibly
    const d = await decide(id, c.req.header(PROXY_HEADER) === '1', c.req.raw, c);
    if (d.kind === 'local') return next();
    if (d.kind !== 'proxy') return regionRefusal(c, d, id);
    const res = await deliver(c, () => d.remembered ? forwardRemembered(c, id, d, next)
      : forwardToRegion(c, d.origin, forwardOpts.callerSignal ? c.req.raw.signal : undefined, undefined, forwardOpts));
    if (servedByOwner(res)) c.set('audited', true);
    return res;
  };
}

/**
 * Did the owner region answer this forwarded request itself?
 *
 * Then the owner's handler, or its own safety net, wrote the audit row
 * (browser.pause, sandbox.delete, …), and the request is marked audited here so
 * the /v1/* safety net (audit.ts auditSafetyNet) does not add a second,
 * `unaudited_mutation` one for the same action. Only forwardToRegion's answers
 * carry x-pt-served-by. A refusal of our own (regionRefusal), a forward that
 * threw, or the local handler (forwardRemembered's next(), which audits itself)
 * carry none. A 5xx that came back through the forward may be a gateway between
 * the regions that never reached the owner's API, so the net still records it:
 * at worst a second row for an owner that failed, never a missing one.
 */
function servedByOwner(res: Response | void): boolean {
  return res instanceof Response && res.headers.has('x-pt-served-by') && res.status < 500;
}

/**
 * Cross-region routing for /v1/sandboxes/:id/*. Sits in FRONT of the sandbox
 * routes so a request that landed on the wrong control plane is forwarded
 * before any handler tries to dial a host it is not allowed to reach
 * (invmAgent.ts refuses cross-region dials by design). No-op in a
 * single-region fleet: decideProxy() returns 'local' whenever myDatacenters()
 * is null.
 */
export const sandboxRegionRouter = ownerRouter('sbx_', decideProxy);

// browser → this region holds its row, remembered briefly. A browser never
// changes region and its row outlives a delete (deleted_at), so a hit stays
// true; a miss is never remembered here (ownerOf remembers the peer instead).
const browserHere = new Map<string, number>();

async function browserIsHere(browserId: string): Promise<boolean> {
  const expires = browserHere.get(browserId);
  if (expires && expires > Date.now()) return true;
  const rows = await db.execute(sql`SELECT 1 AS here FROM ${browsers} b WHERE b.id = ${browserId} LIMIT 1`) as unknown[];
  if (!rows.length) return false;
  if (browserHere.size >= REGION_CACHE_CAP) browserHere.clear();
  browserHere.set(browserId, Date.now() + PLACED_TTL_MS);
  return true;
}

/**
 * Where should this browser's request be served?
 *
 * The browsers table is regional, so a row here means the browser is here,
 * whatever its sandbox's host. A miss is not a fleet-wide 404: the browser may
 * live in another region, which a remembered discovery or a fresh one finds,
 * exactly as for a sandbox. A request that already hopped is served here, so
 * two control planes can never bounce it (the local handler answers 404).
 */
export async function decideBrowserProxy(browserId: string, alreadyProxied: boolean, request: Request): Promise<ProxyDecision> {
  const dcs = myDatacenters();
  if (!dcs || alreadyProxied || process.env.PT_REGIONAL_API !== '1') return { kind: 'local' };
  // Only a discovery after a local miss is remembered, so a remembered owner is never this region.
  const known = rememberedOwner(browserId);
  if (known && bodyIsHoldable(request)) return { kind: 'proxy', origin: known.origin, region: known.region, remembered: true };
  if (await browserIsHere(browserId)) return { kind: 'local' };
  return discoverOwner(browserId, request, dcs);
}

/**
 * Cross-region routing for /v1/browsers/:id/* (get, pause, resume, cdp-url,
 * save-profile, delete). Profiles (/v1/browsers/profiles…) are global and the
 * create is regionalCreate's, so neither is a brw_ id and both pass through.
 * A forwarded call waits as long as the owner's handler would hold it: resume
 * waits for Chromium for minutes, longer than this server's idle timeout.
 */
export const browserRegionRouter = ownerRouter('brw_', decideBrowserProxy, deliverLong);

/** Deliver a forward that may take longer than this server's idle timeout (a browser's resume, a volume's file transfer). */
async function deliverLong(c: Context, forward: () => Promise<Response | void>): Promise<Response | void> {
  const restore = suspendServerIdleTimeout(c.env, c.req.raw);
  try { return await forward(); } finally { restore(false); }
}

// volume (per org) → the public region the volume directory names for it, remembered
// briefly. A volume never changes region; a deleted one forwarded from memory is
// answered by its owner (404), as it would be here. Only a directory row (or a
// forwarded create's own answer, rememberCreated) is remembered, never its absence:
// a volume made a moment ago may not be in this database's directory yet.
const volumeHome = new Map<string, { region: string | null; here: boolean; expires: number }>();

function rememberVolumeHome(orgId: string, volumeId: string, region: string | null, here = false): void {
  if (volumeHome.size >= REGION_CACHE_CAP) {
    const now = Date.now();
    for (const [k, v] of volumeHome) { if (v.expires < now) volumeHome.delete(k); if (volumeHome.size < REGION_CACHE_CAP / 2) break; }
    if (volumeHome.size >= REGION_CACHE_CAP) volumeHome.clear();
  }
  volumeHome.set(`${orgId}:${volumeId}`, { region, here, expires: Date.now() + PLACED_TTL_MS });
}

/**
 * The org's volume as this control plane sees it: whether its own database
 * holds a row of it (a local volume always wins, and never leaves), else the
 * region the directory names. One read of this database (it carries the
 * directory: the global table in the home region, its replica elsewhere).
 * Null when neither knows it: not remembered, it may be a moment old.
 */
async function volumeHomeOf(orgId: string, volumeId: string): Promise<{ region: string | null; here: boolean } | null> {
  const hit = volumeHome.get(`${orgId}:${volumeId}`);
  if (hit && hit.expires > Date.now()) return hit;
  const rows = await db.execute(sql`
    SELECT (SELECT d.region FROM ${volumeDirectory} d
             WHERE d.volume_id = ${volumeId} AND d.org_id = ${orgId} AND d.deleted_at IS NULL
             LIMIT 1) AS region,
           EXISTS (SELECT 1 FROM ${volumes} v WHERE v.id = ${volumeId}) AS here
  `) as Array<{ region: string | null; here: boolean | string | null }>;
  const row = rows[0];
  const here = row?.here === true || row?.here === 't';
  const region = row?.region || null;
  if (!here && !region) return null;
  rememberVolumeHome(orgId, volumeId, region, here);
  return { region, here };
}

/**
 * Where should this volume's request be served?
 *
 * Local unless the org follows placement (flags.volumes_follow_placement) and
 * the volume directory names a region this control plane does not serve for a
 * volume it holds no row of. Never a request that already hopped (the owner's
 * handler answers it, 409 volume_in_other_region at worst, never a loop), an
 * in-process one (the volume S3 API's internalRequest: no credential to
 * forward), or a bare ADMIN_TOKEN (no org whose directory rows to read). A
 * single-region deployment never reads anything.
 */
export async function decideVolumeProxy(volumeId: string, alreadyProxied: boolean, request: Request, c?: Context): Promise<ProxyDecision> {
  if (!myDatacenters() || alreadyProxied || !VOLUME_ID_RE.test(volumeId) || internalAuth(request)) return { kind: 'local' };
  const auth = c?.get('auth') as AuthCtx | undefined;
  if (!auth?.orgId || isCrossOrgActor(auth) || !volumesFollowPlacementEnabled(auth.orgId)) return { kind: 'local' };
  const home = await volumeHomeOf(auth.orgId, volumeId);
  if (!home || home.here || !home.region) return { kind: 'local' };
  // The directory holds the public region (vol/directory.ts homeRegionOf); a datacenter name is mapped to its
  // region all the same, and a public key that names no datacenter comes back as it is.
  const region = publicRegionForDatacenter(home.region) ?? home.region;
  if (servedHere(region)) return { kind: 'local' };
  return { kind: 'proxy', origin: apiOriginForRegion(region), region };
}

/**
 * Cross-region routing for /v1/volumes/:id/* (get, patch, delete, files,
 * commits, tags, uploads, …) by volume id. A name (any ref that is not a
 * vol_ id) and the collection routes (create, list, s3-credentials, limits)
 * pass through: a name keeps its 409 volume_in_other_region, and a create is
 * regionalCreate's. A file transfer may outlast this server's idle timeout, so
 * the hop ends with the caller instead, and keeps the body's Content-Length.
 */
export const volumeRegionRouter = ownerRouter('vol_', decideVolumeProxy, deliverLong, { keepLength: true, callerSignal: true });
