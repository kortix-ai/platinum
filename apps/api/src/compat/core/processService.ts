// Vendor-neutral MANAGED processes.
//
// The sibling execService is synchronous and foreground-only: /exec SIGKILLs the
// process group the moment the RPC returns, so a vendor's "start this and hand
// me back a pid" call could only ever be faked — run the command to completion,
// then report a process that no longer exists. That is exactly what the e2b
// Start RPC did here (pid 1, every output frame emitted at once after the fact),
// and it is why background commands, stdin, signals and reattachment could not
// be implemented at all.
//
// A managed process is owned by the in-VM agent's registry rather than by a
// socket (docs/internal/guest-proc-protocol.md), so start returns in
// milliseconds, the process keeps running, output accumulates in a bounded ring
// buffer, and every read is by ABSOLUTE offset — which is what makes a dropped
// vendor stream resumable instead of lost.
//
// Everything here goes through internalRequest into the native /:id/processes
// routes rather than straight to invmAgent, for the same reason the rest of this
// layer does: the native handlers carry the guards this plane is mounted outside
// of (org ownership, api-key scopes, spend gate, soft-delete tombstone, the
// sandbox-is-running precondition, the shared exec flood bucket, activity
// bumps). Calling the vsock helpers directly would silently skip every one of
// them — the compat surface would become the cheapest way to drive a sandbox an
// org is no longer allowed to drive.

import { internalRequest } from './dispatch';
import { CompatError, resolveFullId } from './sandboxService';
import type { AuthCtx } from './types';
import { PROC_TAIL_WINDOW, PROC_TAIL_FLOOR_MS, PROC_TAIL_MIN_MS, PROC_TAIL_MAX_MS, nextTailNapMs } from '../../procTail';

/** A process handle as ONE path segment.
 *
 *  The handle is minted by the guest (`p_<hex>`), i.e. by the code running in
 *  the sandbox, and was spliced into the dispatched path raw. A guest that
 *  reported `../../sbx_<other>` turned DELETE /<id>/processes/<handle> — a
 *  vendor's process kill — into DELETE /sbx_<other>, because the in-process
 *  request resolves dot segments before routing. Encoding is a no-op for every
 *  real handle; anything else stays inside its segment and is refused by the
 *  native handle check (PROC_HANDLE_RE) instead of being routed elsewhere.
 *  `.` and `..` survive encoding (and `%2e%2e` is still a dot segment to the
 *  URL parser), so those two are refused here. */
function procSeg(handle: string): string {
  if (handle === '.' || handle === '..') throw new CompatError(400, 'invalid process handle', 'invalid_argument');
  return encodeURIComponent(handle);
}

/** The guest agent predates the proc_* verbs.
 *
 *  This is NOT a failure: the request reached a healthy guest that simply does
 *  not implement managed processes (the native layer answers 409
 *  `managed_procs_unsupported`, and the wire contract says an old agent replies
 *  `unknown op: proc_start`). Vendor adapters catch this specific type to
 *  degrade — the e2b Start RPC falls back to its old run-to-completion
 *  behaviour, List answers with an empty registry — so that pointing an
 *  unmodified vendor SDK at a sandbox built from an older template keeps
 *  working instead of turning into a 500 someone gets paged for.
 *
 *  501 rather than the native 409: to a vendor client the honest statement is
 *  "this server cannot do that for this sandbox", and every generated client we
 *  target treats 501 as terminal rather than retrying it as a conflict. */
export class ProcsUnsupportedError extends CompatError {
  constructor(message: string) {
    super(501, message, 'unsupported_feature');
  }
}

/** One registry record, renamed to this layer's camelCase. Field-for-field the
 *  guest's `proc_list` entry — `exitCode` is meaningless while `running`. */
export interface NeutralProc {
  handle: string;
  pid: number;
  cmd: string[];
  startedAt: number;
  running: boolean;
  exitCode: number;
  exitedAt: number;
  pty: boolean;
  timedOut: boolean;
  stdoutLen: number;
  stderrLen: number;
}

