// Managed processes — a process that outlives the call that started it.
//
// `exec()` SIGKILLs its process group the moment the RPC returns, so anything
// you wanted to keep (a dev server, a build, a REPL) has to be daemonized by
// hand — after which its output goes nowhere the API can reach and its exit
// code is lost. A managed process is owned by the in-VM agent's registry
// instead of by a socket: `start()` returns in milliseconds, the process keeps
// running, output accumulates in a bounded ring buffer, and every read is by
// ABSOLUTE byte offset — so a client that crashes, redeploys or roams networks
// resumes exactly where it stopped instead of re-reading or losing a window.
//
//   const p = await sbx.process.start({ cmd: ['npm', 'run', 'dev'], cwd: '/app' });
//   for await (const ev of p.stream()) {
//     if (ev.type === 'stdout') process.stdout.write(ev.text);
//     if (ev.type === 'gap')    console.warn(`… ${ev.dropped} bytes dropped …`);
//     if (ev.type === 'exit')   console.log('exit', ev.exit_code);
//   }
//
// Wire contract: docs/internal/guest-proc-protocol.md. Everything here is a
// typed pass-through to one REST route; the guest owns the semantics.
//
// COMPATIBILITY: a guest whose in-VM agent predates managed processes answers
// 409 `managed_procs_unsupported` on every verb (see
// isManagedProcessesUnsupported below). That is a template that needs
// rebuilding, not an outage — `exec()` is unaffected on the same box.

import {
  PlatinumError, PlatinumTimeoutError, PlatinumConnectionError,
  errorFromResponse,
} from './errors.js';
// Type-only: keeps this module out of a runtime import cycle with index.ts,
// which imports SandboxProcesses as a value.
import type { Platinum } from './index.js';
import { resourceIdSegment } from './resource-id.js';

// ───────────────────────── types ─────────────────────────

/** Signal names the API accepts by name (it also takes a raw number, and the
 *  bare form without the `SIG` prefix). Linux amd64/arm64 share these numbers
 *  and the guest is Linux-only, so the table is never wrong for the platform it
 *  runs on. */
export type ProcessSignalName =
  | 'SIGHUP' | 'SIGINT' | 'SIGQUIT' | 'SIGILL' | 'SIGABRT' | 'SIGFPE' | 'SIGKILL'
  | 'SIGUSR1' | 'SIGSEGV' | 'SIGUSR2' | 'SIGPIPE' | 'SIGALRM' | 'SIGTERM'
  | 'SIGCHLD' | 'SIGCONT' | 'SIGSTOP' | 'SIGTSTP' | 'SIGWINCH';

/** A signal, by number (15) or by name ('SIGTERM'). */
export type ProcessSignal = number | ProcessSignalName;

/** One registry record, exactly as `GET /processes` reports it — wire field
 *  names are kept so this can be diffed against the protocol doc line for line.
 *
 *  `exit_code` is MEANINGLESS while `running` is true: the guest sends 0 for a
 *  live process, not null, so branch on `running` first. `timed_out` means the
 *  PROCESS hit its own `timeoutMs` deadline and was SIGKILLed — it is not the
 *  same thing as a wait that gave up (see `wait_timed_out`). */
export interface ManagedProcess {
  handle: string;
  pid: number;
  cmd: string[];
  /** Unix seconds. */
  started_at: number;
  running: boolean;
  exit_code: number;
  /** WHICH signal killed the process — the wire field `signal`, NOT an
   *  `AbortSignal` (the `signal` in this SDK's option bags is that other thing;
   *  this one is a number, and it is a result, never a request).
   *
   *  PRESENT ONLY FOR A SIGNAL DEATH, absent otherwise. That is not laziness
   *  about defaults: 0 is not a signal any process can be killed by, so absent
   *  and 0 would mean the same thing, and omitting it loses nothing while
   *  keeping `signal !== undefined` an honest test for "killed".
   *
   *  It saves you reversing the 128+N arithmetic in `exit_code` — but the real
   *  reason it exists is that the arithmetic is AMBIGUOUS. A process that calls
   *  `exit(143)` and a process killed by SIGTERM both report `exit_code: 143`,
   *  and only this field tells them apart:
   *
   *      p.exit_code === 143 && p.signal === 15        // SIGTERMed
   *      p.exit_code === 143 && p.signal === undefined // it chose to exit 143 */
  signal?: number;
  /** Unix seconds; 0 while running. */
  exited_at: number;
  pty: boolean;
  timed_out: boolean;
  /** Total bytes the process has written, ever — not what is still buffered. */
  stdout_len: number;
  stderr_len: number;
  /** Only on a `info({ waitMs })` reply: the WAIT gave up and the process is
   *  still running. Deliberately not fused with `timed_out`, which would let a
   *  caller conclude a healthy long build had been killed. */
  wait_timed_out?: boolean;
}

/** One offset-addressed read of a process's output.
 *
 *  `stdout`/`stderr` are the EXACT bytes (the SDK asks the API for base64 and
 *  decodes them here); `*_text` is a UTF-8 decode of the same bytes for the
 *  common case of putting a log on a screen. Process output is arbitrary, and
 *  text decoding replaces every invalid sequence with U+FFFD — fine for a log
 *  line, silently destructive for a tarball.
 *
 *  `*_offset` are ABSOLUTE byte counts since the process started: hand them
 *  back as the next call's offsets and you continue at exactly the next byte.
 *
 *  `*_dropped` is a HOLE, not a statistic. Non-zero means the ring buffer
 *  evicted that many bytes before this read reached them, so the returned data
 *  begins at `offset + dropped` and a UI that concatenates without saying so is
 *  quietly showing a log that never existed. */
