// Platinum edge proxy — Bun.serve.
// Routes  http(s)://<port>-<sbx_short_id>.<host_ip>.nip.io  →  internal VM ip:port
// Source of truth: Postgres `sandboxes` table (internalIp + exposedPorts).
//
// Hot path: parse Host → cache lookup (200ms TTL) → fetch upstream → stream response.
// WebSocket upgrade: open client WS to upstream, forward messages bidirectionally.

import postgres from 'postgres';
import { extractPreviewToken, resolveEdgePreviewSecret, verifyPreviewToken } from './previewToken';
import { buildForwardHeaders, buildForwardHeadersWs } from './forwardHeaders';
import { decodeRouteHint, HINT_MAX_AGE_MS_DEFAULT, maxAgeMsFromEnv, resolveRouteHintSecret } from './routeHint';
import { makeRouteLookup, msFromEnv, withDeadline, isTimedOut, LOOKUP_TIMEOUT_MS_DEFAULT, LOOKUP_BREAKER_MS_DEFAULT } from './routeLookup';
import { edgeVerdict, EDGE_SERVED_HEADER } from './verdict';
import { makeAutoResume, parseResumeMs, type ResumeRoute } from './autoResume';
import { gatePreviewRequest } from './previewGate';
import { closeRevokedGrants, makeWsProxyHandlers, prepareWsProxy, type PreparedWsProxy } from './wsProxy';
import { PREVIEW_WS_SERVE_LIMITS } from './guestWebSocket';
import { forwardWithWakeRetry, dialWithWakeRetry } from './wakeRetry';
import { breakOff } from './endSocket';
import { initObservability, captureException, flushSentry } from './observability';
import { forwardViaRawSocket, suspendServerIdleTimeout, EDGE_RESPONSE_HEAD_TIMEOUT_MS, EDGE_RESPONSE_IDLE_MS, EDGE_DRAIN_IDLE_TIMEOUT_S } from './rawHttpForward';
import { assertSupportedBunRuntime } from './bunRuntime';
import { isTcpTunnelRequest, isTcpExposure, makeTcpClaimVerifier, prepareTcpTunnel, trustedProxyV1Line, TCP_CLAIM_MAX_AGE_MS } from './tcpTunnel';
import { isGuestUpstream } from './upstreamPin';
import { acquireEdgeUpgrade, EdgeTransportExhausted } from './transportAdmission';
import { edgeWsBudget } from './wsBudget';
import { createDirectTcp, type DirectBinding } from './directTcp';
import { makePeerGate } from './peerGate';
import { DIRECT_CONTROL_HOST } from './directRouting';
import { makeDirectRouting, type GuestCall } from './directListener';
import type { DirectSocketData } from './directSockets';
import { hostBindingOf, parseHostCheckMode, resolveEdgeHostId } from './hostBinding';
import { parseSandboxHost as parseHost } from './sandboxHost';
import { dialUnlessStale, isGuestGoneVerdict, makeSharedRecheck, RECHECK_FIRST_MS_DEFAULT, type FreshRoute } from './staleRoute';
import { startCpTlsListener } from './cpTls';

// Error tracking. No-op until PT_SENTRY_DSN is set. Fire-and-forget: init now
// dynamically imports @sentry/bun (gated on the DSN) so it must NOT block — or be
// awaited by — the edge starting to serve. A failure inside can never abort boot
// (init swallows its own errors), and the .catch is a belt-and-braces backstop.
initObservability().catch((e) => console.error('[observability] init failed (non-fatal):', e));
// Guest response streaming is only bounded on Bun >= 1.4.2 (bunRuntime.ts).
// Warn, never refuse: this is the host's only :80 listener, and a refusal would
// crash-loop it into systemd's start limit, taking every preview on the host
// down, where an older Bun only costs memory under stalled readers. Host rolls
// and restart-edge-proxy.sh install the required Bun before restarting.
assertSupportedBunRuntime(undefined, process.env, console.error, { onUnsupported: 'warn' });

const PORT = parseInt(process.env.EDGE_PORT ?? '8080');
// What this process serves (directListener.ts):
//   proxy   :80 (the default, and the platinum-edge-proxy unit): previews from the control plane and
//           direct TCP. EDGE_DIRECT_PORT is ignored: the direct listener is another process's.
//   direct  the direct TLS listener alone (the platinum-edge-direct unit): a tenant that floods it or
//           fills its memory takes down only it, never :80 and every other tenant's previews. The
//           CP's close still arrives on :80, which relays it here over loopback.
//   all     both in one process: local development and tests.
const EDGE_ROLE = (() => {
  const r = (process.env.EDGE_ROLE ?? '').trim().toLowerCase();
  if (r === 'direct' || r === 'all') return r;
  if (r && r !== 'proxy') console.error(`[edge] EDGE_ROLE=${JSON.stringify(process.env.EDGE_ROLE)} is not proxy|direct|all: running as proxy`);
  return 'proxy' as const;
})();
// Bounded pool + pooler-safe config. prepare:false is REQUIRED behind a
// transaction pooler (PlanetScale PSBouncer): server-side prepared statements
// can't be reused across pooled connections. Harmless on a direct connection
// (small per-query parse cost). The timeouts stop a slow query from pinning a
// pooled connection forever and exhausting the shared connection budget.
const makeDb = () => postgres(process.env.DATABASE_URL ?? 'postgres://platinum_admin:devpass_change_me@127.0.0.1:5432/platinum', {
  // 2, not 16. This pool is PER HOST and multiplies by fleet size, against a
  // server whose max_connections is 25. Three hosts at the old ceiling is 48
  // potential connections — more than the whole budget, before the CP takes its
  // share. That is exactly the shape of the 2026-08-04 READ-ONLY outage, where
  // our own oversubscription (a pool of 40 vs 25) made PgBouncer lose its auth
  // connection and start serving a read-only replica; pg_is_in_recovery() lied
  // and /health stayed green throughout.
  //
  // The edge only ever runs TWO queries: a route lookup (trivial indexed) and a
  // 30s token_revocations poll. Two connections cover both with headroom, and
  // postgres.js opens lazily and reaps at idle_timeout, so the steady state is
  // ~1. The ceiling is what matters here, and it must not scale the fleet into
  // the database's limit.
  max: parseInt(process.env.EDGE_DB_POOL_MAX ?? '2'),
  idle_timeout: 30,
  max_lifetime: 60 * 30,
  connect_timeout: 5,
  prepare: false,
  // statement_timeout CANNOT be sent as a startup parameter behind PlanetScale's
  // PSBouncer transaction pooler ("unsupported startup parameter: statement_timeout"),
  // which silently breaks every edge query (sandbox resolve -> 404). Omit it; the
  // edge's queries are trivial indexed lookups and connect_timeout/idle_timeout
  // already cover connection hygiene. (Same pooler constraint the CP hit.)
  connection: { application_name: 'platinum-edge' } as any,
});
// `let`: a route lookup that times out replaces the pool (routeLookup.ts). The
// old pool is closed at once, which fails every query still waiting on one of
// its sockets instead of leaving it to the kernel's retransmit timeout (490 s
// on 2026-11-11). Every reader below reads DB at call time.
let DB = makeDb();
function resetDb(): void {
  const old = DB;
  DB = makeDb();
  subscribeRevocations();
  old.end({ timeout: 0 }).catch(() => {});
}
const CACHE_TTL_MS = 200;
const ROUTE_CACHE_MAX = 10_000;

