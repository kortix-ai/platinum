// What a live link may send over a headful browser's display stream (RFB), and what it may see.
//
// A headful browser's display server is TigerVNC's Xvnc (image.ts HEADFUL_DISPLAY), listening on
// a Unix socket in the guest only; the guest's CDP proxy bridges a WebSocket on /.pt/screen to it
// (guest/screen.cjs). The control plane relays that WebSocket for a live link only (liveRelay.ts:
// a preview token is refused on the path), and every byte of it, both ways, goes through one
// RfbSession here before the other side sees it. The display carries real keyboard and mouse
// events, so it reaches whatever Chromium's own UI reaches, not only the page: the session is the
// boundary for a link, beside the browser's managed policy (image.ts screenPolicy).
//
// Both directions are parsed as the byte streams they are: a message may be split across
// WebSocket frames, or several may share one. Every client message is judged whole before any
// byte of it goes on; the server's messages go on as they arrive, except the ones dropped, which
// are known from their first byte.
//
//   handshake   version 3.8 only, both ways; security type None only (the server's list is cut to
//               it); the client's shared flag forced to 1, so one viewer never disconnects another.
//   every mode  SetPixelFormat (true colour, 8/16/32 bits, before the first update request only),
//               SetEncodings (cut to ENCODINGS: what this parser can follow, and no clipboard, QEMU,
//               XVP or extended mouse buttons), FramebufferUpdateRequest, EnableContinuousUpdates,
//               ClientFence.
//   view        KeyEvent and PointerEvent dropped: pixels only.
//   control     pixels only too. A keysym filter cannot keep a person's keys and clicks on the page:
//               Tab moves focus out of the page into the omnibox, a right click opens Chromium's
//               own menu, and Xvnc has one keyboard for every stream, so Ctrl held on one stream
//               and a key on another make a shortcut neither stream sent (review of #4018 on Xvnc
//               1.12). A control link's input goes over its CDP link instead (Input.dispatch*,
//               liveScope.ts), which Chromium delivers to the page and nowhere else.
//   drive       (unused) the whole browser UI, under the managed policy, except what changes the
//               fingerprint or ends the browser: no wheel and no + - = 0 while Ctrl is held (zoom
//               moves devicePixelRatio and is kept per site in the profile), no Ctrl+Shift+Q or
//               Ctrl+Shift+W (quit, close the window), no Alt+F4. Best effort: the app menu's Zoom
//               and Exit stay clickable; a zoom is cleared at the next Chromium start (image.ts
//               ZOOM_RESET). One stream of a browser owns its
//               input at a time; the guest decides which (guest/screen.cjs), since it sees them all.
//               No link opens a stream in this mode: a drive link has no display stream (live.ts
//               screenFor, decided in #4018 on 2026-12-05: its scope keeps tabs off private
//               addresses, and the display would show them), and the relay opens every stream
//               as view or control. These are the rules a stream with input would need.
//   never       ClientCutText (the clipboard never enters), SetDesktopSize (the screen, and so the
//               fingerprint, stays as it is). Any other client message type closes the stream.
//
// From the server: ServerCutText is dropped in every mode (the guest's Xvnc runs with
// -SendCutText 0 too: the page's clipboard never leaves). A message or encoding this parser does
// not know closes the stream rather than pass bytes it cannot follow.
//
// Every message is parsed here, on the control plane's event loop: a flood of tiny messages would
// hold it (one 8 MiB frame of PointerEvents took 490 ms, 1 MiB of Bells 574 ms; review of #4018).
// So each direction has a budget a second (RFB_LIMITS), in bytes and in parser steps (a message, a
// rectangle, a part of one), and a stream over it is closed. A viewer's side is small (noVNC sends
// tens of messages a second; the relay also refuses a WebSocket message over 64 KiB), so one call
// parses at most its budget, about 1 ms. The display's side is not: Xvnc drawing 300 moving
// squares took 117,000 steps in a second (65 ms of parsing), so its budget is about twice that,
// and one call parses at most RFB_SLICE_STEPS of it (1 to 7 ms measured) and says `more`: the relay goes
// on at the next turn of the event loop. Unparsed display bytes over MAX_BACKLOG close the stream.

export type RfbMode = 'view' | 'control' | 'drive';
export type RfbClose = { code: number; reason: string };
/** What goes on each way; why the stream ends, if it does; and `more`: display bytes are still to be
 *  parsed, so call fromServer again (with no new bytes) at the next turn of the event loop. */
