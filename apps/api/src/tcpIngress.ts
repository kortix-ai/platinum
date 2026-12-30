// RAW TCP INGRESS: the control plane's listener for `protocol: 'tcp'` exposures.
//
//   player ── tcp ──▶ CP :<public_port> ── ws (x-pt-tcp) ──▶ host edge :80 ── tcp ──▶ guest :<port>
//
// Each tcp exposure owns one public port (tcpExpose.ts). This module keeps one
// listener per stored public port, reconciled from the database, and pipes each
// accepted connection over the same host-edge WebSocket a preview upgrade uses
// — so sandbox hosts stay firewalled to the CP and nothing new is opened on
// them. The edge does the auth gate, auto-resume and the guest dial.
//
// Every listener sets reusePort, like the API's own :3000, so the blue and green
// colours both bind it during a swap. The dying colour stops its listeners
// first (stopTcpIngress, from gracefulShutdown); connections it still holds when
// it exits are reset, so a deploy drops open TCP sessions, and none of them looks
// complete. Clients reconnect to the new colour on the same address.
import type { Socket, TCPSocketListener } from 'bun';
import { sql } from './db/client';
import { PT_REGION } from './cpRegion';
import { publicRegionForDatacenter } from './regions';
import { PROXY_RESPONSE_HEAD_TIMEOUT_S, resolveSandboxTcpUpstream, sandboxProxyWsBudget } from './sandboxProxy';
import { EdgeTlsUnverified, prepareGuestWebSocket, type PreparedGuestWebSocket } from '../../edge/src/guestWebSocket';
import { noteEdgeTlsFailure } from './edgeTls';
import type { WsBudget } from '../../edge/src/wsBudget';
import { reserveRequest } from './requestMeter';
import { previewTokenSecret } from './hmac';
import { signProxyClaim, signTcpClaim } from '../../edge/src/tcpTunnel';
import { breakOff as breakOffEnds, endAfterDelivery, END_MAX_MS, Talk, undelivered, write, type Ending } from '../../edge/src/endSocket';
import { TCP_EXPOSURE_JSONPATH } from './tcpExpose';

export type TcpBinding = { sbxId: string; port: number; publicPort: number };
type Upstream = Awaited<ReturnType<typeof resolveSandboxTcpUpstream>>;

type TcpIngressDeps = {
  listBindings(): Promise<TcpBinding[]>;
  resolve(sbxId: string, port: number, publicPort: number, clientIp: string): Promise<Upstream>;
  /** One connection is one metered request, like one WebSocket. */
  reserve?(u: Extract<Upstream, { ok: true }>): { served(): void; release(): void };
  hostname?: string;
  /** Concurrent connections one public port may hold (PT_TCP_MAX_CONNS_PER_PORT). */
  maxConnsPerPort?: number;
  /** …and how many of them one client address may hold (PT_TCP_MAX_CONNS_PER_IP),
   *  so one source cannot fill a port and lock everyone else out. */
  maxConnsPerIp?: number;
  /** Key for the signed claims (`x-pt-tcp-claim`, `x-pt-proxy-sig`); default
   *  the CP's EDGE_HMAC_SECRET, which the edge verifies with (tcpTunnel.ts). */
  proxyClaimSecret?: string;
  /** What the edge legs hold is charged here; default the preview WebSockets' budget (sandboxProxy.ts). */
  budget?: WsBudget;
  /** Of a client that is slow to read: see letGoIfStalled(). */
  stalledMs?: number;
  log?: (line: string) => void;
};

// Bytes queued toward one side before that side's source is paused. The edge
// leg is apps/edge/src/guestWebSocket.ts, which CAN be paused: past HIGH_WATER
// for a player who is not reading, the edge leg stops reading (TCP pushes back
// to the edge and on to the guest) instead of the CP queueing up to MAX_QUEUED
// per connection. Until 2026-11-17 the leg was Bun's WebSocket client, so 256
// connections on one port could hold 4 GiB of a 7G control plane. MAX_QUEUED
// stays as the hard stop for one oversized burst.
const HIGH_WATER = 1024 * 1024;
const MAX_QUEUED = 16 * 1024 * 1024;
const EDGE_MAX_MESSAGE_BYTES = 16 * 1024 * 1024;
/** A player is not read before the edge has answered, and so does not show that it has left. If the answer takes longer than
 *  this (a sandbox that wakes, a host that is gone), its socket is read once. */
const STILL_THERE_MS = 1_000;
/** See letGoIfStalled(). */
const BLIND = 3;

