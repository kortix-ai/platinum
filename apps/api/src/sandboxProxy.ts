import { reserveRequest } from './requestMeter';
import type { RequestReservation } from './requestBuffer';
import { createBackpressuredWriter } from './socketWrite';
import { acquireProxyResponse, acquireProxyWebSocket, acquireStaticStream, openTo, ProxyAdmissionRefused } from './proxyAdmission';
import { prepareGuestWebSocket, PREVIEW_WS_GUEST_TO_CLIENT_MAX_BYTES, type PreparedGuestWebSocket } from '../../edge/src/guestWebSocket';
import { createWsBudget, rateLimitedBudgetLog, WS_BUDGET_CEILING_BYTES, type WsBudget } from '../../edge/src/wsBudget';
import { appAuthority, appsDomain } from './appDomain';
import { appsEnabled, cfgBool, K } from './config';
// Sandbox-traffic gateway. Translates a public preview-URL request into a
// forwarded HTTP call to whichever sandbox host currently owns the sandbox.
// The point of running this on the CP is so that:
//
//  1. There's only ONE public hostname pattern for sandbox URLs
//     (`*.sbx.<your-domain>` → CP), regardless of how many sandbox hosts
//     you have, or which one currently owns a given sandbox.
//
//  2. A sandbox can move between hosts (migrate, restore-from-backup, etc.)
//     mid-session without changing its URL.
//
//  3. Sandbox hosts can keep `:80` firewalled to the CP IP only — they no
//     longer need to be on the public internet.
//
// Wire:
//   client → Caddy (:443, `*.sbx.<dom>`) → Bun CP → host.public_ip:80 → VM
//                                                   ^ private edge-proxy
// The CP → host leg crosses the public internet (the CP and its hosts are at
// different providers). With flags.edge_tls it goes to the edge's TLS port
// instead, pinned to the certificate that host published (edgeTls.ts).
//
// We forward to the same edge-proxy that single-box deploys already use, so
// HMAC token check (?t=…), public/private gating, exposed-port table, and
// WebSocket upgrade-handling all stay where they are. The CP just adds the
// host-routing layer in front.
//
// Implementation note: we use raw `Bun.connect` rather than `fetch` /
// `node:http`. The Bun-implemented HTTP clients exhibit a "Unable to
// connect" 502 short-circuit when called from inside a Bun.serve handler
// against an arbitrary IP — verified against a destination that the same
// code in a fresh `bun run` reaches just fine, and that `Bun.connect`
// from inside the same handler also reaches. Until that's fixed upstream,
// we open the TCP socket ourselves and speak HTTP/1.1 directly.

import { sql } from './db/client';
import * as dbClient from './db/client';
import { db } from './db/client';
import { sandboxes as sandboxesT } from './db/schema';
import { sql as sqlExpr } from 'drizzle-orm';
import { connect as bunTcpConnect } from 'bun';
import { previewRevocationDenial, type EarlyRevocation } from './previewRevocation';
import { extractPreviewToken, previewTokenSignedFor, verifyPreviewToken } from '../../edge/src/previewToken';
import { parseSandboxHost } from '../../edge/src/sandboxHost';
import { isPublicRegion } from './regions';
import { e2bDomainConfigured, matchE2bApiHost, matchE2bServiceHost, matchEnvdHost } from './compat/e2b/host';
import { normalizeCustomDomain } from './apps/domains';
import { forgetTlsRefusal, tlsOrgOf } from './apps/domainTls';
import { readDomains } from './apps/domainReads';
import { makeTurnstile } from './turnstile';
import { resolveRouteHintSecret } from '../../edge/src/routeHint';
import { classifyEdgeResponse, makeEdgeFailureWatch, EDGE_FAILURE_WINDOW_MS } from './edgeFailureWatch';
import { recordHostEvent } from './hostEvents';
import { capabilityLost } from './capabilityLoss';
import { hosts as hostsT } from './db/schema';
import { isPlatformSetCookie, stripPlatformCookies } from '../../edge/src/platformCookies';
import { previewTokenSecret } from './hmac';
import { edgeListenPort } from './edgePort';
import { ROUTES_BY_HOSTNAME, ROUTES_BY_SLUG } from './apps/routeSql';
import { eligible, isShunned, pick, shun } from './apps/spread';
import { APP_ACCESS_CHANGED, APP_DELETED, APP_TOKEN_HEADER, accessRule, appAccessOf, checkAppAccess, stripAccessCookies, type AppAccess } from './apps/access';
import { appRouteKey, cacheRoute, forgetAppRoute, forgetPreviewRoute, forgetRouteKey, forgottenSince, routeCache, routeQueries, routeReadSeq, routeShortId, routeShortIds, ROUTE_CACHE_MAX_ENTRIES, ROUTE_CACHE_TTL_MS, type RouteCacheEntry as CacheEntry } from './previewRouteCache';
import { clientIp, rateAllow, rateIpKey, rateRefund } from './rateLimit';
import { edgeLeg, noteEdgeTlsFailure, parseEdgeTlsPin, type EdgeTlsPin } from './edgeTls';
import { serveStaticSite, type StaticSiteRoute } from './apps/siteServe';
import { wakeElsewhere } from './apps/wakeElsewhere';
import { Visit } from './telemetry/requests';
import { telemetryOn } from './telemetry/store';
import { EDGE_TLS_HANDSHAKE_TIMEOUT_MS, EdgeTlsUnverified, handshakeFailure, pinnedTlsOptions, type EdgeLegTls } from '../../edge/src/guestWebSocket';

// Hostname suffix the gateway responds to. Set PT_SBX_DOMAIN=sbx.your.dom.
// Anything not ending with this suffix falls through to the normal API.
// Read on FIRST USE, not at module load.
//
// Captured at import, this became order-dependent in a way that only showed up
// under `bun test`: every test file shares one process, so whichever file
// imported this module first decided SBX_DOMAIN for all of them. A file that
// imported it before setting PT_SBX_DOMAIN left the domain empty, and
// matchSandboxHost then returned null for every host — silently turning the
// negative assertions in other files into vacuous passes and the positive ones
// into failures.
//
// Memoised on first call, so the cost is one read and production behaviour is
// unchanged (the env does not change within a process).
let _sbxDomain: string | null = null;
function sbxDomainValue(): string {
  if (_sbxDomain === null) {
    _sbxDomain = (process.env.PT_SBX_DOMAIN ?? '').toLowerCase().replace(/^\.+|\.+$/g, '');
  }
  return _sbxDomain;
}
/** Test-only: drop the memo so a suite can set the env and re-read it. */
// A streamed response body is aborted with a one-line string, not the Error: Bun.serve prints a
// body stream's error itself (its error() handler is not called), and an Error prints with a source
// excerpt, nine log lines per truncated response (prod 2026-11-15: 24 in 6 h at
// sandboxProxy.ts:1575, each a block of code lines in Better Stack). The client sees the same abort
// (ECONNRESET) either way.
export function bodyAbortReason(tag: string, reason: unknown, upstream: string): string {
  const why = reason instanceof Error ? reason.message : String(reason);
  return `[${tag}] response body aborted: ${why.replace(/\s+/g, ' ').slice(0, 200)} (upstream ${upstream})`;
}

export function __resetSbxDomainForTests(): void { _sbxDomain = null; }

// Where each sandbox host's edge-proxy lives: PT_EDGE_PORT, default :80
// (edgePort.ts; /install.sh writes the same port into each host's edge env).
const EDGE_PORT = edgeListenPort();
// Set by the host edge on every response it generates itself (apps/edge/src/verdict.ts).
export const EDGE_VERDICT_HEADER = 'x-pt-edge-verdict';
/** Positive edge protocol proof required before HTTP request metering. */
const EDGE_SERVED_HEADER = 'x-pt-edge-served';
let ambiguousLegacyEdgeResponses = 0;
let activeTcpForwards = 0;
// Forwards whose upstream socket is paused because their client stopped reading.
let pausedTcpForwards = 0;
export const sandboxProxyMeteringDiagnostics = () => ({
  ambiguousLegacyEdgeResponses,
  activeTcpForwards,
  pausedTcpForwards,
  routeCacheEntries: routeCache.size,
  activityEntries: lastActivityWrite.size,
});

export function sandboxDomainConfigured(): string { return sbxDomainValue(); }

// Match `Host: <port>-<shortid>[.<region>].<SBX_DOMAIN>`. Returns parsed parts or null.
// `shortid` is the lowercase tail of `sbx_<ulid>` — the same shape the
// existing edge-proxy uses.
export function matchSandboxHost(hostHeader: string): { port: number; shortId: string } | null {
  if (!sbxDomainValue()) return null;
  const host = hostHeader.toLowerCase().split(':')[0]; // strip :port if any
  if (!host.endsWith('.' + sbxDomainValue())) return null;
  return parseSandboxHost(host);
}

// ── EXPERIMENTAL on-demand apps (flags.apps_enabled) ────────────────────────
// An app has a STABLE URL `<slug>.<apps domain>` (appDomain.ts) that resolves to whichever
// sandboxes serve the app now (app_vms) — so a blue-green redeploy flips the
// VMs without changing the URL. Of several, each request goes to one (apps/spread.ts).
// A port beside its main one has `<slug>--<name>.<apps domain>`. This is the ONLY
// net-new routing piece: we resolve slug → current sandbox, then reuse the
// exact same buildRouteHint + forward/WS path below. The edge is UNCHANGED (it
// just receives a valid signed hint). Fires only under the apps domain, so no
// sandbox URL ever matches here. Delete this block + the matchAppHost calls in
// the two entry points to remove.
export function matchAppHost(hostHeader: string): { slug: string } | null {
  const domain = appsDomain();
  if (!domain) return null;
  const host = hostHeader.toLowerCase().split(':')[0]!;
  if (!host.endsWith(`.${domain}`)) return null;
  const slug = host.slice(0, -(domain.length + 1));
  // Single DNS label: no further dots.
  return /^[a-z0-9][a-z0-9-]*$/.test(slug) ? { slug } : null;
}

// Edge-facing Host for an app route. The host edge's parseHost ONLY accepts the
// `<port>-<shortid>.<SBX_DOMAIN>` sandbox format and 404s ('host-format') on the
// `<slug>.apps.<domain>` app host BEFORE it ever reads the signed x-pt-route
// hint — so forwarding the original app Host makes every app URL 404 at the edge
// even though the hint carries a valid route. Rewrite the forwarded Host to the
// app's live sandbox in sandbox-preview shape (port = the app's fixed port from
// route.exposedPorts, shortId = the sbx_<ulid> tail) so parseHost succeeds with
// the right port; the CP-signed hint still supplies internalIp/exposures. Only
// used for app routes; sandbox routes keep their original Host verbatim.
function edgeHostForApp(route: RouteRow): string {
  const port = route.exposedPorts[0] ?? 1;
  const shortId = route.sbxId.replace(/^sbx_/, '').toLowerCase();
  // The edge reads the first label only. With app URLs on and previews off there is no preview domain.
  return `${port}-${shortId}.${sbxDomainValue() || 'aec.local'}`;
}

// Resolve <slug> → a sandbox that serves the app now, as a RouteRow. One query,
// same 1 s cache as sandbox routes; the app's fixed port overrides exposedPorts
// so the edge forwards to the right in-guest port regardless of what the VM
// registered. Returns null when the app/slug is unknown or has no live VM yet.
// A static release has no VM: its route carries `staticSite` and is served here
// (apps/siteServe.ts), never sent to an edge.
//
// `label` is a slug, or <slug>--<name> for another port of that app. An app's other port has no route of its own: it is
// the app's, read and forgotten with it, so its visitors cost no query more and a change to the app reaches them too.
async function lookupAppRoute(label: string, missKey?: string, not?: string): Promise<RouteRow | null> {
  // flags.apps_enabled (and the org's grant) gate routing too, not
  // only the /v1/apps API: an app created while the feature was on kept
  // serving its slug after it was turned off (review 2026-11-16). Off, an app
  // host is a 404 without a database read.
  if (!cfgBool(K.APPS_ENABLED)) return null;
  const at = label.lastIndexOf('--');
  // Slugs could have a "--" once (api/apps.ts), and an app that has one keeps its address. Where this process has seen
  // it, that is what is asked for, as for any other slug.
  if (at > 0 && !routeCache.get(appRouteKey(label))?.row) {
    const app = await appRoute(label.slice(0, at), missKey), name = label.slice(at + 2);
    if (app?.ports && Object.hasOwn(app.ports, name)) {
      if (!appsEnabled(app.orgId)) return null;
      const port = app.ports[name]!;
      return { ...oneOf(app, not, port), ...onPort(port), publicHost: appAuthority(label) };
    }
  }
  const row = await appRoute(label, missKey);
  if (!row || !appsEnabled(row.orgId)) return null;
  return oneOf(row, not);
}

function appRoute(slug: string, missKey?: string): Promise<RouteRow | null> | RouteRow | null {
  const key = appRouteKey(slug);
  const c = routeCache.get(key);
  return c && c.until > Date.now() ? c.row : budgetedRouteQuery(key, missKey, () => queryAppRoute(slug, key, c));
}

/** The VM of an app a request goes to, on its main port or on `port`: the only one, or one of several. */
function oneOf(row: RouteRow, not?: string, port = row.exposedPorts[0]!): RouteRow {
  if (!row.vms) return row;
  // Not the one this request could not reach, nor one this process just could not, while there is another.
  const others = row.vms.filter((v) => v.sbxId !== not);
  const reached = others.filter((v) => !isShunned(v.sbxId, port));
  return pick(reached.length ? reached : others.length ? others : row.vms, openTo);
}

async function queryAppRoute(slug: string, key: string, c: RouteCacheEntry | undefined, again = 3): Promise<RouteQueryResult> {
  const now = Date.now();
  const readSeq = routeReadSeq();
  // Every claimant's rows, not the first, so an ambiguous slug is DETECTABLE rather than silently
  // resolved. `apps` used to be unique only on (org_id, slug) — per-org, not
  // global (see apps/schema.ts `apps_org_slug_uniq`) — but this hostname carries
  // no org, so two orgs could both own `myapp` and `myapp.apps.<domain>` had to
  // pick one.
  //
  // It was not picking at random, which would at least have been noisy: with
  // LIMIT 1 the planner served the row straight out of that index, and the index
  // is ordered by (org_id, slug), so the LOWEST org_id won every time. Org ids
  // are time-ordered ULIDs, so the OLDER org deterministically and permanently
  // captured a newer org's slug (measured 20/20). Slugs are caller-chosen and
  // the create path only rejected duplicates within an org, so this was squattable
  // rather than accidental. App routes are forced public:true below, so the
  // hijacker's VM would serve the victim's hostname with no token at all, and
  // receive the victim's visitors' cookies.
  //
  // Refusing to route an ambiguous slug is the fail-closed answer: the victim
  // gets a clean 404 instead of a silent MITM. The database now holds one live
  // app per slug across orgs (apps_live_slug_uniq, migrations/2026-12-21), so
  // this is the backstop, not the rule.
  let rows: any;
  try {
    rows = await sql(ROUTES_BY_SLUG, slug);
  } catch (e) {
    // An app last known to be public keeps serving, as a sandbox route does: it is
    // the public face of a customer's deployment, and a DB stall must not take it
    // down. A protected one answers 503 instead: a stale rule would let in whoever
    // the owner has since shut out.
    //
    // A route forgotten before or during this read is never served stale, so a
    // change made on this process, or announced to it (apps/accessChange.ts), wins
    // over the fallback. What is left, and accepted: an app made private elsewhere
    // just before the database stopped answering, on a process that missed the
    // notification, stays open there until the database answers, and for at most
    // ROUTE_STALE_MAX_MS after that process last read it as public.
    const last = c?.row;
    if (last?.appAccess?.mode === 'public' && !forgottenSince(last.appAccess.appId, readSeq) && !routeShortIds(last).some((id) => forgottenSince(id, readSeq))) {
      return { row: serveStaleRoute(key, c, e), miss: false };
    }
    throw new RouteUnavailableError(`${key}: ${(e as any)?.message ?? e}`);
  }
  // A VM that is there is asked for before the LIMIT, not as an afterthought: only a
  // claimant that can actually SERVE counts as a claimant. Without it, an org
  // whose sandbox was deleted still holds a row here — its app row outlives the
  // VM, and org soft-delete writes org_tombstones without touching `apps` — so
  // a corpse would make a live app on the same slug refuse to route, taking
  // down the one tenant who did nothing wrong. Refusing on a genuine two-live-
  // claimant tie is the security property; refusing because of a dead row is
  // just an outage. Where nobody serves, an app that should has a row too, with
  // no VM in it, and its address says 503.
  const serving = rows.filter((r: any) => r.sbx_id || r.site_id);
  if (serving.length) rows = serving;
  if (rows.some((r: any) => r.app_id !== rows[0].app_id)) {
    console.error(`[app-route] REFUSING ambiguous slug ${JSON.stringify(slug)} — claimed by more than one app; routing nowhere until it is resolved`);
    cacheRoute(key, { row: null, until: now + ROUTE_CACHE_TTL_MS }, readSeq);
    return { row: null, miss: false };
  }
  const row = overVms((rows as any[]).map((r) => ({ ...appVisitOf(r), publicHost: appAuthority(slug) })));
  // What serves it, or who may open it, changed while this was being read: read again, as for a custom domain. The
  // route from before is not taken along: the next read could not tell that it was forgotten, and would fall back to it.
  if (forgottenSince(key, readSeq) || (row && (routeShortIds(row).some((id) => forgottenSince(id, readSeq)) || forgottenSince(row.appAccess!.appId, readSeq)))) {
    if (!again) throw new RouteUnavailableError(`${key}: changed each time it was read`);
    return queryAppRoute(slug, key, undefined, again - 1);
  }
  cacheRoute(key, { row, until: now + ROUTE_CACHE_TTL_MS }, readSeq);
  return { row, miss: !row };
}

/**
 * A VM, or a static site, as a visitor of its app reaches it, whatever name they came by: with the app's gate.
 * appRouteOf leaves that out: probeAppVm's health check is not a visitor.
 */
const appVisitOf = (r: any) => ({
  ...appRouteOf(r, Number(r.app_port)), ...(r.app_ports ? { ports: r.app_ports } : {}), release: Number(r.release ?? 0), well: r.well === true, stopped: r.app_stopped === true, appAccess: appAccessOf(r),
  ...(r.site_id ? { sbxId: '', staticSite: { siteId: r.site_id, orgId: r.org_id, spa: r.spa === true } } : {}),
});

/** One route for the VMs that serve an app: to the only one, or to each it may choose from; null for none. */
function overVms(all: (RouteRow & { well: boolean })[]): RouteRow | null {
  const vms = eligible(all);
  const each = vms.length > 1 ? vms.map((v) => ({ ...v, among: vms.length })) : vms;
  return each.length > 1 ? { ...each[0]!, vms: each } : each[0] ?? null;
}

/** The one port of a VM its edge lets an app's visitor through to. */
const onPort = (port: number) => ({ exposedPorts: [port], exposures: { [String(port)]: { public: true, has_token: false } } });

// A VM as an app serves from it: one fixed port, public (apps are public by
// default). A visitor wakes it only while the app sleeps when idle and its owner
// has not stopped it; /resume asks the app again (apps/sleep.ts), and its credit.
function appRouteOf(r: any, port: number): RouteRow {
  return {
    sbxId: r.sbx_id ?? '',
    publicIp: r.public_ip,
    state: r.state,
    internalIp: r.internal_ip,
    orgId: r.org_id, userId: r.user_id ?? null, internalOrg: r.internal_org === true,
    ...onPort(port),
    deleted: !!r.deleted_at,
    autoResume: r.app_sleep > 0 && r.app_stopped !== true,
    hostUnavailable: r.host_unavailable === true,
    edgeTls: parseEdgeTlsPin(r.edge_tls),
  };
}

/** It sleeps, and no edge can wake it for a visitor: this process has it woken on another host (apps/wakeElsewhere.ts). */
const asleepAway = (route: RouteRow): boolean => route.hostUnavailable === true && route.autoResume && route.state !== 'running';
/** A visit to an app that is judged once more: to go to another VM of it, or because its VM was just woken for it on another host. */
type Again = {
  /** The app that let it in: the name it came by may be another app's by now. */
  appId: string; orgId: string;
  /** Its Authorization was for that app's gate, and stays with this hop whatever the gate says now. */
  dropAuthorization: boolean;
  /** What it is told when there is nothing to send it to. */
  answer: () => Response;
  /** The VM that did not answer it. Another one is tried once. */
  tried?: string;
  woken?: boolean;
};
/** Nothing at this name is for it: no app or another one, or the app has no other VM. */
const notForIt = (again: Again, route: RouteRow | null): boolean =>
  !route || route.orgId !== again.orgId || route.appAccess?.appId !== again.appId || (again.tried !== undefined && route.sbxId === again.tried);

