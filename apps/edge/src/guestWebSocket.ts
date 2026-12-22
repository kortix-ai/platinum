// THE GUEST LEG OF A PREVIEW WEBSOCKET, on a raw socket.
//
// Until 2026-11-17 the edge dialled the guest with Bun's WebSocket client. That
// client cannot be told how much it may hold, and the guest is the tenant's own
// code, so (measured on Bun 1.4.2, the host pin):
//
//   - It offers permessage-deflate, and inflates whatever the guest sends:
//     122,593 bytes on the wire became one 120 MiB message (262 MB RSS).
//   - It assembles a message up to ~128 MiB before the edge sees any of it, so
//     the edge's 16 MiB cap (WS_GUEST_MAX_MESSAGE_BYTES) fired only after the
//     whole message was in memory.
//   - A message whose last fragment never comes is held for as long as the
//     socket lives: 16 sockets each fed 100 MiB of unfinished fragments took
//     the edge to 2,028 MiB, and nothing bounded the number of sockets. The
//     edge has no MemoryMax and the same OOM score as the VMs beside it.
//   - It cannot be paused, so a client that reads slower than the guest writes
//     filled Bun.serve's 16 MiB send buffer, after which send() silently
//     dropped every further message (492 of 512 in the measurement).
//
// This leg speaks RFC 6455 itself over Bun.connect:
//
//   - It offers no extensions, and fails a guest that answers with one, so
//     every byte the edge holds is a byte the guest actually sent.
//   - The message cap is checked against each frame's header, before its
//     payload is read: an oversized message costs nothing.
//   - What it holds (a message being assembled, client bytes the guest has not
//     read, a message waiting in the client's send buffer) is charged to a
//     per-sandbox and a per-process budget (wsBudget.ts). Past either, the
//     socket that tried to grow is closed with 1013; the others are untouched.
//   - The guest socket is paused while the client leg is backed up and resumed
//     when it drains (as tcpTunnel.ts does), so nothing is dropped and a slow
//     client slows the guest down instead of growing the edge.
//
// It plugs into wsProxy.ts as a PreparedWsProxy: the handshake completes before
// the edge answers its own client 101, so a guest that refuses is a 502.
import type { Socket } from 'bun';
import { createHash, randomBytes } from 'node:crypto';
import type { ClientSocket, PreparedWsProxy } from './wsProxy';
import type { WsBudget } from './wsBudget';

export const WS_ACCEPT_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
/** The guest's 101 response head, at most. Bun's client allowed about this much. */
export const GUEST_WS_MAX_HANDSHAKE_BYTES = 64 * 1024;
/** After the edge sends its close frame, how long the guest gets to close the TCP connection. */
export const GUEST_WS_CLOSE_LINGER_MS = 5_000;

/**
 * The largest single message a preview WebSocket carries, per direction. The
 * two differ on purpose.
 *
 * Guest → client, 128 MiB: the raw legs' frame readers (edge and control
 * plane). A browser's CDP socket sends single messages past 16 MiB (a
 * full-page screenshot of a long page, Page.printToPDF, a DOM dump), and
 * everything these legs hold is charged to the WebSocket budgets (wsBudget.ts)
 * before the payload is read. Not more: each hop holds the message two to four
 * times over while it is copied on, and the control plane's per-sandbox budget
 * is 256 MiB, so a larger one would be refused by the budget with 1013. Over
 * the cap the client is closed 1009.
 *
 * Client → guest, 8 MiB: Bun.serve's maxPayloadLength on the edge and the
 * control plane. Bun assembles a client message before any of our code runs,
 * so it is never charged to a budget, a public port's client needs no token,
 * and a message whose last bytes never come is held for as long as the socket
 * lives. What that can cost is bounded by socket counts instead: per address
 * and per sandbox on the control plane (proxyAdmission.ts,
 * PROXY_WS_CLIENT_HELD_BUDGET_BYTES), per sandbox on an edge
 * (transportAdmission.ts, EDGE_UPGRADE_CLIENT_HELD_BUDGET_BYTES), each cap ×
 * this ≤ its budget. At Bun's default 16 MiB, with 1024 sockets a sandbox and
 * no per-address cap, ~450 half-sent messages from one address filled the
 * control plane's 7G. 8 MiB still carries PTXP's largest message (a 4 MiB file
 * chunk as base64 JSON, ~5.6 MB; ptxp-link protocol.rs CHUNK). Over it Bun
 * drops the connection (the client sees 1006).
 */
export const PREVIEW_WS_GUEST_TO_CLIENT_MAX_BYTES = 128 * 1024 * 1024;
export const PREVIEW_WS_CLIENT_TO_GUEST_MAX_BYTES = 8 * 1024 * 1024;