export interface ProcessLogs {
  handle: string;
  stdout: Uint8Array;
  stderr: Uint8Array;
  stdout_text: string;
  stderr_text: string;
  stdout_offset: number;
  stderr_offset: number;
  stdout_dropped: number;
  stderr_dropped: number;
  running: boolean;
  /** True only after the process exited and both output pumps reached EOF. */
  drained?: boolean;
  exit_code: number;
  /** WHICH signal killed the process, present only for a signal death — the
   *  same field, with the same contract, as `ManagedProcess.signal` (a number
   *  off the wire, not an `AbortSignal`). Absent for a normal exit, because 0
   *  is not a signal a process can be killed by, so absent and 0 would mean the
   *  same thing.
   *
   *  It is here so a caller tailing a log does not have to fetch the record to
   *  learn that `exit_code: 143` was a SIGTERM rather than a deliberate
   *  `exit(143)` — the two are indistinguishable from the code alone.
   */
  signal?: number;
  timed_out?: boolean;
}

/** What `stream()` yields. Mirrors the SSE payloads the API sends, plus the two
 *  events the SDK itself owns (`gap`, `reconnect`) because reconnection happens
 *  on this side of the wire. Switch on `type`. */
export type ProcessStreamEvent =
  /** Output. `offset` is the absolute offset of the byte AFTER this chunk — the
   *  value to hand back as `stdoutOffset`/`stderrOffset` to resume. `dropped`
   *  is non-zero only when the ring evicted bytes before this chunk (a `gap`
   *  event is emitted immediately before, in the same position in the stream). */
  | { type: 'stdout' | 'stderr'; data: Uint8Array; text: string; offset: number; dropped: number }
  /** Bytes that no longer exist: the reader fell behind the ring buffer. Emitted
   *  in the exact position the hole occupies, so an event-ordered UI can print
   *  "… N bytes dropped …" inline instead of splicing two unrelated halves of a
   *  log together. */
  | { type: 'gap'; stream: 'stdout' | 'stderr'; dropped: number; offset: number }
  /** The process exited AND its buffers were drained. Terminal — the iterator
   *  returns after this.
   *
   *  `signal` is the number of the signal that killed it and is present ONLY
   *  for a signal death (absent otherwise — 0 is not a signal a process can be
   *  killed by, so absent and 0 would mean the same thing). It is what tells a
   *  tail that `exit_code: 143` was a SIGTERM and not a program that chose to
   *  `exit(143)`; the code alone cannot say. Not to be confused with the
   *  `AbortSignal` passed in `ProcessStreamOptions.signal` — this one is a
   *  number, and it is an outcome rather than a control.
   *
   *  Same caveat as ProcessLogs.signal: the API's `exit` frame does not carry
   *  it yet, so a stream that ends is still one `info()` away from knowing how.
   *  Carried through here so that stops being true without an SDK release. */
  | { type: 'exit'; exit_code: number; signal?: number; timed_out?: boolean; stdout_offset: number; stderr_offset: number }
  /** The SDK lost the connection (or the server's per-connection cap expired)
   *  and is resuming from these offsets. No bytes are lost across it: the
   *  reconnect asks for exactly the next byte. */
  | { type: 'reconnect'; attempt: number; reason: 'max_duration' | 'disconnected'; stdout_offset: number; stderr_offset: number; error?: string }
  /** The single connection of a `reconnect: false` stream ended without the
   *  process exiting. Terminal. With reconnect on, a spent attempt budget
   *  throws PlatinumConnectionError instead (the tail is incomplete), and a
   *  server `error` frame throws PlatinumError `process_stream_error`. */
  | { type: 'end'; reason: string; stdout_offset: number; stderr_offset: number };

/** `start()` arguments. `cmd` is argv (`['npm','run','dev']`, direct execve) or
 *  a plain string (`'npm run dev'`, wrapped in `sh -c` by the API). */
export interface ProcessStartSpec extends ProcessStartOptions {
  cmd: string | string[];
}

export interface ProcessStartOptions {
  /** Working directory. Defaults to `/` in the guest; must exist. */
  cwd?: string;
  /** Extra environment, merged over the sandbox's own create-time env (request
   *  wins). Object form, not the guest's `KEY=VALUE` array — an object cannot
   *  express the one malformed entry an array can. */
  env?: Record<string, string>;
  /** Allocate a PTY. stdout and stderr are then inherently MERGED: everything
   *  arrives on stdout and stderr stays empty. Required for anything that
   *  behaves differently when it is not on a terminal (colour, progress bars,
   *  a shell's job control) and for `resize()`. */
  pty?: boolean;
  cols?: number;
  rows?: number;
  /** The PROCESS's own deadline, in ms, enforced inside the guest — after it,
   *  the process group is SIGKILLed and the record is marked `timed_out`. 0 or
   *  omitted means no deadline, which is the point of a managed process.
   *
   *  This is NOT the HTTP timeout of the start call (that is
   *  `requestTimeoutMs`). The two are easy to confuse and the failure modes are
   *  opposite: too small a value here kills a healthy build, while too small a
   *  `requestTimeoutMs` only loses the reply to a start that already happened. */
  timeoutMs?: number;
  /** Client-side deadline for THIS HTTP call. */
  requestTimeoutMs?: number;
  signal?: AbortSignal;
}

/** Per-call HTTP options, the same pair every other SDK method takes. */
export interface ProcessCallOptions {
  timeoutMs?: number;
  signal?: AbortSignal;
}

export interface ProcessLogsOptions extends ProcessCallOptions {
  /** Absolute byte offset to read from. Default 0 — which replays whatever the
   *  ring still holds, so pass back the previous reply's `stdout_offset` when
   *  you are tailing. */
  stdoutOffset?: number;
  stderrOffset?: number;
  /** Bytes per stream, default 64 KiB, hard max 4 MiB (the guest's own cap —
   *  asking for more is a 400 rather than a silent clamp). */
  limit?: number;
}