// ── custom domains for apps (apps/domains.ts) ───────────────────────────
// A verified hostname of the customer's own resolves to its app's live release the
// way <slug>.<apps domain> does, through the same cache, hint and edge. Only a
// Host that is none of ours is a candidate: the API's own names, previews, app
// hosts, e2b hosts, IPs and names no one owns never reach this lookup.
//
// HOW LONG A DOMAIN OUTLIVES ITS DELETION (or suspension, or its app's). On the
// process that made the change: not at all. On any other: a request is never
// routed on a read that began more than ROUTE_CACHE_TTL_MS (1 s) ago, whether or
// not the database answers, and usually for milliseconds (apps/accessChange.ts
// tells it). An open WebSocket is closed when it is told, else by the next
// APP_ACCESS_SWEEP (5 s); while the database does not answer nobody can say the
// domain is gone, and open sockets stay. A response already streaming is not cut.
// Each is measured from when the change is in the database this process reads:
// a region reading a copy adds its replication lag. Two processes prove it:
// apps/customDomainIngress.int.test.ts.

/** The canonical custom-domain hostname a Host header names, or null when it cannot be one. */
export function customDomainOf(hostHeader: string): string | null {
  const raw = hostHeader.trim();
  if (!raw || raw.startsWith('[')) return null;
  const host = raw.replace(/:\d*$/, '');
  if (!host || host.includes(':')) return null;
  if (matchProxyHost(host) || matchEnvdHost(host) || matchE2bApiHost(host) || matchE2bServiceHost(host)) return null;
  const n = normalizeCustomDomain(host);
  return n.ok ? n.hostname : null;
}

const customKey = (hostname: string) => 'custom:' + hostname;

/**
 * What custom domains may take of the database. Their hostnames come from
 * strangers and their reads run on the API's own pool, so a slow table must not
 * hold more of it than this many connections, each for DOMAIN_READ_MS at most.
 * Whoever gets no turn, or no answer, in time gets a 503.
 */
const domainReads = makeTurnstile({ atOnce: 2, waiting: 64, waitMs: 1000 });

async function lookupCustomDomainRoute(hostname: string, missKey?: string, not?: string): Promise<RouteRow | null> {
  if (!cfgBool(K.APPS_ENABLED)) return null;
  const key = customKey(hostname);
  const c = routeCache.get(key);
  const row = c && c.until > Date.now() ? c.row : await budgetedRouteQuery(key, missKey, () => queryCustomDomainRoute(hostname, key));
  return row && appsEnabled(row.orgId) ? oneOf(row, not) : null;
}

/**
 * Unlike a sandbox's or a slug's, a custom domain's route has no last-known-good
 * fallback: the hostname belongs to someone else, who may have deleted it here
 * or on another control plane since. When the database cannot say who holds it
 * now, nobody is served it (503, retry).
 */
async function queryCustomDomainRoute(hostname: string, key: string): Promise<RouteQueryResult> {
  for (let attempt = 0; attempt < 3; attempt++) {
    // Both from when the read begins, not from when it queued.
    let now = 0, readSeq = 0;
    let row: RouteRow | null;
    try { row = await domainReads.run(() => { now = Date.now(); readSeq = routeReadSeq(); return readCustomDomainRoute(hostname); }); }
    catch (e) { throw new RouteUnavailableError(String((e as any)?.message ?? e)); }
    // As old as a cached one may get before it even arrived: it may be from before a delete.
    if (Date.now() - now >= ROUTE_CACHE_TTL_MS) break;
    // The hostname, its VM or who may open the app changed while this was being read: read again.
    if (forgottenSince(key, readSeq) || (row && (routeShortIds(row).some((id) => forgottenSince(id, readSeq)) || forgottenSince(row.appAccess!.appId, readSeq)))) continue;
    cacheRoute(key, { row, until: now + ROUTE_CACHE_TTL_MS }, readSeq);
    return { row, miss: !row };
  }
  throw new RouteUnavailableError(`${hostname} kept changing while its route was read, or the database took too long to answer`);
}

async function readCustomDomainRoute(hostname: string): Promise<RouteRow | null> {
  // At most one verified or active row per hostname (app_custom_domains_verified_hostname_uniq), so one app.
  const rows = await readDomains((tx) => tx(ROUTES_BY_HOSTNAME, hostname));
  return overVms(rows.map((r) => ({ ...appVisitOf(r), publicHost: hostname, customHost: hostname, ...(r.redirect_to ? { redirectTo: r.redirect_to as string } : {}) })));
}

/**
 * A request that came by the front proxy's site for customers' hostnames
 * (server.ts, x-pt-custom-site): null when its Host is a custom domain that
 * routes, to be proxied; else the answer. 404 for any other name, pending and
 * suspended ones and Apps off included; 503 when it could not be looked up in
 * time. Never the API: whoever asks here is a visitor of somebody's site.
 */
export async function customSiteRefusal(hostHeader: string, headers: Headers): Promise<Response | null> {
  const hostname = customDomainOf(hostHeader);
  try {
    const route = hostname && await lookupCustomDomainRoute(hostname, previewMissKey(previewClientKey(headers)));
    return route ? null : notFound('no-such-app', 404, 'Nothing is served at this address.');
  } catch (e) {
    if (e instanceof RouteUnavailableError) return routeUnavailable(e);
    throw e;
  }
}

/**
 * Whether the on-demand TLS edge may get a certificate for this name: a
 * verified or active custom domain of a live app in an org with apps on.
 */
export async function customDomainTlsAllowed(domain: string): Promise<boolean> {
  const hostname = cfgBool(K.APPS_ENABLED) ? customDomainOf(domain) : null;
  const org = hostname ? await tlsOrgOf(hostname) : null;
  return org !== null && appsEnabled(org);
}

/**
 * `appId`'s custom domain changed here, and it has committed: the next request
 * reads the hostname again, and that app's open WebSockets on it are closed.
 * Only that app's: another may hold the hostname by now, and what is deleted may
 * be a claim that never served. This process only: a write goes through
 * apps/accessChange.ts, which tells the others.
 */
export function evictCustomDomainRoute(hostname: string, appId: string): void {
  forgetCustomDomain(hostname);
  for (const ws of socketsOn(hostname)) if (ws.data.appId === appId) closeForGrant(ws, DOMAIN_GONE);
}
/** Another control plane changed this custom domain: read it again, and close the sockets here it no longer lets in. */
export async function refreshCustomDomain(hostname: string): Promise<number> {
  forgetCustomDomain(hostname);
  return rejudgeAppSockets([...new Set(socketsOn(hostname).map((ws) => ws.data.appId!))]);
}
function forgetCustomDomain(hostname: string): void {
  forgetRouteKey(customKey(hostname));
  forgetTlsRefusal(hostname);
}

/** The app a proxied Host names: by its slug, or by a custom domain of its own. */
type AppTarget = { slug: string; custom?: undefined } | { custom: string; slug?: undefined };
function appTargetOf(hostHeader: string): AppTarget | null {
  const bySlug = matchAppHost(hostHeader);
  if (bySlug) return bySlug;
  if (matchSandboxHost(hostHeader)) return null;
  const custom = customDomainOf(hostHeader);
  return custom ? { custom } : null;
}
const lookupAppTarget = (t: AppTarget, missKey?: string, not?: string): Promise<RouteRow | null> =>
  t.custom !== undefined ? lookupCustomDomainRoute(t.custom, missKey, not) : lookupAppRoute(t.slug, missKey, not);

export type AppProbe =
  /** The app answered with this HTTP status. */
  | { kind: 'answered'; status: number }
  /** Nothing in the VM answered on the port. The edge cannot tell a refusal from a VM out of reach. `asked: false`: it had no VM to ask. */
  | { kind: 'no_answer'; detail: string; asked?: false }
  /** This control plane could not reach the VM's host: says nothing about the app. */
  | { kind: 'unreachable'; detail: string };

/**
 * One GET to the app in VM `sbxId`, along the path a visitor's request takes:
 * this control plane to the host edge with a signed hint, then into the guest
 * on its own address. An app that listens on loopback only answers a check run
 * inside its guest and no visitor at all. The VM need not be the live one, and
 * the request is neither metered nor counted as activity: it never wakes a
 * sleeping app, nor keeps one awake.
 */
export async function probeAppVm(sbxId: string, o: { port: number; path: string; host: string; timeoutMs?: number }): Promise<AppProbe> {
  const rows = await sql`
    SELECT s.id AS sbx_id, h.public_ip, s.state, s.internal_ip, s.org_id, s.created_by AS user_id,
           s.deleted_at, h.metadata->'edgeTls' AS edge_tls
      FROM sandboxes s LEFT JOIN hosts h ON h.id = s.host_id WHERE s.id = ${sbxId}` as any[];
  const route = rows[0] ? { ...appRouteOf(rows[0], o.port), publicHost: o.host } : null;
  if (!route || route.deleted) return { kind: 'no_answer', detail: 'the VM no longer exists', asked: false };
  if (!route.publicIp) return { kind: 'unreachable', detail: 'the VM has no host yet' };
  const path = encodeURI(decodeURISafe(o.path.startsWith('/') ? o.path : `/${o.path}`));
  const r = await askEdge(route, o.host, path, o.timeoutMs ?? 8000);
  if (r.kind === 'refused') {
    if (r.detail.startsWith('upstream-') && r.detail !== 'upstream-not-guest') return { kind: 'no_answer', detail: r.detail };
    return NO_VM.includes(r.detail) ? { kind: 'no_answer', detail: r.detail, asked: false } : { kind: 'unreachable', detail: r.detail };
  }
  if (r.kind !== 'timeout') return r;
  // Nothing came back in time: a hung app, or a hung edge? A port it does not
  // expose is refused by the edge itself, without dialling the guest.
  const edge = await askEdge({ ...route, exposedPorts: [], exposures: {} }, o.host, '/', 3000);
  return edge.kind === 'refused'
    ? { kind: 'no_answer', detail: `no response within ${Math.round((o.timeoutMs ?? 8000) / 1000)} s` }
    : { kind: 'unreachable', detail: 'the VM\'s host did not answer' };
}

/**
 * What the edge says when it finds no VM that runs. Any verdict but these, and an `upstream-` one (it dialled the guest
 * and got nothing it could use), is about the edge itself: too busy, a route it could not check.
 */
const NO_VM = ['not-running', 'auto-resume-disabled', 'no-such-sandbox', 'sandbox-not-running'];

/** One GET through `route`'s host edge, told apart by who answered it. `refused`: the edge itself, with its verdict. */
async function askEdge(route: RouteRow, publicHost: string, path: string, timeoutMs: number): Promise<AppProbe | { kind: 'refused'; detail: string } | { kind: 'timeout' }> {
  const leg = edgeLeg(route, EDGE_PORT);
  if (leg.scheme === 'refused') return { kind: 'unreachable', detail: leg.reason };
  const headers: Record<string, string> = {
    host: edgeHostForApp(route),
    'user-agent': 'platinum-health-check', accept: '*/*',
    'x-forwarded-host': publicHost, 'x-forwarded-proto': 'https', connection: 'close',
    [NOT_ACTIVITY_HEADER]: 'none',
  };
  const hint = await buildRouteHint({ ...route, autoResume: false });
  if (hint) { headers['x-pt-route'] = hint.payload; headers['x-pt-route-sig'] = hint.sig; }
  const timing: { connectedAt?: number } = {};
  const signal = AbortSignal.timeout(timeoutMs);
  let guestAnswered = false;
  try {
    const res = await forwardOverTcp({
      hostname: route.publicIp!, port: leg.port, ...(leg.scheme === 'tls' ? { tls: leg.tls } : {}),
      requestMethod: 'GET',
      reqBytes: new TextEncoder().encode(`GET ${path} HTTP/1.1\r\n${Object.entries(headers).map(([k, v]) => `${k}: ${v}\r\n`).join('')}\r\n`),
      reqBodyBytes: null, signal, timing,
      onServed: () => { guestAnswered = true; },
      // Called for any answer the edge did not mark as its own: an edge too old to mark a guest's.
      onActivity: () => { guestAnswered = true; },
    });
    void res.body?.cancel().catch(() => {});
    if (guestAnswered) return { kind: 'answered', status: res.status };
    const verdict = res.headers.get(EDGE_VERDICT_HEADER);
    if (verdict && verdict !== 'route-lookup-unavailable') return { kind: 'refused', detail: verdict };
    if (signal.aborted && timing.connectedAt !== undefined) return { kind: 'timeout' };
    return { kind: 'unreachable', detail: verdict ?? `the host answered ${res.status}` };
  } catch (e: any) {
    if (signal.aborted && timing.connectedAt !== undefined) return { kind: 'timeout' };
    return { kind: 'unreachable', detail: String(e?.message ?? e).slice(0, 200) };
  }
}
const decodeURISafe = (s: string): string => { try { return decodeURI(s); } catch { return s; } };

// True when the Host header is a proxied host — either a sandbox preview URL
// (<port>-<shortid>.<domain>) OR an app URL (<slug>.apps.<domain>). server.ts
// dispatches to the proxy on this; the app arm only adds the .apps. suffix.
export function matchProxyHost(hostHeader: string): boolean {
  return !!matchAppHost(hostHeader) || !!matchSandboxHost(hostHeader);
}

// Cache the (shortId → host public IP) mapping briefly so a burst of
// requests doesn't hammer Postgres. 1 s TTL is plenty — host moves are rare
// and a slightly stale answer just means one extra round-trip on the next
// req when the cache flushes.
type RouteRow = {
  /** App routes: '' for a static site, and for an app that has no VM now. */
  sbxId: string; publicIp: string | null; state: string | null;
  internalIp: string | null; orgId: string; userId: string | null;
  internalOrg: boolean;
  exposedPorts: number[]; exposures: Record<string, { public: boolean; has_token: boolean }>;
  deleted: boolean;
  // May the host edge wake this sandbox for an inbound request when it is
  // stopped? Forwarded in the route hint; the CP's /resume enforces it too.
  autoResume: boolean;
  /** App routes: its host is silent, or takes no VM. */
  hostUnavailable?: boolean;
  /** App routes: its owner stopped the app. */
  stopped?: boolean;
  /** App routes: the hostname its visitors use, which the app is told is its own. */
  publicHost?: string;
  /** App routes: who may open it (apps/access.ts), judged before anything is forwarded. */
  appAccess?: AppAccess;
  /** App routes: its ports beside the one in exposedPorts, by name (ReleaseConfig.ports). */
  ports?: Record<string, number>;
  /** App routes: the VMs one of which each request goes to, when there is more than one (lookupAppRoute). */
  vms?: RouteRow[];
  /** App routes: the number of the release that answers. */
  release?: number;
  /** App routes: how many VMs this one was picked from; absent for the only one. */
  among?: number;
  /** Custom-domain routes: the hostname. Its sockets are held to it as well as to the app's rule. */
  customHost?: string;
  /** Custom-domain routes: the app's other hostname its visitors are sent to. */
  redirectTo?: string;
  /** App routes: the live release is a static site, served by this process (no VM, no edge). */
  staticSite?: StaticSiteRoute;
  // The host edge's published certificate for this CP's TLS leg (edgeTls.ts), if any.
  edgeTls?: EdgeTlsPin | null;
};
// The cache, and how a lifecycle write drops a sandbox from it: previewRouteCache.ts.
type RouteCacheEntry = CacheEntry<RouteRow>;
export { ROUTE_CACHE_TTL_MS, ROUTE_CACHE_MAX_ENTRIES };

// What users get from each host edge (edgeFailureWatch.ts, kortix-ai/platinum#3249).
// A host edge that fails real previews across several sandboxes raises one
// error event, `edge_preview_failing`, which alert-cron pages on. The event is
// keyed to the host by its public address: the route carries no host id.
const edgeFailureWatch = makeEdgeFailureWatch({
  report: (r) => {
    console.error(`[sbx-proxy] host edge ${r.edge} failed ${r.failed} of ${r.failed + r.served} previews for ${r.sandboxes} sandboxes in ${Math.round(r.windowMs / 1000)} s`);
    void (async () => {
      try {
        const [row] = (await db.select({ id: hostsT.id }).from(hostsT).where(sqlExpr`${hostsT.publicIp} = ${r.edge}`).limit(1)) as Array<{ id: string }>;
        if (!row) return;
        recordHostEvent({
          hostId: row.id, kind: 'edge_preview_failing', severity: 'error',
          // The window, not the spread: a hang releases every held request at once
          // when the edge restarts, and the spread then reads "0 s" (#3249 fault test).
          message: `host edge failed ${r.failed} of ${r.failed + r.served} preview requests for ${r.sandboxes} sandboxes within ${EDGE_FAILURE_WINDOW_MS / 1000} s: `
            + 'no response head from the edge, or 503 route-lookup-unavailable. Every preview on this host may be down; '
            + 'the host edge watchdog restarts a hung edge on its own (infra/scripts/edge-watchdog.sh), else infra/restart-edge-proxy.sh',
          context: { edge: r.edge, failed: r.failed, served: r.served, sandboxes: r.sandboxes, windowMs: r.windowMs },
        });
      } catch (e: any) { console.warn(`[sbx-proxy] edge failure event: ${e?.message ?? e}`); }
    })();
  },
});

/**
 * Drop a sandbox's cached route now, after a committed write that changes what
 * the route grants: a port exposed, flipped public/private, or unexposed (whose
 * generation bump is what kills every earlier preview token).
 *
 * The hint this CP signs carries the route's exposures, and the host edge checks
 * a token's generation against them. A route cached before an unexpose kept a
 * revoked URL working for up to ROUTE_CACHE_TTL_MS (lane 2026-11-19 23:07:31: a
 * browser's CDP URL answered 200 right after POST /cdp-url {rotate}, from a route
 * cached 0.85 s earlier while the browser was pausing), and for up to
 * ROUTE_STALE_MAX_MS if the database then stopped answering. Another CP process
 * still holds its own entry for at most ROUTE_CACHE_TTL_MS: no push reaches it
 * through the transaction pooler (authCache.ts, WHY TTL AND NOT PUB/SUB).
 */
export function forgetRoute(sbxId: string): void {
  forgetPreviewRoute(sbxId);
  // And the sockets this process already upgraded are judged again against what
  // the write left: the grant above was checked only at their upgrade.
  rejudgeProxySockets(sbxId);
}

/**
 * Apply a change to who may open an app, once it has committed: the next request
 * reads the app again (never a cached route, nor the answer of a lookup that
 * began before the change), and every open WebSocket to it is closed but those
 * that `rule`, the app's from now on, let in: a visitor can come between the
 * commit and this. How many were closed.
 *
 * This process only. A write goes through apps/accessChange.ts, which tells the others.
 */
export function evictAppRoute(app: { id: string; slug: string }, reason: string, rule?: string): number {
  forgetAppRoute(app);
  const sockets = [...liveAppSockets.get(app.id) ?? []].filter((ws) => rule === undefined || ws.data.appRule !== rule);
  for (const ws of sockets) closeForGrant(ws, reason);
  return sockets.length;
}

/**
 * Another control plane changed who may open this app: read it again, and close
 * the sockets here that its rule no longer lets in. How many were closed.
 */
export function refreshAppAccess(app: { id: string; slug: string }): Promise<number> {
  forgetAppRoute(app);
  return rejudgeAppSockets([app.id]);
}

/**
 * How long a sandbox route stays usable AFTER its TTL when the database cannot
 * answer. An app route only while its last known rule is public (queryAppRoute).
 *
 * 2026-08-08: the CP's DB pool starved, and this lookup — which stands in front
 * of every byte of proxied sandbox traffic — threw the raw driver error:
 *
 *     write CONNECT_TIMEOUT undefined:undefined   (lookupRoute, sandboxProxy.ts)
 *
 * Kortix's ingress resolution runs through here, so a database that could not
 * answer for 13 minutes took the DATA path down with the control path. Traffic
 * to a healthy, running VM stopped at 19:03:20; the session was reported as
 * "whole session bricked, doesn't heal". The VM was fine the entire time.
 *
 * A route is (sandbox → host IP): it changes only when a sandbox is created,
 * moved or deleted. Serving a minutes-old one during an outage is almost always
 * correct, and is unambiguously better than serving nothing. Ten minutes covers
 * every stall we have measured (longest 13 min, and the last 3 of those the CP
 * was already dead) while staying far short of any plausible re-placement.
 *
 * Deliberately NOT unbounded: a stale route for a sandbox that has since been
 * deleted would keep proxying to whatever now owns that IP.
 */
export const ROUTE_STALE_MAX_MS = 10 * 60_000;