/**
 * Bun.serve's backpressureLimit for preview sockets (its default, made
 * explicit because the relay depends on it). Measured on Bun 1.4.2: send()
 * queues a message of any size while the client's send buffer is below this,
 * drops it (returns 0) at or above it, and `drain` fires on every flush, not
 * only once the buffer is below it. So one large message puts the buffer far
 * above the limit and the next send() at the first drain was dropped; the relay
 * resumes only below it.
 */
export const PREVIEW_WS_BACKPRESSURE_BYTES = 16 * 1024 * 1024;

/** The Bun.serve `websocket` limits of every server a preview socket is upgraded on (edge, control plane). */
export const PREVIEW_WS_SERVE_LIMITS = {
  maxPayloadLength: PREVIEW_WS_CLIENT_TO_GUEST_MAX_BYTES,
  backpressureLimit: PREVIEW_WS_BACKPRESSURE_BYTES,
} as const;

export type GuestWsTarget = {
  hostname: string;
  port: number;
  /** Path and query, starting with `/`. */
  pathAndQs: string;
  /** Headers for the guest (forwardHeaders.ts buildForwardHeadersWs). Hop-by-hop and handshake headers are replaced. */
  headers: Record<string, string>;
  /** The Host header; `<hostname>:<port>` when absent. The control plane's leg to an edge names the sandbox here. */
  host?: string;
  /**
   * TLS to a peer whose certificate is pinned (the control plane's leg to a host edge, cpTls.ts):
   * `ca` is the only trust anchor and `serverName` the name it must carry. Nothing is written
   * before the handshake verified both; a peer that fails either is never sent a byte.
   */
  tls?: EdgeLegTls;
};

/** A pinned TLS peer: its certificate as the only trust anchor, and the name it must carry. */
export type EdgeLegTls = { ca: string; serverName: string };

/** Bun.connect's TLS options for a pinned peer: verification on, whatever the default. */
export const pinnedTlsOptions = (t: EdgeLegTls) => ({ ca: t.ca, serverName: t.serverName, rejectUnauthorized: true });

/** A TLS handshake whose peer certificate did not verify: never retried in clear. */
export class EdgeTlsUnverified extends Error {
  constructor(readonly code: string) { super(`edge TLS handshake not verified: ${code}`); }
}

/**
 * Is this handshake failure about the peer's certificate (X.509 or name), rather than the
 * connection (a reset, a close mid-handshake, a timeout)? Only the first is reported as
 * "unverified": an edge restarting during a roll must not read as an impostor.
 */
export function isCertificateFailure(code: string): boolean {
  return /^(DEPTH_ZERO_SELF_SIGNED_CERT|SELF_SIGNED_CERT_IN_CHAIN|UNABLE_TO_|CERT_|ERR_TLS_CERT_ALTNAME_INVALID|HOSTNAME_MISMATCH|INVALID_CA|INVALID_PURPOSE|PATH_LENGTH_EXCEEDED|ERR_SSL_|X509_)/.test(code);
}

/** A TLS handshake to a pinned peer that has not completed this long after the TCP connect fails the leg. */
export const EDGE_TLS_HANDSHAKE_TIMEOUT_MS = 15_000;

/** Why a handshake failed, as an Error: EdgeTlsUnverified for a certificate, else a plain connection error. */
export function handshakeFailure(err: unknown): Error {
  const code = String((err as any)?.code ?? (err as any)?.message ?? 'unverified');
  return isCertificateFailure(code) ? new EdgeTlsUnverified(code) : new Error(`edge TLS handshake failed: ${code}`);
}

export type GuestWsLimits = {
  /** The largest guest→client message relayed (PREVIEW_WS_GUEST_TO_CLIENT_MAX_BYTES). */
  maxMessageBytes: number;
  /** Guest bytes held between acceptance and the client attaching. */
  pendingBufferBytes: number;
};

export type GuestWsOptions = {
  log?: (line: string) => void;
  /** What the client is told when the guest closed with `code` (wsProxy.ts relayedClose). */
  relayClose?: (code: number, reason: string) => { code: number; reason: string };
  connect?: typeof Bun.connect;
  budget?: WsBudget;
  sandboxKey?: string;
};

export type PreparedGuestWebSocket = PreparedWsProxy & {
  drain(): void;
  /** The subprotocol the guest selected, or null when it selected none. */
  protocol: string | null;
};

const enc = new TextEncoder();
const utf8 = new TextDecoder('utf-8', { fatal: true });

// Hop-by-hop and handshake headers: this leg writes its own.
const OWN_HEADERS = new Set([
  'host', 'connection', 'upgrade', 'sec-websocket-key', 'sec-websocket-version', 'sec-websocket-extensions',
  'sec-websocket-accept', 'content-length', 'transfer-encoding', 'keep-alive', 'te', 'trailer', 'proxy-connection',
]);
const TOKEN = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;
// A field value may not carry CR, LF or NUL (RFC 9110 §5.5): one would end the header line.
const BAD_VALUE = /[\r\n\0]/;

export function acceptFor(key: string): string {
  return createHash('sha1').update(key + WS_ACCEPT_GUID).digest('base64');
}

