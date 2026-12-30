// THE GUEST LEG OF A RAW TCP EXPOSURE. The control plane's TCP ingress
// (apps/api/src/tcpIngress.ts) carries one player's connection to this edge as
// a WebSocket marked `x-pt-tcp: 1`; this module dials the guest port and pipes
// the bytes: binary frames in, socket writes out, and back.
//
// It plugs into the WebSocket proxy as a PreparedWsProxy (wsProxy.ts): the guest
// socket is connected BEFORE the edge answers 101, so a guest that is not
// listening is an ordinary 502 rather than an accepted upgrade that dies.
import { constants } from 'node:os';
import type { Socket } from 'bun';
import { endAfterDelivery, type Ending } from './endSocket';
import type { ClientSocket, PreparedWsProxy } from './wsProxy';
import type { WsBudget } from './wsBudget';

// Client → guest bytes the edge holds while the guest is not reading. The guest
// socket is paused while anything is queued for the client; a WebSocket cannot
// be paused, so past MAX_QUEUED the tunnel ends. An end that loses bytes is an
// error to both sides, never a normal close: that would pass for a complete stream.
const MAX_QUEUED = 16 * 1024 * 1024;

/** After the client leaves, how long the guest gets to read what is still
 *  queued for it here; then its socket is cut and the charge released. What
 *  the kernel has taken is no longer ours: endSocket.ts waits for that.
 *  The same window as guestWebSocket.ts GUEST_WS_CLOSE_LINGER_MS. */
export const TCP_TUNNEL_CLOSE_LINGER_MS = 5_000;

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
//
// This v1 claim is now the COMPAT path: a CP that also sends the single-use
// tunnel claim below (x-pt-tcp-claim) is believed through that one instead.
// Its window was 5 minutes, which is how long a claim read off the plain-HTTP
// CP → edge leg could be replayed to hand a guest that player's address. The
// CP signs it milliseconds before the edge reads it, and CP and host clocks
// agree to within a few ms (chrony/timesyncd, measured on EU/US prod and Dev
// 2026-10-23), so it shares the tunnel claim's 30 s window.
const PROXY_CLAIM_TAG = 'pt-proxy-claim-v1';
export const PROXY_CLAIM_MAX_AGE_MS = 30 * 1000;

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
 *  is null when the edge has no real key (previewToken.ts resolveEdgePreviewSecret).
 *  `claim` is this request's verified tunnel claim: when it holds, its pair is
 *  the answer and the replayable v1 signature is not consulted. */
