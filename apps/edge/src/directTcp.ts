// DIRECT TCP INGRESS ON THE HOST. A tcp exposure with `direct: true` is
// accepted here, on the host that runs the sandbox, on the same public port the
// region control plane holds for it:
//
//   player ── tcp ──▶ host :<public_port> (this edge) ── tcp ──▶ guest :<port>
//
// against the control-plane path (apps/api/src/tcpIngress.ts):
//
//   player ── tcp ──▶ CP :<public_port> ── ws ──▶ host edge :80 ── tcp ──▶ guest :<port>
//
// One hop, no WebSocket framing, and no control plane in the byte path, so a
// game sees the round trip to the host instead of to the CP plus the CP→host
// leg. The control plane still decides everything: the bindings come from
// POST /internal/hosts/:id/tcp-bindings (polled with the host's own key), and
// each poll reports back which sandboxes held connections (activity) and how
// many each opened (metering). A failed poll keeps the last bindings, so a
// control-plane outage does not drop players.
import type { Socket, TCPSocketListener } from 'bun';
import { unfinished } from './endSocket';
import { proxyV1Line } from './tcpTunnel';

/** Silence before the first TCP keepalive probe on a direct-TCP client socket. */
export const DIRECT_TCP_KEEPALIVE_MS = 60_000;

export type DirectBinding = {
  sbx_id: string;
  port: number;
  public_port: number;
  internal_ip: string | null;
  state: string;
  auto_resume: boolean;
  proxy_protocol: boolean;
};

export type DirectReport = { active: string[]; opened: Record<string, number> };

export type DirectTcpDeps = {
  /** Ask the control plane for this host's direct bindings, reporting activity. */
  fetchBindings(report: DirectReport): Promise<DirectBinding[]>;
  /** Wake a stopped sandbox (auto-resume). Resolves to its internal ip, or null. */
  wake?(b: DirectBinding): Promise<string | null>;
  hostname?: string;
  maxConnsPerPort?: number;
  maxConnsPerIp?: number;
  /** How long a just-woken guest may take to start listening. */
  wakeDialMs?: number;
  connect?: typeof Bun.connect;
  log?: (line: string) => void;
};

// Bytes queued toward one side before the other side is paused, and before a
// side that does not read at all is dropped (same budgets as the CP ingress).
const HIGH_WATER = 1024 * 1024;
const MAX_QUEUED = 16 * 1024 * 1024;

type Side = { queue: Uint8Array[]; queued: number; ending: boolean };
type ClientState = Side & { conn?: Conn; closed: boolean };
type Conn = {
  binding: DirectBinding;
  client: Socket<ClientState>;
  guest?: Socket<Side>;
  closed: boolean;
};

const plainIp = (a: string) => a.replace(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/, '$1');

/** Write to one side; a short write keeps the tail and pauses the other side. */
function pump(to: Socket<any>, toState: Side, bytes: Uint8Array, from: Socket<any> | undefined, onOverflow: () => void) {
  if (toState.queue.length === 0) {
    const n = to.write(bytes);
    if (n >= bytes.byteLength) return;
    bytes = bytes.subarray(Math.max(n, 0));
  }
  toState.queue.push(bytes.slice());
  toState.queued += bytes.byteLength;
  if (toState.queued > MAX_QUEUED) return onOverflow();
  if (toState.queued > HIGH_WATER) from?.pause();
}

/** The side drained: write what is queued, resume the other side, finish an end. */
function flush(sock: Socket<any>, st: Side, other: Socket<any> | undefined) {
  while (st.queue.length) {
    const head = st.queue[0]!;
    const n = sock.write(head);
    if (n < head.byteLength) { st.queue[0] = head.subarray(Math.max(n, 0)); st.queued -= Math.max(n, 0); return; }
    st.queue.shift(); st.queued -= head.byteLength;
  }
  other?.resume();
  if (st.ending) sock.end();
}

