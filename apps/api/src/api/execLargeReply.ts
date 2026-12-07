// /exec's answer for a reply over 16 MiB (an org with execOutputMaxMiB,
// invmAgent.ts execInvmLargeReply). The small path parses the guest's JSON and
// re-serializes it with c.json; for a 171 MiB reply that peaked at 707 MiB of
// RSS. A large reply is instead passed through as it arrives, never held whole:
//
//   {"result":<the guest's reply, byte for byte>,"error":...,"timeout_ms":...}
//
// which is the same JSON value c.json({ result, error, ...clamp }) writes (key
// order included); only string escapes may be spelled differently. The prefix
// goes out when the reply's head has been read, its body chunk by chunk as the
// client takes it (ReplyPipe: pulled, so a slow client slows the host and the
// guest down rather than filling a buffer), and the tail once the reply has
// ended and its `ok` and `error` are known.
//
// The reply is the guest's, and an org's guest can be anything, so it is held
// to what the guest agent writes (json.Marshal of a flat struct) before a byte
// of it is passed on: ExecReplyScanner reads each chunk as it arrives, once, in
// O(n) with no allocation per byte, and refuses (ExecReplyInvalid, a 502 that
// is never parsed) anything else:
//
//   - not one flat object: a nested object or array, trailing bytes, a cut-off;
//   - more than MAX_MEMBERS members (an exec reply has at most 8; 190 MiB of
//     `,"a":1` members blocked the event loop 13.8 s through a per-member parse);
//   - a string with a raw control byte, a malformed escape or invalid UTF-8
//     (a raw newline made an unparseable 200; an invalid byte breaks a strict
//     reader such as Python's json.loads on bytes);
//   - a key, a literal or the `error` string past its small bound.
//
// A reply that turns invalid or is cut after the 200 has gone out cannot be
// answered any more: the client's connection is aborted (ExecReplyCut,
// ExecReplyInvalid), so it never reads JSON that looks whole.
//
// Only `ok` and `error` are read out (the answer's `error` member), keys
// decoded first as JSON.parse would ("\u006fk" is ok). Nothing larger than
// MAX_ERROR_BYTES is ever parsed.

import { EXEC_REPLY_MIN_BYTES_PER_S, EXEC_REPLY_RATE_WINDOW_MS } from '../execReplyLimits';

/** Members a reply may have. The guest's exec reply has at most 8 (main.go resp). */
const MAX_MEMBERS = 32;
const MAX_KEY_BYTES = 64;
const MAX_LITERAL_BYTES = 32;
/** The `error` member is parsed (the answer repeats it); a real one is a line or two. */
const MAX_ERROR_BYTES = 64 * 1024;

/** The command ran, and its reply is not a well-formed exec reply; nothing of it is passed on. */
export class ExecReplyInvalid extends Error {
  readonly code = 'exec_reply_invalid';
  constructor(public readonly reason: string) {
    super(`the sandbox's reply is not a well-formed exec result (${reason})`);
    this.name = 'ExecReplyInvalid';
  }
}

/**
 * The command ran, and its reply was cut off on the way (the guest or the host
 * went away, the connection broke, or the client did). Never sent again: the
 * command would run twice.
 */
export class ExecReplyCut extends Error {
  readonly code = 'exec_reply_cut';
  constructor(message: string) {
    super(message);
    this.name = 'ExecReplyCut';
  }
}

export type ExecReplyHead = { ok: unknown; error: unknown };

const enum S {
  BeforeObject, FirstKeyOrEnd, BeforeKey, Key, AfterKey, BeforeValue, Str, Literal, AfterValue, Done,
}

const isWs = (b: number) => b === 0x20 || b === 0x0a || b === 0x0d || b === 0x09;
const isHex = (b: number) => (b >= 0x30 && b <= 0x39) || (b >= 0x41 && b <= 0x46) || (b >= 0x61 && b <= 0x66);
const LITERAL = /^(?:true|false|null|-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?)$/;
const KEY_OK = 'ok';
const KEY_ERROR = 'error';