/** Raised only when the DB is unreachable AND nothing usable is cached. */
export class RouteUnavailableError extends Error {}

/**
 * Last-known-good fallback for a failed route lookup.
 *
 * Fails CLOSED on the one case that matters: a cached `null` ("no such
 * sandbox") is never resurrected into a route, and an entry older than
 * ROUTE_STALE_MAX_MS is refused outright.
 */
export function serveStaleRoute(
  key: string,
  cached: RouteCacheEntry | undefined,
  err: unknown,
): RouteRow | null {
  const ageMs = cached ? Date.now() - (cached.until - ROUTE_CACHE_TTL_MS) : Infinity;
  if (cached && ageMs <= ROUTE_STALE_MAX_MS) {
    // Loud but not per-request: this is a degraded mode, and the operator needs
    // to know the data path is running on cache while the DB is down.
    console.warn(`[proxy] route ${key}: DB unreachable (${(err as any)?.message ?? err}) — serving ` +
      `last-known route from ${Math.round(ageMs / 1000)}s ago. Sandbox traffic continues; ` +
      `placement changes will not be seen until the database answers.`);
    return cached.row;
  }
  throw new RouteUnavailableError(String((err as any)?.message ?? err));
}

/**
 * 503 for "we cannot resolve this route right now", as distinct from the 404
 * that means "this sandbox does not exist". Conflating them is what told users
 * their working sandbox was gone.
 */
function overloaded(e: ProxyAdmissionRefused): Response {
  const r = notFound('proxy-overloaded', 503);
  r.headers.set('retry-after', String(e.retryAfterS));
  return r;
}

function routeUnavailable(err: unknown): Response {
  if (!(err instanceof PreviewLookupBusy)) console.error(`[proxy] route lookup unavailable: ${(err as any)?.message ?? err}`);
  return new Response(`<!doctype html><meta charset=utf-8><title>503</title>
<body style="font-family:ui-monospace,monospace;background:#0a0a0a;color:#999;padding:40px">
  <h1 style="color:#fff">503</h1>
  <p>This sandbox is temporarily unreachable. It has not been stopped or deleted.</p>
  <p style="color:#666;font-size:12px">route-lookup-unavailable — retrying shortly should work</p>
</body>`, {
    status: 503,
    headers: { 'content-type': 'text/html; charset=utf-8', 'retry-after': '2' },
  });
}

/**
 * A preview host's id is a sandbox id without its `sbx_`: a ULID (26 Crockford
 * base32 characters; every id minted is `sbx_${ulid()}`, and Dev's 141,516 rows
 * since 2026-07-11 all match). Preview hosts take no credential and the
 * pre-auth gate skips them, so every other shape was a three-table lookup per
 * request with a 1 s miss cache: a free way to keep the shared pool busy.
 */
const SANDBOX_SHORT_ID = /^[0-9a-hjkmnp-tv-z]{26}$/i;
export function isSandboxShortId(shortId: string): boolean {
  return SANDBOX_SHORT_ID.test(shortId);
}

/**
 * Not-found lookups one client address may cost the database. Preview hosts
 * take no credential, the pre-auth gate skips them, and server.ts answers them
 * before Hono's in-flight cap, so a fresh random ULID per request was a SELECT
 * on the request pool per request (its 1 s miss cache never hit). A lookup
 * that finds a sandbox (or an app) costs nothing; one that finds none keeps
 * its token. With the bucket empty the same 404 is answered without a query.
 */
export const PREVIEW_MISS_RATE_PER_S = 10;
// 200, not 50: every lookup takes a token up front (handed back when it finds a
// sandbox), so a client fanning out to many live, uncached previews at once
// must not run out; a random-id flood is still held to 10 a second after it.
export const PREVIEW_MISS_BURST = 200;
/** The address a preview request is limited by: rateIpKey(clientIp). */
export function previewClientKey(headers: Headers): string {
  return rateIpKey(clientIp(headers));
}
/** The bucket a client's not-found lookups are charged to. */
export function previewMissKey(clientKey: string): string {
  return 'preview-miss:' + clientKey;
}

/**
 * Out of budget only because the client's own lookups are still running: 503
 * route-lookup-unavailable (retry), never "no such sandbox", which would tell a
 * client fanning out over many live sandboxes during a slow database that they
 * are gone.
 */
class PreviewLookupBusy extends RouteUnavailableError {}

type RouteQueryResult = { row: RouteRow | null; miss: boolean };
/** Budget tokens held by queries still running, per budget key. */
const missTokensHeld = new Map<string, number>();

/**
 * Run a route query on a cache miss. Concurrent misses on one key share one
 * query and never touch a budget. Otherwise, with `missKey`, the query takes a
 * token up front (so a burst of concurrent misses is bounded by the bucket, not
 * by how many arrive before the first answer) and gives it back unless the
 * query found nothing. A client fetching a page of a live, uncached preview
 * runs one query and keeps its whole budget.
 */
function budgetedRouteQuery(key: string, missKey: string | undefined, query: () => Promise<RouteQueryResult>): Promise<RouteRow | null> {
  const running = routeQueries.get(key);
  if (running) return running;
  if (missKey !== undefined) {
    if (!rateAllow(missKey, PREVIEW_MISS_RATE_PER_S, PREVIEW_MISS_BURST)) {
      if (missTokensHeld.has(missKey)) return Promise.reject(new PreviewLookupBusy('this client\'s route lookups are in flight'));
      return Promise.resolve(null);
    }
    missTokensHeld.set(missKey, (missTokensHeld.get(missKey) ?? 0) + 1);
  }
  // Assigned before the body first awaits, so the finally below always sees it.
  let p!: Promise<RouteRow | null>;
  p = (async () => {
    let miss = false;
    try {
      const r = await query();
      miss = r.miss;
      return r.row;
    } finally {
      // Only its own entry: forgetRoute may have replaced it with a newer lookup.
      if (routeQueries.get(key) === p) routeQueries.delete(key);
      if (missKey !== undefined) {
        if (!miss) rateRefund(missKey, PREVIEW_MISS_BURST);
        const held = (missTokensHeld.get(missKey) ?? 1) - 1;
        if (held > 0) missTokensHeld.set(missKey, held); else missTokensHeld.delete(missKey);
      }
    }
  })();
  routeQueries.set(key, p);
  return p;
}

async function lookupRoute(shortId: string, opts: { fresh?: boolean; missKey?: string } = {}): Promise<RouteRow | null> {
  if (!isSandboxShortId(shortId)) return null;
  const c = routeCache.get(shortId);
  if (c && c.until > Date.now() && !opts.fresh) return c.row;
  // Fresh (tlsAsk's issuance check): its own query, never one already running.
  if (opts.fresh) return (await queryRoute(shortId, c)).row;
  return budgetedRouteQuery(shortId, opts.missKey, () => queryRoute(shortId, c));
}

async function queryRoute(shortId: string, c: RouteCacheEntry | undefined): Promise<RouteQueryResult> {
  const now = Date.now();
  const readSeq = routeReadSeq();

  // Raw SQL — one query, joins a nullable FK, drizzle inference would just
  // add noise. Pull everything the host edge needs so we can hint-forward
  // and skip the host-side Postgres roundtrip.
  //
  // Of metadata, only `exposures` is read (below): the rest of the object (the
  // heartbeat's samples, agent readiness, the box's records; ~0.9 KB on prod
  // 2026-11-05 against ~0.1 KB of exposures) stays in the database. Still
  // shaped `{ exposures }`, so `r.metadata?.exposures ?? {}` reads it as it
  // read the whole object: an absent key or metadata is null here and {} below.
  const full = 'sbx_' + shortId;
  let rows: any;
  try {
    rows = await sql`
      SELECT s.id AS sbx_id, h.public_ip AS public_ip, s.state AS state,
             s.internal_ip AS internal_ip, s.org_id AS org_id, s.created_by AS user_id,
             s.exposed_ports AS exposed_ports, jsonb_build_object('exposures', s.metadata->'exposures') AS metadata,
             (COALESCE(o.metadata->>'internal', '') = 'true') AS internal_org,
             s.deleted_at AS deleted_at, s.auto_resume AS auto_resume,
             h.metadata->'edgeTls' AS edge_tls
        FROM sandboxes s
        LEFT JOIN hosts h ON h.id = s.host_id
        LEFT JOIN bauth_organization o ON o.id = s.org_id
       WHERE lower(s.id) = lower(${full})
       LIMIT 1
    `;
  } catch (e) {
    // A row cached before a forget is not served stale: it may grant a revoked token.
    // A forget before this read began already removed `c` from the cache; one during it shows in the sequence.
    const usable = c && !forgottenSince(shortId, readSeq) ? c : undefined;
    return { row: serveStaleRoute(shortId, usable, e), miss: false };
  }
  const r = rows[0] as any;
  const row: RouteRow | null = r ? {
    sbxId: r.sbx_id,
    publicIp: r.public_ip,
    state: r.state,
    internalIp: r.internal_ip,
    orgId: r.org_id, userId: r.user_id ?? null, internalOrg: r.internal_org === true,
    exposedPorts: r.exposed_ports ?? [],
    exposures: r.metadata?.exposures ?? {},
    deleted: !!r.deleted_at,
    autoResume: r.auto_resume !== false,
    edgeTls: parseEdgeTlsPin(r.edge_tls),
  } : null;
  // A stop, expose or unexpose that committed while this read ran has already
  // forgotten the sandbox (previewRouteCache.ts): this answer must not undo that.
  cacheRoute(shortId, { row, until: now + ROUTE_CACHE_TTL_MS }, readSeq);
  return { row, miss: !r };
}

/**
 * A request that says it is a long-lived control connection rather than use
 * of the sandbox (`x-pt-activity: none`): its upgrade does not reset the idle
 * clock. It can only make a box sleep sooner, never keep one awake, so it needs
 * no authority beyond the request's own.
 */
export const NOT_ACTIVITY_HEADER = 'x-pt-activity';
export function isPlumbing(req: Request): boolean {
  return req.headers.get(NOT_ACTIVITY_HEADER)?.trim().toLowerCase() === 'none';
}

// last_activity_at is read only by the reconciler's auto-stop timer (minute
// granularity). Issuing an UPDATE on the hot `sandboxes` table for EVERY
// proxied request + WS upgrade was real write amplification — an active
// preview does dozens of requests/sec, each contending on the same table the
// reconciler + scheduler read constantly. Debounce to at most one write per
// sandbox per 30 s; the lag is negligible vs the 15-min auto-stop window. The
// map is bounded by recently-active sandboxes and clears on CP restart.
const lastActivityWrite = new Map<string, number>();
const ACTIVITY_CACHE_MAX_ENTRIES = 50_000;
export function touchActivity(sbxId: string): void {
  const now = Date.now();
  if (now - (lastActivityWrite.get(sbxId) ?? 0) < 30_000) return;
  if (!lastActivityWrite.has(sbxId) && lastActivityWrite.size >= ACTIVITY_CACHE_MAX_ENTRIES) {
    const cutoff = now - 30_000;
    for (const [key, at] of lastActivityWrite) if (at < cutoff) lastActivityWrite.delete(key);
    while (lastActivityWrite.size >= ACTIVITY_CACHE_MAX_ENTRIES) {
      const oldest = lastActivityWrite.keys().next();
      if (oldest.done) break;
      lastActivityWrite.delete(oldest.value);
    }
  }
  lastActivityWrite.delete(sbxId);
  lastActivityWrite.set(sbxId, now);
  db.execute(sqlExpr`UPDATE ${sandboxesT} SET last_activity_at = NOW() WHERE id = ${sbxId}`).catch(() => {});
}

// Sign the hint payload so the host edge can trust it without round-tripping
// to Postgres. The key is the one the edge verifies with: EDGE_HINT_SECRET,
// else derived from EDGE_HMAC_SECRET (apps/edge/src/routeHint.ts
// resolveRouteHintSecret). Prod set neither until kortix-ai/platinum#3249, so
// it signed nothing and every preview was a Postgres lookup on the host.
// PT_EDGE_ROUTE_HINTS=off stops signing (the edge then uses its database).
const HINT_SECRET = process.env.PT_EDGE_ROUTE_HINTS === 'off' ? '' : resolveRouteHintSecret(process.env);
// Hints off is a silent degradation: every preview still works, through a
// database query on the host. That is how prod ran for four months before a
// database reset hung two hosts (#3249). A production CP says so at boot.
if (!HINT_SECRET && process.env.PT_PRODUCTION === '1') {
  capabilityLost('edge.route_hints_off',
    'This control plane signs no route hints (PT_EDGE_ROUTE_HINTS=off, or no EDGE_HINT_SECRET and no real EDGE_HMAC_SECRET). '
    + 'Every preview request is a Postgres lookup on the sandbox host, so a database stall stalls previews on every host '
    + '(bounded to a fast 503 by the edge since #3278, but every preview still fails while it lasts).',
    { routeHints: process.env.PT_EDGE_ROUTE_HINTS === 'off' ? 'off by switch' : 'no key' });
}
let hintKeyPromise: Promise<CryptoKey> | null = null;
function hintKey(): Promise<CryptoKey> {
  if (!hintKeyPromise) {
    hintKeyPromise = crypto.subtle.importKey(
      'raw', new TextEncoder().encode(HINT_SECRET), { name: 'HMAC', hash: 'SHA-256' },
      false, ['sign'],
    );
  }
  return hintKeyPromise;
}
const toB64u = (u: Uint8Array) => {
  let s = ''; for (const b of u) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
};
async function buildRouteHint(row: RouteRow): Promise<{ payload: string; sig: string } | null> {
  if (!HINT_SECRET) return null;
  const j = {
    id: row.sbxId, internalIp: row.internalIp, ports: row.exposedPorts,
    orgId: row.orgId, state: row.state, deleted: row.deleted, exposures: row.exposures,
    autoResume: row.autoResume,
    // Signed, so the host edge can tell the app its own name: the Host this CP has
    // to send names the VM. An older edge ignores it.
    ...(row.publicHost ? { publicHost: row.publicHost } : {}),
    // Issue time (seconds). The host edge refuses a hint older than its
    // EDGE_HINT_MAX_AGE_MS, which bounds how long a captured hint can be
    // replayed. An older edge ignores the field; a request is consumed in ms.
    iat: Math.floor(Date.now() / 1000),
  };
  const payload = btoa(JSON.stringify(j));
  const k = await hintKey();
  const sig = new Uint8Array(await crypto.subtle.sign('HMAC', k, new TextEncoder().encode(payload)));
  return { payload, sig: toB64u(sig) };
}

/**
 * To the same address on another domain of the app. A browser may keep a 308 for ever, and the domain it names can be
 * removed: this one is not to be kept, so that whoever comes next is told what is true then. A WebSocket is not sent on,
 * as no client follows: it reaches the app by either domain (resolveUpgrade).
 */
const sendOn = (hostname: string, at: URL): Response =>
  new Response(null, { status: 308, headers: { location: `https://${hostname}${at.pathname}${at.search}`, 'cache-control': 'no-store' } });

function notFound(reason: string, status = 404, message = 'This sandbox URL is not active.'): Response {
  return new Response(`<!doctype html><meta charset=utf-8><title>${status}</title>
<body style="font-family:ui-monospace,monospace;background:#0a0a0a;color:#999;padding:40px">
  <h1 style="color:#fff">${status}</h1>
  <p>${message}</p>
  <p style="color:#666;font-size:12px">${reason}</p>
</body>`, {
    status,
    headers: { 'content-type': 'text/html; charset=utf-8' },
  });
}

/**
 * The VM of an app is not there. Its route has none, or its host's edge says so: it stopped or went and this visit did
 * not wake it, or nothing in it answers on the app's port. The monitor looks for that every few seconds and brings it
 * back (apps/monitor.ts), or its owner has to act, for one who is out of credit. Either way the address is right and the
 * app is down: no 404, which clients and search engines would take for the last word.
 */
const APP_VM_GONE: ReadonlySet<string> = new Set(['auto-resume-disabled', 'not-running', 'no-such-sandbox', 'upstream-unreachable']);
function appVmGone(verdict: string): Response {
  const r = notFound(verdict, 503, 'This app is not available right now. Try again in a moment.');
  r.headers.set('retry-after', '5');
  r.headers.set(EDGE_VERDICT_HEADER, verdict);
  return r;
}

// Headers we strip before forwarding to the sandbox host's edge-proxy.
// `host` we set explicitly (preserving the original so the edge-proxy can
// parse `<port>-<shortid>.*`); `content-length` is recomputed by Bun's
// fetch when we set body; hop-by-hop headers are dropped per RFC 7230.
const HOP_BY_HOP = new Set([
  'connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization',
  'te', 'trailer', 'transfer-encoding', 'upgrade',
]);

// Not passed on by the WebSocket path: Host is set explicitly, and Bun's
// WebSocket client writes the key and version itself. Extensions are the
// client's offer to THIS hop: the CP terminates that socket and opens its own,
// so a guest that accepted the client's permessage-deflate would compress
// frames the upstream socket never negotiated.
const WS_HANDSHAKE = new Set([
  'host', 'content-length', 'sec-websocket-key', 'sec-websocket-version', 'sec-websocket-extensions', 'sec-websocket-accept',
]);
// The x-pt-* headers the host edge reads on an upgrade: header-borne preview
// credentials. (x-daytona-preview-token has no prefix and passes as any header.)
const WS_PREVIEW_CREDENTIALS = new Set(['x-pt-token', 'x-pt-preview-token']);

/**
 * Shape stashed on the Bun WebSocket's `data` field for sandbox-proxy WS
 * tunnels. The server.ts websocket handler reads `kind` and dispatches:
 *   - terminal     → existing vsock-pty flow (untouched)
 *   - sandbox-proxy → this module's upstream-WS pump (open/message/close
 *     below); kept here so all sandbox-routing knowledge stays in one file.
 */
export type SandboxProxyWSData = {
  kind: 'sandbox-proxy';
  upstreamUrl: string;          // ws://<host-public-ip>:<edge-port>/<path>, wss:// to a pinned TLS port
  /** The edge's pinned certificate for a wss:// upstream (edgeTls.ts). */
  upstreamTls?: EdgeLegTls;
  sbxId: string;                // metered once the edge accepts the upgrade (src/requestMeter.ts)
  orgId: string;
  userId: string | null;
  internalOrg?: boolean;
  upstreamHeaders: Record<string, string>;
  // Buffered client→upstream messages that arrive before the upstream WS
  // handshake completes. Drained in upstream's `onopen`. `pendingBytes`
  // caps memory so a chatty client can't OOM the CP while we wait.
  pendingFromClient: (string | Uint8Array)[];
  pendingBytes: number;
  /** Set when the edge leg is ready: it speaks to the edge (guestWebSocket.ts) and `upstream` is its sender. */
  upstream?: WebSocket;
  prepared?: PreparedGuestWebSocket;
  /** The client closed before the edge leg was ready. */
  clientClosed?: { code?: number; reason?: string };
  /** This connection's slot in the preview WebSocket pool (proxyAdmission.ts); released once, on close. */
  release?: () => void;
  /** Settles the request meter for a leg prepared before the 101: served on open, released if the upgrade fails. */
  meterFinish?: (served: boolean) => void;
  /**
   * A CDP connection the control plane reads (browsers/liveRelay.ts tagCdpSocket): a live
   * link's, filtered to its scope, or an agent's on a browser's CDP port, held back while a
   * person has control. `wrapClient` is what the edge leg delivers the guest's messages to.
   */
  cdp?: unknown;
  wrapClient?: (ws: import('bun').ServerWebSocket<SandboxProxyWSData>) => unknown;
  /**
   * The grant this socket was upgraded on (sandbox hosts only; an app host has
   * no token to judge): its port, the preview token it presented on a private
   * port, and routeReadSeq() before its route was read. Judged again on every
   * forgetRoute (unexpose, rotate, a public/private flip) and on a revoke
   * (liveProxySockets below).
   */
  previewPort?: number;
  previewToken?: string | null;
  judgedSeq?: number;
  /** App hosts: the app, and the rule (accessRule) that let this socket in. A change to the rule closes it (evictAppRoute, rejudgeAppSockets). */
  appId?: string;
  appRule?: string;
  /** The custom domain it came in by, if it did. Closed too once that no longer serves this app (evictCustomDomainRoute, rejudgeAppSockets). */
  customHost?: string;
  /** App hosts: the address it came in by, which is asked again when the app changes before it is open (judgeAgain). */
  appHost?: AppTarget;
  /**
   * The upgrade said it is plumbing (isPlumbing: the ptxp link's /link, /ports
   * and /mux), so neither it nor any frame on it resets the idle clock
   * (forwardSandboxProxyMessage). Absent counts, as an upgrade without the
   * header does.
   */
  plumbing?: boolean;
  /** App hosts, when there is a store for it: this connection, as a visit (telemetry/requests.ts). */
  visit?: Visit;
};