export async function trustedProxyV1Line(
  headers: Headers, host: string, secret: string | null,
  opts: { nowMs?: number; maxAgeMs?: number; claim?: TcpClaim } = {},
): Promise<string> {
  if (opts.claim?.ok) return proxyV1Line(opts.claim.client, opts.claim.dst);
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

// ── who may open a tunnel at all: the single-use tunnel claim ───────────────
//
// `x-pt-tcp: 1` is a plain header as well. Only the CP's ingress sends it, but
// anyone can: this :80 answers the internet (2026-10-23, a tunnel-shaped
// upgrade from outside got the edge's own `no-such-sandbox` verdict from EU
// prod, US prod and Dev hosts), and an edge that reads Postgres itself — every
// EU prod host, which has no hint secret, and US prod — needs nothing but a
// Host header to route one. Such a tunnel reaches only a tcp exposure, which
// is public anyway, but it skips all the CP does per connection: the per-port
// and per-address connection caps and the request meter. And everything the
// CP sends on that leg is plain HTTP (unless flags.edge_tls takes it to the
// edge's pinned TLS port, cpTls.ts), so a v1 claim read off it could be
// replayed for 5 minutes.
//
// So the CP signs each tunnel it opens, once:
//
//   x-pt-tcp-claim: <iat ms>.<nonce>.<base64url HMAC-SHA256>
//
// over the Host (one sandbox port), the player's and the public address
// (x-pt-client / x-pt-dst, the PROXY line's source), the issue time and a
// random nonce. The edge takes it within TCP_CLAIM_MAX_AGE_MS either side of
// its own clock and ONCE: the nonce is remembered until the claim expires, so
// a captured claim opens nothing, and a restarted edge forgets at most 30 s of
// them. Same key as v1, EDGE_HMAC_SECRET (EU prod has no hint secret), under
// its own domain tag, so neither claim can stand in for the other or for a
// preview token.
//
// The edge REFUSES a tunnel without one only under EDGE_TCP_REQUIRE_CLAIM=1
// (server.ts): an edge rolled before its CP must not refuse every tunnel.
// Until then it logs the verdict per tunnel, which is how to tell it is safe to
// turn on (OPS.md, host edge).
const TCP_CLAIM_TAG = 'pt-tcp-tunnel-v2';
export const TCP_CLAIM_MAX_AGE_MS = 30 * 1000;
const TCP_CLAIM_REMEMBERED_MAX = 100_000;

export type TcpClaim =
  | { ok: true; client: string; dst: string }
  | { ok: false; reason: 'missing' | 'malformed' | 'no-key' | 'stale' | 'bad-sig' | 'replayed' };

const tcpClaimBytes = (host: string, client: string, dst: string, iatMs: number, nonce: string) =>
  new TextEncoder().encode(`${TCP_CLAIM_TAG}\n${host.trim().toLowerCase()}\n${client}\n${dst}\n${iatMs}\n${nonce}`);

/** The CP side (apps/api/src/tcpIngress.ts): the `x-pt-tcp-claim` value for
 *  one tunnel to `host` carrying the `x-pt-client`/`x-pt-dst` pair. */
export async function signTcpClaim(
  secret: string, host: string, client: string, dst: string,
  nowMs = Date.now(), nonce = toB64u(crypto.getRandomValues(new Uint8Array(16))),
): Promise<string> {
  const iat = Math.floor(nowMs);
  const sig = new Uint8Array(await crypto.subtle.sign('HMAC', await hmacKey(secret, 'sign'), tcpClaimBytes(host, client, dst, iat, nonce)));
  return `${iat}.${nonce}.${toB64u(sig)}`;
}

/** The edge side: one verifier per process, holding the nonces it has
 *  accepted. `secret` is null when the edge has no real key. */
export function makeTcpClaimVerifier(secret: string | null, opts: { maxAgeMs?: number; maxRemembered?: number } = {}) {
  const maxAgeMs = opts.maxAgeMs ?? TCP_CLAIM_MAX_AGE_MS;
  const cap = opts.maxRemembered ?? TCP_CLAIM_REMEMBERED_MAX;
  const key = secret ? hmacKey(secret, 'verify') : null;
  // nonce → when it may be forgotten (its claim is stale by then). Insertion
  // order is near enough issue order to prune from the front.
  const seen = new Map<string, number>();
  const verify = async (headers: Headers, host: string, nowMs = Date.now()): Promise<TcpClaim> => {
    const raw = headers.get('x-pt-tcp-claim');
    if (raw === null) return { ok: false, reason: 'missing' };
    const client = headers.get('x-pt-client'), dst = headers.get('x-pt-dst');
    const m = raw.trim().match(/^(\d{1,16})\.([A-Za-z0-9_-]{16,64})\.([A-Za-z0-9_-]{16,128})$/);
    if (!m || client === null || dst === null) return { ok: false, reason: 'malformed' };
    if (!key) return { ok: false, reason: 'no-key' };
    const iat = Number(m[1]), nonce = m[2]!;
    // Both ways: a claim from the future is as unusable as a stale one.
    if (Math.abs(nowMs - iat) > maxAgeMs) return { ok: false, reason: 'stale' };
    let ok = false;
    try { ok = await crypto.subtle.verify('HMAC', await key, fromB64u(m[3]!), tcpClaimBytes(host, client, dst, iat, nonce)); } catch {}
    if (!ok) return { ok: false, reason: 'bad-sig' };
    // From here to set() there is no await, so two copies of one claim racing
    // in cannot both pass.
    for (const [n, until] of seen) { if (until >= nowMs) break; seen.delete(n); }
    if (seen.has(nonce)) return { ok: false, reason: 'replayed' };
    // Full of live claims (100k tunnels in 30 s): drop the oldest, not the CP's next tunnel.
    if (seen.size >= cap) seen.delete(seen.keys().next().value!);
    seen.set(nonce, iat + maxAgeMs);
    return { ok: true, client, dst };
  };
  return Object.assign(verify, { remembered: () => seen.size });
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

/** `reset`: see `write`. */
type GuestState = { queue: Uint8Array[]; queued: number; ending?: boolean; reset?: boolean };

/** Writes what the guest takes, and returns how much that is. A guest that was reset has not said all it had to say. The kernel
 *  tells that once, to whoever comes first: to close(), or to a write, and only a negative number says it then (Bun 1.4.2; -1 is
 *  a socket that is closed). `EPIPE`: the guest had ended normally before, so all it said is here. */
function write(guest: Socket<GuestState>, bytes: Uint8Array | string): number {
  const n = guest.write(bytes);
  if (n < -1 && n !== -constants.errno.EPIPE) guest.data.reset = true;
  return Math.max(n, 0);
}

export function prepareTcpTunnel(
  target: TcpTunnelTarget,
  opts: {
    log?: (line: string) => void; connect?: typeof Bun.connect; proxyLine?: string;
    /** Bytes queued for a guest that is not reading are charged here (wsBudget.ts), like a WebSocket's. */
    budget?: WsBudget; sandboxKey?: string;
    /** TCP_TUNNEL_CLOSE_LINGER_MS (tests shorten it). */
    closeLingerMs?: number;
  } = {},
): Promise<PreparedWsProxy & { drain(): void }> {
  const log = opts.log ?? ((l: string) => console.log(l));
  const connect = opts.connect ?? Bun.connect;
  const sandboxKey = opts.sandboxKey ?? '';
  // What this tunnel has charged to the budget; released as the guest reads it,
  // and whatever is left when the tunnel ends.
  let charged = 0;
  const charge = (n: number) => { if (opts.budget && !opts.budget.take(sandboxKey, n)) return false; charged += n; return true; };
  const uncharge = (n: number) => { const m = Math.min(n, charged); if (m > 0) { opts.budget?.give(sandboxKey, m); charged -= m; } };
  let client: ClientSocket & { send(d: Uint8Array): number } | undefined;
  let ended: { code: number; reason: string } | undefined;
  let guestPaused = false;
  // Set once the client has left, `guestEnd` once the guest was given everything as well.
  let linger: ReturnType<typeof setTimeout> | undefined;
  let guestEnd: Ending | undefined;
  const finish = (guest: Socket<GuestState>) => { clearTimeout(linger); guestEnd ??= endAfterDelivery(guest, sandboxKey, `guest ${target.hostname}:${target.port}`, { stallMs: opts.closeLingerMs }); };

  const endClient = (code: number, reason: string) => {
    if (client) { try { client.close(code, reason); } catch {} }
    else ended ??= { code, reason };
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
          // Read nothing until the client is attached: the kernel keeps the guest's first bytes.
          guest.pause();
          if (opts.proxyLine) write(guest, opts.proxyLine);
          // The client finished: hand the guest what is still queued, then end.
          // Only `drain` ends a guest with bytes queued, and the client's
          // admission slot is already released (wsProxy close), so a guest that
          // never reads would keep its socket and the charged bytes for good:
          // past the linger it is cut, as guestWebSocket.ts cuts a guest that
          // never answers the edge's close frame.
          const endGuest = () => {
            if (!linger) {
              linger = setTimeout(() => {
                guest.data.queue = []; guest.data.queued = 0; uncharge(charged);
                try { guest.terminate(); } catch {}
              }, opts.closeLingerMs ?? TCP_TUNNEL_CLOSE_LINGER_MS);
            }
            if (guest.data.queue.length === 0) finish(guest); else guest.data.ending = true;
          };
          const writeToGuest = (bytes: Uint8Array) => {
            const st = guest.data;
            if (st.queue.length === 0) {
              const n = write(guest, bytes);
              if (n >= bytes.byteLength) return;
              bytes = bytes.subarray(n);
            }
            if (!charge(bytes.byteLength)) {
              log(`[edge-tcp] sandbox ${sandboxKey || '?'} is over its memory budget — closing`);
              // The client first: ending the guest can report its close at once.
              endClient(1013, 'edge memory budget'); guest.terminate();
              return;
            }
            st.queue.push(bytes.slice());
            st.queued += bytes.byteLength;
            if (st.queued > MAX_QUEUED) { log('[edge-tcp] guest not reading — closing'); endClient(1011, 'guest not reading'); guest.terminate(); }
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
              if (ended) endClient(ended.code, ended.reason); else guest.resume();
            },
            // Only 1000 says that the client finished. Any other code, or none: its leg broke or never opened.
            close(code) { try { if (code === 1000) endGuest(); else guest.terminate(); } catch {} },
            // Bun calls this on every flush, however small, and one read brings up to 512 KiB.
            // So read the guest again only once nothing is queued for the client: the buffer
            // otherwise grows to the limit (PREVIEW_WS_BACKPRESSURE_BYTES) at which send() drops.
            drain() { if (guestPaused && !client?.getBufferedAmount?.()) { guestPaused = false; guest.resume(); } },
          });
        },
        data(guest, bytes) {
          if (linger) { guestEnd?.drop(bytes); return; }
          // Bun reads a socket that was reset to its end, also while it is paused: nobody is there to take these.
          if (!client) { endClient(1011, 'guest reset'); return; }
          const sent = client.send(bytes);
          // -1: queued under backpressure. Stop reading until the client drains.
          if (sent === -1 && !guestPaused) { guestPaused = true; guest.pause(); }
          // 0: dropped, and the stream has a hole.
          if (sent === 0) { log('[edge-tcp] client not reading — closing'); endClient(1011, 'client not reading'); guest.terminate(); }
        },
        drain(guest) {
          const st = guest.data;
          while (st.queue.length) {
            const head = st.queue[0]!;
            const n = write(guest, head);
            if (n < head.byteLength) { st.queue[0] = head.subarray(n); st.queued -= n; uncharge(n); return; }
            st.queue.shift(); st.queued -= head.byteLength; uncharge(head.byteLength);
          }
          if (st.ending) finish(guest);
        },
        close(guest, e?: Error & { code?: string }) {
          guestEnd?.closed();
          if (linger) clearTimeout(linger);
          guest.data.queue = []; guest.data.queued = 0; uncharge(charged);   // for good: Bun brings no message of a client that was closed
          if (guest.data.reset || e && e.code !== 'EPIPE') endClient(1011, 'guest reset'); else endClient(1000, 'guest closed');
        },
        error(_guest, e) { endClient(1011, `guest error: ${e?.message ?? e}`); },
        connectError(_guest, e) {
          if (!settled) { settled = true; reject(new Error(`guest refused ${target.hostname}:${target.port}: ${e?.message ?? e}`)); }
        },
      },
    }).catch((e) => { if (!settled) { settled = true; reject(e); } });
  });
}
