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

import { readFileSync } from 'node:fs';
import { applyDirectSecurityHeaders, DIRECT_CLOSE_HEADER, directHostLabel, isLiveTokenShape, parseDirectHost, screenPathLike, verifyDirectClose } from './directRouting';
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

type Srv = { requestIP(req: Request): { address: string } | null };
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

  const sockets = makeDirectSockets({ leaseMs, log });
  // One client address's direct WebSockets: the CP gateway's preview WebSocket caps
  // (apps/api/src/proxyAdmission.ts: 256 per address, 1024 per sandbox), the same counter.
  const wsAdmission = createProxyAdmission({
    maxActive: 16_384,
    maxPerSandbox: Math.max(1, Math.min(16_384, Number(env.EDGE_DIRECT_WS_MAX_PER_SANDBOX ?? '') || 1024)),
    maxPerIp: Math.max(1, Math.min(256, Number(env.EDGE_DIRECT_WS_MAX_PER_IP ?? '') || 256)),
  });
  const admission = makeDirectAdmission({
    async ask(a, signal): Promise<DirectAdmitAnswer> {
      const res = await doFetch(`${deps.cpBase}/internal/hosts/self/direct-admit`, {
        method: 'POST',
        headers: { authorization: `Bearer ${deps.cpToken}`, 'content-type': 'application/json' },
        body: JSON.stringify({ short_id: a.shortId, port: a.port, token: a.token, upgrade: a.upgrade }),
        signal,
      });
      return parseAdmitResponse(res.status, await res.json().catch(() => null));
    },
  });

  const problems: string[] = [];
  if (port) {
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
      try { call.direct!.release = wsAdmission.acquire(parsed.shortId, clientIp || 'unknown'); }
      catch (e) {
        if (!(e instanceof ProxyAdmissionRefused)) throw e;
        return edgeVerdict('Too many WebSocket connections', 503, `direct-websockets-${e.scope}-cap`, { 'retry-after': String(e.retryAfterS) });
      }
      return deps.upgradeToGuest(req, srv, call);
    }
    return deps.forwardToGuest(req, srv, call);
  }

  async function fetchHandler(req: Request, srv: Upgradeable): Promise<Response> {
    let resp: Response | undefined;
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
    open(ws: DirectSocket & Record<string, any>) { if (!sockets.register(ws)) return; base.open(ws); },
    message(ws: DirectSocket & Record<string, any>, m: any) {
      const d = ws.data.direct;
      if (d && !d.plumbing) sockets.noteActive(d.fullId);
      base.message(ws, m);
    },
    close(ws: DirectSocket & Record<string, any>, code?: number, reason?: string) { sockets.unregister(ws); base.close(ws, code, reason); },
  };

  /** The control plane's close (directRouting.ts DIRECT_CLOSE_*), on :80 behind the peer gate. */
  async function control(req: Request, url: URL): Promise<Response> {
    if (req.method !== 'POST' || url.pathname !== '/close') return deps.notFound('direct-control');
    const claim = await verifyDirectClose(deps.hmacSecret, req.headers.get(DIRECT_CLOSE_HEADER));
    if (!claim) return edgeVerdict('direct close refused', 403, 'direct-close-refused');
    const closed = sockets.block(claim.s, claim.b);
    admission.forgetSandbox(claim.s.replace(/^sbx_/i, '').toLowerCase());
    log(`[edge-direct] control plane closed ${claim.s}: ${closed} direct socket(s), direct refused for ${claim.b} ms`);
    return Response.json({ closed, blocked_ms: claim.b });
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
        idleTimeout: deps.idleTimeoutS,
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
  /** One report to the CP (directSockets.ts), after closing what has no lease left. */
  async function sync(): Promise<void> {
    sockets.expireLeases();
    if (syncing) return;
    const t = sockets.takeReport();
    if (!t) return;
    syncing = true;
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
  function stop(): void {
    for (const t of timers) clearInterval(t);
    timers.length = 0;
    if (certTimer) clearTimeout(certTimer);
    server?.stop(true);
    server = null;
  }

  return {
    enabled, problems, label, suffix, port,
    serve, fetch: fetchHandler, websocket, control, start, stop, sync, listen, certs,
    sockets, admission,
    listeningPort: () => server?.port ?? null,
  };
}