/** The handshake request, exactly as written to the guest. Exported for tests. */
export function handshakeRequest(target: GuestWsTarget, key: string): string {
  const path = target.pathAndQs.startsWith('/') && !BAD_VALUE.test(target.pathAndQs) && !/\s/.test(target.pathAndQs)
    ? target.pathAndQs : '/';
  const lines = [
    `GET ${path} HTTP/1.1`,
    `Host: ${target.host && !BAD_VALUE.test(target.host) && !/\s/.test(target.host) ? target.host
      : `${target.hostname.includes(':') ? `[${target.hostname}]` : target.hostname}:${target.port}`}`,
    'Connection: Upgrade',
    'Upgrade: websocket',
    'Sec-WebSocket-Version: 13',
    `Sec-WebSocket-Key: ${key}`,
  ];
  for (const [name, value] of Object.entries(target.headers)) {
    if (!TOKEN.test(name) || OWN_HEADERS.has(name.toLowerCase()) || typeof value !== 'string' || BAD_VALUE.test(value)) continue;
    lines.push(`${name}: ${value}`);
  }
  return lines.join('\r\n') + '\r\n\r\n';
}

type Head = { status: number; headers: Map<string, string> };

/** Parse a response head (without the blank line). Null when it is not HTTP/1.x. */
export function parseResponseHead(text: string): Head | null {
  const lines = text.split('\r\n');
  const m = /^HTTP\/1\.[01] (\d{3})(?: .*)?$/.exec(lines[0] ?? '');
  if (!m) return null;
  const headers = new Map<string, string>();
  for (const line of lines.slice(1)) {
    const i = line.indexOf(':');
    if (i <= 0) return null;
    const name = line.slice(0, i).trim().toLowerCase();
    const value = line.slice(i + 1).trim();
    headers.set(name, headers.has(name) ? `${headers.get(name)}, ${value}` : value);
  }
  return { status: Number(m[1]), headers };
}

/** Why a 101 is not an acceptable handshake for `key`, or null when it is. */
export function handshakeProblem(head: Head, key: string, offered: string[]): string | null {
  if (head.status !== 101) return `guest answered ${head.status}, not 101`;
  if ((head.headers.get('upgrade') ?? '').toLowerCase() !== 'websocket') return 'guest 101 without Upgrade: websocket';
  if (!(head.headers.get('connection') ?? '').toLowerCase().split(/\s*,\s*/).includes('upgrade')) return 'guest 101 without Connection: upgrade';
  if (head.headers.get('sec-websocket-accept') !== acceptFor(key)) return 'guest 101 with a wrong Sec-WebSocket-Accept';
  // None were offered (RFC 6455 §4.1: the client fails the connection).
  if (head.headers.has('sec-websocket-extensions')) return 'guest 101 selected an extension the edge did not offer';
  const proto = head.headers.get('sec-websocket-protocol');
  if (proto !== undefined && !offered.includes(proto)) return `guest 101 selected subprotocol ${JSON.stringify(proto)}, which the client did not offer`;
  return null;
}

// Mask keys come from a pool refilled 4 KiB at a time: one crypto call per
// 1024 frames, not per frame (a keystroke is a frame).
let maskPool = new Uint8Array(0);
let maskAt = 0;
function nextMask(): Uint8Array {
  if (maskAt + 4 > maskPool.byteLength) { maskPool = randomBytes(4096); maskAt = 0; }
  const m = maskPool.subarray(maskAt, maskAt + 4);
  maskAt += 4;
  return m;
}
const LITTLE_ENDIAN = new Uint8Array(new Uint32Array([1]).buffer)[0] === 1;

/** One client→server frame: FIN set, masked (RFC 6455 §5.3). */
export function encodeClientFrame(opcode: number, payload: Uint8Array, mask: Uint8Array = nextMask()): Uint8Array {
  const n = payload.byteLength;
  const ext = n < 126 ? 0 : n < 65536 ? 2 : 8;
  const head = 2 + ext + 4;
  // Pad in front so the payload starts 4-byte aligned and is masked a word at a time.
  const pad = (4 - (head % 4)) % 4;
  const buf = new Uint8Array(pad + head + n);
  const out = buf.subarray(pad);
  out[0] = 0x80 | opcode;
  if (ext === 0) out[1] = 0x80 | n;
  else if (ext === 2) { out[1] = 0x80 | 126; out[2] = n >>> 8; out[3] = n & 0xff; }
  else { out[1] = 0x80 | 127; new DataView(buf.buffer, pad + 2, 8).setBigUint64(0, BigInt(n)); }
  const m0 = mask[0]!, m1 = mask[1]!, m2 = mask[2]!, m3 = mask[3]!;
  out[2 + ext] = m0; out[3 + ext] = m1; out[4 + ext] = m2; out[5 + ext] = m3;
  const body = pad + head;
  buf.set(payload, body);
  const words = n >>> 2;
  if (words > 0) {
    const m32 = LITTLE_ENDIAN ? (m0 | (m1 << 8) | (m2 << 16) | (m3 << 24)) : ((m0 << 24) | (m1 << 16) | (m2 << 8) | m3);
    const w = new Uint32Array(buf.buffer, body, words);
    for (let i = 0; i < words; i++) w[i]! ^= m32;
  }
  for (let i = words << 2; i < n; i++) buf[body + i]! ^= mask[i & 3]!;
  return out;
}