/** An offset-addressed read of both ring buffers.
 *
 *  `stdout`/`stderr` are Buffers, not strings: process output is arbitrary
 *  bytes and every vendor process wire we serve carries it as bytes too, so
 *  decoding to text anywhere in the middle would replace invalid sequences with
 *  U+FFFD and silently corrupt a tarball being piped out of a sandbox.
 *
 *  `*Dropped` is a HOLE, not a statistic: bytes the ring evicted before this
 *  read reached them, so the returned data starts at `offset + dropped`. */
export interface NeutralProcLogs {
  stdout: Buffer;
  stderr: Buffer;
  stdoutOffset: number;
  stderrOffset: number;
  stdoutDropped: number;
  stderrDropped: number;
  running: boolean;
  drained?: boolean;
  exitCode: number;
  timedOut?: boolean;
}

export interface StartProcessSpec {
  /** argv, or a shell string the native route wraps in `sh -c`. */
  cmd: string | string[];
  cwd?: string;
  env?: Record<string, string>;
  pty?: boolean;
  cols?: number;
  rows?: number;
  /** 0 (the default) means NO deadline — the whole point of a managed process.
   *  A vendor that wants one asks for it. */
  timeoutMs?: number;
}

// The native routes answer `managed_procs_unsupported` on EVERY verb when the
// guest is old, so the check is by code and not by which call was made.
const UNSUPPORTED_CODE = 'managed_procs_unsupported';

function unwrapProc<T>(res: { status: number; body: any }): T {
  if (res.status >= 400) {
    const msg = res.body?.error ?? res.body?.message ?? `request failed (${res.status})`;
    if (res.body?.code === UNSUPPORTED_CODE) throw new ProcsUnsupportedError(String(msg));
    throw new CompatError(res.status, String(msg), res.body?.code);
  }
  return res.body as T;
}

function toNeutralProc(p: any): NeutralProc {
  return {
    handle: String(p?.handle ?? ''),
    pid: Number(p?.pid ?? 0),
    cmd: Array.isArray(p?.cmd) ? p.cmd.map(String) : [],
    startedAt: Number(p?.started_at ?? 0),
    running: p?.running === true,
    exitCode: Number(p?.exit_code ?? 0),
    exitedAt: Number(p?.exited_at ?? 0),
    pty: p?.pty === true,
    timedOut: p?.timed_out === true,
    stdoutLen: Number(p?.stdout_len ?? 0),
    stderrLen: Number(p?.stderr_len ?? 0),
  };
}

/** Start a process the guest agent owns. Returns as soon as the fork succeeds. */
export async function startProcess(
  auth: AuthCtx, id: string, spec: StartProcessSpec,
): Promise<{ handle: string; pid: number; pty: boolean }> {
  const full = await resolveFullId(auth, id);
  const body: Record<string, unknown> = { cmd: spec.cmd };
  if (spec.cwd) body.cwd = spec.cwd;
  if (spec.env && Object.keys(spec.env).length) body.env = spec.env;
  if (spec.pty !== undefined) body.pty = spec.pty;
  if (spec.cols !== undefined) body.cols = spec.cols;
  if (spec.rows !== undefined) body.rows = spec.rows;
  if (spec.timeoutMs !== undefined) body.timeout_ms = spec.timeoutMs;
  const r = unwrapProc<any>(await internalRequest(auth, 'POST', `/${full}/processes`, body));
  if (!r?.handle) throw new CompatError(502, 'the control plane started a process but returned no handle', 'upstream_error');
  return { handle: String(r.handle), pid: Number(r.pid ?? 0), pty: r.pty === true };
}

/** Every record the registry holds, INCLUDING exited-but-retained ones. That
 *  inclusion is deliberate: a vendor client that was disconnected when a
 *  command finished still finds its exit code here. */
export async function listProcesses(auth: AuthCtx, id: string): Promise<NeutralProc[]> {
  const full = await resolveFullId(auth, id);
  const r = unwrapProc<any>(await internalRequest(auth, 'GET', `/${full}/processes`));
  return (r?.procs ?? []).map(toNeutralProc);
}

/** Resolve a vendor's pid selector to the handle the platform actually keys on.
 *
 *  Vendors address processes by pid; the guest mints an opaque handle and pids
 *  are only unique among LIVE processes, so the registry is the single source of
 *  truth for the mapping and it is re-read per call rather than cached. When two
 *  records share a pid (an exited one whose number was recycled), the RUNNING
 *  one wins — a client sending a signal means the process that can still receive
 *  it, and there is no reading in which it means the corpse. */