export type RfbOut = { toServer: Uint8Array[]; toClient: Uint8Array[]; close?: RfbClose; more?: true };

export const RFB_VERSION = 'RFB 003.008\n';
const VERSION_BYTES = new TextEncoder().encode(RFB_VERSION);
const SECURITY_NONE = 1;

/** Encodings a client may ask for: the ones the server parser below follows, and the pseudo
 *  encodings that carry no clipboard, input or extension of their own. */
export const ENC = {
  raw: 0, copyRect: 1, rre: 2, hextile: 5, zlib: 6, tight: 7, zrle: 16, jpeg: 21, h264: 50, tightPng: -260,
  desktopSize: -223, lastRect: -224, cursor: -239, qemuKey: -258, qemuLed: -261, desktopName: -307,
  extDesktopSize: -308, xvp: -309, fence: -312, continuousUpdates: -313, cursorWithAlpha: -314,
  extMouseButtons: -316, vmwareCursor: 0x574d5664 | 0, extClipboard: 0xc0a1e5ce | 0,
} as const;
const ENCODINGS = new Set<number>([
  ENC.raw, ENC.copyRect, ENC.rre, ENC.tight, ENC.zrle,
  ENC.desktopSize, ENC.lastRect, ENC.cursor, ENC.desktopName, ENC.extDesktopSize, ENC.fence, ENC.continuousUpdates,
]);
/** Quality (-32..-23) and compression (-256..-247) levels: hints to the encoder only. */
const levelHint = (e: number) => (e >= -32 && e <= -23) || (e >= -256 && e <= -247);
export const encodingAllowed = (e: number) => ENCODINGS.has(e) || levelHint(e);

// Bounds on what a message may say it carries.
const MAX_ENCODINGS = 256;
const MAX_CLIENT_CUT = 1 << 20;
const MAX_SERVER_CUT = 16 << 20;
const MAX_FENCE = 64;
const MAX_NAME = 1 << 16;
const MAX_SCREENS = 64;
/** Client bytes held while the server has not reached the step they answer (the handshake). */
const MAX_HELD = 64 * 1024;

/** A stream's budget a second, each direction: bytes, and parser steps (a message, a rectangle, a
 *  part of one). Over it, the stream closes (1008). */
export const RFB_LIMITS = { clientBytes: 256 << 10, clientSteps: 2000, serverBytes: 128 << 20, serverSteps: 250_000 } as const;
/** The display's parser steps one fromServer call takes at most; the rest waits (`more`). */
export const RFB_SLICE_STEPS = 4000;
/** The display's bytes held unparsed at most. */
const MAX_BACKLOG = 8 << 20;
export type RfbLimits = Record<keyof typeof RFB_LIMITS, number>;
const OVER: Record<keyof RfbLimits, string> = {
  clientBytes: 'the viewer sent more than %d bytes in a second', clientSteps: 'the viewer sent more than %d messages in a second',
  serverBytes: 'the display sent more than %d bytes in a second', serverSteps: 'the display sent more than %d parts in a second',
};

// Keysyms (X11 keysymdef.h).
const K = {
  shiftL: 0xffe1, shiftR: 0xffe2, ctrlL: 0xffe3, ctrlR: 0xffe4, altL: 0xffe9, altR: 0xffea, f4: 0xffc1,
} as const;
const CTRL = new Set<number>([K.ctrlL, K.ctrlR]);
const SHIFT = new Set<number>([K.shiftL, K.shiftR]);
const ALT = new Set<number>([K.altL, K.altR]);
/** With Ctrl held these zoom the page: + = - 0, on the main keys and the keypad. */
const ZOOM_KEYS = new Set<number>([0x2b, 0x3d, 0x2d, 0x5f, 0x30, 0x29, 0xffab, 0xffad, 0xffb0, 0xffbd]);
/** With Ctrl and Shift held: quit (Q) and close the window (W). */
const QUIT_KEYS = new Set<number>([0x71, 0x51, 0x77, 0x57]);
/** Mask bits 3-6: the wheel. */
const WHEEL = 0x78;

