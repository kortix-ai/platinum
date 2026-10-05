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
// first (stopTcpIngress, from gracefulShutdown); connections it already holds
// end when it exits, so a deploy drops open TCP sessions. Clients reconnect to
// the new colour on the same address.
import type { Socket, TCPSocketListener } from 'bun';
import { sql } from './db/client';
import { PT_REGION } from './cpRegion';
import { publicRegionForDatacenter } from './regions';
import { resolveSandboxTcpUpstream } from './sandboxProxy';
import { reserveRequest } from './requestMeter';

export type TcpBinding = { sbxId: string; port: number; publicPort: number };
type Upstream = Awaited<ReturnType<typeof resolveSandboxTcpUpstream>>;

export type TcpIngressDeps = {
  listBindings(): Promise<TcpBinding[]>;
  resolve(sbxId: string, port: number, clientIp: string): Promise<Upstream>;
  /** One connection is one metered request, like one WebSocket. */
  reserve?(u: Extract<Upstream, { ok: true }>): { served(): void; release(): void };
  hostname?: string;
  log?: (line: string) => void;
};

// Bytes queued toward one side before the other side is paused (socket) or the
// connection is dropped (a WebSocket cannot be paused). 16 MiB covers a game
// world's initial chunk burst to a slow client; beyond it a reader that does
// not read is costing CP memory.
const HIGH_WATER = 1024 * 1024;
const MAX_QUEUED = 16 * 1024 * 1024;

type Conn = { binding: TcpBinding; socket: Socket<ConnState>; ws?: WebSocket };
type ConnState = { conn?: Conn; queue: Uint8Array[]; queued: number; closed: boolean; paused?: boolean };