type Route = {
  fullId: string;
  internalIp: string;
  ports: number[];
  orgId: string;
  state: string;
  deleted: boolean;
  exposures: Record<string, { public: boolean; has_token: boolean }>;
  autoResume?: boolean;
  /** An app's public hostname (routeHint.ts HintPayload): only the CP's signed hint can name it. */
  publicHost?: string;
  /** sandboxes.host_id: set on a route from this edge's own database only. */
  hostId?: string | null;
};
const cache = new Map<string, { route: Route | null; until: number }>();

// Trusted hint headers from the CP gateway. Sandbox hosts can be firewalled
// to refuse Postgres entirely — when the CP gateway has already done the
// lookup it forwards the resolved internal-ip + exposed-ports + state +
// per-port public-flag, signed with EDGE_HINT_SECRET. Edge skips the DB
// query entirely if the hint is valid.
// The key comes from routeHint.ts resolveRouteHintSecret, the same function
// the CP signs with: EDGE_HINT_SECRET, else derived from EDGE_HMAC_SECRET.
const HINT_SECRET = resolveRouteHintSecret(process.env);
console.log(`[edge] route hints ${HINT_SECRET ? `ON (${(process.env.EDGE_HINT_SECRET ?? '').trim() ? 'EDGE_HINT_SECRET' : 'derived from EDGE_HMAC_SECRET'})` : 'OFF: no EDGE_HINT_SECRET and no real EDGE_HMAC_SECRET, every route is a database lookup'}`);

// How long a signed route hint stays usable after the CP issued it. A hint is
// built per request and consumed on the next hop in milliseconds, so this only
// bounds a captured/replayed one: 30 s (routeHint.ts HINT_MAX_AGE_MS_DEFAULT)
// against clock skew of a few ms. It is enforced only when the hint carries an
// `iat` (an older CP omits it, so a mixed-version fleet keeps working — see
// buildRouteHint on the CP side). A value that is not a positive number keeps
// the default: parsed as NaN it would compare false, and every hint be eternal.
const HINT_MAX_AGE_MS = maxAgeMsFromEnv(process.env.EDGE_HINT_MAX_AGE_MS, HINT_MAX_AGE_MS_DEFAULT);
// Refuse hints with no issue time (routeHint.ts, check 3). Only once the CP that
// signs this host's hints stamps iat — otherwise every preview here would 404.
const HINT_REQUIRE_IAT = process.env.EDGE_HINT_REQUIRE_IAT === '1';

// Decode + verify a CP-supplied hint header. Returns null if missing or invalid.
// The decode, signature, Host-binding and expiry checks live in routeHint.ts so
// they are unit-testable; `expectShortId` is the shortId parsed from the
// request's Host, which the hint's id must match.
async function routeFromHint(hintB64: string | null, sigB64u: string | null, expectShortId: string): Promise<Route | null> {
  const j = await decodeRouteHint(hintB64, sigB64u, expectShortId, {
    secret: HINT_SECRET, maxAgeMs: HINT_MAX_AGE_MS, requireIat: HINT_REQUIRE_IAT,
  });
  if (!j) return null;
  return {
    fullId: j.id,
    internalIp: j.internalIp,
    ports: j.ports ?? [],
    orgId: j.orgId ?? '',
    state: j.state ?? 'running',
    deleted: !!j.deleted,
    exposures: j.exposures ?? {},
    autoResume: j.autoResume !== false,
    publicHost: j.publicHost,
  };
}

// The database lookup, bounded (routeLookup.ts): an answer, `none`, or
// `unavailable` within EDGE_DB_LOOKUP_TIMEOUT_MS. Never a hang.
const routeLookup = makeRouteLookup<Route>({
  query: (shortId) => lookupDB(shortId, Date.now()),
  timeoutMs: msFromEnv(process.env.EDGE_DB_LOOKUP_TIMEOUT_MS, LOOKUP_TIMEOUT_MS_DEFAULT),
  breakerMs: msFromEnv(process.env.EDGE_DB_BREAKER_MS, LOOKUP_BREAKER_MS_DEFAULT),
  resetPool: resetDb,
});

// Where routes came from, logged once a minute when there was traffic. On a
// host where the CP's hints verify, db stays near 0; a jump in db or any
// timeout means the database is back on the request path.
const routeSources = { hint: 0 };
setInterval(() => {
  const s = routeLookup.drainStats();
  const hint = routeSources.hint; routeSources.hint = 0;
  if (hint || s.db || s.shed) {
    console.log(`[edge-route] last 60 s: hint=${hint} db=${s.db} none=${s.none} timeouts=${s.timeouts} errors=${s.errors} shed=${s.shed}`);
  }
}, 60_000).unref?.();

// A preview host's id is a sandbox id without its `sbx_`: a ULID (26 Crockford
// base32 characters), as the API's gateway already requires (sandboxProxy.ts
// isSandboxShortId). Prod EU and US: 0 live sandboxes with any other id
// (2026-11-15). parseSandboxHost takes any [a-z0-9]+, so every other shape was a
// database lookup, and a cache entry keyed by up to a whole Host header, per
// request.
const SANDBOX_SHORT_ID = /^[0-9a-hjkmnp-tv-z]{26}$/i;
export const isSandboxShortId = (shortId: string) => SANDBOX_SHORT_ID.test(shortId);

async function lookup(shortId: string): Promise<Route | null | 'unavailable'> {
  if (!isSandboxShortId(shortId)) return null;
  const now = Date.now();
  const c = cache.get(shortId);
  if (c && c.until > now) return c.route;
  const r = await routeLookup.lookup(shortId);
  if (r.kind === 'route') return r.route;
  if (r.kind === 'none') return null;
  return 'unavailable';
}

async function lookupDB(shortId: string, now: number): Promise<Route | null> {
  const fullPattern = `sbx_${shortId}`;
  // Named columns only, never the whole row (to_jsonb(s) read every column,
  // env_vars included). The edge's database role is granted exactly these.
  const rows = await DB`
    SELECT id, internal_ip, exposed_ports, org_id, deleted_at, state, metadata, host_id, auto_resume
      FROM sandboxes
     WHERE lower(id) = lower(${fullPattern})
     LIMIT 1
  `;
  let route: Route | null = null;
  if (rows[0]) {
    route = {
      fullId: rows[0].id,
      internalIp: rows[0].internal_ip,
      ports: rows[0].exposed_ports ?? [],
      orgId: rows[0].org_id,
      state: rows[0].state,
      deleted: !!rows[0].deleted_at,
      exposures: rows[0].metadata?.exposures ?? {},
      autoResume: rows[0].auto_resume !== false,
      hostId: rows[0].host_id ?? null,
    };
  }
  // Entries live CACHE_TTL_MS but were never deleted, only overwritten: one
  // per distinct id ever asked about. Past ROUTE_CACHE_MAX, drop the expired
  // ones (nearly all of them at a 200 ms TTL), and start over if that is not
  // enough.
  if (cache.size >= ROUTE_CACHE_MAX) {
    for (const [k, v] of cache) if (v.until <= now) cache.delete(k);
    if (cache.size >= ROUTE_CACHE_MAX) cache.clear();
  }
  cache.set(shortId, { route, until: now + CACHE_TTL_MS });
  return route;
}