export function closePayload(code: number | undefined, reason = ''): Uint8Array {
  if (code === undefined) return new Uint8Array(0);
  // A close reason is at most 123 bytes; cut on a character boundary.
  let r = enc.encode(reason);
  if (r.byteLength > 123) r = enc.encode(new TextDecoder().decode(r.subarray(0, 123)).replace(/�+$/, ''));
  const out = new Uint8Array(2 + r.byteLength);
  out[0] = code >>> 8; out[1] = code & 0xff; out.set(r, 2);
  return out;
}

/** Codes a close frame may carry (RFC 6455 §7.4). */
const sendableCode = (c: number) => (c >= 1000 && c <= 1003) || (c >= 1007 && c <= 1014) || (c >= 3000 && c <= 4999);

export type FrameEvent =
  | { kind: 'message'; text: string | undefined; data: Uint8Array; held: number }
  | { kind: 'ping'; data: Uint8Array }
  | { kind: 'pong' }
  | { kind: 'close'; code: number | undefined; reason: string }
  | { kind: 'error'; code: 1002 | 1007 | 1009; reason: string };

/**
 * Server→client frames, fed in pieces as they arrive. Holds at most one
 * message being assembled (≤ maxMessageBytes) plus a frame header; `onHold`
 * is told every change in what it holds and may refuse growth (returns false),
 * which ends the parse with a 1013 the caller turns into a close.
 *
 * `emit` returning false for a message means "the client is backed up": the
 * reader stops right after that message and keeps the rest of the chunk until
 * resume(), so nothing past it reaches a client that is not reading (Bun.serve
 * drops sends once its buffer is full).
 */
export const MAX_MESSAGE_FRAGMENTS = 4096;
const MAX_EARLY_MESSAGES = 4096;

export class ServerFrameReader {
  private head = new Uint8Array(10);
  private headLen = 0;
  private need = 2;
  private frame: { fin: boolean; opcode: number; remaining: number } | null = null;
  // The data frame being read: its payload buffer is allocated (and charged) at
  // its header, so each byte is copied once.
  private cur: Uint8Array | null = null;
  private curAt = 0;
  private control: Uint8Array[] = [];
  private parts: Uint8Array[] = [];
  private partsBytes = 0;
  private messageText = false;
  private inMessage = false;
  private dead = false;
  private paused = false;
  private backlog: Uint8Array | null = null;

  constructor(
    private readonly maxMessageBytes: number,
    private readonly emit: (e: FrameEvent | { kind: 'refused' }) => void | false,
    private readonly onHold: (delta: number) => boolean = () => true,
  ) {}

  /** Bytes currently held for an unfinished message and an unread backlog. */
  get held(): number { return this.partsBytes + (this.cur?.byteLength ?? 0) + (this.backlog?.byteLength ?? 0); }
  get isPaused(): boolean { return this.paused; }

  /** Release what is held (the connection is going away). */
  discard(): void {
    const held = this.held;
    if (held) this.onHold(-held);
    this.parts = []; this.partsBytes = 0; this.cur = null; this.backlog = null; this.dead = true;
  }

  /** Continue after emit() returned false: parse what was kept, then take new chunks again. */
  resume(): void {
    if (!this.paused || this.dead) return;
    this.paused = false;
    const rest = this.backlog;
    this.backlog = null;
    if (rest) { this.onHold(-rest.byteLength); this.push(rest); }
  }

  private fail(code: 1002 | 1007 | 1009, reason: string) {
    this.discard();
    this.emit({ kind: 'error', code, reason });
  }

  push(chunk: Uint8Array): void {
    if (this.dead) return;
    if (this.paused) { this.keep(chunk, 0); return; }
    let i = 0;
    while (i < chunk.byteLength && !this.dead) {
      if (this.paused) { this.keep(chunk, i); return; }
      if (!this.frame) {
        const take = Math.min(this.need - this.headLen, chunk.byteLength - i);
        this.head.set(chunk.subarray(i, i + take), this.headLen);
        this.headLen += take; i += take;
        if (this.headLen < this.need) return;
        if (this.need === 2) {
          const len7 = this.head[1]! & 0x7f;
          const extra = len7 === 126 ? 2 : len7 === 127 ? 8 : 0;
          if (extra) { this.need = 2 + extra; continue; }
        }
        if (!this.startFrame()) return;
        // startFrame() just set it (TypeScript still has it narrowed to null).
        const started = this.frame as { remaining: number } | null;
        if (started && started.remaining === 0) this.endFrame();
        continue;
      }
      const f = this.frame;
      const take = Math.min(f.remaining, chunk.byteLength - i);
      // Copied out: the socket reuses its buffer.
      if (f.opcode >= 8) this.control.push(chunk.slice(i, i + take));
      else { this.cur!.set(chunk.subarray(i, i + take), this.curAt); this.curAt += take; }
      i += take; f.remaining -= take;
      if (f.remaining === 0) this.endFrame();
    }
  }