const SANDBOX_PROXY_PENDING_BUFFER_BYTES = 4 * 1024 * 1024;

/**
 * What this process may hold for preview WebSockets, per sandbox and in all.
 *
 * The edge leg is apps/edge/src/guestWebSocket.ts, the same raw RFC 6455 leg
 * the host edge uses toward its guests: it is paused while the browser is
 * backed up (drainSandboxProxy resumes it), so a slow browser slows the edge
 * and, behind it, the guest, instead of filling this process. Until 2026-11-17
 * the leg was Bun's WebSocket client, which cannot be paused: a browser that
 * stopped reading left Bun.serve holding 16 MiB per socket and then dropping
 * every further message, and one sandbox could open any number of sockets
 * against a 7G MemoryMax shared by every tenant in the region.
 *
 * What a socket still holds (a message being assembled, browser bytes the edge
 * has not read, one message waiting for the browser) is charged here; the
 * socket that would cross a budget closes 1013. Defaults: 256 MiB per sandbox,
 * 1 GiB per process (PT_CP_WS_BUDGET_PER_SANDBOX_BYTES, PT_CP_WS_BUDGET_BYTES).
 */
export const CP_WS_BUDGET_DEFAULT_PER_SANDBOX_BYTES = 256 * 1024 * 1024;
export const CP_WS_BUDGET_DEFAULT_BYTES = 1024 * 1024 * 1024;
export function cpWsBudgetLimitsFromEnv(env: Record<string, string | undefined>): { maxBytes: number; maxPerSandboxBytes: number } {
  const parse = (raw: string | undefined, dflt: number) => {
    const v = raw === undefined || raw.trim() === '' ? NaN : Math.floor(Number(raw));
    return Number.isSafeInteger(v) && v >= 1 ? Math.min(v, WS_BUDGET_CEILING_BYTES) : dflt;
  };
  const maxBytes = parse(env.PT_CP_WS_BUDGET_BYTES, CP_WS_BUDGET_DEFAULT_BYTES);
  return { maxBytes, maxPerSandboxBytes: Math.min(maxBytes, parse(env.PT_CP_WS_BUDGET_PER_SANDBOX_BYTES, CP_WS_BUDGET_DEFAULT_PER_SANDBOX_BYTES)) };
}
const cpWsBudget: WsBudget = createWsBudget(cpWsBudgetLimitsFromEnv(process.env), rateLimitedBudgetLog(console.warn, 10_000, Date.now, '[sbx-proxy-ws]'));
export const sandboxProxyWsBudgetDiagnostics = () => cpWsBudget.diagnostics();
/** The same budget, for the raw TCP ingress's edge legs (tcpIngress.ts). */
export const sandboxProxyWsBudget: WsBudget = cpWsBudget;
/**
 * Largest single guest message relayed to the client, checked by the edge
 * leg's frame reader before the payload is read and charged to cpWsBudget. The
 * edge's number, owned by guestWebSocket.ts, which says why it is 128 MiB and
 * why client messages stay at Bun.serve's 16 MiB (server.ts).
 */
export const SANDBOX_PROXY_WS_MAX_MESSAGE_BYTES = PREVIEW_WS_GUEST_TO_CLIENT_MAX_BYTES;
/**
 * Client bytes the upstream socket may hold unsent. A guest that stops reading
 * left everything the client sent queued on the control plane: Bun's client
 * reported 64.8 MB buffered after 64 MiB sent to a non-reading peer.
 */
export const SANDBOX_PROXY_WS_MAX_UPSTREAM_BUFFERED_BYTES = 32 * 1024 * 1024;
function wsMessageBytes(m: unknown): number {
  if (typeof m === 'string') return Buffer.byteLength(m);
  if (m instanceof ArrayBuffer || ArrayBuffer.isView(m)) return m.byteLength;
  return 0;
}
// No wall-clock dial timer on the CP → host-edge WS leg either. The
// client's WS close propagates here via the outer ws's `close` handler,
// which closes the upstream WS in turn. TCP RTO bounds the worst-case
// connect at ~75 s if both ends stay silent. App-level timers here just
// added false-negative 1011 closes on real users during host CPU bursts.

// Max response-header section size from upstream sandboxes (the bytes up
// to the first \r\n\r\n that separates headers from body). 64 KiB was
// the original cap and too tight — apps with many Set-Cookie + CSP +
// Link/preload + cache headers can blow past it and we 502'd them with
// "upstream-headers-too-large". 1 MiB matches Caddy's default and is
// well above what any real-world app legitimately emits. Override via
// PT_SANDBOX_PROXY_MAX_HEADERS_BYTES if some future workload needs more.
const SANDBOX_PROXY_MAX_HEADER_BYTES = parseInt(
  process.env.PT_SANDBOX_PROXY_MAX_HEADERS_BYTES ?? String(1024 * 1024)
);

/**
 * Distinct response header names (Set-Cookie aside) a forward accepts. Bun's
 * Headers.append costs O(names already present), so a head of ~60,000 distinct
 * names (~550 KB, under the 1 MiB cap) held the control plane's single thread
 * for seconds per request (Bun 1.3: 20,000 names 2.2 s; Bun 1.4.2: 60,000 names
 * 12.5 s). Real responses carry a few dozen; repeated names (Link, Vary) and
 * Set-Cookie lines do not count.
 */
export const SANDBOX_PROXY_MAX_HEADER_NAMES = 256;

/**
 * WebSocket upgrade for sandbox preview URLs. Mirrors the HTTP path in
 * `proxySandboxRequest` for routing (Host parsing + route lookup + route
 * hint), then bridges the client→CP WS to a CP→host-edge WS. Both ends
 * speak Bun WebSocket, so framing is handled natively — we just pump
 * messages bidirectionally in server.ts's `websocket: {open,message,close}`.
 *
 * Returns:
 *   - `Response`: caller should return it (404/503 — sandbox not routable)
 *   - `{ data: SandboxProxyWSData }`: caller does `srv.upgrade(req, {data})`
 *     and then returns `undefined`. Letting the call site own the upgrade
 *     keeps Bun's server reference (`srv`) out of this module.
 */
/** 404 with the edge's own verdict for a private port without a valid token; null when allowed. */
async function privatePortVerdict(req: Request, url: URL, route: RouteRow, port: number): Promise<Response | null> {
  if (!route.exposedPorts.includes(port)) return notFound('port-not-exposed');
  const cfg = (route.exposures[String(port)] ?? { public: false }) as { public?: boolean; generation?: number };
  if (cfg.public) return null;
  const token = extractPreviewToken(req.headers, url);
  if (!token) return notFound('token-required');
  const secret = previewTokenSecret();
  if (!secret || !(await verifyPreviewToken(token, secret, route.sbxId, port, cfg.generation ?? 0))) {
    await new Promise((r) => setTimeout(r, 50)); // the edge's bad-token delay
    return notFound('bad-token');
  }
  return null;
}

/**
 * The preview token of an upgrade toward a sandbox host, when this control plane signed it for the sandbox
 * the Host names (any port) and it has not expired: the sandbox id it names (the stored spelling), the
 * Host's port, the token. CPU only (its HMAC). Null for anything else: no token, an app host, a token for
 * another sandbox, a forged or expired one. What flags.browser_fast_cdp_connect starts reads for before the
 * route is read (browsers/liveRelay.ts earlyCdpReads): nobody without a token of ours can start one.
 */
export async function signedPreviewGrant(req: Request): Promise<{ sbxId: string; port: number; token: string } | null> {
  const parsed = matchSandboxHost(req.headers.get('host') ?? '');
  if (!parsed) return null;
  const token = extractPreviewToken(req.headers, new URL(req.url));
  if (!token || token.length > 8192) return null;
  const secret = previewTokenSecret();
  if (!secret) return null;
  let named: unknown;
  try { named = JSON.parse(Buffer.from(token.split('.')[0] ?? '', 'base64url').toString('utf8'))?.s; } catch { return null; }
  if (typeof named !== 'string' || named.toLowerCase() !== `sbx_${parsed.shortId}`.toLowerCase()) return null;
  if (!(await previewTokenSignedFor(token, secret, named))) return null;
  return { sbxId: named, port: parsed.port, token };
}

/** `early`: this request's revocation read, started before its route was read (previewRevocation.ts
 *  startRevocationRead); judged at its usual place, after the route. */
export function resolveSandboxWebSocketUpgrade(req: Request, early?: EarlyRevocation, signal?: AbortSignal): Promise<UpgradeVerdict> {
  if (!telemetryOn()) return resolveUpgrade(req, early, signal);
  const visit = new Visit(true);
  return resolveUpgrade(req, early, signal, visit).then((r) => {
    if (r.kind === 'response') visit.answered(r.response.status);
    else if (visit.to?.appAccess) r.data.visit = visit;
    return r;
  });
}
type UpgradeVerdict = { kind: 'response'; response: Response } | { kind: 'upgrade'; data: SandboxProxyWSData };
async function resolveUpgrade(req: Request, early?: EarlyRevocation, signal?: AbortSignal, visit?: Visit, again?: Again): Promise<UpgradeVerdict> {
  const url = new URL(req.url);
  const incomingHost = req.headers.get('host') ?? '';
  // App-slug host (<slug>.apps.<domain>) or a custom domain resolves to the
  // app's current VM; else the normal <port>-<shortid> sandbox host.
  const appHost = appTargetOf(incomingHost);
  const parsed = appHost ? null : matchSandboxHost(incomingHost);
  if (!appHost && !parsed) return { kind: 'response', response: notFound('host-format') };

  let route: RouteRow | null;
  const judgedSeq = routeReadSeq();
  try {
    const missKey = previewMissKey(previewClientKey(req.headers));
    route = appHost ? await lookupAppTarget(appHost, missKey) : await lookupRoute(parsed!.shortId, { missKey });
  } catch (e) {
    if (!(e instanceof RouteUnavailableError)) throw e;
    return { kind: 'response', response: routeUnavailable(e) };
  }
  if (again && notForIt(again, route)) return { kind: 'response', response: again.answer() };
  if (!route)          return { kind: 'response', response: notFound(appHost ? 'no-such-app' : 'no-such-sandbox') };
  // An app's own gate, before anything counts this as activity or reaches its host.
  const access = await checkAppAccess(req, route.appAccess, url);
  if (visit) visit.to = access.kind === 'respond' || route.stopped ? undefined : route;
  if (access.kind === 'respond') return { kind: 'response', response: access.response };
  if (route.stopped)   return { kind: 'response', response: notFound('app-stopped', 503, 'This app is stopped.') };
  if (route.staticSite) return { kind: 'response', response: notFound('static-site-no-websocket', 400, 'This app serves static files only.') };
  if (!route.sbxId)    return { kind: 'response', response: appVmGone('no-such-sandbox') };
  if (!route.publicIp) return { kind: 'response', response: notFound('sandbox-not-placed-on-a-host-yet', 503) };

  const denial = await previewRevocationDenial(req, !!appHost || route.exposures[String(parsed!.port)]?.public === true, route.sbxId, early);
  if (denial) return { kind: 'response', response: denial };

  // Judge a private port's token BEFORE the 101. The edge judges it too, but by
  // then the client is upgraded and only sees close 1011 "upstream error" — a
  // browser fires onopen then onclose, which reads as a crash, not "unauthorized"
  // (giga network.edge_websocket, 2026-10-16). Same order and verdicts as the
  // edge's gatePreviewRequest, same verifier (previewToken.ts).
  if (!appHost) {
    const gate = await privatePortVerdict(req, url, route, parsed!.port);
    if (gate) return { kind: 'response', response: gate };
  }

  // WS upgrade is activity — same contract as the HTTP path bump above —
  // except a connection that says it is plumbing (NOT_ACTIVITY_HEADER): the
  // ptxp link redials its /link, /ports and /mux after every control-plane or
  // edge restart, and counting those kept every linked box awake through each
  // deploy (prod 2026-10-28: an idle box's clock reset at 13:08 and 13:33 by
  // restarts alone). What flows over it is judged on the box (ptxp agent).
  // The flag rides on the socket, so its frames do not count either
  // (forwardSandboxProxyMessage).
  const plumbing = isPlumbing(req);
  if (!plumbing) touchActivity(route.sbxId);

  // Forward what the client sent, as the HTTP path does, minus what this hop
  // makes itself. This was an allowlist (cookie, sec-websocket-protocol, origin,
  // user-agent and the preview tokens) and the host edge had a matching one, so
  // no other header the client sent on an upgrade ever reached the app:
  // Authorization, an API key header, Accept-Language, a request id. An app that
  // authenticates its socket by header (HTTP Basic in front of ttyd, a Jupyter
  // kernel's `Authorization: token`, a server-side client's API key) refused
  // every upgrade through a preview URL while its HTTP routes worked. Measured
  // on Dev 2026-11-16 with an echo server behind a preview URL: all four arrived
  // on a GET and none on the upgrade.
  //
  // Not forwarded: hop-by-hop headers, Host (set below), the handshake Bun's
  // WebSocket client writes itself (WS_HANDSHAKE), and the platform's own x-pt-*
  // headers except the preview credentials the edge's token gate reads
  // (apps/edge/src/previewToken.ts). A header-borne token has to reach the edge,
  // or a client that cannot put it in the URL gets `token-required`. The route
  // hint is only ever the one this CP signs below.
  const fwd: Record<string, string> = {};
  for (const [k, v] of req.headers) {
    const lk = k.toLowerCase();
    if (HOP_BY_HOP.has(lk) || WS_HANDSHAKE.has(lk)) continue;
    if (lk.startsWith('x-pt-') && !WS_PREVIEW_CREDENTIALS.has(lk)) continue;
    if (lk === 'authorization' && (access.dropAuthorization || again?.dropAuthorization)) continue;
    if (lk === 'cookie') {
      // The platform's own session cookies never leave this hop (platformCookies.ts,
      // C1 2026-10-22): the browser sends them to every *.platinum.dev preview.
      // Nor does an app's access cookie (apps/access.ts).
      const kept = route.appAccess ? stripAccessCookies(stripPlatformCookies(v)) : stripPlatformCookies(v);
      if (kept !== null) fwd[lk] = kept;
      continue;
    }
    fwd[lk] = v;
  }
  // App routes need an edge-parseable Host (see edgeHostForApp / the HTTP path);
  // the .apps. host would 404 'host-format' at the edge before the hint is read.
  fwd['host'] = appHost ? edgeHostForApp(route) : incomingHost;
  fwd['x-forwarded-for']   = req.headers.get('x-real-ip') ?? req.headers.get('x-forwarded-for') ?? '';
  fwd['x-forwarded-host']  = route.publicHost ?? incomingHost;
  // Honour the scheme the CLIENT used, which is NOT this hop's scheme.
  // Caddy terminates TLS and forwards plain HTTP to the CP, so url.protocol here
  // is always 'http' — stamping it told every guest app that an HTTPS request
  // arrived over HTTP. Measured end to end on prod 2026-08-04: an https:// curl
  // reached the guest as x-forwarded-proto: http. Caddy already sends the true
  // value (reverse_proxy sets X-Forwarded-Proto by default); prefer it.
  fwd['x-forwarded-proto'] = req.headers.get('x-forwarded-proto') ?? url.protocol.replace(':', '');

  // Pre-resolved route hint (same shape the HTTP path uses; host edge
  // verifies sig with shared EDGE_HINT_SECRET).
  // A plumbing connection never wakes a stopped sandbox: the ptxp link redials
  // within seconds of its box stopping, and the edge's auto-resume woke the box
  // the idle timer had just stopped (prod 2026-10-28, 16:10: stopped, then
  // started again 1 s later with nobody there).
  const hint = await buildRouteHint(plumbing ? { ...route, autoResume: false } : route);
  if (hint) {
    fwd['x-pt-route']     = hint.payload;
    fwd['x-pt-route-sig'] = hint.sig;
  }

  // Upstream URL: ws://<host-public-ip>:<edge-port><path-with-query>, or
  // wss:// to the edge's pinned TLS port (edgeTls.ts). We re-emit the path so
  // the host edge sees the original request line; its matchSandboxHost regex
  // keys on Host, so it doesn't care that the upstream URL's hostname is an IP
  // rather than the sbx-domain pattern.
  const leg = edgeLeg(route, EDGE_PORT);
  if (leg.scheme === 'refused') return { kind: 'response', response: notFound(leg.reason, 502, 'The sandbox host cannot be reached over an encrypted connection.') };
  const upstreamUrl = `${leg.scheme === 'tls' ? 'wss' : 'ws'}://${route.publicIp}:${leg.port}${url.pathname}${url.search}`;

  // One slot per open preview WebSocket (proxyAdmission.ts), taken before the
  // 101 and released by closeSandboxProxyUpstream, or by the caller when the
  // upgrade itself fails. Over a cap: 503 + retry-after, nothing dialled.
  let release: () => void;
  try {
    release = acquireProxyWebSocket(route.sbxId, previewClientKey(req.headers));
  } catch (e) {
    if (!(e instanceof ProxyAdmissionRefused)) throw e;
    if (visit) visit.to = undefined;
    const r = notFound('proxy-websockets-overloaded', 503);
    r.headers.set('retry-after', String(e.retryAfterS));
    return { kind: 'response', response: r };
  }
  if (asleepAway(route)) {
    const up = !plumbing && !again && await wakeElsewhere(route.sbxId, signal);
    release();
    if (signal?.aborted) return { kind: 'response', response: notFound('client-aborted', 499) };
    const answer = () => appVmGone('not-running');
    if (up) return resolveUpgrade(req, early, signal, visit, { appId: route.appAccess!.appId, orgId: route.orgId, dropAuthorization: access.dropAuthorization, answer, woken: true });
    // Nothing was tried for a connection that is no use of the app, so the next visitor's wake still comes here.
    if (!plumbing) shun(route.sbxId);
    return { kind: 'response', response: answer() };
  }

  // What the socket was let in on, so a later unexpose, rotate or revoke can end
  // it (rejudgeProxySockets). A private port's token passed privatePortVerdict above.
  let grant: Pick<SandboxProxyWSData, 'previewPort' | 'previewToken' | 'judgedSeq' | 'appId' | 'appRule' | 'customHost' | 'appHost'> = {};
  if (route.appAccess) grant = { appId: route.appAccess.appId, appRule: accessRule(route.appAccess), customHost: route.customHost, appHost: appHost!, judgedSeq };
  else if (!appHost) {
    const isPublic = route.exposures[String(parsed!.port)]?.public === true;
    const token = isPublic ? null : extractPreviewToken(req.headers, url);
    grant = { previewPort: parsed!.port, previewToken: token, judgedSeq };
  }

  return {
    kind: 'upgrade',
    data: {
      kind: 'sandbox-proxy',
      release,
      upstreamUrl,
      ...(leg.scheme === 'tls' ? { upstreamTls: leg.tls } : {}),
      sbxId: route.sbxId,
      orgId: route.orgId,
      userId: route.userId,
      internalOrg: route.internalOrg,
      upstreamHeaders: fwd,
      pendingFromClient: [],
      pendingBytes: 0,
      plumbing,
      ...grant,
    },
  };
}

// ── OPEN PREVIEW SOCKETS ARE HELD TO THEIR GRANT, NOT ONLY AT THE UPGRADE ────
//
// A preview WebSocket was judged once, at its upgrade: port exposed, token of
// the current generation, not revoked, not expired. Nothing judged it again, so
// a leaked CDP URL (docs/browsers.md: "Rotate to cut off every URL") kept full
// control of the browser over a socket opened before the rotate.
//
// Every socket upgraded on a sandbox host is indexed by sandbox here. When the
// sandbox's route is forgotten after a committed write (forgetRoute: expose,
// unexpose, rotate) its sockets are judged against the route as it is now, by
// the same rules as the upgrade; one whose grant is gone is closed 1008, and
// one whose token is revoked (POST /expose/revoke) is closed by
// closeRevokedPreviewToken. Expiry is judged at the upgrade only: it decides
// whether a URL opens a NEW connection, and an open one (the dashboard's live
// view on a 15-minute URL, an agent's CDP session) is not cut mid-use by it;
// rotate, revoke or unexpose is how an owner ends access that is already open.
//
// This process only: another control-plane process (the other colour during a
// handover) is not told and keeps its sockets until they close. The host edge
// closes token-gated sockets on the revocation list itself
// (apps/edge/src/wsProxy.ts).
type ProxySocket = import('bun').ServerWebSocket<SandboxProxyWSData>;
const liveProxySockets = new Map<string, Set<ProxySocket>>();
/** Every open socket to an app host, by app: closed when the app's access changes (evictAppRoute, rejudgeAppSockets). */
const liveAppSockets = new Map<string, Set<ProxySocket>>();
const DOMAIN_GONE = 'this domain no longer serves this app';
/** Its VM was given up. On a host that is cut off from here it can run on, with nobody but this visitor. */
const VM_GONE = 'the app runs elsewhere now';
const socketsOn = (hostname: string): ProxySocket[] => [...liveAppSockets.values()].flatMap((set) => [...set].filter((ws) => ws.data.customHost === hostname));