/**
 * Validates one exec reply pushed in chunks, and reads its `ok` and `error`.
 * push() never throws; finish() returns the head or throws ExecReplyInvalid.
 */
export class ExecReplyScanner {
  private s = S.BeforeObject;
  private failed: string | null = null;
  private members = 0;
  /** Inside a string: an escape is open (1), or this many \u hex digits are still due (2..5 = 4..1 left). */
  private esc = 0;
  /** Inside a string: UTF-8 continuation bytes still due, and the range the next one must be in. */
  private u8need = 0;
  private u8lo = 0x80;
  private u8hi = 0xbf;
  private inKey = false;
  private key: number[] = [];
  private keyName = '';
  private lit: number[] = [];
  private capture: Uint8Array[] | null = null;
  /** Bytes of the current string so far, its quotes not counted. */
  private strBytes = 0;
  private head: ExecReplyHead = { ok: undefined, error: undefined };

  private fail(why: string) { if (!this.failed) this.failed = why; }

  push(c: Uint8Array): void {
    const n = c.length;
    let i = 0;
    while (i < n && !this.failed) {
      const b = c[i];
      switch (this.s) {
        case S.BeforeObject:
          if (isWs(b)) { i++; break; }
          if (b !== 0x7b) { this.fail('not an object'); break; }
          this.s = S.FirstKeyOrEnd; i++; break;
        case S.FirstKeyOrEnd:
        case S.BeforeKey:
          if (isWs(b)) { i++; break; }
          if (b === 0x7d && this.s === S.FirstKeyOrEnd) { this.s = S.Done; i++; break; }
          if (b !== 0x22) { this.fail('a member name was expected'); break; }
          if (++this.members > MAX_MEMBERS) { this.fail(`more than ${MAX_MEMBERS} members`); break; }
          this.openString(true); i++; break;
        case S.AfterKey:
          if (isWs(b)) { i++; break; }
          if (b !== 0x3a) { this.fail('":" was expected'); break; }
          this.s = S.BeforeValue; i++; break;
        case S.BeforeValue:
          if (isWs(b)) { i++; break; }
          if (b === 0x22) { this.openString(false); i++; break; }
          if (b === 0x7b || b === 0x5b) { this.fail('a nested object or array'); break; }
          this.s = S.Literal; this.lit.length = 0; break;
        case S.Literal:
          if (isWs(b) || b === 0x2c || b === 0x7d) { this.endLiteral(); break; }
          if (this.lit.length >= MAX_LITERAL_BYTES) { this.fail('a literal is too long'); break; }
          this.lit.push(b); i++; break;
        case S.AfterValue:
          if (isWs(b)) { i++; break; }
          if (b === 0x2c) { this.s = S.BeforeKey; i++; break; }
          if (b === 0x7d) { this.s = S.Done; i++; break; }
          this.fail('"," or "}" was expected'); break;
        case S.Done:
          if (isWs(b)) { i++; break; }
          this.fail('bytes after the object'); break;
        case S.Key:
        case S.Str:
          i = this.string(c, i);
          break;
      }
    }
  }