// Auto-resume on inbound HTTP — E2B parity: apps/edge/src/autoResume.ts, with
// its two failure modes claimed in autoResume.test.ts. The request waits up to
// AUTO_RESUME_MS; 30 s is generous for archive-rehydrate, fine for a normal
// pause-resume cycle.
const CP_BASE   = process.env.CONTROL_PLANE_URL ?? 'http://127.0.0.1:3000';
const CP_TOKEN  = process.env.ADMIN_TOKEN ?? 'dev_admin_token_change_me';
const AUTO_RESUME_MS = parseResumeMs(process.env.AUTO_RESUME_MS);
const autoResume = makeAutoResume({
  cpBase: CP_BASE, cpToken: CP_TOKEN, resumeMs: AUTO_RESUME_MS,
  onRunning: (shortId) => { cache.delete(shortId); },
});
const wakeIfNeeded = (shortId: string, route: Route): Promise<Route | null> =>
  autoResume.wakeIfNeeded(shortId, route as ResumeRoute) as Promise<Route | null>;

// A guest that has not answered is asked about, not given up on (staleRoute.ts):
// after EDGE_GUEST_RECHECK_MS of silence, then at doubling intervals, the edge
// asks the control plane whether the sandbox still runs at the address it
// dialled, and a route that went stale is judged again (rejudgeStale, after the
// request handler). One read per sandbox at a time. EDGE_GUEST_RECHECK_MS=0
// turns it off.
const GUEST_RECHECK_MS = process.env.EDGE_GUEST_RECHECK_MS?.trim() === '0'
  ? 0 : msFromEnv(process.env.EDGE_GUEST_RECHECK_MS, RECHECK_FIRST_MS_DEFAULT);
const recheckRoute = makeSharedRecheck((fullId) => autoResume.currentRoute(fullId));
console.log(`[edge] silent-guest route recheck ${GUEST_RECHECK_MS ? `after ${GUEST_RECHECK_MS} ms` : 'OFF (EDGE_GUEST_RECHECK_MS=0)'}`);

// The edge is the security-critical VERIFIER of preview tokens. Without a real
// EDGE_HMAC_SECRET it used to verify with the source-published default — fail
// OPEN: anyone could mint a valid token for any sandbox+port — and the
// PT_PRODUCTION guard meant to stop that never fired, because nothing put
// PT_PRODUCTION in a host's edge env. It now fails CLOSED whatever the env
// says: refuse to start under PT_PRODUCTION=1 (render-edge-env.sh sets it on
// every host), otherwise refuse every private token. Contract and cases:
// previewToken.ts resolveEdgePreviewSecret, pinned in previewToken.test.ts.
const { secret: HMAC_SECRET, warning: HMAC_WARNING } = resolveEdgePreviewSecret(process.env);
if (HMAC_WARNING) {
  console.error(`[edge] ${HMAC_WARNING}`);
  if (!HMAC_SECRET) { try { captureException(new Error(HMAC_WARNING), { source: 'edge-hmac-secret' }); } catch {} }
}

// Raw TCP tunnels are the CP's to open: its ingress signs each one with a
// single-use claim (tcpTunnel.ts, x-pt-tcp-claim) under the same key. Without
// the flag an unsigned tunnel is still served, as before, and logged: an edge
// rolled ahead of its CP must not refuse every tunnel. Turn it on per host once
// that host's CP signs (OPS.md, host edge). The window also bounds the v1
// PROXY-address claim an older CP sends.
const TCP_REQUIRE_CLAIM = process.env.EDGE_TCP_REQUIRE_CLAIM === '1';
const TCP_CLAIM_WINDOW_MS = maxAgeMsFromEnv(process.env.EDGE_TCP_CLAIM_MAX_AGE_MS, TCP_CLAIM_MAX_AGE_MS);
const verifyTcpClaim = makeTcpClaimVerifier(HMAC_SECRET, { maxAgeMs: TCP_CLAIM_WINDOW_MS });
console.log(`[edge-tcp] tunnel claim ${TCP_REQUIRE_CLAIM ? 'REQUIRED' : 'logged, not required (EDGE_TCP_REQUIRE_CLAIM unset)'}, window ${TCP_CLAIM_WINDOW_MS} ms`);

// Only the CP and this host may use :80 (peerGate.ts). EDGE_PEER_GATE unset is
// off; audit logs untrusted peers and serves them; enforce refuses them.
const peerGate = makePeerGate({ mode: process.env.EDGE_PEER_GATE, trusted: process.env.EDGE_TRUSTED_PEERS });
for (const p of peerGate.problems) console.error(`[edge-peer] ${p}`);
console.log(`[edge-peer] peer gate ${peerGate.summary}`);

// A route from this edge's own database must name a sandbox placed on this
// host (hostBinding.ts): internal IPs repeat across hosts.
const EDGE_HOST_ID = resolveEdgeHostId(process.env);
const { mode: HOST_CHECK, ok: HOST_CHECK_OK } = parseHostCheckMode(process.env.EDGE_HOST_CHECK);
if (!HOST_CHECK_OK) console.error(`[edge] EDGE_HOST_CHECK=${JSON.stringify(process.env.EDGE_HOST_CHECK)} is not off|audit|enforce: enforcing`);
console.log(`[edge] host check ${!EDGE_HOST_ID ? 'OFF: no EDGE_HOST_ID (render-edge-env.sh writes it), database routes are not bound to this host' : `${HOST_CHECK} for ${EDGE_HOST_ID}`}`);