/**
 * How often this process judges its open app sockets again, so a change made by
 * another control plane closes them even when nothing told this one. Two queries
 * by primary key for all of them, and none while no app socket is open.
 */
export const APP_ACCESS_SWEEP = { everyMs: 5_000 };
let appSweep: ReturnType<typeof setTimeout> | null = null;
let appSweepWarnedAt = 0;

function scheduleAppSweep(): void {
  if (appSweep || liveAppSockets.size === 0) return;
  appSweep = setTimeout(async () => {
    try { await rejudgeAppSockets([...liveAppSockets.keys()]); }
    catch (e: any) {
      // As for preview sockets: closing every open one on a database hiccup would be an outage. The next sweep asks again.
      if (Date.now() - appSweepWarnedAt > 60_000) {
        appSweepWarnedAt = Date.now();
        console.warn(`[app-access] open sockets not re-judged, the apps could not be read: ${e?.message ?? e}`);
      }
    } finally { appSweep = null; scheduleAppSweep(); }
  }, APP_ACCESS_SWEEP.everyMs);
  appSweep.unref?.();
}

/** Close this process's open sockets to these apps whose rule is no longer the app's, whose custom domain is not, or whose VM was deleted. How many were closed. */
async function rejudgeAppSockets(appIds: string[]): Promise<number> {
  // Those open now: one that opens while the apps are read may know a newer rule than the read.
  const sockets = appIds.flatMap((id) => [...liveAppSockets.get(id) ?? []]);
  if (sockets.length === 0) return 0;
  // The control pool, which a request flood cannot starve. Some suites stub db/client without it.
  const q = (dbClient as { sqlControl?: typeof sql }).sqlControl ?? sql;
  const [rows, vms] = await Promise.all([q`
    SELECT a.id AS app_id, a.access_mode, a.access_secret_enc,
           ARRAY(SELECT cd.hostname FROM app_custom_domains cd WHERE cd.app_id = a.id AND cd.status IN ('verified', 'active')) AS domains
      FROM apps a WHERE a.id = ANY(${appIds}::text[]) AND a.deleted_at IS NULL`,
  q`SELECT id FROM sandboxes WHERE id = ANY(${[...new Set(sockets.map((ws) => ws.data.sbxId))]}::text[]) AND deleted_at IS NULL`]) as [any[], any[]];
  const there = new Set(vms.map((r) => r.id as string));
  const now = new Map(rows.map((r) => [r.app_id as string, { rule: accessRule(appAccessOf(r)), domains: r.domains as string[] }]));
  let n = 0;
  for (const ws of sockets) {
    const { appId, appRule, customHost } = ws.data;
    if (!liveAppSockets.get(appId!)?.has(ws)) continue;
    const app = now.get(appId!);
    const gone = !app ? APP_DELETED : app.rule !== appRule ? APP_ACCESS_CHANGED : customHost !== undefined && (!app.domains.includes(customHost) || !customDomainOf(customHost)) ? DOMAIN_GONE // or it became a name of ours
      : !there.has(ws.data.sbxId) ? VM_GONE : null;
    if (gone === null) continue;
    closeForGrant(ws, gone, gone === VM_GONE ? 1001 : undefined);
    n++;
  }
  return n;
}

/** How many open preview sockets this process holds to their grant (tests, diagnostics). */
export function trackedProxySocketCount(sbxId?: string): number {
  if (sbxId !== undefined) return liveProxySockets.get(sbxId)?.size ?? 0;
  let n = 0;
  for (const set of liveProxySockets.values()) n += set.size;
  return n;
}

function closeForGrant(ws: ProxySocket, reason: string, code = 1008): void {
  untrackProxySocket(ws);
  console.log(`[sbx-proxy-ws] ${ws.data.sbxId}:${ws.data.customHost ?? ws.data.appId ?? ws.data.previewPort}: closing an open preview socket ${code}: ${reason}`);
  try { ws.close(code, reason); } catch {}
}

/**
 * The app changed while the edge was dialled for this socket. That alone ends none: it may have been renamed, or another
 * VM serves it now, and the news of a new rule can come after a visitor whom that rule let in. So its address is asked
 * again, as for a new visitor: the same app under the same rule, and it counts as judged now. Whatever else comes of it,
 * an app that cannot be read included, it is closed as it opens (trackProxySocket).
 */
async function judgeAgain(d: SandboxProxyWSData): Promise<void> {
  if (d.appId === undefined || d.appHost === undefined || d.judgedSeq === undefined) return;
  for (let again = 3; again && forgottenSince(d.appId, d.judgedSeq); again--) {
    const seq = routeReadSeq();
    const now = (await lookupAppTarget(d.appHost).catch(() => null))?.appAccess;
    if (now?.appId !== d.appId || accessRule(now) !== d.appRule) return;
    d.judgedSeq = seq;
  }
}

function trackProxySocket(ws: ProxySocket): void {
  const d = ws.data;
  if (d.appId !== undefined) {
    let open = liveAppSockets.get(d.appId);
    if (!open) liveAppSockets.set(d.appId, open = new Set());
    open.add(ws);
    scheduleAppSweep();
    // The app changed after this socket was judged, and it may be the access (judgeAgain):
    // close it as the open ones were, once this open has attached its edge leg.
    if (d.judgedSeq !== undefined && forgottenSince(d.appId, d.judgedSeq)) {
      queueMicrotask(() => { if (liveAppSockets.get(d.appId!)?.has(ws)) closeForGrant(ws, APP_ACCESS_CHANGED); });
    } else if (d.judgedSeq !== undefined && d.customHost !== undefined && forgottenSince(customKey(d.customHost), d.judgedSeq)) {
      // Its hostname changed, which may have been about another app's claim: judge it. If that fails the sweep does.
      rejudgeAppSockets([d.appId]).catch(() => {});
    }
    return;
  }
  if (d.previewPort === undefined) return;
  let set = liveProxySockets.get(d.sbxId);
  if (!set) liveProxySockets.set(d.sbxId, set = new Set());
  set.add(ws);
  // Its route was read before a stop closed this port's sockets (closePreviewSockets):
  // closed as those were, once this open has attached its edge leg.
  const fence = stopFenceFor(d);
  if (fence) { queueMicrotask(() => { if (liveProxySockets.get(d.sbxId)?.has(ws)) closeForGrant(ws, fence.reason, fence.code); }); return; }
  // Forgotten between this socket's route read and its open (the edge leg is
  // dialled in between): judge it now, or it would miss that write.
  if (d.judgedSeq !== undefined && forgottenSince(routeShortId(d.sbxId), d.judgedSeq)) rejudgeProxySockets(d.sbxId);
}

function untrackProxySocket(ws: ProxySocket): void {
  const d = ws.data;
  const [index, id] = d.appId !== undefined ? [liveAppSockets, d.appId] as const : [liveProxySockets, d.sbxId] as const;
  const set = index.get(id);
  if (!set) return;
  set.delete(ws);
  if (set.size === 0) index.delete(id);
}

/** Why an open socket's grant is gone under `route`, or null while it holds. The upgrade's rules (privatePortVerdict). */
async function revokedGrant(d: SandboxProxyWSData, route: RouteRow | null): Promise<string | null> {
  const port = d.previewPort!;
  if (!route || route.deleted) return 'sandbox no longer routable';
  if (!route.exposedPorts.includes(port)) return 'port no longer exposed';
  const cfg = (route.exposures[String(port)] ?? { public: false }) as { public?: boolean; generation?: number };
  if (cfg.public) return null;
  if (!d.previewToken) return 'port is private now';
  const secret = previewTokenSecret();
  // nowSec 0: expiry gates new connections (the upgrade), never an open one;
  // only the signature and the generation (rotate, unexpose) are re-judged.
  if (!secret || !(await verifyPreviewToken(d.previewToken, secret, route.sbxId, port, cfg.generation ?? 0, 0))) return 'preview token revoked';
  return null;
}

const rejudging = new Map<string, Promise<void>>();
/**
 * Judge every open preview socket of the sandbox against a fresh read of its
 * route. One at a time per sandbox: a forget that lands while one runs is
 * judged again after it, so the later write is the one that counts. A read
 * that fails leaves the sockets open:
 * closing every socket of a sandbox on a database hiccup would be an outage.
 */
function rejudgeProxySockets(sbxId: string): void {
  if (!liveProxySockets.has(sbxId)) return;
  const prior = rejudging.get(sbxId) ?? Promise.resolve();
  const run = prior.then(async () => {
    const sockets = liveProxySockets.get(sbxId);
    if (!sockets?.size) return;
    let route: RouteRow | null;
    try { route = await lookupRoute(routeShortId(sbxId), { fresh: true }); }
    catch (e: any) { console.warn(`[sbx-proxy-ws] ${sbxId}: open sockets not re-judged, route read failed: ${e?.message ?? e}`); return; }
    for (const ws of [...sockets]) {
      if (!liveProxySockets.get(sbxId)?.has(ws)) continue;
      const why = await revokedGrant(ws.data, route);
      if (why) closeForGrant(ws, why);
    }
  }).catch((e: any) => console.warn(`[sbx-proxy-ws] ${sbxId}: re-judging open sockets failed: ${e?.message ?? e}`));
  rejudging.set(sbxId, run);
  void run.finally(() => { if (rejudging.get(sbxId) === run) rejudging.delete(sbxId); });
}

/**
 * The stop fences closePreviewSockets left: a socket on `port` whose route was
 * read before `seq` (routeReadSeq) is closed when it opens, as an open one was.
 * A route read never takes longer than STOP_FENCE_MS, so an older fence fences
 * nothing and is dropped.
 */
const stopFences = new Map<string, { port: number; seq: number; code: number; reason: string; at: number }>();
const STOP_FENCE_MS = 60_000;

function stopFenceFor(d: SandboxProxyWSData, now = Date.now()): { code: number; reason: string } | null {
  const f = stopFences.get(d.sbxId);
  if (!f) return null;
  if (now - f.at > STOP_FENCE_MS) { stopFences.delete(d.sbxId); return null; }
  return d.previewPort === f.port && d.judgedSeq !== undefined && d.judgedSeq < f.seq ? f : null;
}

/**
 * Close this process's preview sockets on one port of a sandbox, whatever their
 * grant: a stopping browser's CDP sockets (browsers/cdpClose.ts). Its guest
 * freezes under the stop, and a socket into it only hangs. The grant is
 * untouched, so the URL that opened one opens a new connection (and wakes the
 * sandbox). How many were open.
 *
 * A socket still in its handshake is not open yet: its route was read before
 * the stop, and it opens after this (the edge leg is dialled in between). So
 * this also fences the port: such a socket is closed the same way when it opens
 * (trackProxySocket). A route read already running answers its own waiters
 * only, and the forget moves the sequence on, so an upgrade from here on reads
 * the stop and is never fenced: it is a client connecting to the browser again.
 */
export function closePreviewSockets(sbxId: string, port: number, code: number, reason: string): number {
  forgetPreviewRoute(sbxId);
  routeQueries.delete(routeShortId(sbxId));
  const now = Date.now();
  if (stopFences.size >= ROUTE_CACHE_MAX_ENTRIES) {
    for (const [id, f] of stopFences) if (now - f.at > STOP_FENCE_MS) stopFences.delete(id);
  }
  stopFences.set(sbxId, { port, seq: routeReadSeq(), code, reason, at: now });
  const sockets = liveProxySockets.get(sbxId);
  if (!sockets) return 0;
  let n = 0;
  for (const ws of [...sockets]) {
    if (ws.data.previewPort === port) { closeForGrant(ws, reason, code); n++; }
  }
  return n;
}

/** A token was revoked (POST /:id/expose/revoke): close this process's open sockets that presented it. */
export function closeRevokedPreviewToken(sbxId: string, token: string): number {
  const sockets = liveProxySockets.get(sbxId);
  if (!sockets) return 0;
  let n = 0;
  for (const ws of [...sockets]) {
    if (ws.data.previewToken === token) { closeForGrant(ws, 'preview token revoked'); n++; }
  }
  return n;
}

/**
 * The edge leg for one raw TCP connection (tcpIngress.ts). Same route lookup,
 * signed hint and host-edge WebSocket as a preview upgrade; `x-pt-tcp: 1` tells
 * the edge to pipe the socket's bytes to the guest port instead of opening a
 * guest WebSocket. The route comes from the same 1 s cache as a preview
 * request: a connection flood on a public port must not become a query flood.
 * The exposure must still be tcp AND still own `publicPort` — a listener that
 * has not reconciled yet never serves a port that moved to another sandbox.
 */
export async function resolveSandboxTcpUpstream(sbxId: string, port: number, publicPort: number, clientIp: string): Promise<
  | { ok: true; url: string; tls?: EdgeLegTls; headers: Record<string, string>; sbxId: string; orgId: string; userId: string | null; internalOrg: boolean }
  | { ok: false; reason: string }
> {
  const shortId = sbxId.replace(/^sbx_/, '').toLowerCase();
  let route: RouteRow | null;
  try { route = await lookupRoute(shortId); }
  catch (e) {
    if (e instanceof RouteUnavailableError) return { ok: false, reason: 'route-unavailable' };
    throw e;
  }
  if (!route || route.deleted) return { ok: false, reason: 'no-such-sandbox' };
  const exposure = route.exposures[String(port)] as { protocol?: string; public_port?: number } | undefined;
  if (exposure?.protocol !== 'tcp') return { ok: false, reason: 'port-not-tcp' };
  if (exposure.public_port !== publicPort) return { ok: false, reason: 'public-port-moved' };
  if (!route.publicIp) return { ok: false, reason: 'sandbox-not-placed-on-a-host-yet' };
  // Clear or TLS to the host edge (edgeTls.ts); a host that must be TLS and cannot be opens nothing.
  const leg = edgeLeg(route, EDGE_PORT);
  if (leg.scheme === 'refused') return { ok: false, reason: leg.reason };
  // No hint secret (single-box dev): the edge reads the route from its own DB.
  const hint = await buildRouteHint(route);
  touchActivity(route.sbxId);
  return {
    ok: true,
    url: `${leg.scheme === 'tls' ? 'wss' : 'ws'}://${route.publicIp}:${leg.port}/`,
    ...(leg.scheme === 'tls' ? { tls: leg.tls } : {}),
    headers: {
      host: `${port}-${shortId}.${sbxDomainValue() || 'sbx.invalid'}`,
      'x-pt-tcp': '1',
      ...(hint ? { 'x-pt-route': hint.payload, 'x-pt-route-sig': hint.sig } : {}),
      'x-forwarded-for': clientIp,
    },
    sbxId: route.sbxId, orgId: route.orgId, userId: route.userId, internalOrg: route.internalOrg,
  };
}

function edgeTarget(data: SandboxProxyWSData) {
  const u = new URL(data.upstreamUrl);
  return {
    hostname: u.hostname.replace(/^\[|\]$/g, ''), port: Number(u.port || (u.protocol === 'wss:' ? 443 : 80)), pathAndQs: (u.pathname || '/') + u.search,
    headers: data.upstreamHeaders, host: data.upstreamHeaders.host,
    ...(data.upstreamTls ? { tls: data.upstreamTls } : {}),
  };
}

/** A WebSocket leg to an edge failed before it was accepted: a TLS leg's failure is counted and logged (edgeTls.ts). */
function noteWsLegFailure(data: SandboxProxyWSData, e: any): void {
  if (!data.upstreamTls) return;
  let where = '?', port = 0;
  try { const u = new URL(data.upstreamUrl); where = u.hostname; port = Number(u.port || 443); } catch {}
  if (e instanceof EdgeTlsUnverified) noteEdgeTlsFailure(where, port, 'unverified', e.code);
  else if (e?.status === undefined) noteEdgeTlsFailure(where, port, 'failed', String(e?.message ?? e));
}
const edgeLegOpts = (data: SandboxProxyWSData) => ({
  budget: cpWsBudget, sandboxKey: data.sbxId, relayClose: (code: number, reason: string) => relayedClose(code, reason),
  log: (l: string) => console.log(l.replace('[edge-ws]', `[sbx-proxy-ws] ${data.sbxId}:`)),
});
const edgeLegLimits = () => ({ maxMessageBytes: SANDBOX_PROXY_WS_MAX_MESSAGE_BYTES, answerMs: PROXY_RESPONSE_HEAD_TIMEOUT_S * 1000 });

/**
 * Dial the edge BEFORE the browser's 101 (server.ts), as the edge dials its
 * guest before its own. Two things only this order gets right:
 *  - the browser is told the subprotocol the guest chose. Upgraded first, Bun
 *    answered the first one the browser offered, so a client offering
 *    `graphql-transport-ws, graphql-ws` to a server that speaks only the second
 *    believed it had the first;
 *  - an edge that refuses (a revoked token, a sandbox gone) is that HTTP status,
 *    not a 101 followed by 1011, which a browser reads as a crash.
 * The meter is settled on open (served) or by abandonSandboxProxyUpstream.
 */
export async function prepareSandboxProxyUpstream(data: SandboxProxyWSData, signal?: AbortSignal): Promise<{ ok: true; protocol: string | null } | { ok: false; response: Response }> {
  let reservation: RequestReservation;
  try {
    reservation = reserveRequest(data.sbxId, data.orgId, data.userId, !!data.internalOrg);
  } catch {
    const r = notFound('request-meter-overloaded', 503);
    r.headers.set('retry-after', '1');
    return { ok: false, response: r };
  }
  let finished = false;
  const finish = (served: boolean) => {
    if (finished) return;
    finished = true;
    if (served) reservation.served(); else reservation.release();
  };
  try {
    const prepared = await prepareGuestWebSocket(edgeTarget(data), edgeLegLimits(), edgeLegOpts(data), signal);
    data.prepared = prepared;
    data.meterFinish = finish;
    await judgeAgain(data);
    return { ok: true, protocol: prepared.protocol };
  } catch (e: any) {
    finish(false);
    noteWsLegFailure(data, e);
    const status: number | undefined = e?.status;
    console.log(`[sbx-proxy-ws] ${data.sbxId}: edge refused the upgrade before the 101: ${e?.message ?? e}`);
    // A refusal the edge decided is relayed as itself; anything else is the edge being unreachable.
    const relay = status === 403 || status === 404 || status === 410 || status === 429 || status === 503;
    // The client's next try goes to another VM of the app. (A 502 here is also how the edge tells of an app that refused
    // the socket, so it stays one, and says nothing of the VM.)
    if (data.appId !== undefined && (status === undefined || status === 404 || status === 503)) shun(data.sbxId);
    const response = data.appId !== undefined && status === 404 ? appVmGone('edge-refused-upgrade')
      : notFound(relay ? 'edge-refused-upgrade' : 'upstream-websocket-unavailable', relay ? status : 502);
    data.visit?.answered(signal?.aborted ? 499 : response.status);
    return { ok: false, response };
  }
}

/** The browser's upgrade failed after the edge leg was prepared, and is answered 500 (server.ts): close it, meter nothing. */
export function abandonSandboxProxyUpstream(data: SandboxProxyWSData, signal?: AbortSignal): void {
  data.meterFinish?.(false);
  data.meterFinish = undefined;
  data.visit?.answered(signal?.aborted ? 499 : 500);
  try { data.prepared?.close(1011, 'client upgrade failed'); } catch {}
  data.prepared = undefined;
}

/**
 * Open the upstream WS to the host edge + wire bidi forwarding. Called from
 * server.ts's `websocket.open` when ws.data is a SandboxProxyWSData.
 *
 * Buffering rationale: messages from the client can arrive between the
 * client→CP handshake completing and the CP→edge handshake completing
 * (typically tens of ms but more under load). Without the queue, those
 * messages silently disappear — same trick the edge proxy uses (server.ts
 * websocket open for terminals also does pendingWrites).
 */