/** Whether a drive stream's key press goes on, with the modifiers its stream holds. */
export function driveKeyAllowed(keysym: number, held: { ctrl: boolean; shift: boolean; alt: boolean }): 'ok' | 'zoom' | 'quit' {
  if (held.ctrl && ZOOM_KEYS.has(keysym)) return 'zoom';
  if (held.ctrl && held.shift && QUIT_KEYS.has(keysym)) return 'quit';
  if (held.alt && keysym === K.f4) return 'quit';
  return 'ok';
}

type PixelFormat = { bpp: number; depth: number; trueColour: boolean; max: [number, number, number]; shift: [number, number, number] };
const readPf = (b: Uint8Array, o: number): PixelFormat => {
  const v = new DataView(b.buffer, b.byteOffset + o, 16);
  return {
    bpp: v.getUint8(0), depth: v.getUint8(1), trueColour: v.getUint8(3) !== 0,
    max: [v.getUint16(4), v.getUint16(6), v.getUint16(8)], shift: [v.getUint8(10), v.getUint8(11), v.getUint8(12)],
  };
};
/** Bytes per pixel, and per Tight pixel: 3 for 24-bit colour in 32 bits, as TigerVNC sends it. */
const bytesPP = (pf: PixelFormat) => pf.bpp >> 3;
const tightPP = (pf: PixelFormat) =>
  pf.bpp === 32 && pf.depth === 24 && pf.trueColour && pf.max.every((m) => m === 255) && pf.shift.every((x) => x % 8 === 0) ? 3 : pf.bpp >> 3;

/** A byte queue: chunks in, exact counts out, without copying the bulk that only passes. */
class Bytes {
  private parts: Uint8Array[] = [];
  length = 0;
  push(c: Uint8Array) { if (c.length) { this.parts.push(c); this.length += c.length; } }
  /** The first n bytes, copied together, or null while fewer are here. Nothing is taken. */
  peek(n: number): Uint8Array | null {
    if (this.length < n) return null;
    const first = this.parts[0]!;
    if (first.length >= n) return first.subarray(0, n);
    const out = new Uint8Array(n);
    let o = 0;
    for (const p of this.parts) { const k = Math.min(p.length, n - o); out.set(p.subarray(0, k), o); o += k; if (o === n) break; }
    return out;
  }
  /** Up to n bytes off the front, as the chunks hold them. */
  take(n: number): Uint8Array[] {
    const out: Uint8Array[] = [];
    while (n > 0 && this.parts.length) {
      const p = this.parts[0]!;
      if (p.length <= n) { out.push(p); this.parts.shift(); n -= p.length; this.length -= p.length; }
      else { out.push(p.subarray(0, n)); this.parts[0] = p.subarray(n); this.length -= n; n = 0; }
    }
    return out;
  }
}

const u16 = (b: Uint8Array, o: number) => (b[o]! << 8) | b[o + 1]!;
const u32 = (b: Uint8Array, o: number) => ((b[o]! << 24) >>> 0) + ((b[o + 1]! << 16) | (b[o + 2]! << 8) | b[o + 3]!);
const s32 = (b: Uint8Array, o: number) => (b[o]! << 24) | (b[o + 1]! << 16) | (b[o + 2]! << 8) | b[o + 3]!;
const concat = (parts: Uint8Array[]): Uint8Array => {
  if (parts.length === 1) return parts[0]!;
  const n = parts.reduce((a, p) => a + p.length, 0), out = new Uint8Array(n);
  let o = 0;
  for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
};

type ServerStep =
  | { s: 'version' } | { s: 'security' } | { s: 'result' } | { s: 'init' } | { s: 'msg' } | { s: 'rect' }
  | { s: 'tight'; w: number; h: number } | { s: 'tightFilter'; w: number; h: number; ctl: number }
  | { s: 'tightPalette'; w: number; h: number } | { s: 'tightData'; size: number }
  | { s: 'len4' } | { s: 'rre' } | { s: 'extDesktop' } | { s: 'fence' } | { s: 'cut' }
  | { s: 'colourMap' } | { s: 'failure' };
type ClientStep = 'version' | 'security' | 'init' | 'msg';

/**
 * One display stream's two directions. `fromClient` and `fromServer` each take the next bytes of
 * their side and return what goes on (both ways: a server step can release client bytes held for
 * it) and, when the stream must end, why.
 */