export async function findByPid(auth: AuthCtx, id: string, pid: number): Promise<NeutralProc> {
  const procs = await listProcesses(auth, id);
  const matches = procs.filter((p) => p.pid === pid);
  const found = matches.find((p) => p.running) ?? matches[0];
  if (!found) {
    throw new CompatError(404, `no process with pid ${pid} in this sandbox`, 'process_not_found');
  }
  return found;
}

/** One offset-addressed read. `limit` caps bytes per stream (guest hard max
 *  4 MiB); base64 is requested on the wire so the bytes survive intact. */
export async function readProcessLogs(
  auth: AuthCtx, id: string, handle: string,
  opts: { stdoutOffset?: number; stderrOffset?: number; limit?: number } = {},
): Promise<NeutralProcLogs> {
  const full = await resolveFullId(auth, id);
  return readProcessLogsResolved(auth, full, handle, opts);
}

/** The same read with the id already resolved.
 *
 *  Exported for polling loops: `resolveFullId` is a DB round trip, and a tail
 *  that re-ran it every 100ms would issue ten queries a second per open stream
 *  to normalise an id it already normalised. Pass a `fullId` that came out of
 *  `resolveFullId` — the native route re-checks ownership on its own
 *  (loadSbxCached is org-scoped), so this shortcut skips a lookup, never a
 *  guard. */
export async function readProcessLogsResolved(
  auth: AuthCtx, full: string, handle: string,
  opts: { stdoutOffset?: number; stderrOffset?: number; limit?: number } = {},
): Promise<NeutralProcLogs> {
  const r = unwrapProc<any>(await internalRequest(auth, 'GET', `/${full}/processes/${procSeg(handle)}/logs`, undefined, {
    stdout_offset: opts.stdoutOffset ?? 0,
    stderr_offset: opts.stderrOffset ?? 0,
    limit: opts.limit,
    encoding: 'base64',
  }));
  return {
    stdout: Buffer.from(String(r?.stdout ?? ''), 'base64'),
    stderr: Buffer.from(String(r?.stderr ?? ''), 'base64'),
    stdoutOffset: Number(r?.stdout_offset ?? opts.stdoutOffset ?? 0),
    stderrOffset: Number(r?.stderr_offset ?? opts.stderrOffset ?? 0),
    stdoutDropped: Number(r?.stdout_dropped ?? 0),
    stderrDropped: Number(r?.stderr_dropped ?? 0),
    running: r?.running === true,
    ...(r?.drained !== undefined ? { drained: r.drained === true } : {}),
    exitCode: Number(r?.exit_code ?? 0),
    ...(r?.timed_out !== undefined ? { timedOut: r.timed_out === true } : {}),
  };
}

/** Write to stdin — or, in PTY mode, to the PTY master, which is how a vendor's
 *  keystrokes and control characters (^C, ^D) are delivered. `close` closes the
 *  pipe AFTER the write, the only way to finish an EOF-terminated reader. */
export async function writeProcessStdin(
  auth: AuthCtx, id: string, handle: string, data: Uint8Array, close = false,
): Promise<{ written: number; closed: boolean }> {
  const full = await resolveFullId(auth, id);
  const r = unwrapProc<any>(await internalRequest(auth, 'POST', `/${full}/processes/${procSeg(handle)}/stdin`, {
    data: Buffer.from(data).toString('base64'),
    encoding: 'base64',
    close,
  }));
  return { written: Number(r?.written ?? 0), closed: r?.closed === true };
}

/** Numeric signal. `group` is left unset unless the caller has an opinion, so
 *  the guest's own default (the whole process group, which is what actually
 *  stops a shell that spawned children) stays the single source of truth. */
export async function signalProcess(
  auth: AuthCtx, id: string, handle: string, signal: number, group?: boolean,
): Promise<void> {
  const full = await resolveFullId(auth, id);
  unwrapProc<any>(await internalRequest(auth, 'POST', `/${full}/processes/${procSeg(handle)}/signal`, {
    signal,
    ...(group !== undefined ? { group } : {}),
  }));
}