export function openSandboxProxyUpstream(ws: import('bun').ServerWebSocket<SandboxProxyWSData>): void {
  const data = ws.data;
  trackProxySocket(ws);
  // Prepared before the 101 (server.ts): the edge already accepted.
  if (data.prepared) {
    // The edge accepted the upgrade: one WebSocket connection is one request,
    // as on Cloudflare. A rejected upgrade never opens and is never counted.
    data.meterFinish?.(true);
    data.meterFinish = undefined;
    data.visit?.opened();
    data.prepared.attach(clientOf(ws) as any);
    return;
  }
  // Reserve before the edge is dialled. A refused reservation is an explicit
  // overload response, never a connection we later cannot account for.
  // `finish` is idempotent: acceptance, refusal and an early client close can
  // race.
  let reservation: RequestReservation;
  try {
    reservation = reserveRequest(data.sbxId, data.orgId, data.userId, !!data.internalOrg);
  } catch (e: any) {
    try { ws.close(1013, 'request meter overloaded'); } catch {}
    return;
  }
  let finished = false;
  const finish = (served: boolean) => {
    if (finished) return;
    finished = true;
    if (served) reservation.served(); else reservation.release();
  };
  let target;
  try {
    target = edgeTarget(data);
  } catch (e: any) {
    console.log(`[sbx-proxy-ws] upstream URL invalid: ${e?.message ?? e}`);
    finish(false);
    try { ws.close(1011, 'upstream unavailable'); } catch {}
    return;
  }
  prepareGuestWebSocket(target, edgeLegLimits(), edgeLegOpts(data)).then((prepared) => {
    if (data.clientClosed) {
      // The client left while the edge was accepting: never metered.
      finish(false);
      data.visit?.answered(499);
      prepared.close(data.clientClosed.code, data.clientClosed.reason);
      return;
    }
    // The edge accepted the upgrade: one WebSocket connection is one request,
    // as on Cloudflare. A rejected upgrade never opens and is never counted.
    finish(true);
    data.prepared = prepared;
    data.visit?.opened();
    prepared.attach(clientOf(ws) as any);
    for (const msg of data.pendingFromClient) {
      try { data.upstream?.send(msg as any); } catch {}
    }
    data.pendingFromClient = [];
    data.pendingBytes = 0;
  }, (e: any) => {
    finish(false);
    data.visit?.answered(data.clientClosed ? 499 : 502);
    noteWsLegFailure(data, e);
    data.pendingFromClient = [];
    data.pendingBytes = 0;
    console.log(`[sbx-proxy-ws] ${data.sbxId}: edge refused the upgrade: ${e?.message ?? e}`);
    if (!data.clientClosed) try { ws.close(1011, 'upstream error'); } catch {}
  });
}

/** What the edge leg delivers the guest's messages to: the browser's socket, by way of whoever reads or counts them. */
function clientOf(ws: ProxySocket): unknown {
  const to = (ws.data.wrapClient?.(ws) ?? ws) as Pick<ProxySocket, 'send' | 'close'>, { visit } = ws.data;
  if (!visit) return to;
  return {
    data: ws.data,
    send(m: string | Uint8Array) {
      const sent = to.send(m);
      if (sent !== 0) { visit.messages++; visit.bytesOut += wsMessageBytes(m); } // 0: dropped; -1: it waits, and goes
      return sent;
    },
    close: (code?: number, reason?: string) => to.close(code, reason),
    // A guest held back for a slow browser is let go on by this (guestWebSocket.ts drain).
    getBufferedAmount: () => ws.getBufferedAmount(),
  };
}

/** The browser drained its send buffer: resume reading the edge leg (Bun.serve websocket.drain). */
export function drainSandboxProxy(ws: import('bun').ServerWebSocket<SandboxProxyWSData>): void {
  ws.data.prepared?.drain();
}

/**
 * What the proxy sends the client when the edge-side socket closed with `code`.
 *
 * 1005/1006 may not be carried by a frame, and a Bun server's close(1001)
 * reaches the client as 1000 (measured 2026-09-05) — so a guest that died, or
 * a Durable Object that went away (celld closes its sockets with 1001), looked
 * to the client like a normal hang-up. Relayed as codes that survive the hop:
 * 1006 → 1011, 1005 → 1011, 1001 → 1012, each naming the original. Mirrors
 * apps/edge/src/wsProxy.ts relayedClose(); sandboxProxy.relay.test.ts holds
 * the two tables together.
 */
export function relayedClose(code: number | undefined, reason: string | undefined): { code: number; reason: string } {
  if (code === 1006) return { code: 1011, reason: `upstream connection lost (1006${reason ? ': ' + reason : ''})` };
  if (code === 1005 || !code) return { code: 1011, reason: 'upstream closed without a status (1005)' };
  if (code === 1001) return { code: 1012, reason: `upstream going away (1001${reason ? ': ' + reason : ''})` };
  return { code, reason: reason || '' };
}

/**
 * A message from the client on an open preview socket is use of the sandbox,
 * like an HTTP request to it. Only the upgrade used to count, so an agent that
 * drives a browser over one long CDP connection (/v1/browsers, port 3000) reset
 * the idle clock once, at connect: the reconciler paused the browser mid-task
 * `auto_stop_minutes` later, and a headless browser restored from the warm
 * template lost its open tabs with it.
 *
 * touchActivity writes at most once per sandbox per 30 s and returns before any
 * other work inside that window, so a busy socket costs a map lookup per
 * message. Control frames (ping, pong) never reach here: Bun.serve answers them
 * itself, so a client's keepalive alone does not keep a box awake. A plumbing
 * connection (SandboxProxyWSData.plumbing) counts by neither upgrade nor message.
 *
 * Messages from the guest to the client do not count, and do not pass here
 * (guestWebSocket.ts delivers them). A CDP session pushes events with nobody
 * acting (page lifecycle, network, console, a screencast), and any app may
 * stream to an open tab: counting them would keep a box running for as long
 * as a forgotten client holds a socket.
 */
export function forwardSandboxProxyMessage(
  ws: import('bun').ServerWebSocket<SandboxProxyWSData>,
  msg: string | Buffer | ArrayBuffer | Uint8Array,
): void {
  if (!ws.data.plumbing) touchActivity(ws.data.sbxId);
  const { visit } = ws.data;
  if (visit) { visit.messages++; visit.bytesIn += wsMessageBytes(msg); }
  const upstream = ws.data.upstream;
  if (upstream && upstream.readyState === WebSocket.OPEN) {
    if (upstream.bufferedAmount > SANDBOX_PROXY_WS_MAX_UPSTREAM_BUFFERED_BYTES) {
      console.warn(`[sbx-proxy-ws] ${ws.data.sbxId}: guest is not reading (${upstream.bufferedAmount} bytes queued); closing both legs 1009`);
      try { ws.close(1009, 'upstream not reading'); } catch {}
      // A close frame would queue behind the backlog the guest is not reading,
      // and the socket would hold it in CLOSING: drop the connection instead.
      try {
        const t = (upstream as any).terminate;
        if (typeof t === 'function') t.call(upstream); else upstream.close(1009, 'not reading');
      } catch {}
      return;
    }
    try { upstream.send(msg as any); } catch {}
    return;
  }
  // Upstream not open yet — buffer with a hard cap so a misbehaving
  // client can't grow CP RAM unbounded during the connect window.
  const normalized = typeof msg === 'string' ? msg : new Uint8Array(msg as any);
  const size = typeof normalized === 'string' ? normalized.length : normalized.byteLength;
  if (ws.data.pendingBytes + size > SANDBOX_PROXY_PENDING_BUFFER_BYTES) {
    console.log(`[sbx-proxy-ws] pre-open buffer cap reached — closing client`);
    // The edge leg still being accepted is closed when it resolves.
    ws.data.clientClosed ??= { code: 1009, reason: 'pre-open buffer overflow' };
    ws.data.pendingFromClient = [];
    ws.data.pendingBytes = 0;
    try { ws.close(1009, 'pre-open buffer overflow'); } catch {}
    try { upstream?.close(); } catch {}
    return;
  }
  ws.data.pendingFromClient.push(normalized);
  ws.data.pendingBytes += size;
}

export function closeSandboxProxyUpstream(ws: import('bun').ServerWebSocket<SandboxProxyWSData>, code?: number, reason?: string): void {
  untrackProxySocket(ws);
  ws.data.visit?.sent();
  ws.data.pendingFromClient = [];
  ws.data.pendingBytes = 0;
  ws.data.clientClosed ??= { code, reason };
  const release = ws.data.release;
  ws.data.release = undefined;
  try { release?.(); } catch {}
  // 1005 (the client closed without a status) and 1006 (it dropped) are
  // report-only codes no frame may carry, and Bun throws when asked to send
  // them. That throw used to be swallowed here, which left the upstream, the
  // guest socket and the app's session behind it open for good: an app that
  // keeps per-connection state (a CDP session) then waits on a client that left.
  if (ws.data.prepared) { ws.data.prepared.close(code, reason); return; }
  const upstream = ws.data.upstream;
  if (!upstream) return;
  if (upstream.readyState === WebSocket.OPEN || upstream.readyState === WebSocket.CONNECTING) {
    const sendable = code !== undefined && code !== 1005 && code !== 1006;
    try { sendable ? upstream.close(code, reason ?? '') : upstream.close(); } catch {}
  }
}

/** A preview forward slower than this logs where its time went (`[proxy-slow]`). */
export const PROXY_SLOW_LOG_MS = 1000;

/**
 * One `[proxy-slow]` line: milliseconds spent in each step before the edge's
 * response headers, so a stalled preview names its own cause. Prelude steps
 * hit Postgres (route lookup, revocation check, hint); `connect` is the fresh
 * TCP dial to the host edge (one per request, Connection: close); `headers` is
 * the edge and guest answering. Lane 2026-10-29: one 5.2 s preview stall
 * failed a benchmark load while both hosts and the CP were idle, and nothing
 * logged which of these it was.
 */
export function proxySlowLine(sbxId: string, host: string, marks: { start: number; route?: number; denial?: number; hint?: number; dial?: number; connected?: number; headers?: number }, outcome: string): string {
  const d = (a?: number, b?: number) => (a !== undefined && b !== undefined ? `${Math.round(b - a)}` : '-');
  const end = marks.headers ?? performance.now();
  return `[proxy-slow] ${sbxId} host=${host} route=${d(marks.start, marks.route)}ms denial=${d(marks.route, marks.denial)}ms ` +
    `hint=${d(marks.denial, marks.hint)}ms connect=${d(marks.dial, marks.connected)}ms headers=${d(marks.connected ?? marks.dial, marks.headers)}ms ` +
    `total=${Math.round(end - marks.start)}ms ${outcome}`;
}

/**
 * How long this hop waits for the host edge's response head. The edge gives a
 * guest EDGE_RESPONSE_HEAD_TIMEOUT_MS (100 s, apps/edge/src/rawHttpForward.ts)
 * from its last request byte and answers 504 itself past it, after up to
 * AUTO_RESUME_MS (30 s) of waking a paused sandbox. This must outlast both, so
 * the caller reads the edge's 504 rather than this hop giving up first.
 *
 * Before, the bound was Bun's idle timer (SERVER_IDLE_TIMEOUT_S + 1 = 61 s),
 * which a request waiting on a first byte does not reset. Caddy's sandbox block
 * (infra/caddy/install-sbx-edge.sh, response_header_timeout) sits above this.
 */
export const PROXY_RESPONSE_HEAD_TIMEOUT_S = 150;
/**
 * How long a started response body may send nothing before this hop closes it.
 * It was SERVER_IDLE_TIMEOUT_S (60 s). The host edge now allows 100 s
 * (EDGE_RESPONSE_IDLE_MS, apps/edge/src/rawHttpForward.ts); this outlasts it so
 * the edge, which sees the guest, is the one that decides.
 */
export const PROXY_UPSTREAM_IDLE_MS = 110_000;

/**
 * How long a host may take to accept a connection for an app that has another
 * VM to send the request to. An app with one VM waits as long as the kernel
 * does (about 75 s): there is nowhere else to go, and a shorter timer only
 * turned slow answers into failures (forwardOverTcp).
 */
export const APP_CONNECT_MS = 2_000;

/** Nothing changes when a request like this is made twice, and there is no body to send again: a GET may announce one. */
const repeatable = (req: Request) => (req.method === 'GET' || req.method === 'HEAD') && !req.body
  && !Number(req.headers.get('content-length') ?? 0) && !req.headers.has('transfer-encoding');

/** A request to a sandbox's preview or to an app. A visit to an app is counted (telemetry/requests.ts), when there is a store for it. */
export function proxySandboxRequest(req: Request, signal?: AbortSignal, suspendIdleTimeout?: () => (failed: boolean) => void, holdServerTimeout?: (seconds: number) => void): Promise<Response> {
  if (!telemetryOn()) return proxyOnce(req, signal, suspendIdleTimeout, holdServerTimeout);
  const visit = new Visit();
  return proxyOnce(req, signal, suspendIdleTimeout, holdServerTimeout, visit).then(
    (res) => { visit.answered(res.status); return res; },
    (e) => { visit.answered(500); throw e; },
  );
}

/** `again`: it was judged before, and is still the same `visit`. */
async function proxyOnce(req: Request, signal?: AbortSignal, suspendIdleTimeout?: () => (failed: boolean) => void, holdServerTimeout?: (seconds: number) => void, visit?: Visit, again?: Again): Promise<Response> {
  const marks: { start: number; route?: number; denial?: number; hint?: number; dial?: number; connected?: number; headers?: number } = { start: performance.now() };
  const url = new URL(req.url);
  const incomingHost = req.headers.get('host') ?? '';
  const appHost = appTargetOf(incomingHost);
  const parsed = appHost ? null : matchSandboxHost(incomingHost);
  if (!appHost && !parsed) return notFound('host-format');

  const clientKey = previewClientKey(req.headers);
  let route: RouteRow | null;
  try {
    const missKey = previewMissKey(clientKey);
    route = appHost ? await lookupAppTarget(appHost, missKey, again?.tried) : await lookupRoute(parsed!.shortId, { missKey });
  } catch (e) {
    if (!(e instanceof RouteUnavailableError)) throw e;
    return routeUnavailable(e);
  }
  marks.route = performance.now();
  if (again && notForIt(again, route)) {
    void req.body?.cancel().catch(() => {});
    return again.answer();
  }
  if (!route)             return notFound(appHost ? 'no-such-app' : 'no-such-sandbox');
  // Before the app's gate, which the visitor meets where they are sent. No VM is woken for it, and it is no visit.
  if (route.redirectTo)   return sendOn(route.redirectTo, url);
  // An app's own gate (apps/access.ts), before the route is signed or the host
  // dialled: a visitor turned away here never reaches, wakes or bills the app.
  const access = await checkAppAccess(req, route.appAccess, url);
  // Whom the app's gate turns away, or its owner by stopping it, did not visit it. One that woke it counts as that.
  if (visit) visit.to = access.kind === 'respond' || route.stopped ? undefined : again?.woken ? visit.to : route;
  if (access.kind === 'respond') return access.response;
  if (route.stopped)      return notFound('app-stopped', 503, 'This app is stopped.');
  if (route.staticSite) {
    const { appId, mode } = route.appAccess!, { orgId } = route.staticSite;
    return serveStaticSite(req, route.staticSite, mode === 'public', { signal, suspendIdle: suspendIdleTimeout, admit: () => acquireStaticStream(appId, orgId) })
      .then((res) => { visit?.site(res.status, req.method === 'HEAD' ? null : res.headers.get('content-length')); return res; })
      .catch((e) => {
        if (!(e instanceof ProxyAdmissionRefused)) return routeUnavailable(e);
        if (visit) visit.to = undefined;
        return overloaded(e);
      });
  }
  if (!route.sbxId)       return appVmGone('no-such-sandbox');
  if (!route.publicIp)    return notFound('sandbox-not-placed-on-a-host-yet', 503);
  const denial = await previewRevocationDenial(req, !!appHost || route.exposures[String(parsed!.port)]?.public === true, route.sbxId);
  marks.denial = performance.now();
  if (denial) return denial;
  // The route lookups above hit Postgres before we dial. A client that gave
  // up during that window has an ALREADY-aborted signal, and addEventListener
  // never fires for one of those, so bail here rather than opening a fresh
  // upstream socket for a caller that is gone.
  const clientLeft = () => {
    void req.body?.cancel(new Error('client aborted before proxy admission')).catch(() => {});
    return notFound('client-aborted', 499);
  };
  if (signal?.aborted) return clientLeft();
  // Clear or TLS to the host edge (edgeTls.ts). A host that must be TLS and cannot be gets nothing.
  const leg = edgeLeg(route, EDGE_PORT);
  if (leg.scheme === 'refused') {
    void req.body?.cancel(new Error('edge TLS unavailable')).catch(() => {});
    return notFound(leg.reason, 502, 'The sandbox host cannot be reached over an encrypted connection.');
  }
  // NOT counted here. The meter moves once the edge has answered and only when
  // the edge did not turn the request away itself — see EDGE_VERDICT_HEADER
  // below. Counting before the dial billed customers for traffic that never
  // reached their sandbox: CT-log scanners probe a new preview hostname within
  // seconds of certificate issuance (56 rejected probes in 75 s on dev).
  // State filtering (deleted, archived, etc.) is the edge-proxy's job — it
  // also handles auto-resume on inbound HTTP. We just route.

  // last_activity_at (the reconciler's auto-stop clock) is touched by
  // forwardOverTcp's onActivity below, once the edge has answered without a
  // verdict. By design, proxied requests count as activity (Modal doesn't, and
  // Modal users complain), but only requests the edge let through: touching
  // here, before the edge judged the port and token, let anyone keep any
  // sandbox awake and billing with anonymous requests to a port it never
  // exposed (the edge answers those 404 port-not-exposed / token-required).

  // Build forwarded headers. Preserve original Host so the downstream
  // edge-proxy's regex (`<port>-<shortid>.<anything>`) keeps matching.
  const fwdHeaders = new Headers();
  for (const [k, v] of req.headers) {
    const lk = k.toLowerCase();
    if (HOP_BY_HOP.has(lk)) continue;
    if (lk === 'host') continue;
    // Never forward a client-supplied route hint — the host edge trusts
    // x-pt-route(-sig) to skip its DB lookup, so a forged pair would let a
    // user reach another sandbox / internal port. Only the CP-built hint below
    // is allowed. (Today buildRouteHint always overwrites these, but stripping
    // here keeps it safe even if EDGE_HINT_SECRET were ever unset.)
    if (lk === 'x-pt-route' || lk === 'x-pt-route-sig') continue;
    // An app's gate credentials are for this hop, not for the app.
    if (lk === APP_TOKEN_HEADER || (lk === 'authorization' && (access.dropAuthorization || again?.dropAuthorization))) continue;
    // The dashboard session is Domain=.platinum.dev, so a signed-in browser sends
    // it to every preview, and the guest is whoever owns the sandbox: forwarding
    // it handed any tenant the session of anyone who opened their link (C1,
    // measured on Dev 2026-10-22). Ours are dropped here AND at the host edge
    // (platformCookies.ts); the app's own cookies pass byte-for-byte. An app's
    // access cookie stops here too (apps/access.ts).
    if (lk === 'cookie') {
      const kept = route.appAccess ? stripAccessCookies(stripPlatformCookies(v)) : stripPlatformCookies(v);
      if (kept !== null) fwdHeaders.set(k, kept);
      continue;
    }
    fwdHeaders.set(k, v);
  }
  // App routes: present an edge-parseable Host (sandbox-preview shape) so the
  // edge's parseHost doesn't 404 the .apps. host before reading the hint.
  // Sandbox routes keep their original Host (the edge regex already matches it).
  const edgeHost = appHost ? edgeHostForApp(route) : incomingHost;
  fwdHeaders.set('host', edgeHost);
  fwdHeaders.set('x-forwarded-for', req.headers.get('x-real-ip') ?? req.headers.get('x-forwarded-for') ?? '');
  fwdHeaders.set('x-forwarded-host', route.publicHost ?? incomingHost);
  // Honour the scheme the CLIENT used, which is NOT this hop's scheme.
  // Caddy terminates TLS and forwards plain HTTP to the CP, so url.protocol here
  // is always 'http' — stamping it told every guest app that an HTTPS request
  // arrived over HTTP. Measured end to end on prod 2026-08-04: an https:// curl
  // reached the guest as x-forwarded-proto: http. Caddy already sends the true
  // value (reverse_proxy sets X-Forwarded-Proto by default); prefer it.
  fwdHeaders.set('x-forwarded-proto', req.headers.get('x-forwarded-proto') ?? url.protocol.replace(':', ''));

  marks.hint = performance.now();

  // Build the HTTP/1.1 request line + header block. We force `Connection:
  // close` so the upstream signals end-of-body by closing the socket — that
  // way we don't need a content-length/chunked decoder, we just stream until
  // close.
  fwdHeaders.set('connection', 'close');
  // Stream uploads one request-body chunk at a time into the raw socket. The old
  // `await req.arrayBuffer()` made every concurrent upload a full-size live
  // native allocation before the upstream had accepted one byte. Bun already
  // enforces MAX_REQUEST_BODY_BYTES at ingress; this layer preserves a declared
  // Content-Length or emits proper HTTP/1.1 chunked framing when it is absent.
  const reqBodyStream = !['GET', 'HEAD'].includes(req.method) ? req.body : null;
  let requestBodyLength: number | null = null;
  if (reqBodyStream) {
    const rawLength = req.headers.get('content-length');
    if (rawLength !== null) {
      if (!/^\d+$/.test(rawLength) || !Number.isSafeInteger(Number(rawLength))) {
        void reqBodyStream.cancel(new Error('invalid content-length')).catch(() => {});
        return notFound('invalid-content-length', 400);
      }
      requestBodyLength = Number(rawLength);
      fwdHeaders.set('content-length', rawLength);
      fwdHeaders.delete('transfer-encoding');
    } else {
      fwdHeaders.delete('content-length');
      fwdHeaders.set('transfer-encoding', 'chunked');
    }
  } else {
    fwdHeaders.delete('transfer-encoding');
  }

  // The request head carries a route hint, so the host edge can skip its own Postgres lookup
  // (the CP's Postgres is bound to localhost, not reachable from sandbox hosts). Signed once the
  // connection to the edge is open: the edge trusts a hint for 30 s from its signature
  // (apps/edge/src/routeHint.ts), and a hint signed before a slow connect reached it too old. The
  // edge then read the route from its own database, where an app's port is never exposed, and
  // answered a live app 404 port-not-exposed.
  const reqHead = async () => {
    const hint = await buildRouteHint(route);
    if (hint) {
      fwdHeaders.set('x-pt-route', hint.payload);
      fwdHeaders.set('x-pt-route-sig', hint.sig);
    }
    let reqText = `${req.method} ${url.pathname}${url.search} HTTP/1.1\r\n`;
    for (const [k, v] of fwdHeaders) reqText += `${k}: ${v}\r\n`;
    return new TextEncoder().encode(reqText + '\r\n');
  };

  // Reserve before any upstream contact. Capacity failures are visible to the
  // caller and do not create a served-but-untracked request. The reservation
  // is released for edge verdicts, refused dials, client aborts, and every
  // other non-guest outcome; `served` wins exactly once when guest headers
  // arrive below.
  //
  // Admission is count-only and never waits (proxyAdmission.ts): per process,
  // per sandbox and per client address, released when the response body
  // settles. Proxied traffic never takes a /files transfer slot.
  let releaseTransfer: () => void;
  try {
    releaseTransfer = acquireProxyResponse(route.sbxId, clientKey);
  } catch (e) {
    if (!(e instanceof ProxyAdmissionRefused)) throw e;
    void reqBodyStream?.cancel(e).catch(() => {});
    if (visit) visit.to = undefined;
    return overloaded(e);
  }
  // Bun's idle timer on the client's connection would end the wait for the
  // response head at 61 s (PROXY_RESPONSE_HEAD_TIMEOUT_S). An open response body
  // re-arms it through `idle`.
  holdServerTimeout?.(PROXY_RESPONSE_HEAD_TIMEOUT_S);
  if (asleepAway(route)) {
    // Judged once more from the start when it runs, now with where it is. The body was not read.
    const up = !again?.woken && await wakeElsewhere(route.sbxId, signal);
    releaseTransfer();
    if (signal?.aborted) return clientLeft();
    const answer = () => appVmGone('not-running');
    if (!up && again?.tried) return answer();
    return proxyOnce(req, signal, suspendIdleTimeout, holdServerTimeout, visit, { appId: route.appAccess!.appId, orgId: route.orgId, answer,
      dropAuthorization: access.dropAuthorization || !!again?.dropAuthorization, tried: up ? again?.tried : route.sbxId, woken: up });
  }

  let reservation: RequestReservation;
  try {
    reservation = reserveRequest(route.sbxId, route.orgId, route.userId, route.internalOrg);
  } catch (e: any) {
    releaseTransfer();
    void req.body?.cancel(e).catch(() => {});
    if (visit) visit.to = undefined;
    return new Response('Sandbox request meter is temporarily overloaded.', {
      status: 503, headers: { 'retry-after': '1', 'content-type': 'text/plain; charset=utf-8' },
    });
  }
  const timing: { connectedAt?: number } = {};
  const sbxId = route.sbxId;
  const among = (route.among ?? 1) > 1;
  const appId = route.appAccess?.appId, orgId = route.orgId;
  marks.dial = performance.now();
  visit?.sending();
  try {
    const res = await forwardOverTcp({
      hostname: route.publicIp!,
      port: leg.port,
      ...(leg.scheme === 'tls' ? { tls: leg.tls } : {}),
      onServed: () => reservation.served(),
      // Debounced (see touchActivity) so a busy preview doesn't hammer the hot
      // sandboxes table; fire-and-forget, never blocks the proxy hot path.
      onActivity: () => { touchActivity(sbxId); if (visit) visit.byApp = true; },
      moved: visit,
      requestMethod: req.method,
      reqBytes: reqHead,
      reqBodyBytes: null,
      reqBodyStream,
      requestBodyLength,
      onTransferSettled: visit ? () => { releaseTransfer(); visit.sent(); } : releaseTransfer,
      signal,
      idle: suspendIdleTimeout && { suspend: suspendIdleTimeout, upstreamIdleMs: PROXY_UPSTREAM_IDLE_MS },
      timing,
      ...(among && appId !== undefined && !again?.tried ? { connectMs: APP_CONNECT_MS } : {}),
    });
    marks.headers = performance.now();
    marks.connected = timing.connectedAt;
    if (marks.headers - marks.start > PROXY_SLOW_LOG_MS) console.warn(proxySlowLine(route.sbxId, route.publicIp!, marks, `status=${res.status}`));
    edgeFailureWatch.note(route.publicIp!, route.sbxId, classifyEdgeResponse(res.status, res.headers, marks.headers - marks.dial));
    const verdict = res.headers.get(EDGE_VERDICT_HEADER) ?? '';
    const gone = route.appAccess !== undefined && APP_VM_GONE.has(verdict);
    if (among && appId !== undefined && res.status !== 499 && (timing.connectedAt === undefined || gone)) {
      // Its host could not reach it, or this process not its host. The next requests go elsewhere, and this one too
      // if it may be sent again: the VM may have acted on it before its host knew.
      shun(sbxId, verdict === 'upstream-unreachable' ? route.exposedPorts[0] : undefined);
      if (gone && !again?.tried && repeatable(req)) {
        void res.body?.cancel().catch(() => {});
        reservation.release();
        return await proxyOnce(req, signal, suspendIdleTimeout, holdServerTimeout, visit, { tried: sbxId, appId, orgId, answer: () => appVmGone(verdict), dropAuthorization: access.dropAuthorization || !!again?.dropAuthorization });
      }
    }
    if (gone) { void res.body?.cancel().catch(() => {}); return appVmGone(verdict); }
    return res;
  } catch (e) {
    marks.connected = timing.connectedAt;
    if (performance.now() - marks.start > PROXY_SLOW_LOG_MS) console.warn(proxySlowLine(route.sbxId, route.publicIp!, marks, `error=${(e as Error)?.message ?? e}`));
    edgeFailureWatch.note(route.publicIp!, route.sbxId, 'failed');
    releaseTransfer();
    visit?.sent(); // it may have failed before anything was there to say so
    if (e instanceof NotConnected && appId !== undefined) {
      // Nothing was sent, and the body was not read.
      shun(sbxId);
      reservation.release();
      return await proxyOnce(req, signal, suspendIdleTimeout, holdServerTimeout, visit, { tried: sbxId, appId, orgId, answer: () => notFound(e.message, e.status), dropAuthorization: access.dropAuthorization || !!again?.dropAuthorization });
    }
    throw e;
  } finally {
    reservation.release();
  }
}