export class RfbSession {
  readonly mode: RfbMode;
  private client = new Bytes();
  private server = new Bytes();
  private cStep: ClientStep = 'version';
  private sStep: ServerStep = { s: 'version' };
  /** The server has said: its version, its security types, the result, its init. */
  private serverAt = 0;
  private pf: PixelFormat = { bpp: 32, depth: 24, trueColour: true, max: [255, 255, 255], shift: [16, 8, 0] };
  private updatesAsked = false;
  private rectsLeft = 0;
  /** Bytes to pass (or, while `dropping`, to drop) before the next step of the server's stream. */
  private skip = 0;
  private dropping = false;
  private clientSkip = 0;
  private fb = { w: 0, h: 0 };
  private held = 0;
  /** A drive stream's keys down that went on, and its modifiers among them. */
  private keysDown = new Set<number>();
  private closed: RfbClose | undefined;
  /** What was dropped, by kind (tests and the close reason). */
  readonly dropped = { key: 0, pointer: 0, cut: 0, desktopSize: 0, serverCut: 0, zoom: 0, quit: 0 };
  private readonly limits: RfbLimits;
  private readonly now: () => number;
  /** This second's spend (RFB_LIMITS), from `at`. */
  private spent = { at: -Infinity, clientBytes: 0, clientSteps: 0, serverBytes: 0, serverSteps: 0 };

  constructor(mode: RfbMode, opts: { limits?: Partial<RfbLimits>; now?: () => number } = {}) {
    this.mode = mode;
    this.limits = { ...RFB_LIMITS, ...opts.limits };
    this.now = opts.now ?? Date.now;
  }

  /** Counts `n` against this second's budget; over it, the stream ends (false). */
  private spend(out: RfbOut, k: keyof RfbLimits, n: number): boolean {
    const t = this.now();
    if (t - this.spent.at >= 1000) this.spent = { at: t, clientBytes: 0, clientSteps: 0, serverBytes: 0, serverSteps: 0 };
    this.spent[k] += n;
    return this.spent[k] <= this.limits[k] || this.end(out, 1008, `display stream: ${OVER[k].replace('%d', String(this.limits[k]))}`);
  }

  get size() { return { ...this.fb }; }
  private holds(set: Set<number>) { for (const k of set) if (this.keysDown.has(k)) return true; return false; }

  fromClient(chunk: Uint8Array): RfbOut {
    const out: RfbOut = { toServer: [], toClient: [] };
    if (this.closed) return { ...out, close: this.closed };
    if (!this.spend(out, 'clientBytes', chunk.length)) return out;
    this.client.push(chunk);
    this.pumpClient(out);
    return out;
  }

  fromServer(chunk: Uint8Array): RfbOut {
    const out: RfbOut = { toServer: [], toClient: [] };
    if (this.closed) return { ...out, close: this.closed };
    if (!this.spend(out, 'serverBytes', chunk.length)) return out;
    if (chunk.length) this.server.push(chunk);
    if (this.server.length > MAX_BACKLOG) { this.end(out, 1008, 'display stream: the display sent faster than it could be read'); return out; }
    this.pumpServer(out);
    // A server step may let client bytes held for it go on.
    if (!out.close && this.client.length) this.pumpClient(out);
    return out;
  }

  private end(out: RfbOut, code: number, reason: string) {
    this.closed = { code, reason };
    out.close = this.closed;
    return false;
  }

  // ── client → server ─────────────────────────────────────────────────────────

  private pumpClient(out: RfbOut) {
    while (!this.closed) {
      if (this.clientSkip) {
        // The rest of a message being dropped (ClientCutText).
        const n = Math.min(this.clientSkip, this.client.length);
        if (!n) break;
        this.client.take(n);
        this.clientSkip -= n;
        continue;
      }
      if (!this.client.length) break;
      const r = this.clientStep(out);
      if (r === 'wait' || !this.spend(out, 'clientSteps', 1)) break;
    }
    if (!this.closed) {
      this.held = this.client.length;
      if (this.held > MAX_HELD) this.end(out, 1008, 'display stream: the client sent too much before the server answered');
    }
  }