/** `gone`: the player's connection has closed. `early`: what it said before the edge answered. */
type Conn = { clientIp: string; binding: TcpBinding; socket: Socket<ConnState>; ws?: WebSocket; leg?: PreparedGuestWebSocket; gone: AbortController; early: Uint8Array[] };
/** `closed`: this connection holds nothing here any more. `ending`: the guest has closed, and the player has not taken all of the
 *  queue yet. `lost`: that is not all the guest had to say. `stalled`: has the player stopped taking it? See letGoIfStalled().
 *  `end`: its socket still waits for the player to close (endSocket.ts). `reset`: see its write(). */
type ConnState = { conn?: Conn; queue: Uint8Array[]; queued: number; closed: boolean; paused?: boolean; talk: Talk; ending?: boolean; lost?: boolean; stalled?: Timer; end?: Ending; reset?: boolean };

/** `::ffff:1.2.3.4` → `1.2.3.4`: the address the guest's PROXY line names. */
const plainIp = (a: string) => a.replace(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/, '$1');

export function createTcpIngress(deps: TcpIngressDeps) {
  const log = deps.log ?? ((l: string) => console.log(l));
  const budget = deps.budget ?? sandboxProxyWsBudget;
  const listeners = new Map<number, { listener: TCPSocketListener<ConnState>; binding: TcpBinding }>();
  const conns = new Set<Conn>();
  let stopped = false;

  const maxConns = deps.maxConnsPerPort ?? 256;
  const maxPerIp = deps.maxConnsPerIp ?? 64;
  const connsOn = (publicPort: number, ip?: string) => {
    let n = 0;
    for (const c of conns) if (c.binding.publicPort === publicPort && (ip === undefined || c.clientIp === ip)) n++;
    return n;
  };

  // `lost`: cut short, so both sides get a reset (the edge gives the guest one for any code but 1000).
  // A normal close would pass for a complete stream.
  const close = (c: Conn, why: string, lost = false) => {
    if (c.socket.data.closed) return;
    c.socket.data.closed = true;
    conns.delete(c);
    clearInterval(c.socket.data.stalled);
    c.gone.abort();
    if (takeEarly(c).length) lost = true;
    const code = lost ? 1011 : 1000;
    try { c.leg ? c.leg.close(code, why.slice(0, 120)) : c.ws?.close(code, why.slice(0, 120)); } catch {}
    try { if (lost) c.socket.terminate(); else if (!c.socket.data.end) c.socket.end(); } catch {}
  };
  // The guest finished: deliver what is still queued for the client, then end.
  // Ending at once dropped the tail of a response the guest sent right before
  // closing (tcpIngress.test.ts: "a guest that writes and closes").
  // `lost`: it did not finish, so the end is a reset. What is here comes before
  // that all the same, as it would without us.
  const endAfterFlush = (c: Conn, why: string, lost = false) => {
    const st = c.socket.data;
    if (st.closed) return;
    if (st.queue.length) { st.ending = true; st.lost = lost; letGoIfStalled(c); return; }
    const early = takeEarly(c);   // nobody takes that any more
    if (early.length && !st.talk.said) return close(c, why, true);   // not even a word to it
    // The kernel still has up to 4 MB of it: a plain end() loses them if the player says something now.
    st.end = endAfterDelivery(c.socket, c.binding.sbxId, `player on :${c.binding.publicPort}`, { talk: st.talk, behind: st.ending, lost });
    for (const bytes of early) st.end.drop(bytes);
    close(c, why);
  };
  // A player can stop reading for good. Nobody else ends its connection if its guest has closed, or if so much is queued that the
  // edge leg is paused: then that end is not seen here, nor that the edge gives the leg up after 2 minutes. So a player that took
  // nothing between two looks, END_MAX_MS apart, is reset. If the kernel does not say what it still has, a shorter queue here
  // tells the same, only later: it takes up to 4 MB more at a time. So then it needs `BLIND` looks.
  const letGoIfStalled = (c: Conn) => {
    const st = c.socket.data, { sbxId, port, publicPort } = c.binding, ms = deps.stalledMs ?? END_MAX_MS;
    if (st.closed || st.stalled) return;
    let before = NaN, had = Infinity, looks = 0;
    st.stalled = setInterval(async () => {
      const { queued } = st, kernel = await undelivered(c.socket);
      if (st.closed) return;
      const rest = st.queued === queued ? kernel + queued : NaN;   // else some of it went from here to the kernel meanwhile
      const took = rest < before || st.queued < had, tookNothing = !took && rest >= before;
      if (took) looks = 0;
      if (!tookNothing && looks++ < BLIND) { before = rest || before; had = st.queued; return; }
      log(`[tcp-ingress] :${publicPort} → ${sbxId}:${port} reset a client that took nothing for ${ms * (tookNothing ? 1 : BLIND) / 1000} s, ${rest || `at least ${queued}`} bytes not delivered`);
      close(c, 'client not reading', true);
    }, ms);
  };

  // Guest → client bytes. A short write keeps the tail; drain() resumes it.
  const writeToClient = (c: Conn, bytes: Uint8Array) => {
    const st = c.socket.data;
    st.talk.program(bytes.byteLength);
    if (st.queue.length === 0) {
      const n = write(c.socket, bytes);
      if (n >= bytes.byteLength) return;
      bytes = bytes.subarray(n);
    }
    st.queue.push(bytes.slice());
    st.queued += bytes.byteLength;
    if (st.queued > MAX_QUEUED) close(c, 'client not reading', true);
  };
  const flushToClient = (c: Conn) => {
    const st = c.socket.data;
    while (st.queue.length) {
      const head = st.queue[0]!;
      const n = write(c.socket, head);
      if (n < head.byteLength) { st.queue[0] = head.subarray(n); st.queued -= n; return; }
      st.queue.shift(); st.queued -= head.byteLength;
    }
    clearInterval(st.stalled); st.stalled = undefined;
    if (st.ending) return endAfterFlush(c, 'guest closed', st.lost);
    // The player caught up: let the edge leg read again.
    c.leg?.drain();
  };

  // Client → guest. What came before the edge answered is charged to the sandbox while it waits here.
  const takeEarly = (c: Conn) => {
    const { early } = c;
    c.early = [];
    for (const { byteLength } of early) budget.give(c.binding.sbxId, byteLength);
    return early;
  };
  const keepEarly = (c: Conn, bytes: Uint8Array) => {
    if (!budget.take(c.binding.sbxId, bytes.byteLength)) {
      log(`[tcp-ingress] :${c.binding.publicPort} sandbox ${c.binding.sbxId} is over its memory budget — closing`);
      return close(c, 'memory budget', true);
    }
    c.early.push(bytes.slice());   // more than once if it is reset: Bun reads the rest although it is paused
    c.socket.pause();
  };
  const toEdge = (c: Conn, bytes: Uint8Array) => {
    if (c.ws?.readyState !== WebSocket.OPEN) return;
    c.socket.data.talk.client(bytes.byteLength);
    c.ws.send(bytes);
    if (c.ws.bufferedAmount > HIGH_WATER) watchBackpressure(c);
  };
  // Pause the client socket while the WebSocket is backed up.
  const watchBackpressure = (c: Conn) => {
    if (c.socket.data.paused) return;
    c.socket.data.paused = true;
    c.socket.pause();
    const t = setInterval(() => {
      if (c.socket.data.closed || !c.ws) return clearInterval(t);
      if (c.ws.bufferedAmount < HIGH_WATER / 4) { clearInterval(t); c.socket.data.paused = false; c.socket.resume(); }
    }, 25);
  };

  async function connect(c: Conn, client: string, dst: string) {
    const u = await deps.resolve(c.binding.sbxId, c.binding.port, c.binding.publicPort, c.clientIp).catch((e) => ({ ok: false as const, reason: `resolve failed: ${e?.message ?? e}` }));
    if (c.socket.data.closed) return;
    if (!u.ok) { log(`[tcp-ingress] :${c.binding.publicPort} → ${c.binding.sbxId}:${c.binding.port} refused (${u.reason})`); return close(c, u.reason); }
    // Who connected, and to which address: the edge writes them into a PROXY
    // line for exposures that ask for one — and, since its :80 is reachable by
    // anyone, only when this CP signed them for the Host it is dialling
    // (tcpTunnel.ts trustedProxyV1Line). Signed before the meter is reserved so
    // reserve → WebSocket stays one synchronous step.
    //
    // x-pt-tcp-claim is this tunnel's single-use pass: an edge with
    // EDGE_TCP_REQUIRE_CLAIM=1 opens no tunnel without one, so only this CP —
    // with its connection caps and its meter — can open one, and a claim read
    // off this plain-HTTP leg opens nothing a second time (tcpTunnel.ts).
    // x-pt-proxy-sig is the replayable v1 an edge older than that change reads;
    // drop it once every edge carries the tunnel claim. A claim that cannot be
    // signed is left off: the edge then sends PROXY UNKNOWN, and refuses only
    // when told to.
    // Inside the async body so a throw here (a URL that will not parse) is a
    // missing claim, not an unhandled rejection out of connect().
    const [claim, tunnelClaim] = await (async () => {
      const secret = deps.proxyClaimSecret ?? previewTokenSecret(), edgeHost = u.headers.host ?? new URL(u.url).host;
      if (!secret) return [null, null] as const;
      return Promise.all([
        signProxyClaim(secret, edgeHost, client, dst).catch(() => null),
        signTcpClaim(secret, edgeHost, client, dst).catch(() => null),
      ]);
    })().catch(() => [null, null] as const);
    if (c.socket.data.closed) return;
    let meter: { served(): void; release(): void } | undefined;
    try { meter = deps.reserve?.(u); } catch { return close(c, 'request meter overloaded'); }
    const headers: Record<string, string> = {
      ...u.headers, 'x-pt-client': client, 'x-pt-dst': dst,
      ...(claim ? { 'x-pt-proxy-sig': claim } : {}),
      ...(tunnelClaim ? { 'x-pt-tcp-claim': tunnelClaim } : {}),
    };
    let leg: PreparedGuestWebSocket;
    setTimeout(() => { if (!c.leg) c.socket.resume(); }, STILL_THERE_MS);
    try {
      const url = new URL(u.url);
      leg = await prepareGuestWebSocket(
        // wss:// is the edge's pinned TLS port (edgeTls.ts): `u.tls` names its certificate and name.
        { hostname: url.hostname.replace(/^\[|\]$/g, ''), port: Number(url.port || (url.protocol === 'wss:' ? 443 : 80)), pathAndQs: (url.pathname || '/') + url.search, headers, host: headers.host,
          ...(u.tls ? { tls: u.tls } : {}) },
        { maxMessageBytes: EDGE_MAX_MESSAGE_BYTES, answerMs: PROXY_RESPONSE_HEAD_TIMEOUT_S * 1000 },
        { budget, sandboxKey: c.binding.sbxId, log: (l) => log(l.replace('[edge-ws]', `[tcp-ingress] :${c.binding.publicPort}`)) },
        c.gone.signal,
      );
    } catch (e: any) {
      meter?.release();
      if (c.socket.data.closed) return;
      if (u.tls) {
        let where = '?', port = 0;
        try { const x = new URL(u.url); where = x.hostname; port = Number(x.port || 443); } catch {}
        if (e instanceof EdgeTlsUnverified) noteEdgeTlsFailure(where, port, 'unverified', e.code);
        else if (e?.status === undefined) noteEdgeTlsFailure(where, port, 'failed', String(e?.message ?? e));
      }
      return close(c, `edge unavailable: ${e?.message ?? e}`);
    }
    // It closed just as the edge answered: reset, or its exposure removed, or a normal end of a player that had said nothing.
    if (c.socket.data.closed) { meter?.release(); try { leg.close(1011, 'client gone'); } catch {} return; }
    meter?.served();
    // The edge leg delivers into the player's socket. -1 tells it the player is
    // backed up: it stops reading the edge until flushToClient drains it.
    const sink: any = {
      data: {},
      send(d: string | Uint8Array) {
        if (typeof d === 'string') return 1;   // a tunnel carries binary frames only
        writeToClient(c, d);
        if (c.socket.data.queued <= HIGH_WATER) return d.byteLength;
        letGoIfStalled(c);
        return -1;
      },
      // 1000: the guest closed, and all it sent is here. Any other code: it was reset, or the edge lost bytes, or is gone.
      close(code: number, reason: string) { endAfterFlush(c, `edge closed ${code} ${reason}`, code !== 1000); },
    };
    leg.attach(sink);
    c.leg = leg;
    c.ws = sink.data.upstream;
    for (const bytes of takeEarly(c)) toEdge(c, bytes);
    if (!c.socket.data.closed) c.socket.resume();
  }

  function listen(binding: TcpBinding) {
    // `reusePort` is honoured by Bun.listen at runtime (tcpIngress.test.ts binds
    // a port twice) but missing from bun-types' listen options, hence the cast.
    const listener = Bun.listen<ConnState>({
      hostname: deps.hostname ?? '0.0.0.0',
      port: binding.publicPort,
      reusePort: true,
      allowHalfOpen: true,   // see end()
      socket: {
        open(socket) {
          // Read nothing until the edge leg is up: the kernel buffers the
          // client's first bytes (but see STILL_THERE_MS).
          socket.pause();
          socket.data = { queue: [], queued: 0, closed: false, talk: new Talk() };
          // Endpoint metadata may be missing. Capture it once for
          // admission, routing and the signed claims before any async work.
          const { remoteAddress, remotePort, localAddress, localPort } = socket;
          if (!remoteAddress || !localAddress || !remotePort || !localPort) {
            socket.data.closed = true; socket.end(); return;
          }
          const clientIp = plainIp(remoteAddress);
          const live = listeners.get(binding.publicPort)?.binding ?? binding;
          // A flood of held connections on one port is bounded here, before
          // any lookup or edge socket is spent on it.
          if (connsOn(live.publicPort) >= maxConns || connsOn(live.publicPort, clientIp) >= maxPerIp) {
            socket.data.closed = true; socket.end(); return;
          }
          const c: Conn = { binding: live, socket, clientIp, gone: new AbortController(), early: [] };
          socket.data.conn = c;
          conns.add(c);
          void connect(c, `${clientIp} ${remotePort}`, `${plainIp(localAddress)} ${localPort}`);
        },
        data(socket, bytes) {
          const c = socket.data.conn;
          if (socket.data.end) return socket.data.end.drop(bytes);
          if (!c || socket.data.closed) return;
          if (c.ws) toEdge(c, bytes); else keepEarly(c, bytes);
        },
        drain(socket) { const c = socket.data.conn; if (c) flushToClient(c); },
        // The player has finished sending. That ends the connection, unless the guest has closed: then the player still gets the rest.
        end(socket) { if (!socket.data.ending && !socket.data.end) socket.end(); },
        // Not reset: the player closed, and all it sent was read.
        close(socket, err) {
          socket.data.end?.closed();
          const c = socket.data.conn, reset = !!(err || socket.data.reset);
          if (c) close(c, reset ? 'client reset' : 'client closed', reset);
        },
        error(socket) { const c = socket.data.conn; if (c) close(c, 'client error', true); },
      },
    } as Bun.TCPSocketListenOptions<ConnState>);
    listeners.set(binding.publicPort, { listener, binding });
    log(`[tcp-ingress] listening :${binding.publicPort} → ${binding.sbxId}:${binding.port}`);
  }

  const same = (a: TcpBinding, b: TcpBinding) => a.sbxId === b.sbxId && a.port === b.port;

  // One reconcile at a time: two overlapping passes would both see a port as
  // unbound and, with reusePort, both bind it.
  let running: Promise<void> = Promise.resolve();
  const refresh = () => (running = running.then(reconcile, reconcile));

  async function reconcile() {
    if (stopped) return;
    const want = new Map<number, TcpBinding>();
    for (const b of await deps.listBindings()) want.set(b.publicPort, b);
    for (const [publicPort, cur] of listeners) {
      const next = want.get(publicPort);
      if (next && same(next, cur.binding)) continue;
      // Unexposed, deleted, or handed to another sandbox: its connections go too.
      for (const c of conns) if (c.binding.publicPort === publicPort) close(c, 'exposure removed', true);
      if (next) { cur.binding = next; continue; }
      cur.listener.stop(true);
      listeners.delete(publicPort);
      log(`[tcp-ingress] closed :${publicPort}`);
    }
    for (const [publicPort, b] of want) {
      if (listeners.has(publicPort)) continue;
      try { listen(b); }
      catch (e: any) { log(`[tcp-ingress] cannot listen :${publicPort} (${e?.message ?? e})`); }
    }
  }

  return {
    refresh,
    /** Stop accepting; held connections live until the process exits. */
    stop() { stopped = true; for (const { listener } of listeners.values()) listener.stop(false); listeners.clear(); },
    /** The last thing before that exit. The kernel would close them, and that looks like a complete stream to a player. */
    breakOff() { for (const c of conns) close(c, 'control plane restarting', true); breakOffEnds(); },
    stats: () => ({ listeners: listeners.size, connections: conns.size }),
  };
}