// In-memory revocation set. Refreshed on startup + whenever the CP emits a
// `pt_token_revoked` LISTEN/NOTIFY (it does that inside the revoke handler).
// One slow safety-net poll (5 min) catches any missed notifications — pg
// LISTEN drops the queue if the connection goes away. The previous design
// polled every 5 s on every sandbox host, which was 17 280 unnecessary DB
// round-trips per host per day in the steady state (revokes are rare).
const revokedTokens = new Set<string>();
// One refresh at a time, each bounded: a hung query used to stay pending for
// ever and every 30 s tick added another behind it on the same 2-connection pool.
let revokedInFlight = false;
const REVOKED_TIMEOUT_MS = msFromEnv(process.env.EDGE_DB_REVOCATIONS_TIMEOUT_MS, 5_000);
async function refreshRevoked() {
  if (revokedInFlight) return;
  revokedInFlight = true;
  try {
    const q = DB`SELECT token FROM token_revocations`;
    q.catch(() => {});
    const rows = await withDeadline(q, REVOKED_TIMEOUT_MS);
    if (isTimedOut(rows)) { console.error(`[edge] token_revocations refresh gave no answer in ${REVOKED_TIMEOUT_MS} ms; keeping the last set (${revokedTokens.size})`); return; }
    const next = new Set<string>();
    for (const r of rows) next.add(r.token as string);
    revokedTokens.clear();
    for (const t of next) revokedTokens.add(t);
    // A socket already open on a token that is now revoked ends now (wsProxy.ts).
    closeRevokedGrants((t) => revokedTokens.has(t));
  } catch {} finally { revokedInFlight = false; }
}
refreshRevoked();
// 30s poll is the PRIMARY revocation path. LISTEN/NOTIFY (below) does NOT work
// through a transaction pooler (PlanetScale PSBouncer) — the pooler has no
// stable backend, so the subscription silently drops. So we poll every 30s
// (bounds revoked-token staleness to ≤30s on a pooler) and treat LISTEN as a
// best-effort instant-push optimization on direct connections.
setInterval(refreshRevoked, 30 * 1000);
// Best-effort push (works on a direct connection; no-op/dropped behind a pooler,
// caught below so it's non-fatal). CP's POST /:id/revoke-token emits
//   NOTIFY pt_token_revoked, '<token>'
function subscribeRevocations(): void {
  DB.listen('pt_token_revoked', (payload?: string) => {
    if (payload) { revokedTokens.add(payload); closeRevokedGrants((t) => t === payload); }
    refreshRevoked();
  }).catch((e) => console.warn('[edge] LISTEN pt_token_revoked failed:', e?.message));
}
subscribeRevocations();

async function verifyHmac(token: string, sandboxId: string, port: number, expectGeneration = 0): Promise<boolean> {
  if (!HMAC_SECRET || revokedTokens.has(token)) return false;
  return verifyPreviewToken(token, HMAC_SECRET, sandboxId, port, expectGeneration);
}

async function notFound(reason: string): Promise<Response> {
  return edgeVerdict(`<!doctype html><meta charset=utf-8><title>404</title>
<body style="font-family:ui-monospace,monospace;background:#0a0a0a;color:#999;padding:40px">
  <h1 style="color:#fff">404</h1>
  <p>This sandbox URL is not active.</p>
  <p style="color:#666;font-size:12px">${reason}</p>
</body>`, 404, reason, { 'content-type': 'text/html; charset=utf-8' });
}

// One upgraded connection's slot in the WebSocket/TCP pool (transportAdmission.ts),
// or the 503 that refuses it. Taken before the guest is dialled; released by the
// websocket close handler (wsProxy.ts), or here on any path that never upgrades.
function admitUpgrade(sandboxKey: string): (() => void) | Response {
  try { return acquireEdgeUpgrade(sandboxKey); }
  catch (e) {
    if (!(e instanceof EdgeTransportExhausted)) throw e;
    return edgeVerdict('Too many WebSocket connections', 503, `upgrade-${e.scope}-cap`, { 'retry-after': String(e.retryAfterS) });
  }
}

// Upgrade-data shape attached when the proxy accepts a WebSocket from the client.
type WSData = {
  upstreamUrl: string;       // ws://<internalIp>:<port><pathAndQuery>
  upstreamHeaders: Record<string, string>;
  upstream?: WebSocket;      // populated in open()
  pendingFromClient: (string | Uint8Array)[]; // buffered before upstream opens
  pendingBytes: number;      // running byte total so we can cap the buffer
  prepared?: PreparedWsProxy;
  clientClosed?: { code?: number; reason?: string };
  release?: () => void;
  /** A direct-listener socket's grant and lease (directSockets.ts). */
  direct?: DirectSocketData['direct'];
};

// Bound the pre-open buffer. If the upstream is genuinely down, the client
// might shovel a lot of frames at us before the connect timer fires —
// without a cap a misbehaving client could pin RAM. 4 MiB is generous for
// any realistic warm-up burst and small enough to be irrelevant.
const PENDING_BUFFER_BYTES = 4 * 1024 * 1024;
// Bun.connect doesn't expose its own timeout, and we deliberately don't
// impose one ourselves on the WS upgrade — the previous 10 s wall-clock
// guard was firing false-negative 1011 closes on the user's bot under
// CPU load, and bumping it to 30 s would just push the cliff out. The
// client (browser) holds the real deadline: if it gives up the WS
// `close` callback fires and we close upstream. Bun.connect's own
// `error`/`close` callbacks cover the "upstream gone / refused" case.
// The kernel's TCP RTO retries (1-3-7-15-31 s = ~75 s max) cap the
// wait if both ends hang silent. No app-level timer needed.

// Permanent backstop (mirrors the CP, server.ts). A single bad upstream
// connection — or any stray rejection in the proxy path — must NEVER take down
// the edge: on a single-host fleet that is a cluster-wide preview outage. The
// per-connection .catch above handles the known Bun.connect case; these catch
// everything else so the proxy stays up. Genuinely fatal startup faults raise
// via other paths and aren't masked.
process.on('unhandledRejection', (reason) => {
  const msg = (reason as any)?.stack ?? (reason as any)?.message ?? String(reason);
  console.error('[edge] unhandledRejection — keeping process alive:', msg);
  try { captureException(reason, { source: 'unhandledRejection' }); } catch {}
});
process.on('uncaughtException', (err) => {
  console.error('[edge] uncaughtException — keeping process alive:', (err as any)?.stack ?? err);
  try { captureException(err, { source: 'uncaughtException' }); } catch {}
});
// ── Direct TCP ingress (directTcp.ts) ──
// `direct: true` tcp exposures of the sandboxes on THIS host, accepted here on
// their public port. The edge asks the control plane as `self`: its per-host key
// names the host, so no id has to be configured (or can be stale). A legacy host
// on the shared admin token sets HOST_ID instead (render-edge-env.sh).
// PT_DIRECT_TCP=0 turns it off.
const HOST_ID = (process.env.HOST_ID ?? '').trim() || 'self';
const directTcp = process.env.PT_DIRECT_TCP === '0' || EDGE_ROLE === 'direct' ? null : createDirectTcp({
  async fetchBindings(report) {
    const res = await fetch(`${CP_BASE}/internal/hosts/${encodeURIComponent(HOST_ID)}/tcp-bindings`, {
      method: 'POST',
      headers: { authorization: `Bearer ${CP_TOKEN}`, 'content-type': 'application/json' },
      body: JSON.stringify(report),
      signal: AbortSignal.timeout(5_000),
    });
    if (!res.ok) throw new Error(`control plane ${res.status}`);
    // Same pin as every other upstream (upstreamPin.ts). A binding with no
    // address yet (stopped) stays: its connection wakes it, and the wake
    // below is pinned too.
    return ((await res.json()) as { bindings: DirectBinding[] }).bindings.filter((b) => {
      if (!b.internal_ip || isGuestUpstream(b.internal_ip)) return true;
      console.error(`[edge-direct] ${b.sbx_id}:${b.port} dropped: ${b.internal_ip} is not a guest address`);
      return false;
    });
  },
  async wake(b) {
    const shortId = b.sbx_id.replace(/^sbx_/, '').toLowerCase();
    const woke = await wakeIfNeeded(shortId, {
      fullId: b.sbx_id, internalIp: b.internal_ip ?? '', ports: [b.port], orgId: '', state: b.state,
      deleted: false, exposures: {}, autoResume: b.auto_resume,
    });
    return woke?.internalIp && isGuestUpstream(woke.internalIp) ? woke.internalIp : null;
  },
  maxConnsPerPort: Number(process.env.PT_TCP_MAX_CONNS_PER_PORT ?? 256),
  maxConnsPerIp: Number(process.env.PT_TCP_MAX_CONNS_PER_IP ?? 64),
});
if (directTcp) {
  const tick = () => directTcp.refresh().catch((e) => console.error('[edge-direct] refresh failed:', e?.message ?? e));
  tick();
  setInterval(tick, Number(process.env.PT_DIRECT_TCP_REFRESH_MS ?? 5_000)).unref?.();
  console.log(`[edge-direct] on for host ${HOST_ID}`);
} else {
  console.log(`[edge-direct] off (${EDGE_ROLE === 'direct' ? 'EDGE_ROLE=direct' : 'PT_DIRECT_TCP=0'})`);
}