  /** One client step: 'go' when it took bytes, 'wait' for more (or for the server). */
  private clientStep(out: RfbOut): 'go' | 'wait' {
    const fwd = (b: Uint8Array) => { out.toServer.push(b.slice()); };
    switch (this.cStep) {
      case 'version': {
        if (this.serverAt < 1) return 'wait';
        const b = this.client.peek(12);
        if (!b) return 'wait';
        if (!b.every((x, i) => x === VERSION_BYTES[i])) { this.end(out, 1008, 'display stream: only RFB 3.8 is spoken'); return 'go'; }
        this.client.take(12); fwd(b); this.cStep = 'security';
        return 'go';
      }
      case 'security': {
        if (this.serverAt < 2) return 'wait';
        const b = this.client.peek(1);
        if (!b) return 'wait';
        if (b[0] !== SECURITY_NONE) { this.end(out, 1008, 'display stream: only security type None is offered'); return 'go'; }
        this.client.take(1); fwd(b); this.cStep = 'init';
        return 'go';
      }
      case 'init': {
        if (this.serverAt < 3) return 'wait';
        if (!this.client.peek(1)) return 'wait';
        // Shared, whatever the client asked: one viewer never disconnects another.
        this.client.take(1); out.toServer.push(Uint8Array.of(1)); this.cStep = 'msg';
        return 'go';
      }
      case 'msg': {
        if (this.serverAt < 4) return 'wait';
        return this.clientMessage(out);
      }
    }
  }

  private clientMessage(out: RfbOut): 'go' | 'wait' {
    const type = this.client.peek(1)![0]!;
    const whole = (n: number) => { const b = this.client.peek(n); if (b) this.client.take(n); return b; };
    const fwd = (b: Uint8Array) => { out.toServer.push(b.slice()); return 'go' as const; };
    switch (type) {
      case 0: { // SetPixelFormat
        const b = whole(20);
        if (!b) return 'wait';
        // Taken at once: updates already on their way in the old format would be misread.
        if (this.updatesAsked) { this.end(out, 1008, 'display stream: SetPixelFormat after the first update request'); return 'go'; }
        const pf = readPf(b, 4);
        if (!pf.trueColour || ![8, 16, 32].includes(pf.bpp)) { this.end(out, 1008, 'display stream: only true-colour 8, 16 or 32 bit pixels'); return 'go'; }
        this.pf = pf;
        return fwd(b);
      }
      case 2: { // SetEncodings
        const head = this.client.peek(4);
        if (!head) return 'wait';
        const n = u16(head, 2);
        if (n > MAX_ENCODINGS) { this.end(out, 1008, `display stream: SetEncodings names ${n} encodings`); return 'go'; }
        const b = whole(4 + 4 * n);
        if (!b) return 'wait';
        const keep: number[] = [];
        for (let i = 0; i < n; i++) { const e = s32(b, 4 + 4 * i); if (encodingAllowed(e)) keep.push(e); }
        const m = new Uint8Array(4 + 4 * keep.length), v = new DataView(m.buffer);
        m[0] = 2; v.setUint16(2, keep.length);
        keep.forEach((e, i) => v.setInt32(4 + 4 * i, e));
        out.toServer.push(m);
        return 'go';
      }
      case 3: { // FramebufferUpdateRequest
        const b = whole(10);
        if (!b) return 'wait';
        this.updatesAsked = true;
        return fwd(b);
      }
      case 4: { // KeyEvent
        const b = whole(8);
        if (!b) return 'wait';
        return this.key(out, b);
      }
      case 5: { // PointerEvent
        const b = whole(6);
        if (!b) return 'wait';
        return this.pointer(out, b);
      }
      case 6: { // ClientCutText: never forwarded
        const head = whole(8);
        if (!head) return 'wait';
        const len = Math.abs(s32(head, 4));
        if (len > MAX_CLIENT_CUT) { this.end(out, 1009, 'display stream: clipboard text too long'); return 'go'; }
        this.dropped.cut++;
        this.clientSkip = len;
        return 'go';
      }
      case 150: { // EnableContinuousUpdates
        const b = whole(10);
        if (!b) return 'wait';
        this.updatesAsked = true;
        return fwd(b);
      }
      case 248: { // ClientFence
        const head = this.client.peek(9);
        if (!head) return 'wait';
        if (head[8]! > MAX_FENCE) { this.end(out, 1008, 'display stream: fence payload too long'); return 'go'; }
        const b = whole(9 + head[8]!);
        if (!b) return 'wait';
        return fwd(b);
      }
      case 251: { // SetDesktopSize: never forwarded
        const head = this.client.peek(8);
        if (!head) return 'wait';
        const screens = head[6]!;
        if (screens > MAX_SCREENS) { this.end(out, 1008, 'display stream: SetDesktopSize names too many screens'); return 'go'; }
        if (!whole(8 + 16 * screens)) return 'wait';
        this.dropped.desktopSize++;
        return 'go';
      }
      default:
        this.end(out, 1008, `display stream: client message type ${type} is not allowed`);
        return 'go';
    }
  }