export interface ProcessStreamOptions {
  /** Resume points. Default 0 on both, which replays the buffered tail. */
  stdoutOffset?: number;
  stderrOffset?: number;
  /** Server-side cap on ONE connection, 5-1800 s (default 1800). Reaching it is
   *  not the end of the stream: with `reconnect` on, the SDK opens the next
   *  connection at the offsets it already has. */
  maxSeconds?: number;
  /** Resume after a dropped connection. Default true. Set false to get a single
   *  connection whose loss ends the iterator with an `end` event. */
  reconnect?: boolean;
  /** Consecutive failed connections before giving up with
   *  PlatinumConnectionError. Default 5 (the Python SDK's). Reset to zero by a
   *  connection that delivered output, or that the server capped after it
   *  lived at least 1 s, so a stream that flaps for hours but keeps delivering
   *  output is never abandoned; an instant, empty `end` counts as a failure. */
  maxReconnects?: number;
  /** First backoff step, doubling to 5 s. Default 250 ms. */
  reconnectDelayMs?: number;
  /** Ends the iterator cleanly (`return`, not `throw`) — this is how you stop
   *  tailing without unwinding the caller. Breaking out of the `for await` does
   *  the same thing. */
  signal?: AbortSignal;
}

export interface ProcessWaitOptions extends ProcessCallOptions {
  /** Overall deadline. Omitted means wait indefinitely, which is usually what
   *  you want for a managed process — the SDK re-issues the server-side wait in
   *  55 s slices (below the control-plane HTTP edge) rather than polling. Exceeding a deadline
   *  you DID set throws PlatinumTimeoutError and leaves the process running. */
  timeoutMs?: number;
}

/** `stdin()` result. `closed` reflects what you asked for, not a guess. */
export interface ProcessStdinResult {
  written: number;
  closed: boolean;
}

// ───────────────────────── helpers ─────────────────────────

// One slice stays below the control plane's 60 s idle-request edge. wait()
// spends a longer caller budget as consecutive slices rather than client polls.
const SERVER_MAX_WAIT_MS = 55_000;
// Server-side cap on one SSE connection, and its floor. Mirrored here so the
// SDK's own per-connection abort timer is derived from the value the server
// will actually use, not from whatever the caller typed.
const STREAM_MAX_SECONDS = 1800;
const STREAM_MIN_SECONDS = 5;
// The SDK's fetch/reader deadline sits this far above the server's cap: the
// server closes the stream itself at `max_seconds`, and this timer exists only
// to catch a connection that stalled without either side noticing.
const STREAM_GRACE_MS = 30_000;
const RECONNECT_MAX_DELAY_MS = 5_000;
// The reconnect budget and the reset rule are the Python SDK's
// (_PROC_STREAM_RECONNECTS, _PROC_STREAM_MIN_CAP_SECONDS): the same frames end
// the same way in both.
const STREAM_RECONNECTS = 5;
// How long a connection has to have lived for an empty `end` to be believed as
// the server's duration cap rather than charged to the budget.
const STREAM_MIN_CAP_MS = 1_000;

// Base64 without Buffer or atob/btoa. `Buffer` does not exist in browsers and
// atob/btoa go through a latin1 string, which is a needless copy for binary
// this SDK already has as bytes. ~20 lines is cheaper than either dependency,
// and keeps the package's zero-dependency promise on the one path where
// arbitrary process output is handled.
const B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
const B64_INV = /* @__PURE__ */ (() => {
  const t = new Int16Array(256).fill(-1);
  for (let i = 0; i < 64; i++) t[B64.charCodeAt(i)] = i;
  return t;
})();

export function base64Encode(bytes: Uint8Array): string {
  let out = '';
  for (let i = 0; i < bytes.length; i += 3) {
    const b0 = bytes[i] as number;
    const b1 = bytes[i + 1];
    const b2 = bytes[i + 2];
    out += B64[b0 >> 2];
    out += B64[((b0 & 3) << 4) | ((b1 ?? 0) >> 4)];
    out += b1 === undefined ? '=' : B64[((b1 & 15) << 2) | ((b2 ?? 0) >> 6)];
    out += b2 === undefined ? '=' : B64[b2 & 63];
  }
  return out;
}