/** SIGKILL the group. The record is RETAINED, so final logs and the exit code
 *  stay readable and a second kill is still a success. */
export async function killProcess(auth: AuthCtx, id: string, handle: string): Promise<void> {
  const full = await resolveFullId(auth, id);
  unwrapProc<any>(await internalRequest(auth, 'DELETE', `/${full}/processes/${procSeg(handle)}`));
}

/** PTY window size. Fails on a non-PTY process — the caller must surface that
 *  rather than pretend the resize happened. */
export async function resizeProcess(
  auth: AuthCtx, id: string, handle: string, cols: number, rows: number,
): Promise<void> {
  const full = await resolveFullId(auth, id);
  unwrapProc<any>(await internalRequest(auth, 'POST', `/${full}/processes/${procSeg(handle)}/resize`, { cols, rows }));
}

// ── tail ────────────────────────────────────────────────────────────────────
//
// One polling loop, shared by every vendor stream (e2b Start, e2b Connect,
// Daytona session log follow). Vendors disagree about framing and about nothing
// else, so the loop lives here and each adapter only decides how to put a
// TailEvent on its own wire.

export type TailEvent =
  | { type: 'stdout' | 'stderr'; data: Buffer; offset: number; dropped: number }
  | { type: 'exit'; exitCode: number; timedOut?: boolean; stdoutOffset: number; stderrOffset: number }
  | { type: 'keepalive' }
  | { type: 'end'; reason: 'max_duration'; stdoutOffset: number; stderrOffset: number }
  | { type: 'error'; message: string };

// Window, poll interval and idle decay are the native SSE tail's (procTail.ts),
// so the two surfaces cost the guest the same: ~100ms while output is flowing (a
// build log reads as live), sooner for a process writing faster than ~640 KB/s
// (a fixed 64 KiB per 100ms lost everything above that to the guest ring),
// decaying 1.5× to 1s when quiet so an idle overnight process costs one RPC a
// second instead of ten.
// One transient failure is a resume rebinding a vsock listener; five in a row is
// a guest that is not coming back.
const TAIL_MAX_FAILURES = 5;
// Absolute ceiling on a single stream, so a forgotten vendor client cannot pin
// one poll loop per connection forever.
const TAIL_MAX_MS_DEFAULT = 30 * 60 * 1000;

/** Poll a managed process and yield its output until it exits.
 *
 *  Termination has to be exactly right, because a leaked loop here is an RPC
 *  every 100ms for as long as the process lives:
 *    1. the process exited AND both rings are drained → `exit`, return;
 *    2. the caller stops consuming (a closed vendor stream) → the generator's
 *       return path runs and the loop is gone;
 *    3. `signal` aborts (client hang-up) → return, waking any sleep in flight;
 *    4. consecutive read failures → `error`, return, rather than hammering a
 *       guest that has gone away;
 *    5. `maxMs` → `end`, return.
 *  There is no path that continues without passing one of those.
 *
 *  A 429 is treated as transient rather than fatal: the native /processes routes
 *  share one flood bucket with /exec per sandbox, so a busy tenant can briefly
 *  push a long-lived tail over it. Backing off and retrying is correct —
 *  dropping the stream would make the vendor client reconnect, which costs
 *  strictly more of the same budget. The back-off is the poll floor, not the
 *  idle ceiling: while the tail sleeps the guest ring keeps filling. */
