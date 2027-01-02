// THE HOST EDGE'S DIRECT LISTENER (directRouting.ts says what direct routing is and why).
//
// A second Bun.serve beside :80, TLS, on EDGE_DIRECT_PORT, for `<port>-<short id>.<host label>.
// <EDGE_DIRECT_SUFFIX>`. Off unless every piece is there: the port, this host's id (its label),
// the suffix, a real preview secret, a control plane to ask, and a certificate and key on disk.
// Each missing piece is said at boot, and nothing listens: never a listener that half-checks.
//
// A request is judged in this order, and the order is the contract (directListener.test.ts):
//
//   1. the Host names this host                      → else 404 host-format
//   2. not a raw TCP tunnel                          → else 404 tcp-not-direct
//   3. a preview token, never a live link's          → else 404 token-required / live-link-not-direct
//   4. signed here, for this sandbox and port,
//      unexpired, not on this edge's revocation list → else 404 bad-token (no CP round trip)
//   5. the sandbox is not closed by its CP (handoff) → else 409 direct-held
//   6. the CP admits it (directAdmission.ts)         → else its refusal (grant, placement,
//                                                       exposure, generation, revocation, handoff,
//                                                       restricted, idle-held)
//   7. not a browser's display stream                → else 404 live-screen-needs-live-link
//   8. the edge's own gate on the CP's route          → port, token against the route's generation,
//      (previewGate.ts), which alone may wake it        then wake (through the CP's resume)
//   9. a guest address (upstreamPin.ts)               → else 502
//  10. one client address's WebSocket cap            → else 503
//
// and then the guest legs server.ts uses for :80 (GuestCall), with the forward headers built from
// the client's request with x-forwarded-proto set to https. No x-pt-* header of the client's is
// read on the way (route hints, tunnel claims, peer stamps): forwardHeaders.ts strips them before
// the guest, and nothing here asks for them. Every response gets the headers Caddy adds on the CP
// path (applyDirectSecurityHeaders).

import { chmodSync, readFileSync } from 'node:fs';
import { applyDirectSecurityHeaders, DIRECT_CLOSE_ACK_HEADER, DIRECT_CLOSE_HEADER, DIRECT_CONTROL_HOST, directHostLabel, signDirectCloseAck, verifyDirectCloseAck, isLiveTokenShape, parseDirectHost, screenPathLike, verifyDirectClose } from './directRouting';
import { makeDirectAdmission, parseAdmitResponse, type DirectAdmitAnswer, type DirectRoute } from './directAdmission';
import { makeDirectSockets, parseSyncResponse, type DirectSocket } from './directSockets';
import { createProxyAdmission, ProxyAdmissionRefused } from './clientAdmission';
import { extractPreviewToken, previewTokenClaims } from './previewToken';
import { gatePreviewRequest } from './previewGate';
import { isTcpTunnelRequest } from './tcpTunnel';
import { isGuestUpstream } from './upstreamPin';
import { normalizePeerAddress } from './peerGate';
import { edgeVerdict } from './verdict';
import { msFromEnv } from './routeLookup';
import { makeDirectCertManager } from './directCert';
import { listenUnix } from './unixListener';

/**
 * One request's way to its guest, judged already (route, port, token and wake): what server.ts's
 * WebSocket and HTTP legs need. `incoming` is the headers the guest's forward headers are built
 * from, `clientIp` the peer the guest is told of. `direct` marks a direct request: its socket is
 * registered under its grant and what it serves is metered (directSockets.ts).
 */
export type GuestCall<R extends DirectRoute = any> = {
  host: string;
  parsed: { port: number; shortId: string };
  route: R;
  justWoke: boolean;
  token: string | null;
  pathAndQs: string;
  start: number;
  incoming: Headers;
  clientIp: string;
  direct?: {
    fullId: string; port: number; token: string; plumbing: boolean;
    /** This socket's per-address slot, released with the edge's own upgrade slot. */
    release?: () => void;
    /** The CP closed this sandbox's direct access since the request was admitted. */
    isBlocked: () => boolean;
    /** One request served (a guest response, or an accepted upgrade). */
    served: () => void;
  };
};

