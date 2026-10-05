// THE GUEST LEG OF A RAW TCP EXPOSURE. The control plane's TCP ingress
// (apps/api/src/tcpIngress.ts) carries one player's connection to this edge as
// a WebSocket marked `x-pt-tcp: 1`; this module dials the guest port and pipes
// the bytes: binary frames in, socket writes out, and back.
//
// It plugs into the WebSocket proxy as a PreparedWsProxy (wsProxy.ts): the guest
// socket is connected BEFORE the edge answers 101, so a guest that is not
// listening is an ordinary 502 rather than an accepted upgrade that dies.
import type { Socket } from 'bun';
import type { ClientSocket, PreparedWsProxy } from './wsProxy';

// Guest → client bytes the edge holds while the client leg is backed up, and
// client → guest bytes it holds while the guest is not reading. The guest
// socket is paused past HIGH_WATER; a WebSocket cannot be paused, so its
// direction is dropped past MAX_QUEUED instead.
const MAX_QUEUED = 16 * 1024 * 1024;

export type TcpTunnelTarget = { hostname: string; port: number };

/** The HAProxy PROXY v1 line for one connection, from the CP's `x-pt-client`
 *  and `x-pt-dst` headers (`<ip> <port>`). Anything malformed is UNKNOWN,
 *  which a PROXY-aware server accepts and treats as a local connection. */
export function proxyV1Line(client: string | null, dst: string | null): string {
  const parse = (v: string | null) => {
    const m = (v ?? '').trim().match(/^(\S+) (\d{1,5})$/);
    if (!m || Number(m[2]) > 65535) return null;
    const v4 = /^\d{1,3}(\.\d{1,3}){3}$/.test(m[1]!);
    const v6 = !v4 && /^[0-9a-f:]+$/i.test(m[1]!) && m[1]!.includes(':');
    return v4 || v6 ? { ip: m[1]!, port: m[2]!, fam: v4 ? 'TCP4' : 'TCP6' } : null;
  };
  const src = parse(client), dstA = parse(dst);
  if (!src || !dstA || src.fam !== dstA.fam) return 'PROXY UNKNOWN\r\n';
  return `PROXY ${src.fam} ${src.ip} ${dstA.ip} ${src.port} ${dstA.port}\r\n`;
}

/** Is this upgrade a raw TCP tunnel? Only the CP's ingress sends the header. */
export function isTcpTunnelRequest(headers: Headers): boolean {
  return headers.get('x-pt-tcp') === '1' && headers.get('upgrade')?.toLowerCase() === 'websocket';
}

/** A tcp exposure is the only kind a tunnel may reach: an http port stays
 *  behind its preview token even when someone sends the header. */
export function isTcpExposure(exposures: Record<string, unknown>, port: number): boolean {
  return (exposures[String(port)] as { protocol?: string } | undefined)?.protocol === 'tcp';
}

type GuestState = { queue: Uint8Array[]; queued: number; ending?: boolean };

export function prepareTcpTunnel(
  target: TcpTunnelTarget,
  opts: { log?: (line: string) => void; connect?: typeof Bun.connect; proxyLine?: string } = {},
): Promise<PreparedWsProxy & { drain(): void }> {
  const log = opts.log ?? ((l: string) => console.log(l));
  const connect = opts.connect ?? Bun.connect;
  let client: ClientSocket & { send(d: Uint8Array): number } | undefined;
  let ended: { code: number; reason: string } | undefined;
  const early: Uint8Array[] = [];
  let earlyBytes = 0;
  let guestPaused = false;

  const endClient = (code: number, reason: string) => {
    if (client) { try { client.close(code, reason); } catch {} }
    else ended = { code, reason };
  };

  return new Promise((resolve, reject) => {
    let settled = false;
    connect<GuestState>({
      hostname: target.hostname,
      port: target.port,
      data: { queue: [], queued: 0 },
      socket: {
        open(guest) {
          settled = true;
          if (opts.proxyLine) guest.write(opts.proxyLine);
          // The client finished: hand the guest what is still queued, then end.
          const endGuest = () => { if (guest.data.queue.length === 0) guest.end(); else guest.data.ending = true; };
          const writeToGuest = (bytes: Uint8Array) => {
            const st = guest.data;
            if (st.queue.length === 0) {
              const n = guest.write(bytes);
              if (n >= bytes.byteLength) return;
              bytes = bytes.subarray(Math.max(n, 0));
            }
            st.queue.push(bytes.slice());
            st.queued += bytes.byteLength;
            if (st.queued > MAX_QUEUED) { log('[edge-tcp] guest not reading — closing'); guest.end(); endClient(1011, 'guest not reading'); }
          };
          resolve({
            attach(ws) {
              client = ws as typeof client;
              // wsProxy's message handler writes to `data.upstream`; give it the guest.
              ws.data.upstream = {
                readyState: WebSocket.OPEN,
                send: (m: string | Uint8Array | ArrayBuffer) => writeToGuest(typeof m === 'string' ? new TextEncoder().encode(m) : new Uint8Array(m as ArrayBuffer)),
                close: endGuest,
              } as unknown as WebSocket;
              for (const b of early) client!.send(b);
              early.length = 0; earlyBytes = 0;
              if (ended) endClient(ended.code, ended.reason);
            },
            close() { try { endGuest(); } catch {} },
            // The client leg drained: resume reading the guest.
            drain() { if (guestPaused) { guestPaused = false; guest.resume(); } },
          });
        },
        data(guest, bytes) {
          if (!client) {
            if (earlyBytes + bytes.byteLength > MAX_QUEUED) { guest.end(); return; }
            early.push(bytes.slice()); earlyBytes += bytes.byteLength;
            return;
          }
          // -1: queued under backpressure. Stop reading until the client drains.
          if (client.send(bytes) === -1 && !guestPaused) { guestPaused = true; guest.pause(); }
        },
        drain(guest) {
          const st = guest.data;
          while (st.queue.length) {
            const head = st.queue[0]!;
            const n = guest.write(head);
            if (n < head.byteLength) { st.queue[0] = head.subarray(Math.max(n, 0)); st.queued -= Math.max(n, 0); return; }
            st.queue.shift(); st.queued -= head.byteLength;
          }
          if (st.ending) guest.end();
        },
        close() { endClient(1000, 'guest closed'); },
        error(_guest, e) { endClient(1011, `guest error: ${e?.message ?? e}`); },
        connectError(_guest, e) {
          if (!settled) { settled = true; reject(new Error(`guest refused ${target.hostname}:${target.port}: ${e?.message ?? e}`)); }
        },
      },
    }).catch((e) => { if (!settled) { settled = true; reject(e); } });
  });
}