export async function* tailProcess(
  auth: AuthCtx, id: string, handle: string,
  opts: {
    stdoutOffset?: number; stderrOffset?: number;
    maxMs?: number; keepaliveMs?: number; signal?: AbortSignal;
  } = {},
): AsyncGenerator<TailEvent> {
  const full = await resolveFullId(auth, id);
  let stdoutOffset = opts.stdoutOffset ?? 0;
  let stderrOffset = opts.stderrOffset ?? 0;
  const deadline = Date.now() + (opts.maxMs ?? TAIL_MAX_MS_DEFAULT);
  const keepaliveMs = opts.keepaliveMs ?? 0;

  // ONE abort subscriber for the whole tail, which then wakes whatever sleep is
  // in flight. Registering a listener per nap would accumulate ~1800 of them
  // over a 30-minute stream — a slow leak in the code whose entire job is not to
  // leak one.
  let wake: (() => void) | null = null;
  const onAbort = () => { wake?.(); };
  opts.signal?.addEventListener('abort', onAbort, { once: true });
  const nap = (ms: number) => new Promise<void>((resolve) => {
    const timer = setTimeout(() => { wake = null; resolve(); }, ms);
    wake = () => { clearTimeout(timer); wake = null; resolve(); };
  });

  try {
    let interval = PROC_TAIL_MIN_MS;
    // Empty reads in a row: a quiet stream slows down from the second one.
    let quietReads = 0;
    let failures = 0;
    let lastKeepalive = Date.now();
    // When the previous read returned, so the pace can learn the output rate.
    // The first read covers an unknown span and is taken as one normal interval.
    let lastReadAt = Date.now() - PROC_TAIL_MIN_MS;

    for (;;) {
      if (opts.signal?.aborted) return;
      if (Date.now() >= deadline) {
        yield { type: 'end', reason: 'max_duration', stdoutOffset, stderrOffset };
        return;
      }

      let poll: NeutralProcLogs;
      try {
        poll = await readProcessLogsResolved(auth, full, handle, { stdoutOffset, stderrOffset, limit: PROC_TAIL_WINDOW });
        failures = 0;
      } catch (e) {
        // A 404/409/501 is an answer, not a blip: the process is gone, the
        // sandbox stopped, or this guest never had managed processes. Retrying
        // those would spin until the deadline.
        const status = e instanceof CompatError ? e.status : 0;
        const transient = status === 429 || status === 502 || status === 503 || status === 504 || status === 0;
        if (!transient) {
          yield { type: 'error', message: e instanceof Error ? e.message : String(e) };
          return;
        }
        if (status !== 429 && ++failures >= TAIL_MAX_FAILURES) {
          yield { type: 'error', message: `lost contact with the sandbox: ${e instanceof Error ? e.message : String(e)}` };
          return;
        }
        // A 429 asks again after the poll floor (the refusal itself was already
        // braked): a tail that sleeps a whole second at 256 KB/s has already lost
        // bytes to the guest ring, and the next read takes up to 1 MiB anyway.
        interval = status === 429 ? PROC_TAIL_FLOOR_MS : PROC_TAIL_MAX_MS;
        await nap(interval);
        continue;
      }
      const readAt = Date.now();

      let produced = 0;
      if (poll.stdout.length) {
        produced += poll.stdout.length;
        yield { type: 'stdout', data: poll.stdout, offset: poll.stdoutOffset, dropped: poll.stdoutDropped };
      }
      if (poll.stderr.length) {
        produced += poll.stderr.length;
        yield { type: 'stderr', data: poll.stderr, offset: poll.stderrOffset, dropped: poll.stderrDropped };
      }
      stdoutOffset = poll.stdoutOffset;
      stderrOffset = poll.stderrOffset;

      // Exit only once the buffers are drained. Checking `running` alone would
      // cut the last chunk of a process that wrote and exited between polls —
      // which is most short commands, and precisely the output that matters.
      if (!poll.running && (poll.drained === true || (poll.drained === undefined && produced === 0))) {
        yield {
          type: 'exit', exitCode: poll.exitCode,
          ...(poll.timedOut !== undefined ? { timedOut: poll.timedOut } : {}),
          stdoutOffset, stderrOffset,
        };
        return;
      }

      quietReads = produced === 0 ? quietReads + 1 : 0;
      interval = nextTailNapMs({
        stdout: poll.stdout.length, stderr: poll.stderr.length, window: PROC_TAIL_WINDOW,
        sinceLastReadMs: readAt - lastReadAt, quietReads,
      });
      lastReadAt = readAt;
      if (produced === 0) {
        if (keepaliveMs > 0 && Date.now() - lastKeepalive >= keepaliveMs) {
          lastKeepalive = Date.now();
          yield { type: 'keepalive' };
        }
      }
      await nap(interval);
    }
  } finally {
    opts.signal?.removeEventListener('abort', onAbort);
  }
}
