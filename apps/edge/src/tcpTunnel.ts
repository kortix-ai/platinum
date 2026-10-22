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

const PROXY_UNKNOWN = 'PROXY UNKNOWN\r\n';

/** The HAProxy PROXY v1 line for one connection from two `<ip> <port>`
 *  values. Anything malformed is UNKNOWN, which a PROXY-aware server accepts
 *  and treats as a local connection. It checks SHAPE only: for request headers
 *  go through trustedProxyV1Line, which first checks the CP signed them. */
export function proxyV1Line(client: string | null, dst: string | null): string {
  const parse = (v: string | null) => {
    const m = (v ?? '').trim().match(/^(\S+) (\d{1,5})$/);
    if (!m || Number(m[2]) > 65535) return null;
    const v4 = /^\d{1,3}(\.\d{1,3}){3}$/.test(m[1]!);
    const v6 = !v4 && /^[0-9a-f:]+$/i.test(m[1]!) && m[1]!.includes(':');
    return v4 || v6 ? { ip: m[1]!, port: m[2]!, fam: v4 ? 'TCP4' : 'TCP6' } : null;
  };
  const src = parse(client), dstA = parse(dst);
  if (!src || !dstA || src.fam !== dstA.fam) return PROXY_UNKNOWN;
  return `PROXY ${src.fam} ${src.ip} ${dstA.ip} ${src.port} ${dstA.port}\r\n`;
}

// ── who may name the client: the signed claim ────────────────────────────────
//
// `x-pt-client` / `x-pt-dst` are plain request headers, and this edge's :80 is
// reachable from the internet, not only from the CP. Copied into the PROXY line
// unchecked, anyone could open a tunnel straight to the edge and hand the guest
// any source address they liked — past an IP allowlist or ban in the guest's
// server, into its logs. (Direct TCP, directTcp.ts, never had this: it reads
// the real socket.) So the edge believes the pair only when the CP signed it.
//
// The key is EDGE_HMAC_SECRET, not EDGE_HINT_SECRET: every edge holds the
// former (private previews do not work without it), while the hint secret is
// absent from the whole EU prod fleet (audit 2026-10-22), whose tunnels would
// otherwise all lose the client address. The MAC input starts with a domain
// tag and is not JSON, so it can never be confused with a preview token (an
// HMAC over a JSON payload under the same key), nor a token with it. It binds
// the Host (one sandbox port), both addresses and an issue time.
//
//   x-pt-proxy-sig: <iat seconds>.<base64url HMAC-SHA256>
//
// Unsigned, mis-signed, stale, or no key: `PROXY UNKNOWN`, which a PROXY-aware
// server accepts as a local connection — the guest sees the edge, as it did
// before proxy_protocol existed. A CP older than this change sends no
// signature, so roll the CP before the hosts (0 proxy_protocol exposures on
// EU/US prod or Dev on 2026-10-22, so the window costs nothing today).
const PROXY_CLAIM_TAG = 'pt-proxy-claim-v1';
export const PROXY_CLAIM_MAX_AGE_MS = 5 * 60 * 1000;

const claimBytes = (host: string, client: string, dst: string, iat: number) =>
  new TextEncoder().encode(`${PROXY_CLAIM_TAG}\n${host.trim().toLowerCase()}\n${client}\n${dst}\n${iat}`);
const hmacKey = (secret: string, use: 'sign' | 'verify') =>
  crypto.subtle.importKey('raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, [use]);
const toB64u = (u: Uint8Array) => {
  let s = ''; for (const b of u) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
};
const fromB64u = (s: string): Uint8Array<ArrayBuffer> => {
  s = s.replace(/-/g, '+').replace(/_/g, '/'); while (s.length % 4) s += '=';
  const raw = atob(s); const u = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) u[i] = raw.charCodeAt(i); return u;
};

/** The CP side (apps/api/src/tcpIngress.ts): the `x-pt-proxy-sig` value for
 *  the `x-pt-client`/`x-pt-dst` pair it sends to the edge serving `host`. */
export async function signProxyClaim(secret: string, host: string, client: string, dst: string, nowMs = Date.now()): Promise<string> {
  const iat = Math.floor(nowMs / 1000);
  const sig = new Uint8Array(await crypto.subtle.sign('HMAC', await hmacKey(secret, 'sign'), claimBytes(host, client, dst, iat)));
  return `${iat}.${toB64u(sig)}`;
}

/** The edge side: the PROXY v1 line for a tunnel request — the CP's client
 *  address when the CP signed it for this Host, otherwise UNKNOWN. `secret`
 *  is null when the edge has no real key (previewToken.ts resolveEdgePreviewSecret). */
export async function trustedProxyV1Line(
  headers: Headers, host: string, secret: string | null,
  opts: { nowMs?: number; maxAgeMs?: number } = {},
): Promise<string> {
  const client = headers.get('x-pt-client'), dst = headers.get('x-pt-dst');
  const m = (headers.get('x-pt-proxy-sig') ?? '').trim().match(/^(\d{1,12})\.([A-Za-z0-9_-]{16,128})$/);
  if (!secret || client === null || dst === null || !m) return PROXY_UNKNOWN;
  const iat = Number(m[1]);
  const ageMs = (opts.nowMs ?? Date.now()) - iat * 1000;
  // Both ways: a claim from the future is as unusable as a stale one.
  if (Math.abs(ageMs) > (opts.maxAgeMs ?? PROXY_CLAIM_MAX_AGE_MS)) return PROXY_UNKNOWN;
  try {
    const ok = await crypto.subtle.verify('HMAC', await hmacKey(secret, 'verify'), fromB64u(m[2]!), claimBytes(host, client, dst, iat));
    return ok ? proxyV1Line(client, dst) : PROXY_UNKNOWN;
  } catch { return PROXY_UNKNOWN; }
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