export function createDirectTcp(deps: DirectTcpDeps) {
  const log = deps.log ?? ((l: string) => console.log(l));
  const connect = deps.connect ?? Bun.connect;
  const maxConns = deps.maxConnsPerPort ?? 256;
  const maxPerIp = deps.maxConnsPerIp ?? 64;
  const wakeDialMs = deps.wakeDialMs ?? 15_000;
  const listeners = new Map<number, { listener: TCPSocketListener<ClientState>; binding: DirectBinding }>();
  const conns = new Set<Conn>();
  const opened = new Map<string, number>();
  let stopped = false;

  const connsOn = (publicPort: number, ip?: string) => {
    let n = 0;
    for (const c of conns) if (c.binding.public_port === publicPort && (ip === undefined || c.client.remoteAddress === ip)) n++;
    return n;
  };

  const close = (c: Conn, why: string) => {
    if (c.closed) return;
    c.closed = true; c.client.data.closed = true;
    conns.delete(c);
    unfinished.delete(c.client);
    try { c.guest?.end(); } catch {}
    try { c.client.end(); } catch {}
    if (why !== 'client closed' && why !== 'guest closed') log(`[edge-direct] :${c.binding.public_port} → ${c.binding.sbx_id}:${c.binding.port} closed (${why})`);
  };

  const dialOnce = (c: Conn, ip: string) => new Promise<Socket<Side>>((resolve, reject) => {
    let settled = false;
    connect<Side>({
      hostname: ip, port: c.binding.port,
      data: { queue: [], queued: 0, ending: false },
      socket: {
        open(guest) {
          settled = true;
          if (c.binding.proxy_protocol) {
            guest.write(proxyV1Line(`${plainIp(c.client.remoteAddress)} ${c.client.remotePort}`, `${plainIp(c.client.localAddress)} ${c.client.localPort}`));
          }
          resolve(guest);
        },
        data(guest, bytes) { if (!c.closed) pump(c.client, c.client.data, bytes, guest, () => close(c, 'client not reading')); },
        drain(guest) { flush(guest, guest.data, c.client); },
        close() { if (!c.closed) { if (c.client.data.queue.length) c.client.data.ending = true; else close(c, 'guest closed'); } },
        error(_g, e) { close(c, `guest error: ${e?.message ?? e}`); },
        connectError(_g, e) { if (!settled) { settled = true; reject(e ?? new Error('refused')); } },
      },
    }).catch((e) => { if (!settled) { settled = true; reject(e); } });
  });

  async function connectGuest(c: Conn) {
    let b = c.binding;
    let ip = b.state === 'running' ? b.internal_ip : null;
    let woke = false;
    if (!ip) {
      if (!b.auto_resume || !deps.wake) return close(c, `sandbox ${b.state}`);
      ip = await deps.wake(b).catch(() => null);
      if (c.closed) return;
      if (!ip) return close(c, 'wake failed');
      woke = true;
    }
    // A sandbox this connection just woke may not be listening yet.
    const deadline = Date.now() + (woke ? wakeDialMs : 0);
    for (;;) {
      try {
        const guest = await dialOnce(c, ip);
        if (c.closed) { guest.end(); return; }
        c.guest = guest;
        c.client.resume();
        flush(c.client, c.client.data, guest);
        return;
      } catch (e: any) {
        if (Date.now() >= deadline || c.closed) return close(c, `guest refused ${ip}:${b.port}: ${e?.message ?? e}`);
        await Bun.sleep(500);
      }
    }
  }

  function listen(binding: DirectBinding) {
    const listener = Bun.listen<ClientState>({
      hostname: deps.hostname ?? '0.0.0.0',
      port: binding.public_port,
      socket: {
        open(client) {
          // Read nothing until the guest leg is up: the kernel buffers the first bytes.
          client.pause();
          // A client that vanishes without a FIN (a dropped NAT mapping, a pulled
          // cable, a crashed peer) held its slot of the port's 256 and its IP's 64
          // for good: nothing ever read from or wrote to it again. TCP keepalive
          // probes it after DIRECT_TCP_KEEPALIVE_MS of silence and drops it when 10
          // probes go unanswered. A live but idle peer answers the probes in its
          // kernel, so an idle SSH or database session is never cut.
          try { client.setKeepAlive(true, DIRECT_TCP_KEEPALIVE_MS); } catch {}
          client.data = { queue: [], queued: 0, ending: false, closed: false };
          const live = listeners.get(binding.public_port)?.binding ?? binding;
          if (connsOn(live.public_port) >= maxConns || connsOn(live.public_port, client.remoteAddress) >= maxPerIp) {
            client.data.closed = true; client.end(); return;
          }
          const c: Conn = { binding: live, client, closed: false };
          client.data.conn = c;
          conns.add(c);
          unfinished.set(client, () => { c.closed = client.data.closed = true; c.guest?.terminate(); client.terminate(); });
          opened.set(live.sbx_id, (opened.get(live.sbx_id) ?? 0) + 1);
          void connectGuest(c);
        },
        data(client, bytes) {
          const c = client.data.conn;
          if (!c?.guest || c.closed) return;
          pump(c.guest, c.guest.data, bytes, client, () => close(c, 'guest not reading'));
        },
        drain(client) { const c = client.data.conn; if (c) flush(client, client.data, c.guest); },
        close(client) { const c = client.data.conn; if (c) close(c, 'client closed'); },
        error(client) { const c = client.data.conn; if (c) close(c, 'client error'); },
      },
    });
    listeners.set(binding.public_port, { listener, binding });
    log(`[edge-direct] listening :${binding.public_port} → ${binding.sbx_id}:${binding.port}`);
  }

  const same = (a: DirectBinding, b: DirectBinding) => a.sbx_id === b.sbx_id && a.port === b.port;

  let running: Promise<void> = Promise.resolve();
  const refresh = () => (running = running.then(reconcile, reconcile));

  async function reconcile() {
    if (stopped) return;
    const report: DirectReport = { active: [...new Set([...conns].map((c) => c.binding.sbx_id))], opened: Object.fromEntries(opened) };
    let want: Map<number, DirectBinding>;
    try {
      const list = await deps.fetchBindings(report);
      want = new Map(list.map((b) => [b.public_port, b]));
    } catch (e: any) {
      // Keep serving what we have: a control-plane outage must not drop players.
      log(`[edge-direct] bindings refresh failed, keeping ${listeners.size} listeners: ${e?.message ?? e}`);
      return;
    }
    opened.clear();
    for (const [port, cur] of listeners) {
      const next = want.get(port);
      if (next && same(next, cur.binding)) {
        // Same exposure: take the fresh state/ip (a resume moves the guest ip).
        cur.binding = next;
        for (const c of conns) if (c.binding.public_port === port) c.binding = next;
        continue;
      }
      for (const c of conns) if (c.binding.public_port === port) close(c, 'exposure removed');
      cur.listener.stop(true);
      listeners.delete(port);
      log(`[edge-direct] closed :${port}`);
      if (next) { try { listen(next); } catch (e: any) { log(`[edge-direct] cannot listen :${port} (${e?.message ?? e})`); } }
    }
    for (const [port, b] of want) {
      if (listeners.has(port)) continue;
      try { listen(b); }
      catch (e: any) { log(`[edge-direct] cannot listen :${port} (${e?.message ?? e})`); }
    }
  }

  return {
    refresh,
    stop() { stopped = true; for (const { listener } of listeners.values()) listener.stop(true); listeners.clear(); },
    stats: () => ({ listeners: listeners.size, connections: conns.size }),
  };
}