  /** One run of a string (key or value) from `i`; returns where it stopped. */
  private string(c: Uint8Array, i: number): number {
    const n = c.length;
    const from = i;
    while (i < n) {
      if (this.esc === 1) {
        const b = c[i];
        if (b === 0x75) this.esc = 5;
        else if (b === 0x22 || b === 0x5c || b === 0x2f || b === 0x62 || b === 0x66 || b === 0x6e || b === 0x72 || b === 0x74) this.esc = 0;
        else { this.fail('a malformed escape'); return n; }
        i++; continue;
      }
      if (this.esc > 1) {
        if (!isHex(c[i])) { this.fail('a malformed \\u escape'); return n; }
        this.esc = this.esc === 2 ? 0 : this.esc - 1;
        i++; continue;
      }
      if (this.u8need > 0) {
        const b = c[i];
        if (b < this.u8lo || b > this.u8hi) { this.fail('invalid UTF-8 in a string'); return n; }
        this.u8need--; this.u8lo = 0x80; this.u8hi = 0xbf;
        i++; continue;
      }
      // The hot loop: printable ASCII but a quote or a backslash.
      let d = 0;
      while (i < n) {
        d = c[i];
        if (d === 0x22 || d === 0x5c || d < 0x20 || d >= 0x80) break;
        i++;
      }
      if (i >= n) break;
      if (d >= 0x80) {
        // A UTF-8 lead byte (RFC 3629): no overlong forms, no surrogates, nothing past U+10FFFF.
        if (d >= 0xc2 && d <= 0xdf) { this.u8need = 1; }
        else if (d === 0xe0) { this.u8need = 2; this.u8lo = 0xa0; }
        else if ((d >= 0xe1 && d <= 0xec) || d === 0xee || d === 0xef) { this.u8need = 2; }
        else if (d === 0xed) { this.u8need = 2; this.u8hi = 0x9f; }
        else if (d === 0xf0) { this.u8need = 3; this.u8lo = 0x90; }
        else if (d >= 0xf1 && d <= 0xf3) { this.u8need = 3; }
        else if (d === 0xf4) { this.u8need = 3; this.u8hi = 0x8f; }
        else { this.fail('invalid UTF-8 in a string'); return n; }
        i++; continue;
      }
      if (d < 0x20) { this.fail('a raw control byte in a string'); return n; }
      if (d === 0x5c) { this.esc = 1; i++; continue; }
      this.keep(c, from, i);   // the closing quote is at i
      if (!this.failed) this.closeString();
      return i + 1;
    }
    this.keep(c, from, n);
    return n;
  }

  /** The current string's bytes from..to: counted, and kept for a member name or the `error` value. */
  private keep(c: Uint8Array, from: number, to: number) {
    if (to <= from) return;
    this.strBytes += to - from;
    if (this.inKey) {
      if (this.key.length + (to - from) > MAX_KEY_BYTES) { this.fail('a member name is too long'); return; }
      for (let k = from; k < to; k++) this.key.push(c[k]);
      return;
    }
    if (!this.capture) return;
    if (this.strBytes > MAX_ERROR_BYTES) { this.fail('the error member is too long'); return; }
    this.capture.push(c.slice(from, to));
  }

  private openString(inKey: boolean) {
    this.s = inKey ? S.Key : S.Str;
    this.inKey = inKey;
    this.strBytes = 0;
    this.key.length = 0;
    this.capture = !inKey && this.keyName === KEY_ERROR ? [] : null;
  }

  private closeString() {
    if (this.inKey) {
      // Decoded as JSON.parse would: an escaped "\u006fk" is the key ok. At
      // most MAX_KEY_BYTES of bytes already validated, so this cannot throw.
      try { this.keyName = JSON.parse(`"${new TextDecoder().decode(new Uint8Array(this.key))}"`); }
      catch { this.fail('a malformed member name'); return; }
      this.s = S.AfterKey;
      return;
    }
    if (this.keyName === KEY_ERROR) {
      const all = new Uint8Array(this.strBytes + 2);
      all[0] = 0x22;
      let o = 1;
      for (const p of this.capture!) { all.set(p, o); o += p.length; }
      all[o] = 0x22;
      try { this.head.error = JSON.parse(new TextDecoder().decode(all)); } catch { this.fail('the error member is not a string'); }
    } else if (this.keyName === KEY_OK) {
      this.head.ok = this.strBytes > 0 ? 'x' : '';   // as truthy as the string is
    }
    this.capture = null;
    this.s = S.AfterValue;
  }

  private endLiteral() {
    const t = String.fromCharCode(...this.lit);
    if (!LITERAL.test(t)) { this.fail('a malformed literal'); return; }
    if (this.keyName === KEY_OK) this.head.ok = JSON.parse(t);
    else if (this.keyName === KEY_ERROR) this.head.error = JSON.parse(t);
    this.s = S.AfterValue;
  }