// Drain buffered error events on shutdown, then exit (edge has no other
// graceful-shutdown path; default signal handling would exit immediately).
// Connections go on meanwhile. What they have not delivered by then is lost,
// and both sides must see that: the exit alone looks like a normal end.
// The direct listener is closed last: the file of its close socket goes with it.
for (const sig of ['SIGTERM', 'SIGINT'] as const) {
  process.on(sig, async () => { await flushSentry(); breakOff(); try { direct.stop(); } finally { process.exit(0); } });
}

// Auto-resume can wait up to AUTO_RESUME_MS (default 30 s) for a paused
// sandbox to come back. Default Bun idleTimeout is 10 s, which closes the
// connection mid-resume. Lift it generously. An open guest response body
// suspends it and uses it for a silent guest instead (rawHttpForward.ts).
const EDGE_IDLE_TIMEOUT_S = Math.max(30, Math.ceil(AUTO_RESUME_MS / 1000) + 5);
// A forward gives the guest EDGE_RESPONSE_HEAD_TIMEOUT_MS (100 s) to start its
// response, and answers 504 past it (rawHttpForward.ts). Bun's idle timer would
// cut the CP's connection first: a request waiting on a guest's first byte reads
// and writes nothing, so EDGE_IDLE_TIMEOUT_S (35 s) was the real limit, and the
// CP turned the closed socket into a 502. Each forward holds the timer above the
// head limit; an open response body then re-arms it (EdgeIdleControl).
const EDGE_HEAD_HOLD_S = Math.min(EDGE_DRAIN_IDLE_TIMEOUT_S, Math.ceil(EDGE_RESPONSE_HEAD_TIMEOUT_MS / 1000) + 10);

// ── Direct routing (directListener.ts) ──
// A second listener, TLS, for clients that reach this host directly instead of through the
// region's control plane. Off unless EDGE_DIRECT_PORT names a port and every other piece is
// there; it serves the guest through the same two legs as :80 (upgradeToGuest, forwardToGuest).
const direct = makeDirectRouting({
  env: process.env, hostId: EDGE_HOST_ID, hmacSecret: HMAC_SECRET,
  cpBase: CP_BASE, cpToken: CP_TOKEN, cpConfigured: !!(process.env.CONTROL_PLANE_URL && process.env.ADMIN_TOKEN),
  isRevoked: (t) => revokedTokens.has(t),
  verifyToken: verifyHmac,
  wake: wakeIfNeeded,
  notFound,
  upgradeToGuest, forwardToGuest,
  wsHandlers: { ...makeWsProxyHandlers({ pendingBufferBytes: PENDING_BUFFER_BYTES }), ...PREVIEW_WS_SERVE_LIMITS },
  idleTimeoutS: EDGE_IDLE_TIMEOUT_S,
  maxRequestBodyBytes: Number.parseInt(process.env.PT_EDGE_MAX_REQUEST_BODY_BYTES ?? String(128 * 1024 * 1024)),
});