/**
 * Response bodies are pull-coupled to the client. Once this many bytes are
 * queued for a client that is not reading, the upstream socket is paused, and
 * it resumes only when the client pulls again. Bun >= 1.4.2 stops pulling at
 * the client socket's writable edge (bunRuntime.ts), so a stalled reader holds
 * this queue, one socket read beyond it, and the kernel buffers; never the
 * rest of the upstream response.
 */
const PROXY_RESPONSE_HIGH_WATER_BYTES = 256 * 1024;
/** Each enqueued chunk is a fresh allocation of at most this size. */
const PROXY_RESPONSE_MAX_CHUNK_BYTES = 64 * 1024;
const MAX_CHUNK_METADATA_BYTES = 64 * 1024;

/**
 * Bun.serve's idleTimeout counts only the server's own reads and writes, so a
 * response write-blocked on a slow but progressing reader looks idle: with the
 * kernel and client buffers full (~1 MiB on loopback), Bun neither writes nor
 * pulls until the reader drains most of them, ~100 s at 8 KiB/s, and the timer
 * closed the download silently (responseStream.ts has the /files account).
 * A forward given `idle` therefore holds the server timer at the 255 s drain
 * timeout (never off) while its body is open and bounds the body itself:
 *  - paused (PROXY_RESPONSE_HIGH_WATER_BYTES queued, upstream paused): the
 *    client must pull within `clientStallMs`. A live reader pulls each time it
 *    has drained its buffers, so this is the slowest reader served
 *    (~1 MiB / 300 s, ~3.5 KiB/s, on loopback-sized buffers);
 *  - otherwise: upstream bytes or a pull within `upstreamIdleMs`, the bound
 *    the server timer gave a silent upstream before.
 * Normal completion re-arms the drain timeout for buffered bytes. Failure
 * instead arms a short timeout to close a downstream Bun is no longer pulling.
 */
const PROXY_CLIENT_STALL_MS = 300_000;
type ProxyIdleControl = {
  /** Returns the restore, called once with true on failure and false on completion. */
  suspend: () => (failed: boolean) => void;
  upstreamIdleMs: number;
  clientStallMs?: number;
};

/** A forward given `connectMs` never got a connection it could write to. `message` and `status`: what it would have answered without that. */
export class NotConnected extends Error { constructor(reason: string, readonly status: number) { super(reason); } }

/**
 * Forward one already-serialized HTTP/1.1 request over a raw TCP socket to the
 * host edge and stream the response back.
 *
 * What bounds the wait here (no app-level dial or first-byte timer):
 *   1. the client AbortSignal, which fires on client disconnect AND at
 *      Bun.serve's idleTimeout + 1s (60s here, see server.ts) even for a
 *      patient client that never gives up. Measured on Bun 1.3.14. Once the
 *      response body is open, `idle` replaces that timer (ProxyIdleControl).
 *   2. the response body's cancel() (below), which fires on a mid-stream
 *      client hangup.
 *   3. the kernel TCP retransmit budget (~75s) for a black-holed SYN.
 * See 7396f54: a 5s dial timer on this path produced false-negative 5xx under
 * host CPU load: the timer itself was the slop. Do not re-add one.
 */
let bunConnect: typeof bunTcpConnect = bunTcpConnect;
/** Test seam: what forwardOverTcp connects with. null puts Bun's back. */
export function __setTcpConnectForTests(connect: typeof bunTcpConnect | null): void { bunConnect = connect ?? bunTcpConnect; }