// ── the control plane's instance ─────────────────────────────────────────────

/** The partial index predicate (tcpExpose.ts, shared with the allocator). It
 *  is written into the query below as literal text, never a bind parameter:
 *  the planner uses a partial index only when it can prove the query implies
 *  the index predicate. */
export { TCP_EXPOSURE_JSONPATH };

/** The tcp exposures this control plane serves: its region's, or all of them
 *  on a single-region deployment (PT_REGION unset). */
export async function listBindingsFromDb(): Promise<TcpBinding[]> {
  const rows = await sql`
    SELECT s.id AS sbx_id, s.region AS region, e.key AS port, (e.value->>'public_port')::int AS public_port
      FROM sandboxes s, jsonb_each(coalesce(s.metadata->'exposures', '{}'::jsonb)) e
     WHERE s.deleted_at IS NULL
       -- The partial index predicate, verbatim (TCP_EXPOSURE_JSONPATH). Without
       -- it this was a full scan of every sandbox row every refresh: prod
       -- 2026-10-28, 4,517 ms and 17,922 buffers read from disk to return the one
       -- sandbox in the fleet with a tcp exposure.
       AND (s.metadata -> 'exposures') @? '$.* ? (@.protocol == "tcp")'
       -- Skip archived/archiving BEFORE the LATERAL jsonb_each. An archived box
       -- has no VM on its host (its memory image is off-host in S3), so a
       -- connection to its public port cannot be served and cannot wake it:
       -- resolveSandboxTcpUpstream() only proxies to the host edge, which can
       -- resume a stopped+auto_resume box but never drives the multi-minute
       -- unarchive an archived box would need. So an archived row contributes a
       -- dead listener and nothing else, yet without this clause the scan still
       -- jsonb_each-expands and de-TOASTs every archived row's wide exposures
       -- metadata every refresh tick (REFRESH_MS). On prod 2026-10-14 that was
       -- ~85% of ~70k de-TOASTed rows (59k archived; 0 archived rows even HAD a
       -- tcp exposure), wasted DataFileRead I/O on the shared request pool whose
       -- saturation inflates sandbox.create's pre-commit pickup time. EXPLAIN
       -- ANALYZE on prod: 146 ms -> 72 ms, jsonb_each loops 69,740 -> 10,637,
       -- same rows returned. 'stopped' stays (wake-on-connect at the host edge).
       --
       -- SCOPE: the LISTENER scan only. The public_port ALLOCATOR
       -- (tcpExpose.ts) states the same index predicate but MUST keep archived
       -- rows — an archived box's port stays reserved so unarchive gets it
       -- back — so it has no state clause. Dropping archived here cannot free a
       -- port: the allocator, not this query, owns reservation.
       AND s.state NOT IN ('archived', 'archiving')
       AND e.value->>'protocol' = 'tcp'
     ORDER BY s.created_at, s.id` as Array<{ sbx_id: string; region: string | null; port: string; public_port: number | null }>;
  // The allocator never hands one port to two sandboxes; if rows ever disagree,
  // the oldest claim keeps it rather than whichever row the scan saw last.
  const seen = new Set<number>();
  return rows
    .filter((r) => !seen.has(Number(r.public_port)) && (seen.add(Number(r.public_port)), true))
    .filter((r) => !PT_REGION || !r.region || publicRegionForDatacenter(r.region) === PT_REGION)
    .filter((r) => Number(r.public_port) > 0)
    .map((r) => ({ sbxId: r.sbx_id, port: Number(r.port), publicPort: Number(r.public_port) }));
}