  private key(out: RfbOut, b: Uint8Array): 'go' {
    // View and control: pixels only (the header above says why).
    if (this.mode !== 'drive') { this.dropped.key++; return 'go'; }
    const down = b[1] !== 0, keysym = u32(b, 4);
    if (!down) {
      // The release of a press that never went on goes nowhere either.
      if (!this.keysDown.delete(keysym)) { this.dropped.key++; return 'go'; }
      out.toServer.push(b.slice());
      return 'go';
    }
    const v = driveKeyAllowed(keysym, { ctrl: this.holds(CTRL), shift: this.holds(SHIFT), alt: this.holds(ALT) });
    if (v !== 'ok') { this.dropped[v]++; this.dropped.key++; return 'go'; }
    this.keysDown.add(keysym);
    out.toServer.push(b.slice());
    return 'go';
  }

  private pointer(out: RfbOut, b: Uint8Array): 'go' {
    if (this.mode !== 'drive') { this.dropped.pointer++; return 'go'; }
    // The wheel with Ctrl held zooms the page: never.
    if (b[1]! & WHEEL && this.holds(CTRL)) {
      const m = b.slice();
      m[1] = b[1]! & ~WHEEL;
      this.dropped.zoom++;
      out.toServer.push(m);
      return 'go';
    }
    out.toServer.push(b.slice());
    return 'go';
  }

  // ── server → client ─────────────────────────────────────────────────────────

  private pumpServer(out: RfbOut) {
    let steps = 0;
    while (!this.closed) {
      if (this.skip) {
        const n = Math.min(this.skip, this.server.length);
        if (!n) break;
        const parts = this.server.take(n);
        if (!this.dropping) out.toClient.push(...parts);
        this.skip -= n;
        if (!this.skip) this.dropping = false;
        continue;
      }
      if (!this.server.length) break;
      if (steps === RFB_SLICE_STEPS) { out.more = true; break; }
      if (this.serverStep(out) === 'wait' || !this.spend(out, 'serverSteps', 1)) break;
      steps++;
    }
  }

  /** Passes `n` header bytes on (or drops them) and sets what follows. */
  private pass(out: RfbOut, n: number, drop = false) {
    const parts = this.server.take(n);
    if (!drop) out.toClient.push(...parts);
  }