  // Bytes that arrived while paused (the socket was paused too, so at most what
  // was already read). Charged like an assembly; a refusal ends the reader.
  private keep(chunk: Uint8Array, from: number): void {
    const add = chunk.byteLength - from;
    if (add <= 0) return;
    if (!this.onHold(add)) { this.discard(); this.emit({ kind: 'refused' }); return; }
    const prev = this.backlog;
    const next = new Uint8Array((prev?.byteLength ?? 0) + add);
    if (prev) next.set(prev);
    next.set(chunk.subarray(from), prev?.byteLength ?? 0);
    this.backlog = next;
  }

  private startFrame(): boolean {
    const b0 = this.head[0]!, b1 = this.head[1]!;
    const fin = (b0 & 0x80) !== 0;
    const opcode = b0 & 0x0f;
    const len7 = b1 & 0x7f;
    let len: number;
    if (len7 < 126) len = len7;
    else if (len7 === 126) len = (this.head[2]! << 8) | this.head[3]!;
    else {
      const dv = new DataView(this.head.buffer, 2, 8);
      const hi = dv.getUint32(0), lo = dv.getUint32(4);
      // Anything at or past 2^53 is larger than any cap.
      len = hi >= 0x200000 ? Number.MAX_SAFE_INTEGER : hi * 2 ** 32 + lo;
    }
    this.headLen = 0; this.need = 2;
    if (b0 & 0x70) { this.fail(1002, 'guest frame with RSV bits set (no extension was negotiated)'); return false; }
    if (b1 & 0x80) { this.fail(1002, 'guest frame is masked'); return false; }
    if (opcode >= 8) {
      if (opcode > 10) { this.fail(1002, `guest frame with reserved opcode ${opcode}`); return false; }
      if (!fin || len > 125) { this.fail(1002, 'guest control frame fragmented or over 125 bytes'); return false; }
    } else if (opcode === 0) {
      if (!this.inMessage) { this.fail(1002, 'guest continuation frame outside a message'); return false; }
    } else if (opcode === 1 || opcode === 2) {
      if (this.inMessage) { this.fail(1002, 'guest started a message inside another'); return false; }
      this.inMessage = true; this.messageText = opcode === 1;
    } else { this.fail(1002, `guest frame with reserved opcode ${opcode}`); return false; }
    // The cap, before a byte of the payload is read.
    if (opcode < 8 && this.partsBytes + len > this.maxMessageBytes) {
      this.fail(1009, `guest message over ${this.maxMessageBytes} bytes`);
      return false;
    }
    if (opcode < 8) {
      if (!this.onHold(len)) { this.discard(); this.emit({ kind: 'refused' }); return false; }
      this.cur = new Uint8Array(len); this.curAt = 0;
    }
    this.frame = { fin, opcode, remaining: len };
    return true;
  }

  private endFrame(): void {
    const f = this.frame!;
    this.frame = null;
    if (f.opcode >= 8) {
      const data = concat(this.control, this.control.reduce((n, p) => n + p.byteLength, 0));
      this.control = [];
      if (f.opcode === 9) this.emit({ kind: 'ping', data });
      else if (f.opcode === 10) this.emit({ kind: 'pong' });
      else {
        if (data.byteLength === 1) { this.fail(1002, 'guest close frame with a 1-byte body'); return; }
        let reason = '';
        if (data.byteLength > 2) {
          try { reason = utf8.decode(data.subarray(2)); }
          catch { this.fail(1007, 'guest close reason is not UTF-8'); return; }
        }
        this.dead = true;
        this.emit({ kind: 'close', code: data.byteLength >= 2 ? (data[0]! << 8) | data[1]! : undefined, reason });
      }
      return;
    }
    if (this.cur!.byteLength > 0) {
      if (this.parts.length >= MAX_MESSAGE_FRAGMENTS) {
        this.fail(1009, `guest message exceeded ${MAX_MESSAGE_FRAGMENTS} fragments`);
        return;
      }
      this.parts.push(this.cur!);
      this.partsBytes += this.cur!.byteLength;
    }
    this.cur = null;
    if (!f.fin) return;
    const data = concat(this.parts, this.partsBytes);
    const held = this.partsBytes;
    this.parts = []; this.partsBytes = 0; this.inMessage = false;
    let text: string | undefined;
    if (this.messageText) {
      try { text = utf8.decode(data); } catch { this.onHold(-held); this.fail(1007, 'guest text message is not UTF-8'); return; }
    }
    // The bytes move to the caller with their charge: it releases `held` itself.
    if (this.emit({ kind: 'message', text, data, held }) === false) this.paused = true;
  }
}