export function createTcpIngress(deps: TcpIngressDeps) {
  const log = deps.log ?? ((l: string) => console.log(l));
  const listeners = new Map<number, { listener: TCPSocketListener<ConnState>; binding: TcpBinding }>();
  const conns = new Set<Conn>();
  let stopped = false;

  const close = (c: Conn, why: string) => {
    if (c.socket.data.closed) return;
    c.socket.data.closed = true;
    conns.delete(c);
    try { c.ws?.close(1000, why.slice(0, 120)); } catch {}
    try { c.socket.end(); } catch {}
  };

  // Guest → client bytes. A short write keeps the tail; drain() resumes it.
  const writeToClient = (c: Conn, bytes: Uint8Array) => {
    const st = c.socket.data;
    if (st.queue.length === 0) {
      const n = c.socket.write(bytes);
      if (n >= bytes.byteLength) return;
      bytes = bytes.subarray(Math.max(n, 0));
    }
    st.queue.push(bytes.slice());
    st.queued += bytes.byteLength;
    if (st.queued > MAX_QUEUED) close(c, 'client not reading');
  };
  const flushToClient = (c: Conn) => {
    const st = c.socket.data;
    while (st.queue.length) {
      const head = st.queue[0]!;
      const n = c.socket.write(head);
      if (n < head.byteLength) { st.queue[0] = head.subarray(Math.max(n, 0)); st.queued -= Math.max(n, 0); return; }
      st.queue.shift(); st.queued -= head.byteLength;
    }
  };

  // Client → guest: pause the client socket while the WebSocket is backed up.
  const watchBackpressure = (c: Conn) => {
    if (c.socket.data.paused) return;
    c.socket.data.paused = true;
    c.socket.pause();
    const t = setInterval(() => {
      if (c.socket.data.closed || !c.ws) return clearInterval(t);
      if (c.ws.bufferedAmount < HIGH_WATER / 4) { clearInterval(t); c.socket.data.paused = false; c.socket.resume(); }
    }, 25);
  };

  async function connect(c: Conn, clientIp: string) {
    const u = await deps.resolve(c.binding.sbxId, c.binding.port, clientIp).catch((e) => ({ ok: false as const, reason: `resolve failed: ${e?.message ?? e}` }));
    if (c.socket.data.closed) return;
    if (!u.ok) { log(`[tcp-ingress] :${c.binding.publicPort} → ${c.binding.sbxId}:${c.binding.port} refused (${u.reason})`); return close(c, u.reason); }
    let meter: { served(): void; release(): void } | undefined;
    try { meter = deps.reserve?.(u); } catch { return close(c, 'request meter overloaded'); }
    let ws: WebSocket;
    try { ws = new WebSocket(u.url, { headers: u.headers } as any); }
    catch (e: any) { meter?.release(); return close(c, `edge unavailable: ${e?.message ?? e}`); }
    ws.binaryType = 'arraybuffer';
    c.ws = ws;
    let opened = false;
    ws.onopen = () => { opened = true; meter?.served(); if (!c.socket.data.closed) c.socket.resume(); };
    ws.onmessage = (ev) => { if (typeof ev.data !== 'string') writeToClient(c, new Uint8Array(ev.data as ArrayBuffer)); };
    ws.onclose = (ev) => { if (!opened) meter?.release(); close(c, `edge closed ${ev.code} ${ev.reason}`); };
    ws.onerror = () => { if (!opened) meter?.release(); close(c, 'edge error'); };
  }

  function listen(binding: TcpBinding) {
    // `reusePort` is honoured by Bun.listen at runtime (tcpIngress.test.ts binds
    // a port twice) but missing from bun-types' listen options, hence the cast.
    const listener = Bun.listen<ConnState>({
      hostname: deps.hostname ?? '0.0.0.0',
      port: binding.publicPort,
      reusePort: true,
      socket: {
        open(socket) {
          // Read nothing until the edge leg is up: the kernel buffers the
          // client's first bytes, so no CP-side queue is needed for them.
          socket.pause();
          socket.data = { queue: [], queued: 0, closed: false };
          const live = listeners.get(binding.publicPort)?.binding ?? binding;
          const c: Conn = { binding: live, socket };
          socket.data.conn = c;
          conns.add(c);
          void connect(c, socket.remoteAddress);
        },
        data(socket, bytes) {
          const c = socket.data.conn;
          if (!c?.ws || c.ws.readyState !== WebSocket.OPEN) return;
          c.ws.send(bytes);
          if (c.ws.bufferedAmount > HIGH_WATER) watchBackpressure(c);
        },
        drain(socket) { const c = socket.data.conn; if (c) flushToClient(c); },
        close(socket) { const c = socket.data.conn; if (c) close(c, 'client closed'); },
        error(socket) { const c = socket.data.conn; if (c) close(c, 'client error'); },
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
      for (const c of conns) if (c.binding.publicPort === publicPort) close(c, 'exposure removed');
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
    stats: () => ({ listeners: listeners.size, connections: conns.size }),
  };
}

// ── the control plane's instance ─────────────────────────────────────────────

/** The tcp exposures this control plane serves: its region's, or all of them
 *  on a single-region deployment (PT_REGION unset). */
async function listBindingsFromDb(): Promise<TcpBinding[]> {
  const rows = await sql`
    SELECT s.id AS sbx_id, s.region AS region, e.key AS port, (e.value->>'public_port')::int AS public_port
      FROM sandboxes s, jsonb_each(coalesce(s.metadata->'exposures', '{}'::jsonb)) e
     WHERE s.deleted_at IS NULL AND e.value->>'protocol' = 'tcp'` as Array<{ sbx_id: string; region: string | null; port: string; public_port: number | null }>;
  return rows
    .filter((r) => !PT_REGION || !r.region || publicRegionForDatacenter(r.region) === PT_REGION)
    .filter((r) => Number(r.public_port) > 0)
    .map((r) => ({ sbxId: r.sbx_id, port: Number(r.port), publicPort: Number(r.public_port) }));
}

let instance: ReturnType<typeof createTcpIngress> | null = null;
const REFRESH_MS = Number(process.env.PT_TCP_INGRESS_REFRESH_MS ?? 10_000);

export function startTcpIngress(): void {
  if (instance || process.env.PT_TCP_INGRESS === '0') return;
  instance = createTcpIngress({
    listBindings: listBindingsFromDb,
    resolve: resolveSandboxTcpUpstream,
    reserve: (u) => reserveRequest(u.sbxId, u.orgId, u.userId, u.internalOrg),
  });
  const tick = () => instance?.refresh().catch((e) => console.error('[tcp-ingress] refresh failed:', e?.message ?? e));
  tick();
  setInterval(tick, REFRESH_MS).unref?.();
}

/** Pick up an expose/unexpose this process just wrote, without waiting a tick. */
export function refreshTcpIngress(): void {
  instance?.refresh().catch((e) => console.error('[tcp-ingress] refresh failed:', e?.message ?? e));
}

export function stopTcpIngress(): void { instance?.stop(); }
export const tcpIngressStats = () => instance?.stats() ?? { listeners: 0, connections: 0 };