  private serverStep(out: RfbOut): 'go' | 'wait' {
    const st = this.sStep;
    const peek = (n: number) => this.server.peek(n);
    switch (st.s) {
      case 'version': {
        const b = peek(12);
        if (!b) return 'wait';
        if (!b.every((x, i) => x === VERSION_BYTES[i])) { this.end(out, 1011, 'display stream: the browser\'s display does not speak RFB 3.8'); return 'go'; }
        this.pass(out, 12); this.serverAt = 1; this.sStep = { s: 'security' };
        return 'go';
      }
      case 'security': {
        const head = peek(1);
        if (!head) return 'wait';
        const n = head[0]!;
        if (n === 0) { this.sStep = { s: 'failure' }; this.pass(out, 1); return 'go'; }
        const b = peek(1 + n);
        if (!b) return 'wait';
        if (!b.subarray(1).includes(SECURITY_NONE)) { this.end(out, 1011, 'display stream: the display offers no security type None'); return 'go'; }
        this.server.take(1 + n);
        out.toClient.push(Uint8Array.of(1, SECURITY_NONE));
        this.serverAt = 2; this.sStep = { s: 'result' };
        return 'go';
      }
      case 'result': {
        const b = peek(4);
        if (!b) return 'wait';
        if (u32(b, 0) !== 0) { this.sStep = { s: 'failure' }; this.pass(out, 4); return 'go'; }
        this.pass(out, 4); this.serverAt = 3; this.sStep = { s: 'init' };
        return 'go';
      }
      case 'failure': {
        // A reason string, then the server closes: pass it, and end after it.
        const b = peek(4);
        if (!b) return 'wait';
        const len = u32(b, 0);
        if (len > MAX_NAME) { this.end(out, 1011, 'display stream: failure reason too long'); return 'go'; }
        const all = peek(4 + len);
        if (!all) return 'wait';
        this.pass(out, 4 + len);
        this.end(out, 1011, 'display stream: the display refused the connection');
        return 'go';
      }
      case 'init': {
        const b = peek(24);
        if (!b) return 'wait';
        const nameLen = u32(b, 20);
        if (nameLen > MAX_NAME) { this.end(out, 1011, 'display stream: desktop name too long'); return 'go'; }
        this.fb = { w: u16(b, 0), h: u16(b, 2) };
        this.pf = readPf(b, 4);
        this.pass(out, 24);
        this.skip = nameLen;
        this.serverAt = 4; this.sStep = { s: 'msg' };
        return 'go';
      }
      case 'msg': return this.serverMessage(out);
      case 'rect': return this.serverRect(out);
      case 'len4': {
        // A 4-byte length, then that many bytes (ZRLE, DesktopName).
        const b = peek(4);
        if (!b) return 'wait';
        this.pass(out, 4);
        this.skip = u32(b, 0);
        this.sStep = { s: 'rect' };
        return 'go';
      }
      case 'rre': {
        const bpp = bytesPP(this.pf);
        const b = peek(4);
        if (!b) return 'wait';
        this.pass(out, 4);
        this.skip = bpp + u32(b, 0) * (bpp + 8);
        this.sStep = { s: 'rect' };
        return 'go';
      }
      case 'extDesktop': {
        const b = peek(4);
        if (!b) return 'wait';
        if (b[0]! > MAX_SCREENS) { this.end(out, 1011, 'display stream: too many screens'); return 'go'; }
        this.pass(out, 4);
        this.skip = 16 * b[0]!;
        this.sStep = { s: 'rect' };
        return 'go';
      }
      case 'tight': return this.tight(out, st.w, st.h);
      case 'tightFilter': {
        const b = peek(1);
        if (!b) return 'wait';
        this.pass(out, 1);
        return this.tightBasic(out, st.w, st.h, b[0]!);
      }
      case 'tightPalette': {
        const b = peek(1);
        if (!b) return 'wait';
        const colours = b[0]! + 1;
        const bits = colours <= 2 ? 1 : 8;
        this.pass(out, 1);
        this.skip = colours * tightPP(this.pf);
        this.sStep = { s: 'tightData', size: Math.floor((st.w * bits + 7) / 8) * st.h };
        return 'go';
      }
      case 'tightData': return this.tightData(out, st.size);
      case 'cut': {
        const b = peek(8);
        if (!b) return 'wait';
        const len = Math.abs(s32(b, 4));
        if (len > MAX_SERVER_CUT) { this.end(out, 1011, 'display stream: clipboard text too long'); return 'go'; }
        this.pass(out, 8, true);
        this.skip = len; this.dropping = len > 0;
        this.dropped.serverCut++;
        this.sStep = { s: 'msg' };
        return 'go';
      }
      case 'fence': {
        const b = peek(9);
        if (!b) return 'wait';
        if (b[8]! > MAX_FENCE) { this.end(out, 1011, 'display stream: fence payload too long'); return 'go'; }
        this.pass(out, 9);
        this.skip = b[8]!;
        this.sStep = { s: 'msg' };
        return 'go';
      }
      case 'colourMap': {
        const b = peek(6);
        if (!b) return 'wait';
        this.pass(out, 6);
        this.skip = 6 * u16(b, 4);
        this.sStep = { s: 'msg' };
        return 'go';
      }
    }
  }

  private serverMessage(out: RfbOut): 'go' | 'wait' {
    const type = this.server.peek(1)![0]!;
    switch (type) {
      case 0: { // FramebufferUpdate
        const b = this.server.peek(4);
        if (!b) return 'wait';
        this.pass(out, 4);
        this.rectsLeft = u16(b, 2);
        this.sStep = { s: 'rect' };
        return 'go';
      }
      case 1: this.sStep = { s: 'colourMap' }; return 'go';
      case 2: this.pass(out, 1); return 'go'; // Bell
      case 3: this.sStep = { s: 'cut' }; return 'go';
      case 150: this.pass(out, 1); return 'go'; // EndOfContinuousUpdates
      case 248: this.sStep = { s: 'fence' }; return 'go';
      default:
        this.end(out, 1011, `display stream: server message type ${type} is not followed here`);
        return 'go';
    }
  }