function concat(parts: Uint8Array[], total: number): Uint8Array {
  if (parts.length === 1) return parts[0]!;
  const out = new Uint8Array(total);
  let at = 0;
  for (const p of parts) { out.set(p, at); at += p.byteLength; }
  return out;
}

type GuestState = { queue: Uint8Array[]; queued: number; ending?: boolean };

/**
 * Dial the guest, complete its handshake, and resolve a PreparedWsProxy once it
 * accepted. Rejects (and leaves nothing open) when the guest refuses, the
 * handshake is wrong, or `signal` aborts first.
 */
export function prepareGuestWebSocket(
  target: GuestWsTarget,
  limits: GuestWsLimits,
  opts: GuestWsOptions = {},
  signal?: AbortSignal,
): Promise<PreparedGuestWebSocket> {
  const log = opts.log ?? ((l: string) => console.log(l));
  const relayClose = opts.relayClose ?? ((code: number, reason: string) => ({ code, reason }));
  const connect = opts.connect ?? Bun.connect;
  const budget = opts.budget;
  const sandboxKey = opts.sandboxKey ?? '';
  const key = randomBytes(16).toString('base64');
  const offered = (target.headers['sec-websocket-protocol'] ?? target.headers['Sec-WebSocket-Protocol'] ?? '')
    .split(',').map((s) => s.trim()).filter(Boolean);

  // Everything this connection holds is charged here, and released exactly once.
  let charged = 0;
  const hold = (delta: number): boolean => {
    if (delta > 0 && budget && !budget.take(sandboxKey, delta)) return false;
    if (delta < 0 && budget) budget.give(sandboxKey, -delta);
    charged += delta;
    return true;
  };
  const releaseAll = () => { if (charged > 0) hold(-charged); };

  return new Promise((resolve, reject) => {
    let settled = false;
    let guest: Socket<GuestState> | undefined;
    let client: (ClientSocket & { send(d: string | Uint8Array): number }) | undefined;
    let terminal: { code: number; reason: string } | undefined;   // decided before the client attached
    let clientEnded = false;
    const early: Array<{ text: string | undefined; data: Uint8Array; held: number }> = [];
    let earlyBytes = 0;
    let headBuf = '';
    let accepted = false;
    let sentClose = false;
    let finished = false;
    let eof = false;
    let guestPaused = false;
    let clientQueued = 0;          // charge for messages Bun.serve is still holding for the client
    let linger: ReturnType<typeof setTimeout> | undefined;
    let reader: ServerFrameReader;

    const fail = (error: Error) => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener('abort', abort);
      try { guest?.terminate(); } catch {}
      releaseAll();
      reject(error);
    };
    const abort = () => fail(new Error('client aborted before WebSocket acceptance'));
    if (signal?.aborted) { abort(); return; }
    signal?.addEventListener('abort', abort, { once: true });

    // The client hears one close: the first reason the connection ended.
    const endClient = (code: number, reason: string) => {
      if (clientEnded) return;
      clientEnded = true;
      if (client) { try { client.close(code, reason); } catch {} }
      else terminal = { code, reason };
    };
    const relayToClient = (code: number, reason: string) => { const c = relayClose(code, reason); endClient(c.code, c.reason); };
    // Half-close once what is queued for the guest is written.
    const endGuest = () => {
      if (eof) return;
      const g = guest;
      if (!g) return;
      if (g.data.queue.length === 0) { try { g.end(); } catch {} }
      else g.data.ending = true;
    };
    const finish = () => {
      if (finished) return;
      finished = true;
      if (linger) clearTimeout(linger);
      reader?.discard();
      early.length = 0; earlyBytes = 0;
      // What was queued for a guest that is gone goes with it.
      if (guest) { guest.data.queue = []; guest.data.queued = 0; }
      releaseAll();
    };
    const completeEof = () => {
      if (!finished && !clientEnded) relayToClient(1006, '');
      finish();
    };
    // `bytes` is always a frame this leg just built, never a buffer someone
    // reuses, so what is left of it is queued as is.
    const writeRaw = (bytes: Uint8Array): boolean => {
      const g = guest;
      if (!g || eof) return false;
      const st = g.data;
      if (st.queue.length === 0) {
        const n = g.write(bytes);
        if (n >= bytes.byteLength) return true;
        bytes = bytes.subarray(Math.max(n, 0));
      }
      if (!hold(bytes.byteLength)) return false;
      st.queue.push(bytes);
      st.queued += bytes.byteLength;
      return true;
    };
    const sendClose = (code: number | undefined, reason: string) => {
      if (sentClose || !guest || eof) return;
      sentClose = true;
      const c = code !== undefined && sendableCode(code) ? code : code === undefined ? undefined : 1000;
      writeRaw(encodeClientFrame(8, closePayload(c, reason)));
      // The guest closes the TCP connection after its own close frame; one that
      // never does is cut off.
      linger = setTimeout(() => { try { guest?.terminate(); } catch {} }, GUEST_WS_CLOSE_LINGER_MS);
    };
    // False when the client is backed up: the reader and the guest socket stop
    // until the client drains.
    // `beforeClose`: a message that arrived before the client attached, sent
    // ahead of a close that was decided in the same window.
    const deliver = (text: string | undefined, data: Uint8Array, held: number, beforeClose = false): boolean => {
      if (!client) {
        if (early.length >= MAX_EARLY_MESSAGES || earlyBytes + data.byteLength > limits.pendingBufferBytes) {
          hold(-held);
          log('[edge-ws] guest pre-accept buffer cap reached');
          sendClose(1009, 'edge pre-accept buffer overflow');
          return true;
        }
        early.push({ text, data, held }); earlyBytes += data.byteLength;
        return true;
      }
      if (clientEnded && !beforeClose) { hold(-held); return true; }
      let r: number;
      try { r = client.send(text ?? data) as number; } catch { r = 0; }
      if (r === -1) {
        // Queued under backpressure: keep its charge until the client drains.
        clientQueued += held;
        if (!guestPaused) { guestPaused = true; try { guest?.pause(); } catch {} }
        return false;
      }
      hold(-held);
      if (r === 0) {
        // Dropped (Bun.serve's buffer is full, or the client is gone). Never
        // lose a message silently: end the connection instead.
        log(`[edge-ws] client send buffer full for ${sandboxKey || '?'} — closing`);
        sendClose(1011, 'client not reading');
        endClient(1011, 'client send buffer full');
      }
      return true;
    };

    const onEvent = (e: FrameEvent | { kind: 'refused' }): void | false => {
      switch (e.kind) {
        case 'message': return deliver(e.text, e.data, e.held) ? undefined : false;
        case 'ping': writeRaw(encodeClientFrame(10, e.data)); return;
        case 'pong': return;
        case 'close': {
          sendClose(e.code, e.code === undefined ? '' : e.reason);
          // Only codes a frame may carry are relayed as such; relayedClose (in
          // wsProxy) turns 1005/1001 into codes that survive the next hop.
          relayToClient(e.code === undefined ? 1005 : e.code, e.reason);
          endGuest();
          return;
        }
        case 'error': {
          log(`[edge-ws] ${e.reason} — closing`);
          sendClose(e.code, e.code === 1009 ? 'message too big' : 'protocol error');
          endClient(e.code, e.code === 1009 ? 'guest message too big' : e.reason.slice(0, 120));
          return;
        }
        case 'refused': {
          log(`[edge-ws] sandbox ${sandboxKey || '?'} is over its WebSocket memory budget — closing`);
          sendClose(1013, 'edge memory budget');
          endClient(1013, 'edge memory budget');
          return;
        }
      }
    };

    // A TLS leg not verified this long after the dial (a dropped SYN, a peer that never answers the
    // ClientHello) fails rather than waiting on the kernel's retries.
    const tlsTimer = target.tls
      ? setTimeout(() => fail(new Error(`edge TLS handshake not done ${EDGE_TLS_HANDSHAKE_TIMEOUT_MS} ms after the dial`)), EDGE_TLS_HANDSHAKE_TIMEOUT_MS)
      : undefined;
    connect<GuestState>({
      hostname: target.hostname,
      port: target.port,
      ...(target.tls ? { tls: pinnedTlsOptions(target.tls) } : {}),
      data: { queue: [], queued: 0 },
      socket: {
        open(g) {
          guest = g;
          if (settled) { g.terminate(); return; }
          // Over TLS a write before the handshake is dropped (Bun writes 0): it goes in handshake().
          if (!target.tls) g.write(handshakeRequest(target, key));
        },
        handshake(g, ok, err) {
          clearTimeout(tlsTimer);
          if (settled) return;
          if (!ok || err) { fail(handshakeFailure(err)); return; }
          g.write(handshakeRequest(target, key));
        },
        data(g, bytes) {
          if (!accepted) {
            // The head is ASCII; latin1 keeps one char per byte so the body's
            // offset is exact.
            headBuf += Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('latin1');
            const end = headBuf.indexOf('\r\n\r\n');
            if (end < 0) {
              if (headBuf.length > GUEST_WS_MAX_HANDSHAKE_BYTES) fail(new Error('guest WebSocket handshake response too large'));
              return;
            }
            if (end > GUEST_WS_MAX_HANDSHAKE_BYTES) { fail(new Error('guest WebSocket handshake response too large')); return; }
            const head = parseResponseHead(headBuf.slice(0, end));
            const problem = head ? handshakeProblem(head, key, offered) : 'guest answered something that is not HTTP';
            // The status travels with the error, so a caller can relay a refusal (403, 404, 503) as itself.
            if (problem) { fail(Object.assign(new Error(`guest WebSocket handshake refused: ${problem}`), { status: head?.status })); return; }
            accepted = true;
            settled = true;
            signal?.removeEventListener('abort', abort);
            const rest = Buffer.from(headBuf.slice(end + 4), 'latin1');
            headBuf = '';
            reader = new ServerFrameReader(limits.maxMessageBytes, onEvent, hold);
            resolve({
              protocol: head!.headers.get('sec-websocket-protocol') ?? null,
              attach(ws) {
                client = ws as typeof client;
                // wsProxy's message handler writes to `data.upstream`; give it this leg.
                ws.data.upstream = {
                  get readyState() { return eof || finished ? WebSocket.CLOSED : WebSocket.OPEN; },
                  get bufferedAmount() { return g.data.queued; },
                  send: (m: string | Uint8Array | ArrayBuffer | Buffer) => {
                    if (eof || sentClose || finished) return;
                    const text = typeof m === 'string';
                    const bytes = text ? enc.encode(m as string) : m instanceof ArrayBuffer ? new Uint8Array(m) : new Uint8Array((m as Uint8Array).buffer, (m as Uint8Array).byteOffset, (m as Uint8Array).byteLength);
                    if (!writeRaw(encodeClientFrame(text ? 1 : 2, bytes))) {
                      log(`[edge-ws] sandbox ${sandboxKey || '?'} is over its WebSocket memory budget — closing`);
                      sendClose(1013, 'edge memory budget');
                      endClient(1013, 'edge memory budget');
                    }
                  },
                  close: (code?: number, reason?: string) => {
                    if (eof) return finish();
                    // 1005/1006 (and none) are report-only: close without a code.
                    sendClose(code === undefined || code === 1005 || code === 1006 ? undefined : code, reason ?? '');
                  },
                  terminate: () => { if (eof) return finish(); try { g.terminate(); } catch {} },
                } as unknown as WebSocket;
                // Early messages go out in order, ahead of a close decided before
                // the attach; if the client backs up on one, the rest stay queued
                // for the next drain; if a send ends the client, the rest go.
                const endedBefore = clientEnded;
                while (early.length) {
                  if (clientEnded && !endedBefore) break;
                  const m = early.shift()!;
                  earlyBytes -= m.data.byteLength;
                  if (!deliver(m.text, m.data, m.held, endedBefore)) break;
                }
                if (terminal) try { ws.close(terminal.code, terminal.reason); } catch {}
              },
              close(code, reason) {
                if (eof) return finish();
                sendClose(code === undefined || code === 1005 || code === 1006 ? undefined : code, reason ?? '');
                endGuest();
              },
              drain() {
                if (finished) return;
                // Bun fires drain on every flush. Until the client's buffer is
                // below the limit a send() is dropped, so wait for a later drain.
                if ((client?.getBufferedAmount?.() ?? 0) >= PREVIEW_WS_BACKPRESSURE_BYTES) return;
                // The client leg drained: what it was holding is gone.
                if (clientQueued) { hold(-clientQueued); clientQueued = 0; }
                while (early.length && !clientEnded) {
                  const m = early.shift()!;
                  earlyBytes -= m.data.byteLength;
                  if (!deliver(m.text, m.data, m.held)) return;
                }
                reader.resume();
                if (reader.isPaused) return;
                if (eof) return completeEof();
                if (guestPaused) { guestPaused = false; try { g.resume(); } catch {} }
              },
            });
            if (rest.byteLength) reader.push(rest);
            return;
          }
          reader.push(bytes);
        },
        drain(g) {
          const st = g.data;
          while (st.queue.length) {
            const head = st.queue[0]!;
            const n = g.write(head);
            if (n < head.byteLength) {
              const wrote = Math.max(n, 0);
              st.queue[0] = head.subarray(wrote); st.queued -= wrote; hold(-wrote);
              return;
            }
            st.queue.shift(); st.queued -= head.byteLength; hold(-head.byteLength);
          }
          if (st.ending) { try { g.end(); } catch {} }
        },
        close() {
          clearTimeout(tlsTimer);
          if (!settled) fail(new Error('guest WebSocket closed before acceptance'));
          eof = true;
          // Bun can deliver EOF while a slow client has paused parsing. The
          // unread backlog can contain both final messages and the close frame.
          // Let drain process them before reporting an abnormal closure.
          if (reader?.isPaused && !sentClose && !clientEnded) return;
          completeEof();
        },
        error(_g, e) {
          if (!settled) fail(new Error(`guest WebSocket error: ${e?.message ?? e}`));
          else if (!finished) endClient(1011, 'upstream error');
        },
        connectError(_g, e) {
          fail(new Error(`guest WebSocket connect to ${target.hostname}:${target.port} failed: ${e?.message ?? e}`));
        },
      },
    }).catch((e) => fail(e instanceof Error ? e : new Error(String(e))));
  });
}