  /** Throws ExecReplyInvalid as soon as a pushed chunk has made the reply invalid. */
  check(): void {
    if (this.failed) throw new ExecReplyInvalid(this.failed);
  }

  /** The reply's `ok` and `error`, once every byte has been pushed. */
  finish(): ExecReplyHead {
    if (!this.failed && this.s === S.Literal) this.endLiteral();
    if (!this.failed && this.s !== S.Done) this.fail('cut off');
    if (this.failed) throw new ExecReplyInvalid(this.failed);
    return this.head;
  }
}

/** Scan a whole reply at once (tests, and a caller that has it in one buffer). */
export function scanExecReply(json: Uint8Array): ExecReplyHead {
  const s = new ExecReplyScanner();
  s.push(json);
  return s.finish();
}

/** The answer's opening, before the guest's reply. */
export const ANSWER_PREFIX = new TextEncoder().encode('{"result":');

/**
 * The answer's close, after the guest's reply: c.json({ result, error:
 * result.ok ? undefined : result.error, ...extra }) drops undefined members.
 */
export function answerTail(head: ExecReplyHead, extra: Record<string, unknown>): Uint8Array {
  let tail = '';
  if (!head.ok && head.error !== undefined) tail += `,"error":${JSON.stringify(head.error)}`;
  for (const [k, v] of Object.entries(extra)) if (v !== undefined) tail += `,${JSON.stringify(k)}:${JSON.stringify(v)}`;
  return new TextEncoder().encode(`${tail}}`);
}

/** How much a window may fall short of the floor: the bytes Bun's sink pulls ahead in one burst. */
const RATE_SLACK_BYTES = 4 * 1024 * 1024;

type RateOpts = { minBytesPerS?: number; windowMs?: number; now?: () => number; timer?: boolean };

/**
 * The minimum rate a client reads a large reply at. A client that takes too
 * little over EXEC_REPLY_RATE_WINDOW_MS (or nothing: gone, or a response built
 * and never sent) gets `onSlow` once; the caller cuts the response, which
 * stops the host and the guest too.
 *
 * "Too little" is the floor (EXEC_REPLY_MIN_BYTES_PER_S) over the window less
 * a slack of RATE_SLACK_BYTES (at most half of it): Bun's sink pulls in bursts
 * of a few MiB and then waits for the socket, so a window can end just before
 * a burst. At the defaults a client is cut below 26 MiB in 30 s, about
 * 0.87 MiB/s sustained; one reading at 1 MiB/s, in bursts, is never cut.
 */
export class RateWatch {
  private sent = 0;
  private marks: Array<[number, number]> = [];
  private timer: ReturnType<typeof setInterval> | undefined;
  private readonly min: number;
  private readonly windowMs: number;
  private readonly now: () => number;
  private stopped = false;

  constructor(private onSlow: () => void, opts: RateOpts = {}) {
    this.min = opts.minBytesPerS ?? EXEC_REPLY_MIN_BYTES_PER_S;
    this.windowMs = opts.windowMs ?? EXEC_REPLY_RATE_WINDOW_MS;
    this.now = opts.now ?? Date.now;
    this.marks.push([this.now(), 0]);
    if (opts.timer !== false) {
      this.timer = setInterval(() => this.check(), Math.max(20, Math.floor(this.windowMs / 6)));
      this.timer.unref?.();
    }
  }

  /** `n` more bytes taken by the client. */
  add(n: number): void { this.sent += n; }

  /** One look at the rate (the timer's tick; a test calls it with its own clock). */
  check(): void {
    if (this.stopped) return;
    const now = this.now();
    this.marks.push([now, this.sent]);
    // marks[0] becomes the newest mark at least a window old.
    while (this.marks.length > 1 && now - this.marks[1][0] >= this.windowMs) this.marks.shift();
    const [t0, s0] = this.marks[0];
    if (now - t0 < this.windowMs) return;
    const due = (this.min * (now - t0)) / 1000;
    if (this.sent - s0 < due - Math.min(RATE_SLACK_BYTES, due / 2)) {
      this.stop();
      this.onSlow();
    }
  }