type Srv = { requestIP(req: Request): { address: string } | null; pendingRequests?: number };
type Upgradeable = Srv & Record<string, any>;

export type DirectRoutingDeps = {
  env: Record<string, string | undefined>;
  hostId: string | null | undefined;
  hmacSecret: string | null;
  cpBase: string;
  cpToken: string;
  /** CONTROL_PLANE_URL and ADMIN_TOKEN are set: there is someone to ask. */
  cpConfigured: boolean;
  isRevoked: (token: string) => boolean;
  verifyToken: (token: string, sandboxId: string, port: number, generation: number) => Promise<boolean>;
  wake: (shortId: string, route: any) => Promise<any>;
  notFound: (reason: string) => Promise<Response>;
  upgradeToGuest: (req: Request, srv: any, call: GuestCall) => Promise<Response>;
  forwardToGuest: (req: Request, srv: any, call: GuestCall) => Promise<Response>;
  wsHandlers: Record<string, any> & { open(ws: any): void; message(ws: any, m: any): void; close(ws: any, code?: number, reason?: string): void };
  idleTimeoutS: number;
  maxRequestBodyBytes: number;
  fetchImpl?: typeof fetch;
  log?: (l: string) => void;
  serve?: typeof Bun.serve;
};

// ── what one tenant may make this process hold ───────────────────────────────
//
// Bun.serve assembles each client→guest WebSocket message, up to maxPayloadLength, before the relay
// sees it, and holds a half-sent one for as long as the socket lives (transportAdmission.ts). On :80
// only the control planes connect, and the edge's 8 MiB cap is theirs; here anyone with a token
// does. So the direct listener takes client messages of at most 1 MiB (CDP commands are small: what
// is large is the browser's answers and events, guest→client, which the relay streams and charges
// to edgeWsBudget), and sockets only as many as fit DIRECT_WS_HELD_BUDGET_BYTES at that size:
// 512 MiB / 1 MiB = 512 in all, 64 per sandbox, 64 per client address. A client that needs larger
// commands (Fetch.fulfillRequest with a big body) uses cdp_url, through the control plane.
export const DIRECT_WS_MAX_MESSAGE_BYTES = 1024 * 1024;
export const DIRECT_WS_HELD_BUDGET_BYTES = 512 * 1024 * 1024;
export const DIRECT_WS_HELD_BUDGET_CEILING = 2 * 1024 * 1024 * 1024;
export const DIRECT_WS_DEFAULT_PER_SANDBOX = 64;
/** Per client address and per org, each at most 3/4 of the process's sockets: one address (a
 *  customer's agent fleet behind one cloud NAT, a host's masqueraded guests) or one org gets most
 *  of a host, never all of it. Not per /24: a network's share would lock out every tenant behind a
 *  NAT in it when one address there fills it. */
export const DIRECT_WS_DEFAULT_PER_ADDR = 384;
export const DIRECT_WS_DEFAULT_PER_ORG = 384;
/** A kept-alive direct connection idle this long is closed (before its first request, Bun's own ~10 s). */
export const DIRECT_IDLE_TIMEOUT_S = 10;
/** Requests in flight on the listener at once; past it, 503 before anything else. */
export const DIRECT_MAX_PENDING_REQUESTS = 1024;

const intEnv = (raw: string | undefined, dflt: number, lo: number, hi: number): number => {
  const v = raw === undefined || raw.trim() === '' ? NaN : Math.floor(Number(raw));
  return Number.isSafeInteger(v) ? Math.min(hi, Math.max(lo, v)) : dflt;
};

export type DirectWsLimits = { maxMessageBytes: number; heldBudgetBytes: number; maxActive: number; maxPerSandbox: number; maxPerAddr: number; maxPerOrg: number };

/** The direct listener's WebSocket limits from its environment: the env may lower the message cap,
 *  never raise it past 1 MiB, and every socket count is held to what fits the held-bytes budget. */