// The proxy's handlers, bound on :80 and, for the control plane's encrypted leg, on
// EDGE_CP_TLS_PORT with this host's own key (cpTls.ts): the same gate, hints, claims and legs.
const proxyServe = (port: number, tls?: { cert: string; key: string }) => Bun.serve<WSData>({
  port,
  ...(tls ? { tls } : {}),
  maxRequestBodySize: Number.parseInt(process.env.PT_EDGE_MAX_REQUEST_BODY_BYTES ?? String(128 * 1024 * 1024)),
  idleTimeout: EDGE_IDLE_TIMEOUT_S,
  async fetch(req, srv) {
    const start = performance.now();
    // Bun normally gives fetch() an absolute request URL, but direct loopback
    // probes can arrive as only "/" (observed on fresh hosts). The one-argument
    // URL constructor throws on that form, turning a healthy edge process into
    // an HTTP 500 and making the deploy health gate reject every rollout.
    // A fixed base is safe because only pathname/searchParams are used below;
    // absolute URLs keep their own origin.
    const url = new URL(req.url, 'http://localhost');
    const host = req.headers.get('host') ?? '';
    // Before anything else: a peer that is neither this host nor its CP gets no
    // route lookup, no wake and no guest (peerGate.ts).
    if (peerGate.check(srv.requestIP(req)?.address, host) === 'refuse') return notFound('peer-not-trusted');
    // The control plane's close for the direct listener (directRouting.ts DIRECT_CLOSE_*), claim-checked.
    if (host.toLowerCase() === DIRECT_CONTROL_HOST) return EDGE_ROLE === 'all' ? direct.control(req, url) : direct.forwardControl(req, url);
    const parsed = parseHost(host);
    if (!parsed) return notFound('host-format');

    // A raw TCP tunnel needs the CP's claim (tcpTunnel.ts). Judged before the
    // route lookup, so an unsigned one costs no database query and never gets
    // near a wake.
    const tcpTunnel = isTcpTunnelRequest(req.headers);
    const tcpClaim = tcpTunnel ? await verifyTcpClaim(req.headers, host) : undefined;
    if (tcpClaim && !tcpClaim.ok) {
      console.log(`[edge-tcp] ${host} claim ${tcpClaim.reason}${TCP_REQUIRE_CLAIM ? ': refused' : ' (served: EDGE_TCP_REQUIRE_CLAIM is off)'}`);
      if (TCP_REQUIRE_CLAIM) return notFound(`tcp-claim-${tcpClaim.reason}`);
    }

    // Prefer CP-signed hint header (avoids per-request Postgres roundtrip from
    // the host edge — Postgres is bound to the CP's localhost). Falls back to
    // direct DB lookup when the gateway isn't in front of us (single-host dev).
    let route = await routeFromHint(
      req.headers.get('x-pt-route'),
      req.headers.get('x-pt-route-sig'),
      parsed.shortId,
    );
    if (route) routeSources.hint++;
    if (!route) {
      const looked = await lookup(parsed.shortId);
      // The database did not answer in time: say so in milliseconds. A 503 the
      // CP can retry or report beats a request held until the idle timeout.
      if (looked === 'unavailable') {
        return edgeVerdict('Route lookup unavailable', 503, 'route-lookup-unavailable', { 'retry-after': '1' });
      }
      route = looked;
      // Our own database knows every sandbox in the region, not only ours: one
      // placed on another host is that host's to dial (hostBinding.ts). Refused
      // before the gate, so it is never woken from here either.
      if (route && !route.deleted && hostBindingOf(route.hostId, EDGE_HOST_ID) === 'elsewhere' && HOST_CHECK !== 'off') {
        console.log(`[edge] ${host} placed on ${route.hostId ?? 'no host'}, not ${EDGE_HOST_ID}: ${HOST_CHECK === 'enforce' ? 'refused' : 'served (EDGE_HOST_CHECK=audit)'}`);
        if (HOST_CHECK === 'enforce') return notFound('sandbox-not-on-this-host');
      }
    }
    if (!route || route.deleted) return notFound('no-such-sandbox');
    // A raw TCP tunnel from the CP's ingress reaches tcp exposures only, and is
    // refused before the gate so it can never wake a sandbox for an http port.
    if (tcpTunnel && !isTcpExposure(route.exposures, parsed.port)) return notFound('port-not-tcp');
    // Port, then token (default-private; public exposures skip it), then — only
    // for a request that has earned access — auto-resume: a stopped/archived
    // sandbox is woken on the first inbound HTTP (E2B's "auto-resume on
    // tunneled port"), bounded by AUTO_RESUME_MS, unless its owner turned
    // auto_resume off. The order is the contract; it lives in ./previewGate.
    // The token arrives as `?t=`, `x-pt-token`, `x-pt-preview-token` or the
    // Daytona SDKs' `x-daytona-preview-token`
    // (./previewToken, extractPreviewToken).
    const token = extractPreviewToken(req.headers, url);
    const gate = await gatePreviewRequest({
      route, port: parsed.port,
      token,
      verifyToken: verifyHmac,
      wake: (r) => wakeIfNeeded(parsed.shortId, r),
    });
    if (!gate.ok) {
      if (gate.reason === 'bad-token') await new Promise(r => setTimeout(r, 50));
      return notFound(gate.reason);
    }
    route = gate.route;
    const justWoke = gate.justWoke;
    // Dial a guest or nothing (upstreamPin.ts): a forged route must not turn
    // the edge into a way onto this host's loopback, gateway or metadata service.
    if (!isGuestUpstream(route.internalIp)) {
      console.error(`[edge] ${host} refused: upstream ${route.internalIp} is not a guest address`);
      return edgeVerdict('Upstream refused', 502, 'upstream-not-guest');
    }

    url.searchParams.delete('t');
    const cleanQs = url.searchParams.toString();
    const pathAndQs = url.pathname + (cleanQs ? '?' + cleanQs : '');

    // ── Raw TCP tunnel (tcpTunnel.ts) ──
    if (tcpTunnel) {
      const target = { hostname: route.internalIp!, port: parsed.port };
      // PROXY v1 for exposures that asked for it: the guest sees the player's
      // address instead of the host's (Paper/Velocity proxy-protocol) — but
      // only an address the CP signed. This :80 is internet-reachable, and the
      // raw headers let anyone hand the guest a made-up source (tcpTunnel.ts).
      // The tunnel claim, when it held, is the signature; otherwise an older
      // CP's v1 claim, inside the same window.
      const wantsProxy = (route.exposures[String(parsed.port)] as { proxy_protocol?: boolean } | undefined)?.proxy_protocol === true;
      const proxyLine = wantsProxy
        ? await trustedProxyV1Line(req.headers, host, HMAC_SECRET, { claim: tcpClaim, maxAgeMs: TCP_CLAIM_WINDOW_MS })
        : undefined;
      // A sandbox this connection just woke may not be listening yet: retry a
      // refused dial for up to 15 s, as wakeRetry.ts does for a GET.
      const deadline = Date.now() + (justWoke ? 15_000 : 0);
      const release = admitUpgrade(parsed.shortId);
      if (release instanceof Response) return release;
      let prepared: Awaited<ReturnType<typeof prepareTcpTunnel>>;
      for (;;) {
        try { prepared = await prepareTcpTunnel(target, { proxyLine, budget: edgeWsBudget, sandboxKey: parsed.shortId }); break; }
        catch (e: any) {
          if (Date.now() >= deadline || req.signal.aborted) {
            release();
            console.log(`[edge-tcp] ${host} → ${target.hostname}:${target.port} ${e?.message ?? e}`);
            return edgeVerdict('TCP upstream unavailable', 502, 'upstream-tcp-unavailable');
          }
          await Bun.sleep(500);
        }
      }
      const ok = srv.upgrade(req, {
        data: { upstreamUrl: `tcp://${target.hostname}:${target.port}`, upstreamHeaders: {}, pendingFromClient: [], pendingBytes: 0, prepared, release },
      });
      if (!ok) { prepared.close(1011, 'client upgrade failed'); release(); return new Response('upgrade failed', { status: 500 }); }
      console.log(`[edge-tcp] ${host} → ${target.hostname}:${target.port} open ${(performance.now() - start).toFixed(1)}ms claim=${tcpClaim?.ok ? 'ok' : tcpClaim?.reason}`);
      return undefined as any;
    }

    // The guest legs (WebSocket, then HTTP) are shared with the direct listener (directListener.ts).
    const call: GuestCall = {
      host, parsed, route, justWoke, token, pathAndQs, start,
      incoming: req.headers, clientIp: srv.requestIP(req)?.address ?? '',
    };
    if (req.headers.get('upgrade')?.toLowerCase() === 'websocket') return upgradeToGuest(req, srv, call);
    return forwardToGuest(req, srv, call);
  },

  // The WebSocket proxy: apps/edge/src/wsProxy.ts, claimed in wsProxy.test.ts.
  // Client message size and send buffer: guestWebSocket.ts (PREVIEW_WS_SERVE_LIMITS).
  websocket: { ...makeWsProxyHandlers({ pendingBufferBytes: PENDING_BUFFER_BYTES }), ...PREVIEW_WS_SERVE_LIMITS },
});
/**
 * The main listener. When another program has its port (a web server that came up first after a reboot, an edge
 * somebody left running), wait here until it is free. Do not exit instead: systemd stops the unit for good after
 * 10 quick starts (platinum-edge-proxy.service), and every restart of it cuts the direct connections, which work
 * without this port.
 */