let instance: ReturnType<typeof createTcpIngress> | null = null;
const REFRESH_MS = Number(process.env.PT_TCP_INGRESS_REFRESH_MS ?? 10_000);

/** `deps`: tests stand in for the database here. */
export function startTcpIngress(deps: Partial<TcpIngressDeps> = {}): void {
  if (instance || process.env.PT_TCP_INGRESS === '0') return;
  instance = createTcpIngress({
    listBindings: listBindingsFromDb,
    resolve: resolveSandboxTcpUpstream,
    reserve: (u) => reserveRequest(u.sbxId, u.orgId, u.userId, u.internalOrg),
    maxConnsPerPort: Number(process.env.PT_TCP_MAX_CONNS_PER_PORT ?? 256),
    maxConnsPerIp: Number(process.env.PT_TCP_MAX_CONNS_PER_IP ?? 64),
    ...deps,
  });
  process.on('exit', instance.breakOff);   // whatever ends this process
  const tick = () => instance?.refresh().catch((e) => console.error('[tcp-ingress] refresh failed:', e?.message ?? e));
  tick();
  setInterval(tick, REFRESH_MS).unref?.();
}

/** Pick up an expose/unexpose this process just wrote, without waiting a tick. */
export function refreshTcpIngress(): void {
  instance?.refresh().catch((e) => console.error('[tcp-ingress] refresh failed:', e?.message ?? e));
}

export function stopTcpIngress(): void { instance?.stop(); }