export function directWsLimits(env: Record<string, string | undefined>): DirectWsLimits {
  const maxMessageBytes = intEnv(env.EDGE_DIRECT_WS_MAX_MESSAGE_BYTES, DIRECT_WS_MAX_MESSAGE_BYTES, 1024, DIRECT_WS_MAX_MESSAGE_BYTES);
  const heldBudgetBytes = intEnv(env.EDGE_DIRECT_WS_HELD_BUDGET_BYTES, DIRECT_WS_HELD_BUDGET_BYTES, 16 * 1024 * 1024, DIRECT_WS_HELD_BUDGET_CEILING);
  const maxActive = Math.max(1, Math.floor(heldBudgetBytes / maxMessageBytes));
  return {
    maxMessageBytes, heldBudgetBytes, maxActive,
    maxPerSandbox: Math.min(maxActive, intEnv(env.EDGE_DIRECT_WS_MAX_PER_SANDBOX, DIRECT_WS_DEFAULT_PER_SANDBOX, 1, maxActive)),
    maxPerAddr: Math.min(maxActive, intEnv(env.EDGE_DIRECT_WS_MAX_PER_ADDR, Math.floor(maxActive * DIRECT_WS_DEFAULT_PER_ADDR / 512), 1, maxActive)),
    maxPerOrg: Math.min(maxActive, intEnv(env.EDGE_DIRECT_WS_MAX_PER_ORG, Math.floor(maxActive * DIRECT_WS_DEFAULT_PER_ORG / 512), 1, maxActive)),
  };
}

/** Ports the direct listener never takes: SSH, the edge's own :80 and the CP-facing 8080. */
export const DIRECT_PORT_REFUSED = [22, 80, 8080];