  /** No more watching. Idempotent. */
  stop(): void {
    this.stopped = true;
    clearInterval(this.timer);
  }
}

/** A large reply as it arrives (invmAgent.ts StreamedExecReply's shape, without the import). */
export type ReplySource = { body: ReadableStream<Uint8Array>; head: Promise<ExecReplyHead> };

/**
 * One large reply on its way to the client: the prefix, then the reply's
 * chunks as `next()` is called (each read from the host only then), then the
 * tail. A client slower than the floor gets `onSlow`; `cancel()` stops the
 * reply at its source (the fetch to the host, so the host and the guest stop).
 */
export class ReplyPipe {
  private stage = 0;
  private reader: { read(): Promise<{ done: boolean; value?: Uint8Array }>; cancel(reason?: unknown): Promise<void> };
  private watch: RateWatch;

  constructor(private reply: ReplySource, private extra: Record<string, unknown>, onSlow: () => void, opts?: RateOpts) {
    this.reader = reply.body.getReader();
    this.watch = new RateWatch(onSlow, opts);
  }

  /** The next bytes for the client, or null once the answer is whole. Throws when the reply was cut or turned invalid. */
  async next(): Promise<Uint8Array | null> {
    if (this.stage === 0) { this.stage = 1; this.watch.add(ANSWER_PREFIX.length); return ANSWER_PREFIX; }
    if (this.stage === 1) {
      const { value, done } = await this.reader.read();
      if (!done && value) { this.watch.add(value.length); return value; }
      this.stage = 2;
      const tail = answerTail(await this.reply.head, this.extra);
      this.watch.add(tail.length);
      return tail;
    }
    this.watch.stop();
    return null;
  }

  /** Stop: the reply's source is cancelled (the host and the guest stop sending). Idempotent. */
  cancel(reason?: unknown): void {
    this.watch.stop();
    this.reader.cancel(reason).catch(() => {});
  }
}

/**
 * The response body of a large reply on the synchronous path: a ReplyPipe,
 * one piece per pull. `settle` runs exactly once: false once the answer is
 * whole, true when the client cancels, reads too slowly, or the reply was cut
 * or turned invalid (the stream then errors, which aborts the response).
 */
export function largeReplyBody(
  reply: ReplySource, extra: Record<string, unknown>, settle: (failed: boolean) => void, opts?: RateOpts,
  /** Handed a function that cuts the response (the drain's). */
  expose?: (cut: (reason: Error) => void) => void,
): ReadableStream<Uint8Array> {
  let settled = false;
  let ctrl: ReadableStreamDefaultController<Uint8Array> | null = null;
  const finish = (failed: boolean) => {
    if (settled) return;
    settled = true;
    try { settle(failed); } catch (e) { console.error('[exec] large reply settle threw:', (e as Error)?.stack ?? e); }
  };
  const pipe = new ReplyPipe(reply, extra, () => {
    pipe.cancel(new Error('the client read below the minimum rate'));
    try { ctrl?.error(new Error('the client read the exec reply below the minimum rate')); } catch { /* already over */ }
    finish(true);
  }, opts);
  expose?.((reason) => {
    if (settled) return;
    pipe.cancel(reason);
    try { ctrl?.error(reason); } catch { /* already over */ }
    finish(true);
  });
  return new ReadableStream<Uint8Array>({
    start(c) { ctrl = c; },
    async pull(c) {
      try {
        const v = await pipe.next();
        if (settled) return;
        if (v) c.enqueue(v);
        else { c.close(); finish(false); }
      } catch (e) {
        pipe.cancel(e);
        try { c.error(e); } catch { /* already over */ }
        finish(true);
      }
    },
    cancel(reason) { pipe.cancel(reason); finish(true); },
  }, { highWaterMark: 0 });
}