  private serverRect(out: RfbOut): 'go' | 'wait' {
    if (this.rectsLeft === 0) { this.sStep = { s: 'msg' }; return 'go'; }
    const b = this.server.peek(12);
    if (!b) return 'wait';
    const w = u16(b, 4), h = u16(b, 6), enc = s32(b, 8);
    this.pass(out, 12);
    this.rectsLeft--;
    const bpp = bytesPP(this.pf);
    switch (enc) {
      case ENC.raw: this.skip = w * h * bpp; return 'go';
      case ENC.copyRect: this.skip = 4; return 'go';
      case ENC.rre: this.sStep = { s: 'rre' }; return 'go';
      case ENC.zrle: this.sStep = { s: 'len4' }; return 'go';
      case ENC.tight: this.sStep = { s: 'tight', w, h }; return 'go';
      case ENC.cursor: this.skip = w * h * bpp + Math.floor((w + 7) / 8) * h; return 'go';
      case ENC.desktopSize: this.fb = { w, h }; return 'go';
      case ENC.extDesktopSize: this.fb = { w, h }; this.sStep = { s: 'extDesktop' }; return 'go';
      case ENC.lastRect: this.rectsLeft = 0; return 'go';
      case ENC.desktopName: this.sStep = { s: 'len4' }; return 'go';
      default:
        this.end(out, 1011, `display stream: encoding ${enc} is not followed here`);
        return 'go';
    }
  }

  /** Tight (RFB 7.7.4 as TigerVNC writes it): a control byte, then fill, JPEG or basic data. */
  private tight(out: RfbOut, w: number, h: number): 'go' | 'wait' {
    const b = this.server.peek(1);
    if (!b) return 'wait';
    const ctl = b[0]! >> 4;
    this.pass(out, 1);
    if (ctl === 0x08) { this.skip = tightPP(this.pf); this.sStep = { s: 'rect' }; return 'go'; }
    if (ctl === 0x09) { this.sStep = { s: 'tightData', size: Infinity }; return 'go'; }
    if ((ctl & 0x08) === 0) {
      if (ctl & 0x04) { this.sStep = { s: 'tightFilter', w, h, ctl }; return 'go'; }
      return this.tightBasic(out, w, h, 0);
    }
    this.end(out, 1011, `display stream: Tight compression ${ctl} is not followed here`);
    return 'go';
  }

  private tightBasic(out: RfbOut, w: number, h: number, filter: number): 'go' {
    if (filter === 1) { this.sStep = { s: 'tightPalette', w, h }; return 'go'; }
    if (filter === 0 || filter === 2) { this.sStep = { s: 'tightData', size: w * h * tightPP(this.pf) }; return 'go'; }
    this.end(out, 1011, `display stream: Tight filter ${filter} is not followed here`);
    return 'go';
  }

  /** Under 12 bytes raw; otherwise a compact length (1 to 3 bytes) and that many (zlib or JPEG). */
  private tightData(out: RfbOut, size: number): 'go' | 'wait' {
    if (size === 0) { this.sStep = { s: 'rect' }; return 'go'; }
    if (size < 12) { this.skip = size; this.sStep = { s: 'rect' }; return 'go'; }
    const a = this.server.peek(1);
    if (!a) return 'wait';
    let n = 1, len = a[0]! & 0x7f;
    if (a[0]! & 0x80) {
      const b = this.server.peek(2);
      if (!b) return 'wait';
      n = 2; len |= (b[1]! & 0x7f) << 7;
      if (b[1]! & 0x80) {
        const c = this.server.peek(3);
        if (!c) return 'wait';
        n = 3; len |= c[2]! << 14;
      }
    }
    this.pass(out, n);
    this.skip = len;
    this.sStep = { s: 'rect' };
    return 'go';
  }
}

/** The bytes of a WebSocket message, whatever Bun handed over. */
export const bytesOf = (m: string | Buffer | ArrayBuffer | Uint8Array): Uint8Array =>
  typeof m === 'string' ? new TextEncoder().encode(m) : m instanceof ArrayBuffer ? new Uint8Array(m) : new Uint8Array(m.buffer, m.byteOffset, m.byteLength);

export { concat as concatBytes };