async function listenOnMainPort(): Promise<ReturnType<typeof proxyServe>> {
  let waitingSince = 0;
  for (;; await Bun.sleep(1_000)) {
    try {
      const listener = proxyServe(PORT);
      if (waitingSince) console.log(`[edge-proxy] got :${PORT} after waiting ${Math.round((performance.now() - waitingSince) / 1_000)} s: the previews on this host are served`);
      return listener;
    } catch (e: any) {
      if (e?.code !== 'EADDRINUSE') throw e;
      if (waitingSince) continue;
      waitingSince = performance.now();
      captureException(e, { source: 'mainListener' });
      console.error(`[edge-proxy] :${PORT} is taken by another program: no preview on this host is served until it is free (trying every second)`);
    }
  }
}
const server = EDGE_ROLE === 'direct' ? null : await listenOnMainPort();

/** The WebSocket leg: dial the guest, then answer the client's upgrade (wsProxy.ts). */
async function upgradeToGuest(req: Request, srv: import('bun').Server<WSData>, c: GuestCall): Promise<Response> {
  // ── WebSocket upgrade ──
  const { host, parsed, justWoke, token, pathAndQs } = c;
  let route = c.route;
  let upstreamUrl = `ws://${route.internalIp}:${parsed.port}${pathAndQs}`;
  // Contract lives in forwardHeaders.ts so it is testable and cannot drift
  // from the HTTP path below — they disagreed before.
  const fwHeaders = buildForwardHeadersWs(c.incoming, route.publicHost ?? host, c.clientIp);
  const admitted = admitUpgrade(parsed.shortId);
  if (admitted instanceof Response) { c.direct?.release?.(); return admitted; }
  // A direct socket's per-address slot (directListener.ts) goes back with its edge slot, once.
  let released = false;
  const release = c.direct?.release ? () => { if (released) return; released = true; admitted(); c.direct!.release!(); } : admitted;
  const prepareTo = (url: string, signal: AbortSignal) => prepareWsProxy({
    upstreamUrl: url, upstreamHeaders: fwHeaders, pendingFromClient: [], pendingBytes: 0,
  }, { sandboxKey: parsed.shortId }, signal);
  let prepared: Awaited<ReturnType<typeof prepareWsProxy>>;
  try {
    if (justWoke || !GUEST_RECHECK_MS) {
      // The upgrade that woke the sandbox may beat the guest's listener (wakeRetry.ts). Its
      // retries outlast Bun's idle timeout after a long wake, so the hold is raised as the
      // HTTP path does.
      if (justWoke) { try { srv.timeout(req, EDGE_HEAD_HOLD_S); } catch {} }
      prepared = await dialWithWakeRetry(() => prepareTo(upstreamUrl, req.signal), { justWoke, signal: req.signal, log: (l) => console.log(l) });
    } else {
      // A handshake the guest does not answer: is it still the sandbox's guest (staleRoute.ts)?
      const dialledIp = route.internalIp;
      const out = await dialUnlessStale({
        dial: (signal) => prepareTo(upstreamUrl, signal), dialledIp,
        recheck: () => recheckRoute(route.fullId), signal: req.signal, firstMs: GUEST_RECHECK_MS,
      });
      if (out.kind === 'stale') {
        console.log(`[edge-ws] ${host} → ${dialledIp}:${parsed.port} stale: ${out.fresh === 'gone' ? 'gone' : `${out.fresh.state} ${out.fresh.internalIp ?? '-'}`}`);
        const again = await rejudgeStale(parsed.shortId, route, out.fresh, parsed.port, token);
        if (!again.ok) { release(); return again.response; }
        upstreamUrl = `ws://${again.route.internalIp}:${parsed.port}${pathAndQs}`;
        // The rejudge may have woken it (a CDP client connecting while its browser paused).
        const woken = again.justWoke === true;
        if (woken) { try { srv.timeout(req, EDGE_HEAD_HOLD_S); } catch {} }
        prepared = await dialWithWakeRetry(() => prepareTo(upstreamUrl, req.signal), { justWoke: woken, signal: req.signal, log: (l) => console.log(l) });
      } else {
        prepared = out.value;
      }
    }
  } catch (e: any) {
    release();
    console.log(`[edge-ws] guest rejected before client acceptance: ${e?.message ?? e}`);
    return edgeVerdict('WebSocket upstream unavailable', 502, 'upstream-websocket-unavailable');
  }
  if (req.signal.aborted) {
    prepared.close();
    release();
    return edgeVerdict('client aborted', 499, 'client-aborted');
  }
  // A direct socket whose sandbox the control plane closed while the guest was dialled never
  // opens (directSockets.ts block): the close may have come between admission and here.
  if (c.direct?.isBlocked()) {
    prepared.close();
    release();
    return edgeVerdict('Direct access to this browser is paused: a person took control. Use the control-plane URL.', 409, 'direct-held');
  }
  // A private port's socket is held to the token it was let in on: closed
  // when that token is revoked (wsProxy.ts armGrant).
  const isPublic = (route.exposures[String(parsed.port)] as { public?: boolean } | undefined)?.public === true;
  const grant = !isPublic && token ? { token } : undefined;
  const ok = srv.upgrade(req, {
    data: {
      upstreamUrl,
      upstreamHeaders: fwHeaders,
      pendingFromClient: [],
      pendingBytes: 0,
      prepared,
      release,
      ...(grant ? { grant } : {}),
      ...(c.direct ? { direct: { fullId: c.direct.fullId, port: c.direct.port, token: c.direct.token, plumbing: c.direct.plumbing, leaseUntil: 0 } } : {}),
    },
    // The client is told the subprotocol the guest chose. Without it Bun
    // answers the first one the client offered, whatever the guest picked.
    ...(prepared.protocol ? { headers: { 'Sec-WebSocket-Protocol': prepared.protocol } } : {}),
  });
  if (!ok) {
    prepared.close(1011, 'client upgrade failed');
    release();
    return new Response('upgrade failed', { status: 500 });
  }
  // An upgrade the edge accepted is one request at the meter, as the control plane counts it
  // (sandboxProxy.ts meterFinish), and activity unless it says it is plumbing.
  c.direct?.served();
  return undefined as any;
}

