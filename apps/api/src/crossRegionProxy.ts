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
// not given. Both control planes read the same Postgres, so the target reaches
// the same verdict on the same credential. If the credential was revoked
// between hops, the target rejects it — which is the correct answer.
//
// SCOPE: HTTP only. WebSocket and streaming upgrades are NOT tunnelled here —
// see the note on shouldProxy(). They need a socket-level relay, which is a
// separate piece of work; until it exists the client reaches those endpoints
// via the api_url it was given (regions.ts apiOriginForRegion), which is why
// that field ships first.

import type { Context } from 'hono';
import { db } from './db/client';
import { sql } from 'drizzle-orm';
import { sandboxes, hosts } from './db/schema';
import { myDatacenters, publicRegionForDatacenter, apiOriginForRegion, resolveRegionToDatacenters } from './regions';

/** Marks a request as already proxied, so two CPs cannot bounce it forever. */
export const PROXY_HEADER = 'x-pt-proxied';

/** Headers that describe THIS hop and must not be replayed to the next one. */
const HOP_BY_HOP = new Set([
  'connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization',
  'te', 'trailer', 'transfer-encoding', 'upgrade', 'host', 'content-length',
]);

export type ProxyDecision =
  | { kind: 'local' }
  | { kind: 'proxy'; origin: string; region: string }
  | { kind: 'loop'; region: string };

/**
 * Where should this sandbox's request be served?
 *
 * Returns 'local' whenever we cannot prove otherwise — an unknown sandbox, a
 * host with no region, or a single-region fleet. Proxying on a guess would turn
 * a 404 into a confusing round trip, and the dial guard downstream is the thing
 * that actually enforces correctness.
 */
// sandbox → the datacenter of the host that runs it, remembered briefly.
//
// This decision runs in FRONT of every /v1/sandboxes/:id/* request on a
// multi-region control plane, and from a US control plane the query behind it
// is a ~90 ms transatlantic round trip — paid before auth, before the handler,
// on every call. A sandbox never changes region (migration.ts refuses it), and
// a wrong "local" answer is not a security hole but a legible
// cross_region_dial error from invmAgent.ts, so a short memory is safe:
//   - placed sandbox → its host's region, held PLACED_TTL_MS;
//   - unplaced (pending, no host yet) → null, held UNPLACED_TTL_MS, because the
//     next call is likely the one right after placement.
// Bounded like every other in-process cache here.
const PLACED_TTL_MS = 30_000;
const UNPLACED_TTL_MS = 1_000;
const REGION_CACHE_CAP = 10_000;
const regionOf = new Map<string, { region: string | null; expires: number }>();

async function hostRegionOf(sandboxId: string): Promise<string | null> {
  const hit = regionOf.get(sandboxId);
  if (hit && hit.expires > Date.now()) return hit.region;
  const rows = await db.execute(sql`
    SELECT h.region AS host_region
      FROM ${sandboxes} s
      JOIN ${hosts} h ON h.id = s.host_id
     WHERE s.id = ${sandboxId}
     LIMIT 1
  `) as Array<{ host_region: string | null }>;
  const region = rows[0]?.host_region ?? null;
  if (regionOf.size >= REGION_CACHE_CAP) {
    const now = Date.now();
    for (const [k, v] of regionOf) { if (v.expires < now) regionOf.delete(k); if (regionOf.size < REGION_CACHE_CAP / 2) break; }
    if (regionOf.size >= REGION_CACHE_CAP) regionOf.clear();
  }
  regionOf.set(sandboxId, { region, expires: Date.now() + (region ? PLACED_TTL_MS : UNPLACED_TTL_MS) });
  return region;
}

/** Test-only. */
export function __resetProxyDecisionCacheForTests(): void { regionOf.clear(); }

export async function decideProxy(sandboxId: string, alreadyProxied: boolean): Promise<ProxyDecision> {
  const dcs = myDatacenters();
  if (!dcs) return { kind: 'local' };            // single-region: never proxy

  const hostRegion = await hostRegionOf(sandboxId);
  if (!hostRegion) return { kind: 'local' };     // unplaced or unknown → serve here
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

/** Forward an already-parsed create to the region that owns it.
 *
 *  A create cannot reuse forwardToRegion: by the time the region is known the
 *  handler has read the body and resolved the template, and the raw stream is
 *  spent. So the parsed body is re-encoded. The loop guard is the same header
 *  the per-sandbox proxy uses, and the target authenticates the caller's own
 *  credential exactly as it would a direct call.
 */
export async function forwardCreateToRegion(c: Context, origin: string, body: unknown): Promise<Response> {
  const url = new URL(c.req.raw.url);
  const headers = new Headers();
  c.req.raw.headers.forEach((v, k) => { if (!HOP_BY_HOP.has(k.toLowerCase())) headers.set(k, v); });
  headers.set(PROXY_HEADER, '1');
  headers.set('content-type', 'application/json');
  headers.delete('content-length');       // the re-encoded body is a different length
  const upstream = await fetch(`${origin}${url.pathname}${url.search}`, {
    method: 'POST', headers, body: JSON.stringify(body), redirect: 'manual',
  });
  const out = new Headers();
  upstream.headers.forEach((v, k) => { if (!HOP_BY_HOP.has(k.toLowerCase())) out.set(k, v); });
  out.set('x-pt-served-by', origin);
  return new Response(upstream.body, { status: upstream.status, headers: out });
}

export async function forwardToRegion(c: Context, origin: string): Promise<Response> {
  const src = c.req.raw;
  const url = new URL(src.url);
  const target = `${origin}${url.pathname}${url.search}`;

  const headers = new Headers();
  src.headers.forEach((v, k) => { if (!HOP_BY_HOP.has(k.toLowerCase())) headers.set(k, v); });
  headers.set(PROXY_HEADER, '1');

  const init: RequestInit = {
    method: src.method,
    headers,
    // GET/HEAD must not carry a body; everything else streams through.
    body: src.method === 'GET' || src.method === 'HEAD' ? undefined : src.body,
    redirect: 'manual',
    // Required to stream a request body rather than buffering it.
    duplex: 'half',
  } as RequestInit & { duplex: 'half' };

  const upstream = await fetch(target, init);
  const out = new Headers();
  upstream.headers.forEach((v, k) => { if (!HOP_BY_HOP.has(k.toLowerCase())) out.set(k, v); });
  // So an operator reading a response can tell it travelled.
  out.set('x-pt-served-by', origin);
  return new Response(upstream.body, { status: upstream.status, headers: out });
}