export function base64Decode(s: string): Uint8Array {
  // Every 4 input chars yield at most 3 bytes, so this bound always holds even
  // when the input carries padding or line breaks (both simply skipped).
  const out = new Uint8Array((s.length * 3) >> 2);
  let n = 0, acc = 0, bits = 0;
  for (let i = 0; i < s.length; i++) {
    const v = B64_INV[s.charCodeAt(i) & 0xff] as number;
    if (v < 0) continue;
    acc = (acc << 6) | v;
    bits += 6;
    if (bits >= 8) { bits -= 8; out[n++] = (acc >> bits) & 0xff; }
  }
  return n === out.length ? out : out.slice(0, n);
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const safeParse = (s: string) => { try { return JSON.parse(s); } catch { return undefined; } };
const num = (v: unknown, dflt = 0): number => (typeof v === 'number' && Number.isFinite(v) ? v : dflt);

/** Did this failure mean "this sandbox's in-VM agent predates managed
 *  processes"?
 *
 *  Matched on the error CODE the API sets on every proc route, so one predicate
 *  covers all of them. It is a 409 rather than a 5xx on purpose: nothing is
 *  broken, the request reached a healthy guest that simply does not implement
 *  the verb, and the fix is rebuilding the template (or upgrading the agent in
 *  that guest). `exec()` keeps working on the same box, so this is also the
 *  right place to decide to fall back to it.
 *
 *      catch (e) { if (isManagedProcessesUnsupported(e)) return sbx.exec(cmd); } */
export function isManagedProcessesUnsupported(e: unknown): boolean {
  return e instanceof PlatinumError && e.code === 'managed_procs_unsupported';
}

/** Project one wire record. Explicit, like the SDK's other projections: a field
 *  the client does not know about never reaches the caller, and a field the
 *  server omitted comes back as its documented default rather than undefined. */
function toManagedProcess(raw: unknown): ManagedProcess {
  const r = (raw ?? {}) as Record<string, unknown>;
  return {
    handle:     typeof r.handle === 'string' ? r.handle : '',
    pid:        num(r.pid),
    cmd:        Array.isArray(r.cmd) ? r.cmd.filter((x): x is string => typeof x === 'string') : [],
    started_at: num(r.started_at),
    running:    r.running === true,
    exit_code:  num(r.exit_code),
    // Kept out of the object entirely unless the process died of a signal. The
    // guest omits the field for every other death (0 is not a killable signal,
    // so absent and 0 say the same thing) and a `signal: 0` invented here would
    // make `if (p.signal !== undefined)` true for every normal exit — turning
    // the one field that distinguishes SIGTERM from `exit(143)` into noise. A
    // literal 0 arriving from an old CP or a proxy is normalized back to absent
    // for the same reason.
    ...(num(r.signal) > 0 ? { signal: num(r.signal) } : {}),
    exited_at:  num(r.exited_at),
    pty:        r.pty === true,
    timed_out:  r.timed_out === true,
    stdout_len: num(r.stdout_len),
    stderr_len: num(r.stderr_len),
    ...(r.wait_timed_out !== undefined ? { wait_timed_out: r.wait_timed_out === true } : {}),
  };
}

// ───────────────────────── sbx.process ─────────────────────────

/**
 * `sandbox.process` — start, list and reconnect to managed processes.
 *
 * The registry lives in guest memory, which is exactly what a memory snapshot
 * captures, so managed processes survive pause/resume for free. They do NOT
 * survive a stop/start or a cold boot: handles are unique per agent boot, and a
 * handle from a previous boot reads as `process_not_found`.
 */
export class SandboxProcesses {
  constructor(
    private readonly client: Platinum,
    /** Sandbox these processes belong to. */
    public readonly sandboxId: string,
  ) {}

  private get base(): string { return `/v1/sandboxes/${resourceIdSegment(this.sandboxId, 'sandbox id')}/processes`; }

  /**
   * Start a process that keeps running after this call returns.
   *
   *     const p = await sbx.process.start({ cmd: ['npm','run','dev'], cwd: '/app' });
   *     const sh = await sbx.process.start('tail -f /var/log/app.log');
   *
   * Returns as soon as the guest has forked — milliseconds, not the process's
   * lifetime. A fork that failed (`no such file or directory`) is a 400, not a
   * bad gateway: it is the caller's argv that was wrong.
   *
   * A start whose REPLY is lost (a client-side timeout, a dropped connection)
   * may still have forked. `list()` is how you find out; the SDK deliberately
   * does not retry, because a retried start is a second process.
   */
  start(spec: ProcessStartSpec): Promise<ProcessHandle>;
  start(cmd: string | string[], opts?: ProcessStartOptions): Promise<ProcessHandle>;
  async start(a: ProcessStartSpec | string | string[], b?: ProcessStartOptions): Promise<ProcessHandle> {
    const spec: ProcessStartSpec = (typeof a === 'string' || Array.isArray(a))
      ? { ...(b ?? {}), cmd: a }
      : a;
    const body: Record<string, unknown> = { cmd: spec.cmd };
    // Optional fields are OMITTED rather than sent as undefined/null, so the
    // guest's own documented defaults (cwd `/`, no PTY, no deadline) stay the
    // single source of truth instead of being re-stated — and wrongly — here.
    if (spec.cwd !== undefined)  body.cwd  = spec.cwd;
    if (spec.env !== undefined)  body.env  = spec.env;
    if (spec.pty !== undefined)  body.pty  = spec.pty;
    if (spec.cols !== undefined) body.cols = spec.cols;
    if (spec.rows !== undefined) body.rows = spec.rows;
    if (spec.timeoutMs !== undefined) body.timeout_ms = spec.timeoutMs;
    const r = await this.client.request<{ handle: string; pid: number; pty?: boolean }>(
      'POST', this.base, body,
      { timeoutMs: spec.requestTimeoutMs, signal: spec.signal },
    );
    return new ProcessHandle(this.client, this.sandboxId, r.handle, {
      pid: num(r.pid),
      pty: r.pty === true,
    });
  }

  /**
   * Every record the registry holds, INCLUDING processes that already exited
   * but are still inside the retention window (10 minutes by default).
   *
   * That inclusion is the feature, not a leak: a client that was offline when a
   * process finished still finds its exit code and its final logs here, instead
   * of learning only that the process is gone.
   */
  async list(opts?: ProcessCallOptions): Promise<ManagedProcess[]> {
    const r = await this.client.request<{ procs?: unknown[] }>('GET', this.base, undefined, opts);
    return (r?.procs ?? []).map(toManagedProcess);
  }

  /**
   * Reconnect to a process started earlier — by this client, another client, or
   * a previous run of the same program. One round trip, and it throws
   * NotFoundError if the handle is unknown to this guest (garbage-collected
   * after the retention window, or minted before the last VM stop).
   *
   *     const p = await sbx.process.get(savedHandle);
   *     for await (const ev of p.stream({ stdoutOffset: savedOffset })) …
   */
  async get(handle: string, opts?: ProcessCallOptions): Promise<ProcessHandle> {
    const rec = await this.client.request<unknown>(
      'GET', `${this.base}/${resourceIdSegment(handle, 'process handle')}`, undefined, opts,
    );
    const p = toManagedProcess(rec);
    return new ProcessHandle(this.client, this.sandboxId, p.handle || handle, { pid: p.pid, pty: p.pty, last: p });
  }
}

// ───────────────────────── one process ─────────────────────────

/**
 * A handle on one managed process. Cheap and stateless apart from the identity
 * it was built with — construct as many as you like for the same handle, from
 * as many clients as you like; the guest's registry is the only state.
 */
export class ProcessHandle {
  /** PID inside the guest. 0 when the handle was built from a record that did
   *  not carry one. */
  readonly pid: number;
  /** Started with `pty: true`, so stdout carries the merged output and
   *  `resize()` works. */
  readonly pty: boolean;
  /** The last record this handle saw (from `get()`, `info()` or `wait()`).
   *  Never fetched implicitly — it is undefined until something asked. */
  last?: ManagedProcess;

  constructor(
    private readonly client: Platinum,
    public readonly sandboxId: string,
    /** Opaque, guest-minted (`p_<hex>`), unique per agent boot. Persist it and
     *  hand it to `sbx.process.get()` to reconnect. */
    public readonly handle: string,
    init: { pid?: number; pty?: boolean; last?: ManagedProcess } = {},
  ) {
    this.pid = init.pid ?? 0;
    this.pty = init.pty === true;
    this.last = init.last;
  }

  private get path(): string {
    return `/v1/sandboxes/${resourceIdSegment(this.sandboxId, 'sandbox id')}/processes/${resourceIdSegment(this.handle, 'process handle')}`;
  }

  /**
   * This process's registry record.
   *
   * `waitMs` blocks SERVER-side until the process exits or that many ms elapse
   * (capped at 55 s by the HTTP edge), so "tell me when it is done" is one request
   * instead of a poll loop that is both slower to notice the exit and more
   * traffic. The reply's `wait_timed_out` says the WAIT gave up; the record's
   * own `timed_out` says the PROCESS was killed by its deadline.
   */
  async info(opts?: ProcessCallOptions & { waitMs?: number }): Promise<ManagedProcess> {
    const waitMs = opts?.waitMs;
    const rec = await this.client.request<unknown>('GET', this.path, undefined, {
      query: waitMs !== undefined ? { wait_ms: waitMs } : undefined,
      // The HTTP deadline has to outlive the server-side hold, or the SDK
      // aborts a request the server was about to answer. 15 s of slack covers
      // the round trip plus the guest's own reply.
      timeoutMs: opts?.timeoutMs ?? (waitMs !== undefined ? waitMs + 15_000 : undefined),
      signal: opts?.signal,
    });
    const p = toManagedProcess(rec);
    this.last = p;
    return p;
  }

  /**
   * Read output from an absolute byte offset.
   *
   * Offsets do NOT advance implicitly: two callers tailing one process would
   * otherwise steal each other's bytes, and a retried read would skip the bytes
   * the failed one had already consumed. Pass back the `stdout_offset` /
   * `stderr_offset` you were given:
   *
   *     let at = 0;
   *     for (;;) {
   *       const l = await p.logs({ stdoutOffset: at });
   *       if (l.stdout_dropped) console.warn(`… ${l.stdout_dropped} bytes dropped …`);
   *       process.stdout.write(l.stdout_text);
   *       at = l.stdout_offset;
   *       if (!l.running) break;
   *     }
   *
   * The bytes come over the wire as base64 and are decoded here, so `stdout` is
   * byte-exact even for output that is not valid UTF-8. `stdout_text` is the
   * lossy-but-printable view of the same bytes.
   */
  async logs(opts?: ProcessLogsOptions): Promise<ProcessLogs> {
    const r = await this.client.request<Record<string, unknown>>('GET', `${this.path}/logs`, undefined, {
      query: {
        stdout_offset: opts?.stdoutOffset,
        stderr_offset: opts?.stderrOffset,
        limit: opts?.limit,
        // Always base64: the text encoding replaces every invalid sequence with
        // U+FFFD, which is fine for a log line and destructive for anything
        // else. Decoding here means the SDK is never the layer that mangled it.
        encoding: 'base64',
      },
      timeoutMs: opts?.timeoutMs,
      signal: opts?.signal,
    });
    const stdout = base64Decode(typeof r?.stdout === 'string' ? r.stdout : '');
    const stderr = base64Decode(typeof r?.stderr === 'string' ? r.stderr : '');
    const dec = new TextDecoder();
    return {
      handle:         typeof r?.handle === 'string' ? r.handle : this.handle,
      stdout,
      stderr,
      stdout_text:    dec.decode(stdout),
      stderr_text:    dec.decode(stderr),
      stdout_offset:  num(r?.stdout_offset),
      stderr_offset:  num(r?.stderr_offset),
      stdout_dropped: num(r?.stdout_dropped),
      stderr_dropped: num(r?.stderr_dropped),
      running:        r?.running === true,
      ...(r?.drained !== undefined ? { drained: r.drained === true } : {}),
      exit_code:      num(r?.exit_code),
      // Same omit-unless-signalled rule as toManagedProcess: a synthesized 0
      // would read as "killed by signal 0", which is not a thing.
      ...(num(r?.signal) > 0 ? { signal: num(r?.signal) } : {}),
      ...(r?.timed_out !== undefined ? { timed_out: r.timed_out === true } : {}),
    };
  }

  /**
   * Tail the process as an async iterator over the server's SSE stream.
   *
   *     for await (const ev of p.stream()) {
   *       if (ev.type === 'stdout') process.stdout.write(ev.text);
   *       if (ev.type === 'exit') break;
   *     }
   *
   * RECONNECTION is the whole point of the offset protocol and is handled here:
   * a dropped connection, a server that hit its per-connection cap, or a guest
   * that blinked during a resume all resume from the last offset this iterator
   * saw, so no byte is delivered twice and none is skipped. Each resume is
   * announced as a `reconnect` event rather than being invisible — a silent
   * reconnect makes a hole in a log indistinguishable from a quiet process.
   *
   * A `gap` event is emitted wherever the ring buffer evicted bytes before the
   * reader reached them. It is emitted in the position the hole occupies, so a
   * consumer that renders events in order shows the break where it happened
   * instead of splicing two unrelated halves of a log together.
   *
   * Breaking out of the loop (or aborting `opts.signal`) closes the connection
   * on the way out. That matters: an abandoned stream is a poll against the
   * guest every 100 ms for as long as the process lives.
   */
  stream(opts?: ProcessStreamOptions): AsyncGenerator<ProcessStreamEvent, void, unknown> {
    return this._stream(opts);
  }

  /**
   * Write to the process's stdin.
   *
   * A `Uint8Array` is sent byte-exact (base64), a string as UTF-8 text. In PTY
   * mode these bytes go to the PTY master, so this is also how you deliver
   * keystrokes and control characters (`p.stdin('\x03')` is ^C).
   *
   * `close: true` closes the pipe after the write, which is the only way to
   * make an EOF-terminated reader (`sort`, `cat`, a REPL fed a script) finish.
   * `data` may be empty, so "just close it" is one call — or `closeStdin()`.
   *
   * Capped at 1 MiB per call by the API: `proc_stdin` blocks in the guest until
   * the child drains the pipe, so an unbounded body is a request that parks for
   * as long as the child feels like not reading. Send more in chunks.
   */
  async stdin(data: string | Uint8Array, opts?: ProcessCallOptions & { close?: boolean }): Promise<ProcessStdinResult> {
    const binary = typeof data !== 'string';
    const body = {
      data: binary ? base64Encode(data) : data,
      encoding: binary ? 'base64' : 'utf8',
      ...(opts?.close !== undefined ? { close: opts.close } : {}),
    };
    const r = await this.client.request<{ written?: number; closed?: boolean }>(
      'POST', `${this.path}/stdin`, body, { timeoutMs: opts?.timeoutMs, signal: opts?.signal },
    );
    return { written: num(r?.written), closed: r?.closed === true };
  }

  /** Close stdin without writing anything — sugar for `stdin('', { close: true })`. */
  async closeStdin(opts?: ProcessCallOptions): Promise<ProcessStdinResult> {
    return this.stdin('', { ...opts, close: true });
  }

  /**
   * Send a signal, by number (`15`) or name (`'SIGTERM'`).
   *
   * `group` defaults to true IN THE GUEST and is only forwarded when you say
   * otherwise, so the guest stays the single source of that default. It is the
   * one that matters: signalling only the direct child leaves a shell's real
   * work running and reparented to PID 1, which looks exactly like the signal
   * having no effect.
   *
   * Signalling a process that already exited throws ConflictError
   * (`process_not_running`).
   */
  async signal(signal: ProcessSignal, opts?: ProcessCallOptions & { group?: boolean }): Promise<{ ok: boolean; signal: number }> {
    const body: Record<string, unknown> = { signal };
    if (opts?.group !== undefined) body.group = opts.group;
    const r = await this.client.request<{ ok?: boolean; signal?: number }>(
      'POST', `${this.path}/signal`, body, { timeoutMs: opts?.timeoutMs, signal: opts?.signal },
    );
    return { ok: r?.ok !== false, signal: num(r?.signal) };
  }

  /**
   * SIGKILL the process group.
   *
   * The record is RETAINED, not deleted: the final logs and the exit code stay
   * readable afterwards, which is what makes this safe to call when you are not
   * sure whether the process already finished. Idempotent — killing an exited
   * process is still a success.
   */
  async kill(opts?: ProcessCallOptions): Promise<{ ok: boolean; handle: string }> {
    const r = await this.client.request<{ ok?: boolean; handle?: string }>(
      'DELETE', this.path, undefined, opts,
    );
    return { ok: r?.ok !== false, handle: typeof r?.handle === 'string' ? r.handle : this.handle };
  }

  /**
   * Resize the terminal. PTY processes only — a non-PTY process has no window
   * size and throws ConflictError (`not_a_pty`).
   *
   * The legacy interactive path hardcodes 80x24 with no way to change it, which
   * is why a `less` or a `vim` inside it renders into the wrong box forever.
   */
  async resize(cols: number, rows: number, opts?: ProcessCallOptions): Promise<{ ok: boolean; cols: number; rows: number }> {
    const r = await this.client.request<{ ok?: boolean; cols?: number; rows?: number }>(
      'POST', `${this.path}/resize`, { cols, rows }, opts,
    );
    return { ok: r?.ok !== false, cols: num(r?.cols, cols), rows: num(r?.rows, rows) };
  }

  /**
   * Block until the process exits, and return its final record.
   *
   * The wait happens SERVER-side in 55 s slices (below the HTTP edge), not as
   * a client poll loop: an hour-long build costs about 66 requests and the exit is
   * noticed the instant it happens. With no `timeoutMs` this waits
   * indefinitely, which is the normal thing to want from a managed process; a
   * `timeoutMs` you do set throws PlatinumTimeoutError and leaves the process
   * RUNNING (nothing is killed by giving up on the wait — use `kill()` for
   * that).
   */
  async wait(opts?: ProcessWaitOptions): Promise<ManagedProcess> {
    const deadline = opts?.timeoutMs !== undefined ? Date.now() + opts.timeoutMs : undefined;
    for (;;) {
      const remaining = deadline === undefined ? SERVER_MAX_WAIT_MS : deadline - Date.now();
      // Always at least one round trip, even with timeoutMs <= 0 — same
      // contract as waitState(): a caller that asked "is it done" gets an
      // answer, not an instant timeout on a process that already exited.
      const waitMs = Math.max(0, Math.min(SERVER_MAX_WAIT_MS, remaining));
      const rec = await this.info({ waitMs, signal: opts?.signal });
      if (!rec.running) return rec;
      if (deadline !== undefined && Date.now() >= deadline) {
        throw new PlatinumTimeoutError(rec,
          `timeout waiting for process ${this.handle} to exit after ${opts?.timeoutMs}ms (it is still running)`);
      }
    }
  }

  // ─────────────── SSE reader behind stream() ───────────────

  private async *_stream(opts?: ProcessStreamOptions): AsyncGenerator<ProcessStreamEvent, void, unknown> {
    const maxSeconds = Math.max(STREAM_MIN_SECONDS, Math.min(opts?.maxSeconds ?? STREAM_MAX_SECONDS, STREAM_MAX_SECONDS));
    const wantReconnect = opts?.reconnect !== false;
    const maxReconnects = opts?.maxReconnects ?? STREAM_RECONNECTS;
    const baseDelay = opts?.reconnectDelayMs ?? 250;
    let stdoutOffset = Math.max(0, Math.trunc(opts?.stdoutOffset ?? 0));
    let stderrOffset = Math.max(0, Math.trunc(opts?.stderrOffset ?? 0));
    // One decoder per stream, carried ACROSS reconnects on purpose: a resume
    // asks for exactly the next byte, so a multi-byte character split over the
    // seam decodes correctly. They are reset only where bytes are genuinely
    // missing (a `gap`), because feeding a decoder the far side of a hole would
    // corrupt the first character after it.
    let outDec = new TextDecoder();
    let errDec = new TextDecoder();
    let failures = 0;

    for (;;) {
      if (opts?.signal?.aborted) return;
      let reason: 'max_duration' | 'disconnected' | null = null;
      let error: string | undefined;
      // "This connection DELIVERED something": what clears the budget and what
      // makes a duration cap believable. Same rule as the Python SDK.
      let progressed = false;

      // `yield*` would hide the connection's outcome, so the inner reader hands
      // back a verdict and this loop owns every decision about continuing.
      const startedAt = Date.now();
      const conn = this._connect(stdoutOffset, stderrOffset, maxSeconds, opts?.signal);
      try {
        for await (const frame of conn) {
          if (frame.event === 'stdout' || frame.event === 'stderr') {
            progressed = true;
            const isOut = frame.event === 'stdout';
            const dropped = num(frame.data?.dropped);
            const offset = num(frame.data?.offset);
            // Where the hole starts: the offset we ASKED from. The ring evicted
            // `dropped` bytes beginning there, so the chunk that follows begins
            // at `prev + dropped` and ends at the chunk's own `offset`.
            const prev = isOut ? stdoutOffset : stderrOffset;
            if (dropped > 0) {
              // The hole comes first, then the bytes that follow it — the same
              // order they occupy in the process's real output.
              if (isOut) outDec = new TextDecoder(); else errDec = new TextDecoder();
              yield { type: 'gap', stream: frame.event, dropped, offset: prev };
            }
            const bytes = base64Decode(typeof frame.data?.data === 'string' ? frame.data.data : '');
            if (isOut) stdoutOffset = offset || stdoutOffset;
            else stderrOffset = offset || stderrOffset;
            yield {
              type: frame.event,
              data: bytes,
              // `{ stream: true }` so a UTF-8 character split across two SSE
              // frames is not turned into two U+FFFDs — the trailing bytes are
              // held until the next frame completes the character.
              text: (isOut ? outDec : errDec).decode(bytes, { stream: true }),
              offset,
              dropped,
            };
          } else if (frame.event === 'exit') {
            stdoutOffset = num(frame.data?.stdout_offset, stdoutOffset);
            stderrOffset = num(frame.data?.stderr_offset, stderrOffset);
            yield {
              type: 'exit',
              exit_code: num(frame.data?.exit_code),
              // Omitted unless the process was signalled — see ManagedProcess.
              ...(num(frame.data?.signal) > 0 ? { signal: num(frame.data.signal) } : {}),
              ...(frame.data?.timed_out !== undefined ? { timed_out: frame.data.timed_out === true } : {}),
              stdout_offset: stdoutOffset,
              stderr_offset: stderrOffset,
            };
            return;
          } else if (frame.event === 'end') {
            // The server's per-connection cap, not the end of the process. Its
            // offsets are authoritative — take them before resuming.
            stdoutOffset = num(frame.data?.stdout_offset, stdoutOffset);
            stderrOffset = num(frame.data?.stderr_offset, stderrOffset);
            reason = 'max_duration';
            break;
          } else if (frame.event === 'error') {
            // The control plane already retried this five times before saying
            // so; a sixth from out here would just be slower. Surfaced as a
            // typed throw rather than a quiet end, because the caller's tail is
            // now incomplete and it has to know.
            throw new PlatinumError(0, frame.data,
              `process stream failed: ${typeof frame.data?.error === 'string' ? frame.data.error : 'the guest agent stopped answering'}`,
              'process_stream_error');
          }
        }
        if (reason === null) reason = 'disconnected';
      } catch (e) {
        if (opts?.signal?.aborted) return;
        // A 404/409/400 is an answer, not a blip: the process is gone, the
        // sandbox is not running, or the guest is too old. Retrying any of them
        // is a loop that cannot succeed. Only transport failures and 5xx (but
        // not 501) are worth resuming.
        if (!isResumable(e)) throw e;
        reason = 'disconnected';
        error = e instanceof Error ? e.message : String(e);
      }

      // A caller abort closes the connection from the inside, which looks
      // exactly like a dropped socket from out here. Checked before the resume
      // decision so aborting mid-stream ends the iterator instead of announcing
      // a reconnect nobody asked for.
      if (opts?.signal?.aborted) return;

      // A believable cap (`end` after output, or after the connection lived
      // STREAM_MIN_CAP_MS) is a continuation, not a failure, so a stream that
      // runs for days across many `max_seconds` boundaries never exhausts the
      // budget; any connection that delivered output clears it. A drop, or an
      // `end` that came back instantly and empty (a misconfigured cap, a proxy
      // synthesizing the frame), spends it.
      const elapsed = Date.now() - startedAt;
      const cappedOk = reason === 'max_duration' && (progressed || elapsed >= STREAM_MIN_CAP_MS);
      if (progressed || cappedOk) failures = 0;
      else failures++;
      if (!wantReconnect) {
        yield {
          type: 'end',
          reason: reason === 'max_duration' ? 'max_duration' : (error ?? 'disconnected'),
          stdout_offset: stdoutOffset,
          stderr_offset: stderrOffset,
        };
        return;
      }
      if (failures > maxReconnects) {
        // Thrown, never a quiet `end`: the caller's tail is incomplete and the
        // process may still be running.
        const why = error ?? (reason === 'max_duration' ? 'the server capped the connection with no output' : 'the stream ended without an exit event');
        throw new PlatinumConnectionError(undefined,
          `GET ${this.path}/stream kept dropping (${maxReconnects} reconnects from stdout_offset=${stdoutOffset}): ${why}`);
      }
      yield {
        type: 'reconnect',
        attempt: failures,
        reason,
        stdout_offset: stdoutOffset,
        stderr_offset: stderrOffset,
        ...(error !== undefined ? { error } : {}),
      };
      // Back off only after a connection that produced nothing; one that
      // delivered output and dropped is resumed at once.
      if (failures > 0) {
        await sleep(Math.min(baseDelay * Math.pow(2, failures - 1), RECONNECT_MAX_DELAY_MS));
      } else if (reason === 'max_duration' && elapsed < STREAM_MIN_CAP_MS) {
        // A `max_duration` end is a continuation and costs no backoff — but only
        // because it arrives after minutes. One that comes back instantly (a
        // misconfigured cap, a proxy synthesizing the frame) would otherwise turn
        // a tail into an unthrottled request loop, which is exactly the failure
        // the budget above does not cover because nothing here is failing.
        await sleep(baseDelay);
      }
      if (opts?.signal?.aborted) return;
    }
  }

  /** One SSE connection, parsed into `{event, data}` frames. Ends (returns)
   *  when the server closes the stream; throws on a transport failure or a
   *  non-2xx status. Owns its own AbortController so that breaking out of the
   *  caller's `for await` closes the HTTP connection instead of leaving the
   *  control plane polling the guest for a reader that has gone away. */
  private async *_connect(
    stdoutOffset: number, stderrOffset: number, maxSeconds: number, signal?: AbortSignal,
  ): AsyncGenerator<{ event: string; data: any }, void, unknown> {
    const path = `${this.path}/stream`;
    // The deadline has to span BOTH the fetch AND the whole reader loop —
    // request()'s own timer would be cleared the moment it handed the Response
    // back, leaving a stalled stream to hang forever. The server closes at
    // maxSeconds; this fires only if it did not.
    const ctl = new AbortController();
    let timedOut = false;
    let abortedByCaller = false;
    const timer = setTimeout(() => { timedOut = true; ctl.abort(); }, maxSeconds * 1000 + STREAM_GRACE_MS);
    const onAbort = () => { abortedByCaller = true; ctl.abort(); };
    if (signal) { if (signal.aborted) onAbort(); else signal.addEventListener('abort', onAbort); }
    let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
    try {
      const res = await this.client.requestOnce<Response>('GET', path, undefined, {
        query: {
          stdout_offset: stdoutOffset,
          stderr_offset: stderrOffset,
          max_seconds: maxSeconds,
          encoding: 'base64',
        },
        rawResponse: true,
        signal: ctl.signal,
      });
      if (!res.ok) {
        const text = await res.text();
        throw errorFromResponse('GET', path, res.status, safeParse(text) ?? text);
      }
      reader = res.body?.getReader();
      if (!reader) throw new PlatinumError(0, undefined, 'process.stream: response has no body stream', 'no_stream');
      const decoder = new TextDecoder();
      let buf = '';
      let skipLF = false;
      for (;;) {
        const { done, value } = await reader.read();
        if (done) return;
        const text = decoder.decode(value, { stream: true });
        if (!text) continue;
        // SSE accepts CR, LF and CRLF line endings. Normalize before looking
        // for blank lines, remembering a final CR so a CRLF split between
        // reads is one newline rather than an extra (premature) frame.
        buf += (skipLF && text.startsWith('\n') ? text.slice(1) : text).replace(/\r\n?/g, '\n');
        skipLF = text.endsWith('\r');
        let idx: number;
        while ((idx = buf.indexOf('\n\n')) !== -1) {
          const chunk = buf.slice(0, idx);
          buf = buf.slice(idx + 2);
          let event = 'message';
          let data = '';
          for (const line of chunk.split('\n')) {
            // `: keepalive` comment frames exist to stop proxies reaping an idle
            // connection; they carry no event and are skipped here rather than
            // being surfaced as a synthetic message the caller has to filter.
            if (line.startsWith(':')) continue;
            if (line.startsWith('event:')) event = line.slice(6).trim();
            else if (line.startsWith('data:')) data += (data ? '\n' : '') + line.slice(5).trim();
          }
          if (event === 'message' && data === '') continue;
          yield { event, data: safeParse(data) ?? { data } };
        }
      }
    } catch (e) {
      // A caller abort ends the stream cleanly; our own timer is a timeout the
      // outer loop treats as resumable; everything else propagates as-is.
      if (abortedByCaller) return;
      if (timedOut) throw new PlatinumTimeoutError(undefined, `process.stream stalled: no data for ${maxSeconds + STREAM_GRACE_MS / 1000}s (client-side)`);
      if (e instanceof PlatinumError) throw e;
      throw new PlatinumConnectionError(undefined, `GET ${path} failed: ${e instanceof Error ? e.message : String(e)}`, e);
    } finally {
      clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', onAbort);
      // Both, and in this order: cancel() releases the reader, abort() tears the
      // HTTP connection down. Cancelling alone can leave the request in flight
      // on some runtimes, and the control plane keeps polling the guest for as
      // long as it believes someone is listening.
      try { await reader?.cancel(); } catch { /* already closed */ }
      ctl.abort();
    }
  }
}

/** Is this failure worth resuming the stream over?
 *
 *  Transport failures and 5xx are: a resume rebinding the guest's vsock
 *  listener, a control-plane redeploy, a roaming client. A 4xx is an answer —
 *  the process is gone (404), the sandbox is not running (409), the agent is
 *  too old (409 `managed_procs_unsupported`) — and retrying it is a loop that
 *  cannot succeed. So is a 501: the sandbox's runtime has no processes. */
function isResumable(e: unknown): boolean {
  if (e instanceof PlatinumConnectionError || e instanceof PlatinumTimeoutError) return true;
  if (e instanceof PlatinumError) return e.status >= 500 && e.status !== 501;
  return false;
}
