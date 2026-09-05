// Platinum edge proxy — Bun.serve.
// Routes  http(s)://<port>-<sbx_short_id>.<host_ip>.nip.io  →  internal VM ip:port
// Source of truth: Postgres `sandboxes` table (internalIp + exposedPorts).
//
// Hot path: parse Host → cache lookup (200ms TTL) → fetch upstream → stream response.
// WebSocket upgrade: open client WS to upstream, forward messages bidirectionally.

import postgres from 'postgres';
import { extractPreviewToken } from './previewToken';
import { buildForwardHeaders, buildForwardHeadersWs } from './forwardHeaders';
import { edgeVerdict, isEdgeOnlyResponseHeader } from './verdict';
import { initObservability, captureException, flushSentry } from './observability';

// Error tracking. No-op until PT_SENTRY_DSN is set. Fire-and-forget: init now
// dynamically imports @sentry/bun (gated on the DSN) so it must NOT block — or be
// awaited by — the edge starting to serve. A failure inside can never abort boot
// (init swallows its own errors), and the .catch is a belt-and-braces backstop.
initObservability().catch((e) => console.error('[observability] init failed (non-fatal):', e));

const PORT = parseInt(process.env.EDGE_PORT ?? '8080');
// Bounded pool + pooler-safe config. prepare:false is REQUIRED behind a
// transaction pooler (PlanetScale PSBouncer): server-side prepared statements
// can't be reused across pooled connections. Harmless on a direct connection
// (small per-query parse cost). The timeouts stop a slow query from pinning a
// pooled connection forever and exhausting the shared connection budget.
const DB = postgres(process.env.DATABASE_URL ?? 'postgres://platinum_admin:devpass_change_me@127.0.0.1:5432/platinum', {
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
const CACHE_TTL_MS = 200;

type Route = {
  fullId: string;
  internalIp: string;
  ports: number[];
  orgId: string;
  state: string;
  deleted: boolean;
  exposures: Record<string, { public: boolean; has_token: boolean }>;
};
const cache = new Map<string, { route: Route | null; until: number }>();

// Trusted hint headers from the CP gateway. Sandbox hosts can be firewalled
// to refuse Postgres entirely — when the CP gateway has already done the
// lookup it forwards the resolved internal-ip + exposed-ports + state +
// per-port public-flag, signed with EDGE_HINT_SECRET. Edge skips the DB
// query entirely if the hint is valid.
const HINT_SECRET = process.env.EDGE_HINT_SECRET ?? '';

async function verifyHintSig(payload: string, sig: string): Promise<boolean> {
  if (!HINT_SECRET) return false;
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey(
    'raw', enc.encode(HINT_SECRET), { name: 'HMAC', hash: 'SHA-256' }, false, ['verify'],
  );
  // sig is base64url
  const fromB64u = (s: string) => {
    s = s.replace(/-/g, '+').replace(/_/g, '/'); while (s.length % 4) s += '=';
    const raw = atob(s); const u = new Uint8Array(raw.length);
    for (let i = 0; i < raw.length; i++) u[i] = raw.charCodeAt(i); return u;
  };
  try { return await crypto.subtle.verify('HMAC', key, fromB64u(sig), enc.encode(payload)); }
  catch { return false; }
}

// Decode + verify a CP-supplied hint header. Returns null if missing or invalid.
async function routeFromHint(hintB64: string | null, sigB64u: string | null): Promise<Route | null> {
  if (!hintB64 || !sigB64u) return null;
  if (!(await verifyHintSig(hintB64, sigB64u))) return null;
  try {
    const json = atob(hintB64);
    const j = JSON.parse(json);
    if (typeof j.id !== 'string' || typeof j.internalIp !== 'string') return null;
    return {
      fullId: j.id,
      internalIp: j.internalIp,
      ports: j.ports ?? [],
      orgId: j.orgId ?? '',
      state: j.state ?? 'running',
      deleted: !!j.deleted,
      exposures: j.exposures ?? {},
    };
  } catch { return null; }
}

async function lookup(shortId: string): Promise<Route | null> {
  const now = Date.now();
  const c = cache.get(shortId);
  if (c && c.until > now) return c.route;

  // Hosts are firewalled away from Postgres — a throwing DB client must not
  // 500 the request (the CP-signed hint is the primary route source there).
  try { return await lookupDB(shortId, now); } catch { return null; }
}

async function lookupDB(shortId: string, now: number): Promise<Route | null> {
  const fullPattern = `sbx_${shortId}`;
  const rows = await DB`
    SELECT id, internal_ip, exposed_ports, org_id, deleted_at, state, metadata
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
    };
  }
  cache.set(shortId, { route, until: now + CACHE_TTL_MS });
  return route;
}

// Auto-resume on inbound HTTP — E2B parity. If a sandbox has an exposed port
// but is stopped or archived, fire a /resume against the control plane, poll
// until it's running, then carry on. The request waits up to AUTO_RESUME_MS;
// 30 s is generous for archive-rehydrate, fine for a normal pause-resume cycle.
const CP_BASE   = process.env.CONTROL_PLANE_URL ?? 'http://127.0.0.1:3000';
const CP_TOKEN  = process.env.ADMIN_TOKEN ?? 'dev_admin_token_change_me';
const AUTO_RESUME_MS = parseInt(process.env.AUTO_RESUME_MS ?? '30000');
const wakingNow = new Map<string, Promise<Route | null>>(); // dedup concurrent wakeups
const lastPollStatus = new Map<string, number>();            // last non-OK CP status per wake, so the log says it once

// Post-wake state poll. Sandbox hosts are firewalled away from Postgres
// (only the CP can reach it), so polling MUST go through the CP API — the
// previous direct-DB poll threw CONNECT_TIMEOUT on every host and silently
// killed auto-resume fleet-wide (caught live 2026-06-10).
async function routeViaCP(fullId: string): Promise<Route | null> {
  try {
    const r = await fetch(`${CP_BASE}/v1/sandboxes/${fullId}`, {
      headers: { 'Authorization': 'Bearer ' + CP_TOKEN },
    });
    // A refused poll must be SAID, not swallowed: a 403 here (the host key
    // outside its allowlist) spent 30 s polling and then served a 404 that
    // looked like a slow VM — dev, 2026-09-05, resume → 200 and the VM up in
    // 778 ms. One line per status change, not per 500 ms tick.
    if (!r.ok) {
      if (lastPollStatus.get(fullId) !== r.status) {
        lastPollStatus.set(fullId, r.status);
        console.log(`[auto-resume] ${fullId} state poll → ${r.status}`);
      }
      return null;
    }
    lastPollStatus.delete(fullId);
    const d: any = await r.json();
    return {
      fullId: d.id,
      internalIp: d.internalIp ?? d.internal_ip ?? null,
      ports: d.exposedPorts ?? d.exposed_ports ?? [],
      orgId: d.orgId ?? d.org_id,
      state: d.state,
      deleted: !!(d.deletedAt ?? d.deleted_at),
      exposures: d.metadata?.exposures ?? {},
    } as Route;
  } catch { return null; }
}

async function wakeIfNeeded(shortId: string, route: Route): Promise<Route | null> {
  if (route.state === 'running' && route.internalIp) return route;
  // Only auto-resume from explicitly-stopped states. failed-start / provisioning
  // shouldn't trigger a resume.
  if (!['stopped', 'archived'].includes(route.state)) return route;

  if (wakingNow.has(shortId)) return wakingNow.get(shortId)!;
  const p = (async () => {
    const t0 = Date.now();
    try {
      const r = await fetch(`${CP_BASE}/v1/sandboxes/${route.fullId}/resume`, {
        method: 'POST',
        headers: { 'Authorization': 'Bearer ' + CP_TOKEN, 'Content-Type': 'application/json' },
      });
      console.log(`[auto-resume] ${route.fullId} state=${route.state} resume → ${r.status}`);
      // Definitive refusal — don't burn the 30s poll loop (~60 CP GETs) on a
      // resume the CP just refused. 402 = org out of credits (billing gate):
      // the box will NOT come up until they top up, so fail fast; every
      // repeat hit fails fast again until /resume starts succeeding. Same
      // short-circuit for 409 in-progress races' terminal cousins 403/404.
      if ([402, 403, 404].includes(r.status)) {
        console.log(`[auto-resume] ${route.fullId} refused (${r.status}) — skipping wake poll`);
        return null;
      }
    } catch (e: any) {
      console.log(`[auto-resume] ${route.fullId} resume POST failed: ${e?.message ?? e}`);
    }
    // Poll fresh state every 500 ms via the CP API.
    const deadline = Date.now() + AUTO_RESUME_MS;
    while (Date.now() < deadline) {
      const r = await routeViaCP(route.fullId);
      if (r && r.state === 'running' && r.internalIp) {
        console.log(`[auto-resume] ${route.fullId} running after ${Date.now() - t0}ms`);
        cache.delete(shortId);
        return r;
      }
      if (r && r.deleted) return r;
      await new Promise(res => setTimeout(res, 500));
    }
    console.log(`[auto-resume] ${route.fullId} did not reach running within ${AUTO_RESUME_MS}ms`);
    return null;
  })().finally(() => wakingNow.delete(shortId));
  wakingNow.set(shortId, p);
  return p;
}

const DEFAULT_HMAC_SECRET = 'dev-hmac-secret-change-in-production-please';
const HMAC_SECRET = process.env.EDGE_HMAC_SECRET ?? DEFAULT_HMAC_SECRET;
// The edge is the security-critical VERIFIER of preview tokens. The CP minting
// side (apps/api/src/hmac.ts) already refuses to boot on the dev default in
// prod; the verifier MUST match it, otherwise a host deployed without
// EDGE_HMAC_SECRET fails OPEN — anyone could mint a valid token for any
// sandbox+port against the source-published default secret.
if (process.env.PT_PRODUCTION === '1' && HMAC_SECRET === DEFAULT_HMAC_SECRET) {
  throw new Error('refusing to start: EDGE_HMAC_SECRET is the dev default but PT_PRODUCTION=1 — generate a real secret (openssl rand -hex 32) and match it to the CP');
}

// In-memory revocation set. Refreshed on startup + whenever the CP emits a
// `pt_token_revoked` LISTEN/NOTIFY (it does that inside the revoke handler).
// One slow safety-net poll (5 min) catches any missed notifications — pg
// LISTEN drops the queue if the connection goes away. The previous design
// polled every 5 s on every sandbox host, which was 17 280 unnecessary DB
// round-trips per host per day in the steady state (revokes are rare).
const revokedTokens = new Set<string>();
async function refreshRevoked() {
  try {
    const rows = await DB`SELECT token FROM token_revocations`;
    const next = new Set<string>();
    for (const r of rows) next.add(r.token as string);
    revokedTokens.clear();
    for (const t of next) revokedTokens.add(t);
  } catch {}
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
DB.listen('pt_token_revoked', (payload?: string) => {
  if (payload) revokedTokens.add(payload);
  refreshRevoked();
}).catch((e) => console.warn('[edge] LISTEN pt_token_revoked failed:', e?.message));

async function verifyHmac(token: string, sandboxId: string, port: number, expectGeneration = 0): Promise<boolean> {
  if (revokedTokens.has(token)) return false;
  const parts = token.split('.');
  if (parts.length !== 2) return false;
  const fromB64u = (s: string) => {
    s = s.replace(/-/g, '+').replace(/_/g, '/'); while (s.length % 4) s += '=';
    const raw = atob(s); const u = new Uint8Array(raw.length);
    for (let i = 0; i < raw.length; i++) u[i] = raw.charCodeAt(i); return u;
  };
  try {
    const payloadBytes = fromB64u(parts[0]);
    const sigBytes = fromB64u(parts[1]);
    const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(HMAC_SECRET),
      { name: 'HMAC', hash: 'SHA-256' }, false, ['verify']);
    if (!(await crypto.subtle.verify('HMAC', key, sigBytes, payloadBytes))) return false;
    const payload = JSON.parse(new TextDecoder().decode(payloadBytes));
    if (payload.s !== sandboxId) return false;
    if (payload.p !== port) return false;
    // Generation gate — bumped on revoke. Old tokens carry stale g (or
    // omit it = 0); the current expected g comes from the sandbox row's
    // exposures[port].generation that the CP forwards in the route hint.
    if ((payload.g ?? 0) !== expectGeneration) return false;
    if (payload.x < Math.floor(Date.now() / 1000)) return false;
    return true;
  } catch { return false; }
}

function parseHost(host: string): { port: number; shortId: string } | null {
  const first = host.toLowerCase().split('.')[0] ?? '';
  const m = first.match(/^(\d+)-([a-z0-9]+)$/);
  if (!m) return null;
  const port = parseInt(m[1]);
  if (port < 1 || port > 65535) return null;
  return { port, shortId: m[2] };
}

async function notFound(reason: string): Promise<Response> {
  return edgeVerdict(`<!doctype html><meta charset=utf-8><title>404</title>
<body style="font-family:ui-monospace,monospace;background:#0a0a0a;color:#999;padding:40px">
  <h1 style="color:#fff">404</h1>
  <p>This sandbox URL is not active.</p>
  <p style="color:#666;font-size:12px">${reason}</p>
</body>`, 404, reason, { 'content-type': 'text/html; charset=utf-8' });
}

// Upgrade-data shape attached when the proxy accepts a WebSocket from the client.
type WSData = {
  upstreamUrl: string;       // ws://<internalIp>:<port><pathAndQuery>
  upstreamHeaders: Record<string, string>;
  upstream?: WebSocket;      // populated in open()
  pendingFromClient: (string | Uint8Array)[]; // buffered before upstream opens
  pendingBytes: number;      // running byte total so we can cap the buffer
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

// HTTP forward: max response-headers section size from in-VM service.
// Bun's `fetch()` rejects responses with too many/too-big headers
// ("Malformed_HTTP_Response"); to avoid that the edge talks to the in-VM
// service over raw TCP and parses HTTP/1.1 manually. 1 MiB matches Caddy's
// default and accommodates any sane real-world app (1500+ Set-Cookie +
// CSP + Link/preload + caching headers verified). Override via
// PT_EDGE_MAX_HEADERS_BYTES if a future workload needs more.
const EDGE_MAX_HEADER_BYTES = parseInt(process.env.PT_EDGE_MAX_HEADERS_BYTES ?? String(1024 * 1024));
// No wall-clock dial / first-byte timeout on the HTTP forward path. An
// app-level deadline here just biases against slow-but-legit upstreams
// during host CPU pressure (user-reported false-negative 5xx pattern).
// What bounds the wait instead:
//   1. The client's own AbortSignal (req.signal) — when the browser /
//      curl gives up we close the upstream socket immediately.
//   2. Kernel TCP retransmit budget — ~75 s max (1+3+7+15+31+kernel
//      timeout) before SYN retries give up and the socket errors.
//   3. The upstream eventually responding or closing.
// All three are real signals from the system — none are arbitrary.
const EDGE_HOP_BY_HOP = new Set([
  'connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization',
  'te', 'trailer', 'transfer-encoding', 'upgrade',
]);

// indexOf for the \r\n\r\n header/body delimiter in a Uint8Array.
function indexOfCRLFCRLF(buf: Uint8Array): number {
  for (let i = 0; i + 3 < buf.length; i++) {
    if (buf[i] === 0x0d && buf[i + 1] === 0x0a && buf[i + 2] === 0x0d && buf[i + 3] === 0x0a) return i;
  }
  return -1;
}
function indexOfCRLF(buf: Uint8Array, from = 0): number {
  for (let i = from; i + 1 < buf.length; i++) {
    if (buf[i] === 0x0d && buf[i + 1] === 0x0a) return i;
  }
  return -1;
}

// Forward an HTTP/1.1 request to upstream over a raw TCP socket. Returns a
// streaming Response. Bypasses Bun's `fetch()` entirely so we can handle
// responses with headers larger than Bun's internal cap (~16 KiB).
//
// Body framing handled: Transfer-Encoding: chunked, Content-Length, and
// close-delimited identity. Hop-by-hop headers stripped both directions
// per RFC 7230 §6.1. We send `Connection: close` so the upstream signals
// EOF by closing — simpler than keeping a connection pool alive here.
async function forwardViaRawSocket(opts: {
  method: string;
  hostname: string;
  port: number;
  pathAndQs: string;
  headers: Headers;
  body: ReadableStream<Uint8Array> | null;
  signal?: AbortSignal;  // client gave up → close upstream
}): Promise<Response> {
  // Build the HTTP/1.1 request preamble. Headers come from the caller already
  // stripped of hop-by-hop entries; we add Connection: close + Host (caller
  // gave us a Host header already, we just keep it).
  let reqText = `${opts.method} ${opts.pathAndQs} HTTP/1.1\r\n`;
  let sawHost = false;
  let sawContentLength = false;
  for (const [k, v] of opts.headers) {
    const lk = k.toLowerCase();
    if (EDGE_HOP_BY_HOP.has(lk)) continue;
    if (lk === 'host') sawHost = true;
    if (lk === 'content-length') sawContentLength = true;
    reqText += `${k}: ${v}\r\n`;
  }
  if (!sawHost) reqText += `Host: ${opts.hostname}\r\n`;
  reqText += 'Connection: close\r\n';
  // Body: drain into a buffer first so we can set Content-Length. For
  // sandbox previews this is fine — request bodies are small (form posts,
  // API calls). Streaming-large-uploads can be added later if needed.
  let reqBodyBytes: Uint8Array | null = null;
  if (opts.body) {
    const chunks: Uint8Array[] = [];
    const reader = opts.body.getReader();
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      if (value) chunks.push(value);
    }
    const total = chunks.reduce((s, c) => s + c.byteLength, 0);
    reqBodyBytes = new Uint8Array(total);
    let o = 0;
    for (const c of chunks) { reqBodyBytes.set(c, o); o += c.byteLength; }
    if (!sawContentLength) reqText += `Content-Length: ${total}\r\n`;
  }
  reqText += '\r\n';
  const reqBytes = new TextEncoder().encode(reqText);

  return await new Promise<Response>((resolve, _reject) => {
    let headerBuf = new Uint8Array(0);
    let headersDone = false;
    let resolved = false;
    let bodyController: ReadableStreamDefaultController<Uint8Array> | undefined;
    let chunked = false;
    let identityRemaining = -1;     // -1 = unknown / close-delimited
    let chunkBuf = new Uint8Array(0);
    let chunkRemaining = 0;
    let chunkExpectSize = true;

    const feedBody = (data: Uint8Array) => {
      if (!chunked) {
        if (identityRemaining === 0) return;
        if (identityRemaining > 0) {
          const take = Math.min(identityRemaining, data.length);
          bodyController?.enqueue(take === data.length ? data : data.subarray(0, take));
          identityRemaining -= take;
          if (identityRemaining === 0) {
            try { bodyController?.close(); } catch {}
            try { sock.end(); } catch {}
          }
          return;
        }
        bodyController?.enqueue(data);
        return;
      }
      const merged = new Uint8Array(chunkBuf.length + data.length);
      merged.set(chunkBuf, 0); merged.set(data, chunkBuf.length);
      chunkBuf = merged;
      while (chunkBuf.length > 0) {
        if (chunkExpectSize) {
          const nl = indexOfCRLF(chunkBuf);
          if (nl < 0) return;
          const line = new TextDecoder('windows-1252').decode(chunkBuf.subarray(0, nl));
          const sizeHex = line.split(';')[0].trim();
          chunkRemaining = parseInt(sizeHex, 16);
          chunkBuf = chunkBuf.subarray(nl + 2);
          chunkExpectSize = false;
          if (chunkRemaining === 0) {
            try { bodyController?.close(); } catch {}
            try { sock.end(); } catch {}
            return;
          }
        } else {
          if (chunkRemaining > 0) {
            const take = Math.min(chunkRemaining, chunkBuf.length);
            bodyController?.enqueue(chunkBuf.subarray(0, take));
            chunkBuf = chunkBuf.subarray(take);
            chunkRemaining -= take;
            if (chunkRemaining > 0) return;
          }
          if (chunkBuf.length < 2) return;
          chunkBuf = chunkBuf.subarray(2);
          chunkExpectSize = true;
        }
      }
    };

    const finishHeaders = (raw: Uint8Array): boolean => {
      const end = indexOfCRLFCRLF(raw);
      if (end < 0) return false;
      const headBytes = raw.subarray(0, end);
      const rest = raw.subarray(end + 4);
      const headText = new TextDecoder('windows-1252').decode(headBytes);
      const lines = headText.split('\r\n');
      const status = parseInt((lines[0].split(' ')[1] ?? '502').trim()) || 502;
      const respHeaders = new Headers();
      let upstreamChunked = false;
      let upstreamContentLength = -1;
      for (let i = 1; i < lines.length; i++) {
        const idx = lines[i].indexOf(':');
        if (idx < 0) continue;
        const k = lines[i].slice(0, idx).trim().toLowerCase();
        const v = lines[i].slice(idx + 1).trim();
        if (k === 'transfer-encoding' && v.toLowerCase().includes('chunked')) { upstreamChunked = true; continue; }
        if (k === 'content-length') {
          const n = parseInt(v);
          if (Number.isFinite(n) && n >= 0) upstreamContentLength = n;
        }
        if (EDGE_HOP_BY_HOP.has(k)) continue;
        if (isEdgeOnlyResponseHeader(k)) continue;   // the app cannot vote itself free at the meter
        respHeaders.append(k, v);
      }
      chunked = upstreamChunked;
      if (!chunked && upstreamContentLength >= 0) identityRemaining = upstreamContentLength;
      const body = new ReadableStream<Uint8Array>({
        start(c) { bodyController = c; },
        cancel() { try { sock.end(); } catch {} },
      });
      headersDone = true;
      resolved = true;
      resolve(new Response(body, { status, headers: respHeaders }));
      if (!chunked && identityRemaining === 0) {
        try { bodyController?.close(); } catch {}
        try { sock.end(); } catch {}
      } else if (rest.length) {
        feedBody(rest);
      }
      return true;
    };

    // `Bun.connect` returns a Promise that REJECTS (ECONNREFUSED / EHOSTUNREACH /
    // DNS) BEFORE any socket callback fires. Without a .catch that rejection is an
    // unhandledRejection → Bun exits the edge process. On a single-host fleet that
    // crash-loops the whole cluster's preview/proxy (observed ~194 restarts =
    // cluster-wide "stuck" outage). Mirror the CP fix (sandboxProxy.ts): wrap in
    // Promise.resolve(...).catch and resolve a 502 instead of dying.
    let sock: any;
    Promise.resolve(Bun.connect({
      hostname: opts.hostname,
      port: opts.port,
      socket: {
        open(s) {
          sock = s;
          s.write(reqBytes);
          if (reqBodyBytes) s.write(reqBodyBytes);
          // If the client (browser / curl) gives up while we're still
          // waiting on the upstream, propagate by closing the socket.
          // No app-level timer — the client's own deadline is the only
          // honest one.
          opts.signal?.addEventListener('abort', () => { try { s.end(); } catch {} });
        },
        data(_s, chunk) {
          if (headersDone) { feedBody(new Uint8Array(chunk)); return; }
          const merged = new Uint8Array(headerBuf.length + chunk.length);
          merged.set(headerBuf, 0); merged.set(chunk, headerBuf.length);
          headerBuf = merged;
          if (headerBuf.length > EDGE_MAX_HEADER_BYTES) {
            if (!resolved) {
              resolved = true;
              resolve(edgeVerdict(`upstream-headers-too-large (>${EDGE_MAX_HEADER_BYTES} bytes)`, 502, 'upstream-headers-too-large'));
            }
            try { sock?.end?.(); } catch {}
            return;
          }
          finishHeaders(headerBuf);
        },
        close() {
          if (bodyController) try { bodyController.close(); } catch {}
          else if (!resolved) {
            resolved = true;
            resolve(edgeVerdict('upstream-closed-before-headers', 502, 'upstream-closed-before-headers'));
          }
        },
        error(_s, e) {
          if (bodyController) try { bodyController.error(e); } catch {}
          else if (!resolved) {
            resolved = true;
            resolve(edgeVerdict(`upstream-error: ${e?.message ?? e}`, 502, 'upstream-error'));
          }
        },
      },
    })).catch((e) => {
      // TCP connect itself failed before any socket callback — the case that was
      // crashing the process. Resolve a 502 so the request fails cleanly.
      if (!resolved) {
        resolved = true;
        resolve(edgeVerdict(`upstream-unreachable: ${(e as any)?.message ?? e}`, 502, 'upstream-unreachable'));
      }
    });
  });
}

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
// Drain buffered error events on shutdown, then exit (edge has no other
// graceful-shutdown path; default signal handling would exit immediately).
for (const sig of ['SIGTERM', 'SIGINT'] as const) {
  process.on(sig, async () => { await flushSentry(); process.exit(0); });
}

const server = Bun.serve<WSData>({
  port: PORT,
  // Auto-resume can wait up to AUTO_RESUME_MS (default 30 s) for a paused
  // sandbox to come back. Default Bun idleTimeout is 10 s, which closes the
  // connection mid-resume. Lift it generously.
  idleTimeout: Math.max(30, Math.ceil(AUTO_RESUME_MS / 1000) + 5),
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
    const parsed = parseHost(host);
    if (!parsed) return notFound('host-format');

    // Prefer CP-signed hint header (avoids per-request Postgres roundtrip from
    // the host edge — Postgres is bound to the CP's localhost). Falls back to
    // direct DB lookup when the gateway isn't in front of us (single-host dev).
    let route = await routeFromHint(
      req.headers.get('x-pt-route'),
      req.headers.get('x-pt-route-sig'),
    );
    if (!route) route = await lookup(parsed.shortId);
    if (!route || route.deleted) return notFound('no-such-sandbox');
    if (!route.ports.includes(parsed.port)) return notFound('port-not-exposed');
    // Auto-resume: if the sandbox is stopped/archived but a port is exposed,
    // wake it up on the first inbound HTTP and let the request through. E2B
    // calls this "auto-resume on tunneled port". Bounded by AUTO_RESUME_MS.
    if (route.state !== 'running' || !route.internalIp) {
      const woke = await wakeIfNeeded(parsed.shortId, route);
      if (woke && woke.state === 'running' && woke.internalIp) {
        route = woke;
      } else {
        return notFound('not-running');
      }
    }

    // HMAC token check (default-private). Public exposures skip this.
    const portCfg = route.exposures[String(parsed.port)] ?? { public: false, has_token: true };
    if (!portCfg.public) {
      // Token arrives as `?t=`, `x-pt-token`, or `x-pt-preview-token` (platinum's
      // preview header). Precedence + the accepted-header contract live in
      // ./previewToken (extractPreviewToken), unit-tested there. Same secret +
      // verify path regardless of how the token arrived.
      const token = extractPreviewToken(req.headers, url);
      if (!token) return notFound('token-required');
      const portGen = (route.exposures[String(parsed.port)] as any)?.generation ?? 0;
      if (!(await verifyHmac(token, route.fullId, parsed.port, portGen))) {
        await new Promise(r => setTimeout(r, 50));
        return notFound('bad-token');
      }
    }

    url.searchParams.delete('t');
    const cleanQs = url.searchParams.toString();
    const pathAndQs = url.pathname + (cleanQs ? '?' + cleanQs : '');

    // ── WebSocket upgrade ──
    if (req.headers.get('upgrade')?.toLowerCase() === 'websocket') {
      const upstreamUrl = `ws://${route.internalIp}:${parsed.port}${pathAndQs}`;
      // Contract lives in forwardHeaders.ts so it is testable and cannot drift
      // from the HTTP path below — they disagreed before.
      const fwHeaders = buildForwardHeadersWs(req.headers, host, srv.requestIP(req)?.address ?? '');

      const ok = srv.upgrade(req, {
        data: {
          upstreamUrl,
          upstreamHeaders: fwHeaders,
          pendingFromClient: [],
          pendingBytes: 0,
        },
      });
      if (!ok) return new Response('upgrade failed', { status: 500 });
      return undefined as any;
    }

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
      req.headers, host, { port: parsed.port, shortId: parsed.shortId }, srv.requestIP(req)?.address ?? '',
    );

    try {
      const resp = await forwardViaRawSocket({
        method:    req.method,
        hostname:  route.internalIp,
        port:      parsed.port,
        pathAndQs,
        headers:   fwHeaders,
        body:      ['GET', 'HEAD'].includes(req.method) ? null : (req.body ?? null),
        signal:    req.signal,
      });
      const dur = (performance.now() - start).toFixed(1);
      console.log(`[edge] ${req.method} ${host}${url.pathname} → ${route.internalIp}:${parsed.port} ${resp.status} ${dur}ms`);
      return resp;
    } catch (e: any) {
      console.log(`[edge] ${req.method} ${host} ERR ${e?.message ?? e}`);
      return edgeVerdict(`Upstream error: ${e?.message ?? e}`, 502, 'upstream-error');
    }
  },

  websocket: {
    open(ws) {
      const data = ws.data;
      console.log(`[edge-ws] open → ${data.upstreamUrl}`);
      // Open client WebSocket to upstream. WS constructors can throw
      // synchronously for malformed URLs / DNS / refused TCP — without this
      // try/catch a bad upstreamUrl would crash the whole edge proxy.
      let upstream: WebSocket;
      try {
        upstream = new WebSocket(data.upstreamUrl, {
          // @ts-ignore — Bun-specific extension
          headers: data.upstreamHeaders,
        });
      } catch (e: any) {
        console.log(`[edge-ws] upstream ctor failed: ${e?.message ?? e}`);
        try { ws.close(1011, 'upstream unavailable'); } catch {}
        return;
      }
      data.upstream = upstream;
      upstream.binaryType = 'arraybuffer';

      // No wall-clock dial timer. The bot's WS upstream is reached over a
      // local bridge — TCP RTO retries cap the worst-case connect wait at
      // ~75 s, and the client's own deadline closes our `close` handler
      // sooner if they give up. An arbitrary 10-30 s app-level timer
      // would just bias against legit slow connects during host CPU
      // saturation (the false-negative pattern the user reported).
      upstream.addEventListener('open', () => {
        // Drain any pending client messages that arrived before upstream connected.
        for (const m of data.pendingFromClient) {
          try { upstream.send(m as any); }
          catch (e: any) { console.log(`[edge-ws] drain err: ${e.message}`); }
        }
        data.pendingFromClient = [];
        data.pendingBytes = 0;
      });
      upstream.addEventListener('message', (ev) => {
        try {
          if (typeof ev.data === 'string') ws.send(ev.data);
          else ws.send(new Uint8Array(ev.data as ArrayBuffer));
        } catch (e: any) { console.log(`[edge-ws] client send err: ${e.message}`); }
      });
      upstream.addEventListener('close', (ev) => {
        try { ws.close(ev.code || 1000, ev.reason || 'upstream closed'); } catch {}
      });
      upstream.addEventListener('error', (ev: any) => {
        console.log(`[edge-ws] upstream err: ${ev?.message ?? 'unknown'}`);
        try { ws.close(1011, 'upstream error'); } catch {}
      });
    },
    message(ws, message) {
      const u = ws.data.upstream;
      if (u && u.readyState === WebSocket.OPEN) {
        try {
          if (typeof message === 'string') u.send(message);
          else u.send(message);
        } catch (e: any) { console.log(`[edge-ws] upstream send err: ${e.message}`); }
        return;
      }
      // Upstream not open yet — buffer briefly. Cap memory so a chatty
      // client can't OOM the edge by sending megabytes during the connect
      // window.
      const size = typeof message === 'string' ? message.length : message.byteLength;
      if (ws.data.pendingBytes + size > PENDING_BUFFER_BYTES) {
        console.log(`[edge-ws] pre-open buffer cap reached (${ws.data.pendingBytes} + ${size} > ${PENDING_BUFFER_BYTES}) — closing`);
        try { ws.close(1009, 'pre-open buffer overflow'); } catch {}
        try { u?.close(); } catch {}
        return;
      }
      ws.data.pendingFromClient.push(message);
      ws.data.pendingBytes += size;
    },
    close(ws, code, reason) {
      const u = ws.data.upstream;
      if (u && u.readyState <= WebSocket.OPEN) {
        try { u.close(code || 1000, reason || 'client closed'); } catch {}
      }
      console.log(`[edge-ws] close ${code} ${reason}`);
    },
  },
});

console.log(`[edge-proxy] listening on :${server.port}`);