export function makeDirectRouting(deps: DirectRoutingDeps) {
  const env = deps.env;
  const log = deps.log ?? ((l: string) => console.log(l));
  const doFetch = deps.fetchImpl ?? fetch;
  const port = (() => { const n = Number(env.EDGE_DIRECT_PORT ?? ''); return Number.isSafeInteger(n) && n >= 1 && n <= 65535 ? n : 0; })();
  const bind = (env.EDGE_DIRECT_HOSTNAME ?? '').trim() || '0.0.0.0';
  const suffix = (env.EDGE_DIRECT_SUFFIX ?? '').trim().toLowerCase().replace(/^\.+|\.+$/g, '');
  const label = directHostLabel(deps.hostId);
  // The edge's own state directory (systemd StateDirectory=platinum-edge, 0700, owned by its user).
  const certFile = (env.EDGE_DIRECT_TLS_CERT_FILE ?? '').trim() || '/var/lib/platinum-edge/direct/tls.crt';
  const keyFile = (env.EDGE_DIRECT_TLS_KEY_FILE ?? '').trim() || '/var/lib/platinum-edge/direct/tls.key';
  // The certificate comes from the control plane (directCert.ts) unless the operator says it brings its own.
  const certFromCp = (env.EDGE_DIRECT_TLS_FROM_CP ?? '').trim() !== '0';
  const syncMs = msFromEnv(env.EDGE_DIRECT_SYNC_MS, 2_000);
  const leaseMs = msFromEnv(env.EDGE_DIRECT_LEASE_MS, 30_000);
  const reloadMs = msFromEnv(env.EDGE_DIRECT_TLS_RELOAD_MS, 60_000);

  const idleTimeoutS = intEnv(env.EDGE_DIRECT_IDLE_TIMEOUT_S, DIRECT_IDLE_TIMEOUT_S, 2, 120);
  const maxPendingRequests = intEnv(env.EDGE_DIRECT_MAX_PENDING_REQUESTS, DIRECT_MAX_PENDING_REQUESTS, 1, 65_536);
  // The unix socket the CP's close reaches this listener's process on, relayed by :80 (control): in
  // the edge's 0700 state directory, owned by the edge's user, so no other user can listen there.
  const controlSocket = (env.EDGE_DIRECT_CONTROL_SOCKET ?? '').trim() || '/var/lib/platinum-edge/direct-control.sock';

  const sockets = makeDirectSockets({ leaseMs, log });
  // Every direct WebSocket counted, in all, per sandbox and per client address, with the counter the
  // CP gateway uses for its own (clientAdmission.ts), to the limits above.
  const wsLimits = directWsLimits(env);
  const wsAdmission = createProxyAdmission({ maxActive: wsLimits.maxActive, maxPerSandbox: wsLimits.maxPerSandbox, maxPerIp: wsLimits.maxPerAddr });
  // Each org's direct WebSockets, against wsLimits.maxPerOrg (the CP's admission names the org).
  const perOrg = new Map<string, number>();
  function acquireOrg(org: string): (() => void) | null {
    if (!org) return () => {};
    const n = perOrg.get(org) ?? 0;
    if (n >= wsLimits.maxPerOrg) return null;
    perOrg.set(org, n + 1);
    let done = false;
    return () => {
      if (done) return;
      done = true;
      const left = (perOrg.get(org) ?? 1) - 1;
      if (left > 0) perOrg.set(org, left); else perOrg.delete(org);
    };
  }
  const admission = makeDirectAdmission({
    async ask(a, signal): Promise<DirectAdmitAnswer> {
      const res = await doFetch(`${deps.cpBase}/internal/hosts/self/direct-admit`, {
        method: 'POST',
        headers: { authorization: `Bearer ${deps.cpToken}`, 'content-type': 'application/json' },
        // The suffix this listener serves: the CP refuses one that is not its own direct domain, or
        // that sits inside the dashboard's or the API's domain (apps/api/src/directRouting.ts).
        body: JSON.stringify({ short_id: a.shortId, port: a.port, token: a.token, upgrade: a.upgrade, suffix }),
        signal,
      });
      return parseAdmitResponse(res.status, await res.json().catch(() => null));
    },
  });

  const problems: string[] = [];
  if (port) {
    const edgePort = Number((env.EDGE_PORT ?? '').trim() || 80);
    if (DIRECT_PORT_REFUSED.includes(port) || port === edgePort) problems.push(`EDGE_DIRECT_PORT ${port} is refused: it is SSH's, the edge's own or the CP-facing port (${[...DIRECT_PORT_REFUSED, edgePort].join(', ')})`);
    if (!label) problems.push(`no usable host label (EDGE_HOST_ID=${JSON.stringify(deps.hostId ?? '')})`);
    if (!suffix || !/^[a-z0-9.-]+$/.test(suffix)) problems.push('EDGE_DIRECT_SUFFIX is unset or not a domain');
    if (!deps.hmacSecret) problems.push('no real EDGE_HMAC_SECRET');
    if (!deps.cpConfigured) problems.push('no CONTROL_PLANE_URL/ADMIN_TOKEN to ask for admissions');
  }
  const enabled = !!port && problems.length === 0;

  const held = () => edgeVerdict('Direct access to this browser is paused: a person took control. Use the control-plane URL.', 409, 'direct-held');

  /** One direct request, judged in the module comment's order. */
  async function serve(req: Request, srv: Upgradeable): Promise<Response> {
    const start = performance.now();
    const url = new URL(req.url, 'https://localhost');
    const host = req.headers.get('host') ?? '';
    const parsed = parseDirectHost(host, label ?? '', suffix);
    if (!parsed) return deps.notFound('host-format');
    if (isTcpTunnelRequest(req.headers)) return deps.notFound('tcp-not-direct');
    const token = extractPreviewToken(req.headers, url);
    if (!token) return deps.notFound('token-required');
    if (isLiveTokenShape(token)) return deps.notFound('live-link-not-direct');
    const claims = deps.hmacSecret && token.length <= 8192 ? await previewTokenClaims(token, deps.hmacSecret) : null;
    if (!claims || claims.s.toLowerCase() !== `sbx_${parsed.shortId}` || claims.p !== parsed.port || deps.isRevoked(token)) {
      await new Promise((r) => setTimeout(r, 50));
      return deps.notFound('bad-token');
    }
    if (sockets.isBlocked(claims.s)) return held();
    const upgrade = req.headers.get('upgrade')?.toLowerCase() === 'websocket';
    const adm = await admission.admit({ shortId: parsed.shortId, port: parsed.port, token, upgrade });
    if (!adm.ok) {
      return edgeVerdict(`Direct access refused (${adm.reason}). The control-plane URL still works.`, adm.status, adm.reason,
        adm.retryAfterS ? { 'retry-after': String(adm.retryAfterS) } : {});
    }
    // The control plane answered for the sandbox the token names, or nothing is served.
    if (adm.route.fullId.toLowerCase() !== claims.s.toLowerCase()) return deps.notFound('no-such-sandbox');
    if (sockets.isBlocked(claims.s)) return held();
    // A browser's display stream is a person's view, opened with a live link through a control plane.
    if (adm.browser && screenPathLike(url.pathname)) return edgeVerdict('Live link refused', 404, 'live-screen-needs-live-link');
    const gate = await gatePreviewRequest({
      route: adm.route, port: parsed.port, token,
      verifyToken: deps.verifyToken,
      wake: (r) => deps.wake(parsed.shortId, r),
    });
    if (!gate.ok) {
      if (gate.reason === 'bad-token') await new Promise((r) => setTimeout(r, 50));
      return deps.notFound(gate.reason);
    }
    const route = gate.route;
    if (!isGuestUpstream(route.internalIp)) {
      console.error(`[edge-direct] ${host} refused: upstream ${route.internalIp} is not a guest address`);
      return edgeVerdict('Upstream refused', 502, 'upstream-not-guest');
    }
    url.searchParams.delete('t');
    const qs = url.searchParams.toString();
    const pathAndQs = url.pathname + (qs ? '?' + qs : '');
    const clientIp = normalizePeerAddress(srv.requestIP(req)?.address) ?? '';
    // The scheme the guest is told is this listener's, whatever the client claims.
    const incoming = new Headers(req.headers);
    incoming.set('x-forwarded-proto', 'https');
    // `x-pt-activity: none` (apps/api/src/sandboxProxy.ts isPlumbing) never moves the idle clock.
    const plumbing = req.headers.get('x-pt-activity')?.trim().toLowerCase() === 'none';
    const fullId = route.fullId;
    const call: GuestCall = {
      host, parsed, route, justWoke: gate.justWoke, token, pathAndQs, start, incoming, clientIp,
      direct: {
        fullId, port: parsed.port, token, plumbing,
        isBlocked: () => sockets.isBlocked(fullId),
        served: () => { sockets.noteServed(fullId); if (!plumbing) sockets.noteActive(fullId); },
      },
    };
    if (upgrade) {
      const releaseOrg = acquireOrg(route.orgId ?? '');
      if (!releaseOrg) return edgeVerdict('Too many WebSocket connections', 503, 'direct-websockets-org-cap', { 'retry-after': '1' });
      try {
        const releaseSocket = wsAdmission.acquire(parsed.shortId, clientIp || 'unknown');
        call.direct!.release = () => { releaseSocket(); releaseOrg(); };
      } catch (e) {
        releaseOrg();
        if (!(e instanceof ProxyAdmissionRefused)) throw e;
        return edgeVerdict('Too many WebSocket connections', 503, `direct-websockets-${e.scope}-cap`, { 'retry-after': String(e.retryAfterS) });
      }
      return deps.upgradeToGuest(req, srv, call);
    }
    return deps.forwardToGuest(req, srv, call);
  }

  async function fetchHandler(req: Request, srv: Upgradeable): Promise<Response> {
    let resp: Response | undefined;
    // Before any work: a listener holding this many requests answers the next one at once.
    if (typeof srv.pendingRequests === 'number' && srv.pendingRequests > maxPendingRequests) {
      resp = edgeVerdict('Direct listener busy', 503, 'direct-busy', { 'retry-after': '1' });
      applyDirectSecurityHeaders(resp.headers);
      return resp;
    }
    try { resp = await serve(req, srv); }
    catch (e: any) {
      console.error(`[edge-direct] ${String(req.headers.get('host') ?? '-').slice(0, 200)} ERR ${e?.message ?? e}`);
      resp = edgeVerdict('Direct request failed', 502, 'direct-error');
    }
    if (!resp) return resp as any; // an accepted WebSocket upgrade
    try { applyDirectSecurityHeaders(resp.headers); }
    catch {
      const h = new Headers(resp.headers);
      applyDirectSecurityHeaders(h);
      resp = new Response(resp.body, { status: resp.status, statusText: resp.statusText, headers: h });
    }
    return resp;
  }

  // A direct socket registers under its grant before its guest leg attaches; one whose sandbox
  // was closed meanwhile is closed instead (directSockets.ts). Its frames are activity.
  const base = deps.wsHandlers;
  const websocket = {
    ...base,
    // Client→guest messages at most 1 MiB here, whatever :80 allows (module comment above).
    maxPayloadLength: wsLimits.maxMessageBytes,
    open(ws: DirectSocket & Record<string, any>) { if (!sockets.register(ws)) return; base.open(ws); },
    message(ws: DirectSocket & Record<string, any>, m: any) {
      const d = ws.data.direct;
      if (d && !d.plumbing) sockets.noteActive(d.fullId);
      base.message(ws, m);
    },
    close(ws: DirectSocket & Record<string, any>, code?: number, reason?: string) { sockets.unregister(ws); base.close(ws, code, reason); },
  };

  /** The control plane's close (directRouting.ts DIRECT_CLOSE_*), in the process that holds the
   *  direct sockets. It arrives on :80 behind the peer gate; when the listener runs in its own
   *  process (EDGE_ROLE=direct) :80 relays it here over loopback (forwardControl). */
  async function control(req: Request, url: URL): Promise<Response> {
    if (req.method !== 'POST' || url.pathname !== '/close') return deps.notFound('direct-control');
    const claim = await verifyDirectClose(deps.hmacSecret, req.headers.get(DIRECT_CLOSE_HEADER));
    if (!claim) return edgeVerdict('direct close refused', 403, 'direct-close-refused');
    const closed = sockets.block(claim.s, claim.b);
    admission.forgetSandbox(claim.s.replace(/^sbx_/i, '').toLowerCase());
    log(`[edge-direct] control plane closed ${claim.s}: ${closed} direct socket(s), direct refused for ${claim.b} ms`);
    return Response.json({ closed, blocked_ms: claim.b });
  }

  /**
   * :80's half when the listener runs in its own process: the CP's close, relayed as it came to that
   * process's unix socket, and its answer back, only if the direct process signed it for this claim
   * (an unsigned or altered answer is a 503 and the handoff waits). No socket there, or nobody
   * listening on it, is a process that holds no direct socket: it binds the socket before it serves
   * TLS and exits if it cannot (startControl), and its sockets end with it; so that is answered as
   * closed, 0, and every admission after its restart reads the handoff the close is for.
   */
  async function forwardControl(req: Request, url: URL): Promise<Response> {
    if (req.method !== 'POST' || url.pathname !== '/close') return deps.notFound('direct-control');
    const claim = req.headers.get(DIRECT_CLOSE_HEADER);
    if (!claim) return edgeVerdict('direct close refused', 403, 'direct-close-refused');
    let r: Response;
    try {
      r = await doFetch(`http://${DIRECT_CONTROL_HOST}/close`, {
        method: 'POST', headers: { host: DIRECT_CONTROL_HOST, [DIRECT_CLOSE_HEADER]: claim },
        signal: AbortSignal.timeout(5_000), unix: controlSocket,
      } as RequestInit);
    } catch (e: any) {
      if (/ENOENT|ECONNREFUSED|FailedToOpenSocket|ConnectionRefused/i.test(`${e?.code ?? ''} ${e?.message ?? e}`)) {
        return Response.json({ closed: 0, listener: 'not running' });
      }
      return edgeVerdict('direct listener did not answer the close', 503, 'direct-close-unavailable', { 'retry-after': '1' });
    }
    const body = await r.text();
    if (!(await verifyDirectCloseAck(deps.hmacSecret, claim, r.status, body, r.headers.get(DIRECT_CLOSE_ACK_HEADER)))) {
      console.error(`[edge-direct] an unsigned answer on ${controlSocket} (HTTP ${r.status}): refused, the close is not confirmed`);
      return edgeVerdict('direct listener answer not verified', 503, 'direct-close-unverified', { 'retry-after': '1' });
    }
    return new Response(body, { status: r.status, headers: { 'content-type': r.headers.get('content-type') ?? 'application/json' } });
  }

  let controlServer: { stop(force?: boolean): unknown } | null = null;
  /**
   * The unix control socket of a direct-only process (EDGE_ROLE=direct), bound BEFORE its TLS
   * listener (server.ts) and fatal if it cannot be: a process serving direct sockets that no close
   * can reach would let a handoff open beside an agent's socket. Answers are signed
   * (signDirectCloseAck); GET /health is the watchdog's probe (infra/scripts/edge-watchdog.sh).
   */
  async function startControl(): Promise<void> {
    if (controlServer || !enabled) return;
    controlServer = await listenUnix(controlSocket, (unix) => (deps.serve ?? Bun.serve)({
      unix,
      fetch: async (req: Request) => {
        const url = new URL(req.url, 'http://localhost');
        if ((req.headers.get('host') ?? '').toLowerCase() !== DIRECT_CONTROL_HOST) return deps.notFound('direct-control');
        if (req.method === 'GET' && url.pathname === '/health') return new Response(`ok ${sockets.count()}\n`);
        const claim = req.headers.get(DIRECT_CLOSE_HEADER) ?? '';
        const res = await control(req, url);
        const body = await res.text();
        const h = new Headers(res.headers);
        if (deps.hmacSecret) h.set(DIRECT_CLOSE_ACK_HEADER, await signDirectCloseAck(deps.hmacSecret, claim, res.status, body));
        return new Response(body, { status: res.status, headers: h });
      },
    } as any));
    try { chmodSync(controlSocket, 0o600); } catch {}
    log(`[edge-direct] control on unix:${controlSocket}`);
  }

  // ── the listener and its certificate ─────────────────────────────────────
  let server: { stop(force?: boolean): unknown; port?: number } | null = null;
  let stamp = '';
  function readTls(): { cert: string; key: string; stamp: string } | null {
    try {
      const cert = readFileSync(certFile, 'utf8'), key = readFileSync(keyFile, 'utf8');
      if (!cert.includes('BEGIN CERTIFICATE') || !key.includes('PRIVATE KEY')) return null;
      return { cert, key, stamp: `${Bun.hash(cert)}:${Bun.hash(key)}` };
    } catch { return null; }
  }
  /** (Re)start on the certificate on disk. The new listener binds beside the old one (reusePort)
   *  before the old one stops, which lets the old one's open connections finish. A pair Bun
   *  refuses (a key that does not match) leaves the old listener serving. */
  function listen(): boolean {
    const tls = readTls();
    if (!tls) { if (!server) log(`[edge-direct] listener waiting: no certificate/key at ${certFile} / ${keyFile}`); return false; }
    if (tls.stamp === stamp && server) return true;
    let next: { stop(force?: boolean): unknown; port?: number };
    try {
      next = (deps.serve ?? Bun.serve)({
        port, hostname: bind, reusePort: true,
        tls: { cert: tls.cert, key: tls.key },
        maxRequestBodySize: deps.maxRequestBodyBytes,
        // Short: a kept-alive connection left silent costs this long (Bun sweeps every few seconds),
        // not the :80 edge's 35 s. Before its first request (TLS done or never started) Bun holds a
        // connection ~10 s whatever this says; nftables' per-source cap bounds how many (pt-direct-limit).
        // A forward raises it for its own request (server.ts EDGE_HEAD_HOLD_S), an open body re-arms it.
        idleTimeout: idleTimeoutS,
        fetch: fetchHandler as any,
        websocket: websocket as any,
      } as any);
    } catch (e: any) {
      console.error(`[edge-direct] listener NOT (re)started on :${port}: ${e?.message ?? e}${server ? ' — the previous certificate keeps serving' : ''}`);
      return !!server;
    }
    const old = server;
    server = next;
    stamp = tls.stamp;
    if (old) old.stop(false);
    log(`[edge-direct] listening on ${bind}:${port} for *.${label}.${suffix}${old ? ' (certificate reloaded)' : ''}`);
    return true;
  }

  let syncing = false;
  /** One round of reports to the CP (directSockets.ts), after closing what has no lease left: every
   *  open socket in pages of SYNC_MAX_GROUPS, none left out. A page that fails keeps its counts. */
  async function sync(): Promise<void> {
    sockets.expireLeases();
    if (syncing) return;
    const pages = sockets.takeReports();
    if (!pages.length) return;
    syncing = true;
    try {
      for (const t of pages) {
        try {
          const res = await doFetch(`${deps.cpBase}/internal/hosts/self/direct-sync`, {
            method: 'POST',
            headers: { authorization: `Bearer ${deps.cpToken}`, 'content-type': 'application/json' },
            body: JSON.stringify(t.report),
            signal: AbortSignal.timeout(5_000),
          });
          const closes = res.ok ? parseSyncResponse(await res.json().catch(() => null)) : null;
          if (closes) sockets.applySync(t, closes);
          else { sockets.failSync(t); console.warn(`[edge-direct] sync refused: control plane ${res.status}`); }
        } catch (e: any) {
          sockets.failSync(t);
          console.warn(`[edge-direct] sync failed: ${e?.message ?? e}`);
        }
      }
    } finally { syncing = false; }
  }

  const certs = certFromCp && enabled ? makeDirectCertManager({
    certFile, keyFile, name: `*.${label}.${suffix}`, cpBase: deps.cpBase, cpToken: deps.cpToken,
    fetchImpl: doFetch, log, onInstalled: () => { listen(); },
  }) : null;
  const timers: ReturnType<typeof setInterval>[] = [];
  let certTimer: ReturnType<typeof setTimeout> | null = null;
  /** The certificate's next check: soon while the CP is ordering, rarely while it is current. */
  async function keepCertificate(): Promise<void> {
    if (!certs) return;
    let next = 5 * 60_000;
    try {
      const r = await certs.check();
      next = r === 'current' ? 6 * 3600_000 : r === 'pending' ? 30_000 : r === 'installed' ? 60_000 : 5 * 60_000;
    } catch (e: any) { console.error(`[edge-direct] certificate check failed: ${e?.message ?? e}`); }
    certTimer = setTimeout(() => { void keepCertificate(); }, msFromEnv(env.EDGE_DIRECT_CERT_CHECK_MS, next));
    certTimer.unref?.();
  }
  function start(): void {
    if (!port) { log('[edge-direct] direct listener off (EDGE_DIRECT_PORT unset)'); return; }
    if (!enabled) { console.error(`[edge-direct] direct listener OFF: ${problems.join('; ')}`); return; }
    listen();
    void keepCertificate();
    const reload = setInterval(listen, reloadMs); reload.unref?.();
    const tick = setInterval(() => { void sync(); }, syncMs); tick.unref?.();
    timers.push(reload, tick);
  }
  /** The direct sockets first, then the close socket: once that is gone, :80 confirms every close (forwardControl). */
  function stop(): void {
    for (const t of timers) clearInterval(t);
    timers.length = 0;
    if (certTimer) clearTimeout(certTimer);
    server?.stop(true);
    server = null;
    controlServer?.stop(true);
    controlServer = null;
  }

  return {
    enabled, problems, label, suffix, port,
    serve, fetch: fetchHandler, websocket, control, forwardControl, startControl, start, stop, sync, listen, wsLimits, certs,
    sockets, admission,
    listeningPort: () => server?.port ?? null,
  };
}