/** The HTTP leg: one forward to the guest over a raw socket (rawHttpForward.ts). */
async function forwardToGuest(req: Request, srv: import('bun').Server<WSData>, c: GuestCall): Promise<Response> {
  const { host, parsed, justWoke, token, pathAndQs, start } = c;
  const route = c.route;
  const url = new URL(req.url, 'http://localhost');
  // ── HTTP forward (raw TCP, NOT fetch) ──
  // Bun's `fetch()` rejects responses with too many/too-big headers
  // (`Malformed_HTTP_Response`) — its internal HTTP parser caps the
  // headers section. To pass 1500+ Set-Cookie / large CSP / Link-preload
  // responses unchanged we open a raw TCP socket and parse HTTP/1.1
  // manually (same approach as apps/api/src/sandboxProxy.ts on the CP
  // gateway side). Hop-by-hop stripping + manual redirect handling lives
  // inside forwardViaRawSocket.
  // Contract lives in forwardHeaders.ts — pinned by forwardHeaders.test.ts.
  const fwHeaders = buildForwardHeaders(
    c.incoming, route.publicHost ?? host, { port: parsed.port, shortId: parsed.shortId }, c.clientIp,
  );

  try {
    // The request that woke the sandbox may arrive before the guest listens
    // (a resume is a cold boot): wakeRetry.ts retries connect-level failures
    // for GET/HEAD for a few seconds. Every other request forwards once.
    try { srv.timeout(req, EDGE_HEAD_HOLD_S); } catch {}
    const bodyless = ['GET', 'HEAD'].includes(req.method);
    const forwardTo = (ip: string, signal: AbortSignal, woke: boolean) => forwardWithWakeRetry(() => forwardViaRawSocket({
      method:    req.method,
      hostname:  ip,
      port:      parsed.port,
      pathAndQs,
      headers:   fwHeaders,
      body:      bodyless ? null : (req.body ?? null),
      signal,
      sandboxKey: parsed.shortId,
      idle:      { suspend: () => suspendServerIdleTimeout(srv, req), upstreamIdleMs: EDGE_RESPONSE_IDLE_MS },
      headTimeoutMs: EDGE_RESPONSE_HEAD_TIMEOUT_MS,
    }), { justWoke: woke, method: req.method, log: (l) => console.log(l) });
    let upstreamIp = route.internalIp!;
    let resp: Response;
    if (justWoke || !GUEST_RECHECK_MS) {
      resp = await forwardTo(upstreamIp, req.signal, justWoke);
    } else {
      // A guest that does not answer, or refuses: is it still the sandbox's
      // guest? A stop that began after this route was read leaves it
      // `running` here, and a frozen guest never answers (staleRoute.ts).
      const dialledIp = upstreamIp;
      const out = await dialUnlessStale({
        dial: (signal) => forwardTo(dialledIp, signal, false), dialledIp,
        recheck: () => recheckRoute(route.fullId), signal: req.signal,
        guestGone: isGuestGoneVerdict, firstMs: GUEST_RECHECK_MS,
      });
      if (out.kind === 'stale') {
        console.log(`[edge] ${req.method} ${host}${url.pathname} → ${dialledIp}:${parsed.port} stale after ${(performance.now() - start).toFixed(1)}ms: ${out.fresh === 'gone' ? 'gone' : `${out.fresh.state} ${out.fresh.internalIp ?? '-'}`}`);
        const again = await rejudgeStale(parsed.shortId, route, out.fresh, parsed.port, token);
        if (!again.ok) return again.response;
        // Running again: woken here, or by someone else meanwhile. A body
        // went to the old guest, and a stream cannot be sent twice.
        if (!bodyless) {
          return edgeVerdict('The sandbox stopped or moved while this request waited for it. Send it again.', 503, 'guest-changed', { 'retry-after': '1' });
        }
        upstreamIp = again.route.internalIp;
        resp = await forwardTo(upstreamIp, req.signal, again.justWoke);
      } else {
        resp = out.value;
      }
    }
    const dur = (performance.now() - start).toFixed(1);
    console.log(`[edge]${c.direct ? ' direct' : ''} ${req.method} ${host}${url.pathname} → ${upstreamIp}:${parsed.port} ${resp.status} ${dur}ms`);
    // A response a guest served (the edge's own stamp, verdict.ts) is one request at the meter,
    // exactly what the control plane counts on its path (sandboxProxy.ts onServed).
    if (c.direct && resp.headers.get(EDGE_SERVED_HEADER) === '1') c.direct.served();
    return resp;
  } catch (e: any) {
    console.log(`[edge] ${req.method} ${host} ERR ${e?.message ?? e}`);
    return edgeVerdict(`Upstream error: ${e?.message ?? e}`, 502, 'upstream-error');
  }
}

type Rejudged = { ok: true; route: Route; justWoke: boolean } | { ok: false; response: Response };
/**
 * The guest a request was dialled to is no longer the sandbox's: judge the
 * request again with the sandbox as the control plane sees it now, through the
 * same gate. Port and token are judged again against the route the request
 * arrived with (what it proved access to); only the state and the address come
 * from now. auto_resume is the stricter of the two: the CP sends false for a
 * plumbing connection (sandboxProxy.ts isPlumbing), which must never wake.
 */
async function rejudgeStale(shortId: string, route: Route, fresh: NonNullable<FreshRoute<ResumeRoute>>, port: number, token: string | null): Promise<Rejudged> {
  cache.delete(shortId);
  if (fresh === 'gone' || fresh.deleted) return { ok: false, response: await notFound('no-such-sandbox') };
  const now: Route = {
    ...route, state: fresh.state, internalIp: fresh.internalIp ?? '', deleted: fresh.deleted,
    autoResume: route.autoResume !== false && fresh.autoResume !== false,
  };
  const gate = await gatePreviewRequest({ route: now, port, token, verifyToken: verifyHmac, wake: (r) => wakeIfNeeded(shortId, r) });
  if (!gate.ok) return { ok: false, response: await notFound(gate.reason) };
  if (!isGuestUpstream(gate.route.internalIp)) {
    console.error(`[edge] ${shortId} refused after recheck: upstream ${gate.route.internalIp} is not a guest address`);
    return { ok: false, response: edgeVerdict('Upstream refused', 502, 'upstream-not-guest') };
  }
  return { ok: true, route: gate.route, justWoke: gate.justWoke };
}

if (server) console.log(`[edge-proxy] listening on :${server.port}`);
// The control plane's encrypted leg (cpTls.ts): the proxy's own process, never the direct one.
if (server) {
  startCpTlsListener({
    env: process.env, otherPorts: [PORT, Number(process.env.EDGE_DIRECT_PORT ?? 0) || 0],
    serve: (port, tls) => proxyServe(port, tls),
    cpBase: CP_BASE, cpToken: CP_TOKEN, cpConfigured: !!(process.env.CONTROL_PLANE_URL && process.env.ADMIN_TOKEN),
  });
}
if (EDGE_ROLE === 'proxy') {
  if (process.env.EDGE_DIRECT_PORT) console.log('[edge-direct] the direct listener runs in its own process (platinum-edge-direct, EDGE_ROLE=direct); this one relays its close');
} else {
  // Its own process: the close socket first, and no direct listener at all without it. A process
  // serving direct sockets no close can reach would let a handoff open beside an agent's socket;
  // exiting hands the restart to systemd (platinum-edge-direct.service) and its alert.
  if (EDGE_ROLE === 'direct') {
    try { await direct.startControl(); }
    catch (e: any) {
      console.error(`[edge-direct] FATAL: the close socket could not be bound (${e?.code ?? ''} ${e?.message ?? e}); not serving direct`);
      process.exit(1);
    }
  }
  direct.start();
}