export function forwardOverTcp(opts: {
  /** Called once guest response headers arrive. Edge verdicts are never served. */
  onServed?: () => void;
  /**
   * Called once response headers arrive without an edge verdict: the guest
   * answered, or an edge too old to mark either case did. Never for a verdict
   * (port-not-exposed, token-required, ...) or a failure of this forward.
   */
  onActivity?: () => void;
  /** Called once when the request bytes are fully sent or abandoned. */
  onRequestBytesReleased?: () => void;
  /**
   * Called exactly once when the forward is over: at the headers for a refusal
   * or a response without a body, otherwise when the response body closes,
   * errors or is cancelled.
   */
  onTransferSettled?: () => void;
  /** Body bytes are added to these as they pass. */
  moved?: { bytesIn: number; bytesOut: number };
  requestMethod?: string;
  hostname: string;
  port: number;
  /** The request head, or what makes it once the connection is open (it may carry a route hint, which ages). */
  reqBytes: Uint8Array | (() => Promise<Uint8Array>);
  reqBodyBytes: Uint8Array | null;
  reqBodyStream?: ReadableStream<Uint8Array> | null;
  requestBodyLength?: number | null;
  signal?: AbortSignal;
  /** Replace the server idle timeout with body-level limits while the body is open. */
  idle?: ProxyIdleControl;
  /** Stamped with performance.now() when the connection to the edge is ready to write (TLS: verified). */
  timing?: { connectedAt?: number };
  /**
   * The caller has somewhere else to send this. A connection not ready to write after this long, or refused, throws
   * NotConnected: nothing was sent, and the request body is as it was given. What happens after that is as without it.
   */
  connectMs?: number;
  /**
   * TLS to the edge's pinned certificate (edgeTls.ts). Nothing is written until the handshake
   * verified it; one that does not verify is a 502 `edge-tls-unverified`, never a retry in clear.
   */
  tls?: EdgeLegTls;
}): Promise<Response> {
  const { hostname, port, reqBytes, reqBodyBytes, signal, onServed } = opts;
  let requestBytesReleased = false;
  const releaseRequestBytes = () => {
    if (requestBytesReleased) return;
    requestBytesReleased = true;
    opts.onRequestBytesReleased?.();
  };
  let transferSettled = false;
  const settleTransfer = () => {
    if (transferSettled) return;
    transferSettled = true;
    opts.onTransferSettled?.();
  };
  // Already-aborted signals never fire an `abort` event, so check before we
  // dial rather than opening a socket nobody will ever close.
  if (signal?.aborted) {
    void opts.reqBodyStream?.cancel(new Error('client aborted before upstream dial')).catch(() => {});
    releaseRequestBytes();
    settleTransfer();
    return Promise.resolve(notFound('client-aborted', 499));
  }
  // At most one request chunk is live beyond the request stream's own queue.
  // Declared bodies pass through unchanged; undeclared bodies are framed as
  // HTTP/1.1 chunked (the caller's forwarded headers say so).
  const requestReader = opts.reqBodyStream?.getReader();
  const requestIsChunked = !!requestReader && opts.requestBodyLength == null;
  let requestBodySeen = 0;
  let uploadWriter: ReturnType<typeof createBackpressuredWriter> | undefined =
    typeof reqBytes === 'function' ? undefined : createBackpressuredWriter([reqBytes, reqBodyBytes]);
  let headToMake = typeof reqBytes === 'function' ? reqBytes : null;
  let uploadPumpRunning = false;
  let requestEndRead = !requestReader;
  let uploadFinished = false;
  return new Promise<Response>((resolve, reject) => {
    let connected = false;
    // The response head accumulates in a buffer that grows by doubling, and the
    // CRLFCRLF search resumes where the last read's search stopped (as the host
    // edge does, apps/edge/src/rawHttpForward.ts). Each socket read used to copy
    // the whole head so far and re-scan it from byte 0: O(n^2) on the control
    // plane's single thread for a head trickled in small segments.
    let headerBuf: Uint8Array = new Uint8Array(0);
    let headerLen = 0;
    let headerScan = 0;
    let headersDone = false;
    let resolved = false;
    // Set on every teardown. After this nothing is enqueued and any socket
    // that still shows up gets ended.
    let dead = false;
    // The response body: not created yet, streaming, or settled.
    let body: 'none' | 'open' | 'settled' = 'none';
    let controller: ReadableStreamDefaultController<Uint8Array> | undefined;
    let socketPaused = false;
    let forwardFinished = false;
    // Body-level idle limits (ProxyIdleControl); armed only while the body is open.
    let restoreIdle: ((failed: boolean) => void) | undefined;
    let idleTimer: ReturnType<typeof setTimeout> | undefined;
    let lastProgressAt = 0;
    let pausedAt = 0;
    activeTcpForwards++;
    const finishForward = (failed: boolean) => {
      if (forwardFinished) return;
      forwardFinished = true;
      activeTcpForwards--;
      if (socketPaused) { socketPaused = false; pausedTcpForwards--; }
      if (idleTimer) { clearTimeout(idleTimer); idleTimer = undefined; }
      try { settleTransfer(); } finally { const restore = restoreIdle; restoreIdle = undefined; try { restore?.(failed); } catch {} }
    };
    // Body framing — set after we parse the headers. Three paths:
    //   chunked:        Transfer-Encoding: chunked
    //   content-length: identity body of known length (close after N bytes)
    //   close-delimited: neither header — body ends when upstream closes
    let chunked = false;
    let identityRemaining = -1;      // -1 = close-delimited
    let chunkBuf: Uint8Array = new Uint8Array(0);
    let chunkRemaining = 0;          // bytes left in current chunk
    let chunkExpectSize = true;      // next thing to parse is a chunk-size line
    let readingTrailers = false;

    let sock: any;
    const cleanup = () => { try { signal?.removeEventListener('abort', onAbort); } catch {} };
    const closeSocket = (abrupt = false) => {
      try { abrupt ? sock?.terminate?.() : sock?.end?.(); } catch {}
    };
    const cancelRequestUpload = (reason: unknown) => {
      uploadFinished = true;
      uploadWriter = undefined;
      void requestReader?.cancel(reason).catch(() => {});
      releaseRequestBytes();
    };
    const closeBody = () => {
      if (body !== 'open') return;
      body = 'settled';
      try { controller!.close(); } catch {}
      finishForward(false);
    };
    const errorBody = (reason: unknown) => {
      if (body !== 'open') return;
      body = 'settled';
      try { controller!.error(bodyAbortReason('proxy', reason, `${hostname}:${port}`)); } catch {}
      finishForward(true);
    };
    // Every terminal failure: settle whatever exists, then drop the socket.
    const fail = (reason: string, status: number, error: unknown = new Error(reason)) => {
      if (opts.connectMs !== undefined && !connected && status !== 499 && !resolved) {
        dead = true;
        resolved = true;
        cleanup();
        clearTimeout(connectTimer);
        uploadFinished = true;
        uploadWriter = undefined;
        requestReader?.releaseLock();
        releaseRequestBytes();
        reject(new NotConnected(reason, status));
        closeSocket(true);
        finishForward(true);
        return;
      }
      dead = true;
      cleanup();
      cancelRequestUpload(error);
      errorBody(error);
      if (!resolved) { resolved = true; resolve(notFound(reason, status)); }
      finishForward(true);
      closeSocket(true);
    };
    const pumpUpload = async (s: any) => {
      if (uploadPumpRunning || uploadFinished || dead) return;
      uploadPumpRunning = true;
      try {
        while (!dead && !uploadFinished) {
          if (headToMake) {
            const make = headToMake;
            headToMake = null;
            let head: Uint8Array;
            try { head = await make(); }
            catch (e) { return fail('request-head-failed', 502, e as Error); }
            if (dead) return;
            uploadWriter = createBackpressuredWriter([head, reqBodyBytes]);
          }
          if (uploadWriter) {
            if (!uploadWriter.pump((b) => s.write(b))) return;
            uploadWriter = undefined;
          }
          if (requestEndRead || !requestReader) {
            uploadFinished = true;
            releaseRequestBytes();
            return;
          }
          let read;
          try { read = await requestReader.read(); }
          catch { return fail('client-aborted-during-upload', 499); }
          if (dead || uploadFinished) return;
          if (read.done) {
            if (opts.requestBodyLength != null && requestBodySeen !== opts.requestBodyLength) {
              return fail('request-content-length-mismatch', 400);
            }
            requestEndRead = true;
            if (requestIsChunked) uploadWriter = createBackpressuredWriter([new TextEncoder().encode('0\r\n\r\n')]);
            continue;
          }
          const chunk = read.value;
          requestBodySeen += chunk.byteLength;
          if (opts.moved) opts.moved.bytesIn += chunk.byteLength;
          if (opts.requestBodyLength != null && requestBodySeen > opts.requestBodyLength) {
            return fail('request-content-length-mismatch', 400);
          }
          uploadWriter = requestIsChunked
            ? createBackpressuredWriter([
                new TextEncoder().encode(chunk.byteLength.toString(16) + '\r\n'),
                chunk,
                new TextEncoder().encode('\r\n'),
              ])
            : createBackpressuredWriter([chunk]);
        }
      } finally {
        uploadPumpRunning = false;
      }
    };
    const pauseSocket = () => {
      if (socketPaused || dead) return;
      socketPaused = true;
      pausedAt = Date.now();
      pausedTcpForwards++;
      try { sock?.pause?.(); } catch {}
    };
    const resumeSocket = () => {
      if (!socketPaused) return;
      socketPaused = false;
      pausedTcpForwards--;
      if (!dead) try { sock?.resume?.(); } catch {}
    };
    // Copy into owned chunks (a view would pin the socket read or the header
    // accumulator) and pause the upstream once the client queue is full. One
    // socket read can overshoot the high-water mark; nothing more.
    const emit = (data: Uint8Array) => {
      if (body !== 'open' || data.length === 0) return;
      if (opts.moved) opts.moved.bytesOut += data.length;
      for (let off = 0; off < data.length; off += PROXY_RESPONSE_MAX_CHUNK_BYTES) {
        controller!.enqueue(data.slice(off, Math.min(data.length, off + PROXY_RESPONSE_MAX_CHUNK_BYTES)));
      }
      if ((controller!.desiredSize ?? 1) <= 0) pauseSocket();
    };
    const completeBody = () => {
      closeBody();
      closeSocket();
    };

    const feedBody = (data: Uint8Array) => {
      if (dead || body !== 'open') return;
      if (!chunked) {
        if (identityRemaining === 0) return;  // already done
        if (identityRemaining > 0) {
          const take = Math.min(identityRemaining, data.length);
          emit(data.subarray(0, take));
          identityRemaining -= take;
          if (identityRemaining === 0) completeBody();
          return;
        }
        emit(data);
        return;
      }
      // Append + drain the chunk parser.
      if (chunkBuf.length) {
        const merged = new Uint8Array(chunkBuf.length + data.length);
        merged.set(chunkBuf, 0); merged.set(data, chunkBuf.length);
        chunkBuf = merged;
      } else {
        chunkBuf = data;
      }
      while (chunkBuf.length > 0 && body === 'open') {
        if (readingTrailers) {
          // Trailers are not forwarded; the body ends at the final CRLF.
          if (chunkBuf.length >= 2 && chunkBuf[0] === 0x0d && chunkBuf[1] === 0x0a) return completeBody();
          if (indexOfCRLFCRLF(chunkBuf) >= 0) return completeBody();
          if (chunkBuf.length > MAX_CHUNK_METADATA_BYTES) return fail('upstream-chunk-trailers-too-large', 502);
          return;
        }
        if (chunkExpectSize) {
          const nl = indexOfCRLF(chunkBuf);
          if (nl < 0) {
            if (chunkBuf.length > MAX_CHUNK_METADATA_BYTES) fail('upstream-chunk-size-too-large', 502);
            return;
          }
          const line = Buffer.from(chunkBuf.subarray(0, nl)).toString('latin1');
          // Drop chunk-extensions after `;`.
          const sizeHex = line.split(';')[0].trim();
          if (!/^[0-9a-f]+$/i.test(sizeHex)) return fail('upstream-invalid-chunk-size', 502);
          chunkRemaining = Number.parseInt(sizeHex, 16);
          if (!Number.isSafeInteger(chunkRemaining)) return fail('upstream-invalid-chunk-size', 502);
          chunkBuf = chunkBuf.subarray(nl + 2);
          chunkExpectSize = false;
          if (chunkRemaining === 0) {
            readingTrailers = true;
            chunkExpectSize = true;
            if (chunkBuf.length === 0) return;
            continue;
          }
        } else {
          // Reading chunkRemaining bytes of payload, then the trailing CRLF.
          if (chunkRemaining > 0) {
            const take = Math.min(chunkRemaining, chunkBuf.length);
            emit(chunkBuf.subarray(0, take));
            chunkBuf = chunkBuf.subarray(take);
            chunkRemaining -= take;
            if (chunkRemaining > 0) return;  // need more bytes
          }
          // Consume the CRLF after the chunk data.
          if (chunkBuf.length < 2) return;   // need more bytes
          if (chunkBuf[0] !== 0x0d || chunkBuf[1] !== 0x0a) return fail('upstream-invalid-chunk-delimiter', 502);
          chunkBuf = chunkBuf.subarray(2);
          chunkExpectSize = true;
        }
      }
      // A leftover view would pin the whole socket read it came from.
      if (chunkBuf.length && chunkBuf.byteLength !== chunkBuf.buffer.byteLength) chunkBuf = chunkBuf.slice();
    };

    const finishHeaders = (): boolean => {
      // Parse status line + headers from the accumulated head (everything before
      // the CRLF CRLF delimiter). Anything after goes into the body machine.
      const raw = headerBuf.subarray(0, headerLen);
      const headerEnd = indexOfCRLFCRLF(raw, headerScan);
      // A terminator can straddle two reads: resume 3 bytes back.
      if (headerEnd < 0) { headerScan = Math.max(0, headerLen - 3); return false; }
      const headBytes = raw.subarray(0, headerEnd);
      const rest = raw.subarray(headerEnd + 4);

      const headText = Buffer.from(headBytes).toString('latin1');
      const lines = headText.split('\r\n');
      const status = parseInt((lines[0].split(' ')[1] ?? '502').trim()) || 502;
      if (status === 101) { fail('upstream-unexpected-upgrade', 502); return true; }
      if (status >= 100 && status < 200) {
        // Interim response (100 Continue, 103 Early Hints): not forwarded; the
        // final response follows on the same socket.
        headerBuf.copyWithin(0, headerEnd + 4, headerLen);
        headerLen -= headerEnd + 4;
        headerScan = 0;
        return finishHeaders();
      }
      if (status < 200 || status > 599) { fail('upstream-invalid-status', 502); return true; }
      const respHeaders = new Headers();
      let upstreamChunked = false;
      let upstreamContentLength = -1;
      const names = new Set<string>();
      for (let i = 1; i < lines.length; i++) {
        const idx = lines[i].indexOf(':');
        if (idx < 0) continue;
        const k = lines[i].slice(0, idx).trim().toLowerCase();
        const v = lines[i].slice(idx + 1).trim();
        if (k !== 'set-cookie' && !names.has(k)) {
          names.add(k);
          if (names.size > SANDBOX_PROXY_MAX_HEADER_NAMES) { fail('upstream-too-many-headers', 502); return true; }
        }
        if (k === 'transfer-encoding' && v.toLowerCase().includes('chunked')) {
          upstreamChunked = true;
          continue;                    // strip — we decode and re-frame
        }
        if (k === 'content-length') {
          const n = /^\d+$/.test(v) ? Number(v) : NaN;
          if (!Number.isSafeInteger(n) || (upstreamContentLength >= 0 && upstreamContentLength !== n)) {
            fail('upstream-invalid-content-length', 502);
            return true;
          }
          upstreamContentLength = n;
        }
        if (HOP_BY_HOP.has(k)) continue;
        // A guest must not set, overwrite or expire the dashboard session
        // (`Set-Cookie: __Secure-pt.session_token=…; Domain=.platinum.dev`).
        // The host edge drops these too; this hop also covers an edge that has
        // not been rolled yet. Every other Set-Cookie passes.
        if (k === 'set-cookie' && isPlatformSetCookie(v)) continue;
        respHeaders.append(k, v);
      }
      chunked = upstreamChunked;
      if (chunked) respHeaders.delete('content-length');
      if (!chunked && upstreamContentLength >= 0) identityRemaining = upstreamContentLength;
      headersDone = true;
      resolved = true;
      headerBuf = new Uint8Array(0);
      headerLen = 0;
      // Only a current edge can prove a guest answered. Old edges have no marker:
      // preserve their response but never bill an ambiguous reply (including a
      // genuine guest 502). The edge strips guest-forged markers before stamping.
      if (respHeaders.get(EDGE_SERVED_HEADER) === '1') onServed?.();
      else if (!respHeaders.has(EDGE_VERDICT_HEADER)) ambiguousLegacyEdgeResponses++;
      if (!respHeaders.has(EDGE_VERDICT_HEADER)) opts.onActivity?.();
      if (!uploadFinished) cancelRequestUpload(new Error('upstream responded before request upload completed'));
      const noBody = opts.requestMethod?.toUpperCase() === 'HEAD' || status === 204 || status === 304
        || (!chunked && identityRemaining === 0);
      if (noBody) {
        resolve(new Response(null, { status, headers: respHeaders }));
        finishForward(false);
        closeSocket();
        return true;
      }
      body = 'open';
      if (opts.idle) {
        const { upstreamIdleMs, clientStallMs = PROXY_CLIENT_STALL_MS } = opts.idle;
        // Checked on a coarse tick; a deadline is at most half the shorter limit late.
        const tick = Math.max(50, Math.min(upstreamIdleMs, clientStallMs) / 2);
        const check = () => {
          idleTimer = undefined;
          if (body !== 'open' || dead) return;
          const now = Date.now();
          const stalled = socketPaused;
          const deadline = stalled ? pausedAt + clientStallMs : lastProgressAt + upstreamIdleMs;
          if (now < deadline) { idleTimer = setTimeout(check, Math.min(tick, deadline - now)); return; }
          console.warn(`[sbx-proxy] ${stalled ? `client read nothing for ${clientStallMs} ms` : `no progress for ${upstreamIdleMs} ms`}; closing ${hostname}:${port}`);
          fail(stalled ? 'client-stalled' : 'response-idle', 504);
        };
        lastProgressAt = Date.now();
        restoreIdle = opts.idle.suspend();
        idleTimer = setTimeout(check, tick);
      }
      const stream = new ReadableStream<Uint8Array>({
        start(c) { controller = c; },
        // The client drained below the high-water mark: read the upstream again.
        pull() { lastProgressAt = Date.now(); resumeSocket(); },
        // Client disconnect (Bun >= 1.4.2 cancels the body) or a consumer that
        // gave up. Drop the upstream and release admission.
        cancel(reason) {
          if (body !== 'open') return;
          body = 'settled';
          dead = true;
          cleanup();
          cancelRequestUpload(reason);
          finishForward(true);
          closeSocket(true);
        },
      }, { highWaterMark: PROXY_RESPONSE_HIGH_WATER_BYTES, size: (chunk) => chunk?.byteLength ?? 0 });
      resolve(new Response(stream, { status, headers: respHeaders }));
      // `rest` is a view into the header accumulator; emit() copies it.
      if (rest.length) feedBody(rest);
      return true;
    };

    // `Bun.connect` returns Promise<Socket>. If the TCP connect itself fails
    // (ECONNREFUSED / EHOSTUNREACH / DNS) the Promise rejects BEFORE any of
    // the socket callbacks fire, so the `error` handler below doesn't catch
    // it. Without an explicit .catch the rejection becomes an unhandled
    // promise rejection and Bun exits the process — taking the whole CP
    // down. This was the 502 we saw at 21:57:01 (host-agent on a sandbox
    // host was briefly unreachable, CP crashed, systemd restarted us 3 s
    // later, and Cloudflare 502'd every request in that window).
    //
    // Tracked as a single dummy `sock` reference too: code below calls
    // `sock.end()` on resolution paths — even though the cast types it as
    // Socket, at runtime it's a Promise. Catching synchronous-reject
    // failures here protects us regardless of whether Bun.connect returns
    // a sync Socket or an async Promise in any given build.
    // A TLS leg that is not verified EDGE_TLS_HANDSHAKE_TIMEOUT_MS after the dial (a dropped SYN,
    // a peer that never answers the ClientHello) fails, counted, rather than holding the request.
    const connectTimer: ReturnType<typeof setTimeout> | undefined = opts.connectMs === undefined ? undefined
      : setTimeout(() => { if (!connected && !dead) fail('upstream-connect-timeout', 504); }, opts.connectMs);
    const ready = () => { connected = true; clearTimeout(connectTimer); if (opts.timing) opts.timing.connectedAt = performance.now(); };
    let tlsDone = false;
    const tlsTimer: ReturnType<typeof setTimeout> | undefined = opts.tls ? setTimeout(() => {
      if (dead || tlsDone) return;
      noteEdgeTlsFailure(hostname, port, 'failed', `no verified handshake ${EDGE_TLS_HANDSHAKE_TIMEOUT_MS} ms after the dial`);
      fail('edge-tls-handshake-timeout', 504);
    }, EDGE_TLS_HANDSHAKE_TIMEOUT_MS) : undefined;
    const connectPromise = Promise.resolve(bunConnect({
      hostname,
      port,
      ...(opts.tls ? { tls: pinnedTlsOptions(opts.tls) } : {}),
      socket: {
        open(s) {
          sock = s;
          // Over TLS a write before the handshake is dropped (Bun writes 0): handshake() starts the upload.
          if (opts.tls) {
            if (dead) { try { s.end(); } catch {} }
            return;
          }
          ready();
          // Aborted while the SYN was still outstanding: Bun.connect can't be
          // cancelled, so the socket arrives after we are already dead.
          if (dead) { try { s.end(); } catch {} return; }
          // Bun's socket.write() SHORT-WRITES once the kernel send buffer fills
          // and drops the rest silently. A single write() truncated every body
          // past the send buffer (~64 KiB–1 MiB per net.ipv4.tcp_wmem), so the
          // upstream hung on the missing Content-Length bytes and the request
          // 502'd at the proxy budget — every file upload above that size. Drain
          // the request across `drain` events instead. See socketWrite.ts.
          void pumpUpload(s);
        },
        handshake(s, ok, err) {
          tlsDone = true;
          clearTimeout(tlsTimer);
          if (!opts.tls || dead) return;
          if (!ok || err) {
            // Only a certificate that is not the pin is "unverified"; a reset or close mid-handshake
            // (an edge restarting) is a failed connection. Neither is retried in clear.
            const e = handshakeFailure(err);
            const unverified = e instanceof EdgeTlsUnverified;
            noteEdgeTlsFailure(hostname, port, unverified ? 'unverified' : 'failed', unverified ? (e as EdgeTlsUnverified).code : e.message);
            return fail(unverified ? 'edge-tls-unverified' : 'edge-tls-handshake-failed', 502, e);
          }
          ready();
          void pumpUpload(s);
        },
        drain(s) {
          if (dead) return;
          void pumpUpload(s);
        },
        data(_s, chunk) {
          // Post-teardown packet: nothing may be enqueued any more.
          if (dead) return;
          try {
            if (headersDone) {
              lastProgressAt = Date.now();
              feedBody(new Uint8Array(chunk));
              return;
            }
            const total = headerLen + chunk.length;
            if (total > SANDBOX_PROXY_MAX_HEADER_BYTES) return fail('upstream-headers-too-large', 502);
            if (total > headerBuf.length) {
              const want = Math.max(total, headerBuf.length * 2, 4096);
              // An unparsable cap (NaN) leaves the head unbounded, as it always did.
              const grown = new Uint8Array(total <= SANDBOX_PROXY_MAX_HEADER_BYTES ? Math.min(want, SANDBOX_PROXY_MAX_HEADER_BYTES) : want);
              grown.set(headerBuf.subarray(0, headerLen));
              headerBuf = grown;
            }
            headerBuf.set(chunk, headerLen);
            headerLen = total;
            finishHeaders();
          } catch (e) {
            // A response head Headers refuses, or a body the consumer already
            // tore down: either way this forward is over and must settle.
            fail(headersDone ? 'upstream-body-error' : 'upstream-invalid-response-head', 502, e);
          }
        },
        close() {
          clearTimeout(tlsTimer);
          if (opts.connectMs !== undefined && !connected && !dead) return fail('upstream-connect-failed', 502);
          cleanup();
          cancelRequestUpload(new Error('upstream socket closed'));
          if (body === 'open') {
            // Every byte the socket delivered was parsed in data(), so a body
            // still open here is either close-delimited (done) or truncated.
            if (chunked) errorBody(new Error('upstream-truncated-chunked-body'));
            else if (identityRemaining > 0) errorBody(new Error('upstream-truncated-content-length-body'));
            else closeBody();
          } else if (!resolved) {
            resolved = true;
            // The sandbox is running (its route resolved); its app, or a hop
            // in front of it, closed the connection without answering.
            resolve(notFound('upstream-closed-before-headers', 502, 'The sandbox closed the connection before its app answered.'));
          }
          dead = true;
          finishForward(true);
        },
        error(_s, e) {
          // Suppress the "Controller is already closed" race-log: it fires
          // when the response consumer (Caddy/client) hung up before the
          // upstream's last packet. It's the expected teardown signal, not
          // actionable for operators. The genuinely useful upstream-failure
          // cases (refused, reset, DNS) keep logging.
          const msg = e?.message ?? String(e);
          if (!/Controller is already closed|Invalid state/.test(msg)) {
            console.error(`[sbx-proxy] upstream error ${hostname}:${port} ${msg}`);
          }
          fail('upstream-error', 502, e);
        },
      },
    }));
    connectPromise.then(s => {
      sock = s;
      if (dead) { try { s.end(); } catch {} }
    }).catch(e => {
      const msg = e?.message ?? String(e);
      const code = e?.code ? ` (${e.code})` : '';
      console.error(`[sbx-proxy] connect failed ${hostname}:${port} ${msg}${code}`);
      if (opts.tls) noteEdgeTlsFailure(hostname, port, 'failed', `${msg}${code}`);
      fail('upstream-connect-failed', 502, e);
    });

    // The client went away (disconnect, or Bun.serve reaping an idle
    // connection). End the upstream socket so it isn't left in ESTABLISHED
    // against a wedged host, and settle so the promise isn't pinned forever.
    // The 499 body is cosmetic (the client is already gone and Bun discards
    // it) but it keeps the settle path honest. fail() resolves BEFORE ending
    // the socket: Bun delivers the resulting `close` synchronously from
    // terminate(), and close() would otherwise report our own teardown as
    // 'upstream-closed-before-headers'.
    const onAbort = () => fail('client-aborted', 499, new Error('client aborted'));
    signal?.addEventListener('abort', onAbort, { once: true });
    // Every teardown path goes through fail(), closeBody() or cancel(), each of
    // which removes this listener or runs after the body settled, where a late
    // abort only re-closes an already ended socket.
  });
}

// Find index of '\r\n\r\n' in a Uint8Array at or after `from`, or -1 if not present.
function indexOfCRLFCRLF(buf: Uint8Array, from = 0): number {
  for (let i = from; i + 3 < buf.length; i++) {
    if (buf[i] === 0x0d && buf[i + 1] === 0x0a && buf[i + 2] === 0x0d && buf[i + 3] === 0x0a) return i;
  }
  return -1;
}
// Find index of '\r\n' in a Uint8Array, or -1 if not present.
function indexOfCRLF(buf: Uint8Array): number {
  for (let i = 0; i + 1 < buf.length; i++) {
    if (buf[i] === 0x0d && buf[i + 1] === 0x0a) return i;
  }
  return -1;
}

/**
 * Does a preview hostname name a sandbox that exists, on a port it exposes?
 * For Caddy's on-demand TLS permission endpoint (src/tlsAsk.ts): the route
 * cache and the same lookup the proxy itself uses, so the answer cannot drift
 * from what would be served.
 */
export async function sandboxHostServable(hostHeader: string): Promise<boolean> {
  const m = matchSandboxHost(hostHeader);
  if (!m) return false;
  // One spelling of the port per name: `08080-<id>` and `008080-<id>` route to
  // 8080 too, and each spelling is another certificate, ~36 per exposed port
  // within a 63-character label, times every wildcard site (review 2026-11-16).
  // Every URL the platform hands out spells the port plainly (previewHostname).
  if (hostHeader.toLowerCase().split(':')[0]!.split('.')[0] !== `${m.port}-${m.shortId}`) return false;
  // Fresh, not from the route cache: issuance is rare and a stale row let a
  // sandbox deleted seconds earlier keep earning certificates (measured on dev).
  const row = await lookupRoute(m.shortId, { fresh: true });
  return !!row && !row.deleted && tlsPortServable(row.exposedPorts, m.port, !!matchEnvdHost(hostHeader));
}

/**
 * Whether a preview hostname has a shape we hand out (previewHost.ts
 * previewHostname): flat, under a region of ours, or under the compatibility
 * domain. Routing takes any labels between, which behind a site that takes any
 * name would be one more certificate for each word anyone thinks of.
 */
export function issuedPreviewName(host: string): boolean {
  const domain = sbxDomainValue(), name = host.toLowerCase();
  if (!domain || !name.endsWith(`.${domain}`)) return false;
  const under = name.slice(0, -(domain.length + 1)).split('.').slice(1).join('.');
  return !under || isPublicRegion(under) || `${under}.${domain}` === e2bDomainConfigured();
}

/**
 * Whether a certificate may be issued for this port of a sandbox: one it
 * exposes (public or token-gated), which is every port the proxy and the edge
 * will serve (privatePortVerdict, the edge's port-not-exposed). Any other port
 * only ever answers 404, and a yes for all 65,535 let one sandbox owner spend
 * the domain's Let's Encrypt allowance (50 certificates a week) on names that
 * serve nothing. Kept: e2b's envd channel (<49983>-<id>.<PT_E2B_DOMAIN>, which
 * matches this grammar when that domain is one label under the sandbox domain);
 * it is the CP's own RPC surface, never an exposed port.
 */
export function tlsPortServable(exposedPorts: readonly number[], port: number, isEnvdHost: boolean): boolean {
  return exposedPorts.includes(port) || isEnvdHost;
}
