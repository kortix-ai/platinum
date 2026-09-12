// Daytona toolbox SESSIONS — `/toolbox/:id/process/session*`.
//
// A session is the vendor's name for a shell that PERSISTS between commands:
// `cd /app` in one call has to still be in effect in the next, and so do the
// variables it exported. That is the entire reason the surface exists, and it is
// why these routes are not simply /process/execute with an id attached — one
// process per command would answer every request successfully while quietly
// losing the state the caller built up.
//
// So a session IS a process: one managed `sh` per session, fed commands on
// stdin, living in the guest's registry until it is deleted. Managed processes
// are what make that possible at all (a /exec shell is SIGKILLed the moment its
// RPC returns), which is why this whole surface used to fall through to the
// 501 catch-all.
//
// Command framing
// ---------------
// Each command is written as one line:
//
//     eval '<command>'; printf '\n__PT_CMD_<session>_<seq>__%s\n' "$?"
//
//   * `eval` + single-quoting means ANY command text is delivered intact —
//     newlines, quotes, `#`, unbalanced brackets — as one shell input line that
//     cannot terminate early and swallow the marker after it. And because eval
//     runs in the CURRENT shell, `cd` and `export` persist, which is the point.
//   * The marker after it is how output is split per command and how the exit
//     code gets out: the shell's own stdout is one continuous stream, so
//     without a sentinel there is no way to say where one command's output
//     ended, and `$?` is not observable any other way.
//   * The leading `\n` guarantees the marker starts its own line even when the
//     command printed no trailing newline; exactly one such newline is stripped
//     back off the output, so a command that DID end in a newline keeps it.
//
// State
// -----
// Session → process is recoverable from the guest: the session id is embedded in
// the shell's argv, so `proc_list` alone re-discovers a session started by a
// different CP instance. Per-COMMAND records (output, exit code) are held in
// this process only, and a lookup that misses answers a clean 404 rather than a
// guess — the alternative is a schema migration for a compatibility shim.

import type { Hono } from 'hono';
import { shellq } from '../core/execService';
import * as procs from '../core/processService';
import { ProcsUnsupportedError } from '../core/processService';
import { CompatError, resolveFullId } from '../core/sandboxService';
import type { AuthCtx } from '../core/types';

type Vars = { auth: AuthCtx };

// The id goes into shell text (inside a `#` comment in argv, and inside a
// printf format), so it is restricted to characters that cannot mean anything
// there. A newline in particular would end the comment and turn the rest of the
// id into a command; `%` would be a printf conversion.
const SESSION_ID_RE = /^[A-Za-z0-9._-]{1,128}$/;

// Everything the shell writes on either stream lands in ONE ring buffer:
// `exec 2>&1` before the inner `exec sh` redirects fd 2 to fd 1 for the shell
// and every child it forks. The vendor's response shape has no stderr field
// (ExecuteResponse carries a single `output`), so merged is not a lossy choice
// here — it is the only one that preserves the interleaving a caller sees in a
// real terminal.
function sessionArgv(sessionId: string): string[] {
  return ['sh', '-c', `# pt-session:${sessionId}\nexec 2>&1; exec sh`];
}
const SESSION_ARGV_PREFIX = '# pt-session:';

function sessionIdOfArgv(cmd: string[]): string | null {
  const script = cmd[2];
  if (cmd[0] !== 'sh' || cmd[1] !== '-c' || typeof script !== 'string') return null;
  if (!script.startsWith(SESSION_ARGV_PREFIX)) return null;
  const id = script.slice(SESSION_ARGV_PREFIX.length).split('\n')[0];
  return SESSION_ID_RE.test(id) ? id : null;
}

const marker = (sessionId: string, seq: number) => `__PT_CMD_${sessionId}_${seq}__`;
// The marker literal ALWAYS starts on a fresh line (printf emits the newline),
// which is what lets the regex own that newline: everything before the match is
// then exactly the command's output, including its own trailing newline if it
// had one, with nothing to strip back off.
const MARKER_START = '\n__PT_CMD_';
// `.` and `-` are legal in a session id and mean something in a regex, so the
// id is escaped before it becomes one.
const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\-]/g, '\\$&');
const markerRe = (sessionId: string) => new RegExp(`\\n__PT_CMD_${escapeRe(sessionId)}_(\\d+)__(\\d+)\\n`);

// How much of the tail to hold back when attributing not-yet-terminated output
// to the running command. A marker can straddle two reads, and a half-marker
// flushed into a command's output is a marker that will never be matched — the
// command would then never complete. Everything up to a possible marker start is
// released; only the ambiguous tail waits for the next read.
const MARKER_MAX_BYTES = 192;
function flushPoint(buf: string): number {
  const started = buf.lastIndexOf(MARKER_START);
  // A complete marker prefix with no terminator yet: hold it. Bounded, so a
  // command that legitimately PRINTS this literal cannot stall the session —
  // past the longest possible marker it is treated as ordinary output.
  if (started >= 0 && buf.length - started < MARKER_MAX_BYTES) return started;
  // A partial prefix at the very end of the buffer ("…\n__PT").
  for (let k = Math.min(MARKER_START.length - 1, buf.length); k > 0; k--) {
    if (buf.endsWith(MARKER_START.slice(0, k))) return buf.length - k;
  }
  return buf.length;
}

interface SessionCommand {
  id: string;
  seq: number;
  command: string;
  output: string;
  exitCode?: number;
  done: boolean;
}

interface SessionState {
  handle: string;
  /** Absolute stdout offset the next read continues from. */
  readOffset: number;
  /** Text read past the last resolved marker: the running command's output so
   *  far, plus whatever of the next one has already arrived. */
  buffer: string;
  nextSeq: number;
  commands: Map<string, SessionCommand>;
  /** Command ids in submission order — the shell executes them serially, so the
   *  k-th marker always terminates the k-th unresolved command. */
  order: string[];
}

// Per-CP session state. Bounded on both axes so a client that never deletes a
// session (or never stops issuing commands in one) cannot grow this without
// limit: the shell in the guest is the real resource and the guest already caps
// those at `max_procs`.
const MAX_SESSIONS = 256;
const MAX_COMMANDS_PER_SESSION = 128;
// Per-command retention. The guest's ring is 256 KiB per stream, so this is
// already generous; past it the output is truncated with a visible note rather
// than growing the control plane's heap for a build log nobody read.
const MAX_COMMAND_OUTPUT_BYTES = 1024 * 1024;

const sessions = new Map<string, SessionState>();
const stateKey = (full: string, sessionId: string) => `${full} ${sessionId}`;

function putState(key: string, state: SessionState): SessionState {
  if (!sessions.has(key) && sessions.size >= MAX_SESSIONS) {
    const oldest = sessions.keys().next().value;
    if (oldest !== undefined) sessions.delete(oldest);
  }
  sessions.set(key, state);
  return state;
}

/** The session's shell, whether or not this process was the one that started it.
 *
 *  The guest is asked first and the local map second, because the guest is the
 *  only authority on whether the shell is still alive — a local record whose
 *  process died would otherwise keep accepting commands that go nowhere. */
async function loadSession(auth: AuthCtx, id: string, sessionId: string): Promise<{ full: string; state: SessionState }> {
  if (!SESSION_ID_RE.test(sessionId)) {
    throw new CompatError(400, 'sessionId must be 1-128 characters of [A-Za-z0-9._-]', 'invalid_request');
  }
  const full = await resolveFullId(auth, id);
  const key = stateKey(full, sessionId);
  const live = (await listSessionShells(auth, id)).find((p) => sessionIdOfArgv(p.cmd) === sessionId);
  if (!live) {
    sessions.delete(key);
    throw new CompatError(404, `session ${sessionId} not found`, 'not_found');
  }
  const known = sessions.get(key);
  if (known && known.handle === live.handle) return { full, state: known };
  // Re-discovered (or restarted) shell: the command history that belonged to
  // it lived in another process and is not recoverable, so the session is
  // usable from here on but reports no past commands rather than inventing any.
  return {
    full,
    state: putState(key, {
      handle: live.handle,
      readOffset: live.stdoutLen,
      buffer: '',
      nextSeq: 1,
      commands: new Map(),
      order: [],
    }),
  };
}

async function listSessionShells(auth: AuthCtx, id: string): Promise<procs.NeutralProc[]> {
  try {
    return (await procs.listProcesses(auth, id)).filter((p) => p.running && sessionIdOfArgv(p.cmd) !== null);
  } catch (e) {
    if (e instanceof ProcsUnsupportedError) {
      // Degrade with a reason a human can act on, never a 500: this guest's
      // agent has no process registry, so it cannot hold a session open.
      throw new CompatError(
        501,
        "this sandbox's in-VM agent predates managed processes, so sessions are not available on it — "
        + 'rebuild the template to use them. /process/execute and /process/code-run are unaffected.',
        'unsupported_feature',
      );
    }
    throw e;
  }
}

/** Read whatever the shell has produced since the last read and resolve every
 *  command whose marker has arrived.
 *
 *  Returns true when `untilId` (if given) finished. Commands complete in
 *  submission order because the shell runs them that way — the seq embedded in
 *  the marker is checked against the head of the queue rather than trusted, so
 *  a marker printed by the caller's own output cannot retire the wrong record. */
// A catch-up drain (no `untilId`) reads until the ring gives nothing back, but
// never more than this many times per call — an unbounded catch-up on a session
// that out-writes the reader would hold one HTTP request open indefinitely.
const DRAIN_MAX_PASSES = 16;
// Ceiling on session output that belongs to no command (see the drain loop).
const UNATTRIBUTED_BUFFER_MAX = 64 * 1024;

/** `done` — the command's marker arrived. `timeout` — the deadline passed with
 *  the command still queued or running. `shell_gone` — the session's shell is no
 *  longer running, so its marker is never coming; the three mean different
 *  things to the caller and must not be collapsed into one boolean. */
type DrainResult = 'done' | 'timeout' | 'shell_gone';

async function drain(
  auth: AuthCtx, full: string, sessionId: string, state: SessionState,
  opts: { untilId?: string; deadline?: number; onProgress?: () => void } = {},
): Promise<DrainResult> {
  const re = markerRe(sessionId);
  let passes = 0;
  for (;;) {
    if (opts.untilId && state.commands.get(opts.untilId)?.done) return 'done';

    // The id is resolved once by the caller: a 100ms poll that re-resolved it
    // would cost ten extra DB queries a second per session being watched.
    const logs = await procs.readProcessLogsResolved(auth, full, state.handle, {
      stdoutOffset: state.readOffset,
      limit: 64 * 1024,
    });
    state.readOffset = logs.stdoutOffset;
    if (logs.stdoutDropped > 0) {
      // A hole, not a statistic: the ring evicted bytes before this read reached
      // them. Silently concatenating across it would show a caller a log that
      // never existed, so the gap is stated in the output it belongs to.
      state.buffer += `\n[platinum: ${logs.stdoutDropped} bytes of session output were dropped — the guest's ring buffer overflowed]\n`;
    }
    state.buffer += logs.stdout.toString('utf8');

    // Resolve as many completed commands as the buffer now contains.
    for (;;) {
      const m = re.exec(state.buffer);
      if (!m) break;
      const head = state.order.find((cid) => !state.commands.get(cid)?.done);
      const record = head ? state.commands.get(head) : undefined;
      const before = state.buffer.slice(0, m.index);
      state.buffer = state.buffer.slice(m.index + m[0].length);
      if (record && Number(m[1]) === record.seq) {
        record.output = capOutput(record.output + before);
        record.exitCode = Number(m[2]);
        record.done = true;
      }
      // A marker with no matching record (a re-discovered session, or output
      // that happens to look like one) is dropped along with the text before it
      // rather than attributed to a command it did not come from.
    }
    // Output that has arrived but is not yet terminated belongs to the running
    // command, so it is attributed as it goes — a caller tailing a long build
    // must see it before the build finishes — minus the tail that might still
    // turn out to be half a marker.
    const running = state.order.find((cid) => !state.commands.get(cid)?.done);
    if (running && state.buffer) {
      const cut = flushPoint(state.buffer);
      if (cut > 0) {
        const record = state.commands.get(running)!;
        record.output = capOutput(record.output + state.buffer.slice(0, cut));
        state.buffer = state.buffer.slice(cut);
      }
    } else if (!running && state.buffer.length > UNATTRIBUTED_BUFFER_MAX) {
      // Output with no command to attribute it to: a background job inside the
      // session still writing after the command that spawned it returned. It
      // belongs to nobody, so only the tail is kept — enough that a marker
      // straddling this boundary is still matched, and bounded so a chatty
      // daemon cannot grow the control plane's heap for the life of a session.
      state.buffer = state.buffer.slice(-UNATTRIBUTED_BUFFER_MAX);
    }
    opts.onProgress?.();

    if (opts.untilId === undefined) {
      // Catch-up: keep reading while the ring keeps producing, then stop.
      if (logs.stdout.length === 0 || ++passes >= DRAIN_MAX_PASSES) return 'done';
      continue;
    }
    if (state.commands.get(opts.untilId)?.done) return 'done';
    if (opts.deadline !== undefined && Date.now() >= opts.deadline) return 'timeout';
    if (!logs.running) {
      // The shell itself is gone (a command ran `exit`, or the session was
      // deleted), so no marker is ever coming. Say so rather than blocking
      // until the deadline and then blaming a slow command.
      return 'shell_gone';
    }
    // 100ms while output flows, 250ms when it does not: the /processes routes
    // share one flood bucket with /exec per sandbox, so a session being tailed
    // must not spend that budget faster than the native SSE tail does.
    await new Promise((r) => setTimeout(r, logs.stdout.length ? 100 : 250));
  }
}

function capOutput(s: string): string {
  if (s.length <= MAX_COMMAND_OUTPUT_BYTES) return s;
  return s.slice(0, MAX_COMMAND_OUTPUT_BYTES) + '\n[platinum: output truncated at 1 MiB]\n';
}

// The vendor's Command model: id, the command text, and the exit code once it
// is known. `exitCode` is OMITTED while the command is still running rather
// than sent as 0 — a client that reads a zero as success would call a build
// green while it is still compiling.
function toCommand(c: SessionCommand) {
  return { id: c.id, command: c.command, ...(c.exitCode !== undefined ? { exitCode: c.exitCode } : {}) };
}

const SESSION_EXEC_DEFAULT_MS = 120_000;
const SESSION_EXEC_MAX_MS = 300_000;

export function registerSessionRoutes(route: Hono<{ Variables: Vars }>, fail: (c: any, e: unknown) => Response) {
  // POST /:id/process/session  { sessionId }  — start the session's shell.
  route.post('/:id/process/session', async (c) => {
    try {
      const body = (await c.req.json().catch(() => null)) ?? {};
      const sessionId = String(body.sessionId ?? body.session_id ?? '');
      if (!SESSION_ID_RE.test(sessionId)) {
        throw new CompatError(400, 'sessionId must be 1-128 characters of [A-Za-z0-9._-]', 'invalid_request');
      }
      const auth = c.get('auth');
      const id = c.req.param('id');
      const existing = (await listSessionShells(auth, id)).find((p) => sessionIdOfArgv(p.cmd) === sessionId);
      if (existing) throw new CompatError(409, `session ${sessionId} already exists`, 'already_exists');

      const started = await procs.startProcess(auth, id, {
        cmd: sessionArgv(sessionId),
        // No deadline: a session lives until it is deleted or the sandbox stops.
        // Arming one would kill a developer's shell mid-session.
        timeoutMs: 0,
      });
      const full = await resolveFullId(auth, id);
      putState(stateKey(full, sessionId), {
        handle: started.handle, readOffset: 0, buffer: '', nextSeq: 1, commands: new Map(), order: [],
      });
      return c.json({ sessionId });
    } catch (e) { return fail(c, e); }
  });

  // GET /:id/process/session — every live session, sourced from the guest's own
  // registry, so sessions started by another CP instance are listed too.
  route.get('/:id/process/session', async (c) => {
    try {
      const auth = c.get('auth');
      const id = c.req.param('id');
      const full = await resolveFullId(auth, id);
      const shells = await listSessionShells(auth, id);
      return c.json(shells.map((p) => {
        const sessionId = sessionIdOfArgv(p.cmd)!;
        const state = sessions.get(stateKey(full, sessionId));
        const commands = state && state.handle === p.handle
          ? state.order.map((cid) => toCommand(state.commands.get(cid)!))
          : [];
        return { sessionId, commands };
      }));
    } catch (e) { return fail(c, e); }
  });

  route.get('/:id/process/session/:sessionId', async (c) => {
    try {
      const sessionId = c.req.param('sessionId');
      const { state } = await loadSession(c.get('auth'), c.req.param('id'), sessionId);
      return c.json({ sessionId, commands: state.order.map((cid) => toCommand(state.commands.get(cid)!)) });
    } catch (e) { return fail(c, e); }
  });

  // DELETE /:id/process/session/:sessionId — SIGKILL the shell.
  //
  // Idempotent by construction on the guest side (the record is retained, so a
  // second kill still succeeds); the local state is dropped either way.
  route.delete('/:id/process/session/:sessionId', async (c) => {
    try {
      const sessionId = c.req.param('sessionId');
      const auth = c.get('auth');
      const { full, state } = await loadSession(auth, c.req.param('id'), sessionId);
      await procs.killProcess(auth, full, state.handle);
      sessions.delete(stateKey(full, sessionId));
      return c.body(null, 200);
    } catch (e) { return fail(c, e); }
  });

  // POST /:id/process/session/:sessionId/exec  { command, runAsync?, timeout? }
  //
  // `runAsync` returns as soon as the command is queued on the shell's stdin;
  // the synchronous form waits for the command's marker and answers with its
  // output and exit code. Both forms return the same `cmdId`, which is what the
  // caller polls with afterwards.
  route.post('/:id/process/session/:sessionId/exec', async (c) => {
    try {
      const body = (await c.req.json().catch(() => null)) ?? {};
      const command = body.command;
      if (typeof command !== 'string' || !command.length) {
        throw new CompatError(400, 'command required', 'invalid_request');
      }
      // Three spellings of the same flag are in the wild for this field
      // (`runAsync` on the current client, `async`/`run_async` on older
      // generated ones). Accepting all three costs nothing; rejecting two of
      // them would silently run a background command in the foreground.
      const runAsync = body.runAsync === true || body.run_async === true || body.async === true;
      const auth = c.get('auth');
      const sessionId = c.req.param('sessionId');
      const { full, state } = await loadSession(auth, c.req.param('id'), sessionId);

      const seq = state.nextSeq++;
      const cmdId = `cmd_${seq}`;
      const record: SessionCommand = { id: cmdId, seq, command, output: '', done: false };
      state.commands.set(cmdId, record);
      state.order.push(cmdId);
      // Bounded history: the oldest FINISHED record is evicted first so a live
      // command is never forgotten while it is still running.
      while (state.order.length > MAX_COMMANDS_PER_SESSION) {
        const victim = state.order.find((cid) => state.commands.get(cid)?.done) ?? state.order[0];
        state.order = state.order.filter((cid) => cid !== victim);
        state.commands.delete(victim);
      }

      const line = `eval ${shellq(command)}; printf '\\n${marker(sessionId, seq)}%s\\n' "$?"\n`;
      await procs.writeProcessStdin(auth, full, state.handle, new TextEncoder().encode(line));

      if (runAsync) return c.json({ cmdId });

      const timeoutMs = Math.min(
        typeof body.timeout === 'number' && body.timeout > 0 ? body.timeout * 1000 : SESSION_EXEC_DEFAULT_MS,
        SESSION_EXEC_MAX_MS,
      );
      const outcome = await drain(auth, full, sessionId, state, { untilId: cmdId, deadline: Date.now() + timeoutMs });
      if (outcome === 'timeout') {
        throw new CompatError(
          504,
          `session command ${cmdId} did not finish within ${Math.round(timeoutMs / 1000)}s — it is still running on the session shell; `
          + `poll /process/session/${sessionId}/command/${cmdId} or submit it with runAsync`,
          'timeout',
        );
      }
      if (outcome === 'shell_gone') {
        // The command ended the shell (`exit`), or something killed it. Its exit
        // code died with it, and pretending otherwise would report a status this
        // server never saw. The output it did produce is in the message's sibling
        // endpoints, so the caller is not left with nothing.
        throw new CompatError(
          409,
          `the shell for session ${sessionId} exited while running ${cmdId}, so no exit code was reported — create a new session`,
          'session_shell_exited',
        );
      }
      return c.json({ cmdId, output: record.output, exitCode: record.exitCode });
    } catch (e) { return fail(c, e); }
  });

  route.get('/:id/process/session/:sessionId/command/:commandId', async (c) => {
    try {
      const auth = c.get('auth');
      const sessionId = c.req.param('sessionId');
      const { full, state } = await loadSession(auth, c.req.param('id'), sessionId);
      const record = state.commands.get(c.req.param('commandId'));
      if (!record) throw new CompatError(404, `command ${c.req.param('commandId')} not found in session ${sessionId}`, 'not_found');
      // One non-blocking drain first: the exit code the caller is polling for
      // may already be sitting unread in the ring.
      if (!record.done) await drain(auth, full, sessionId, state);
      return c.json(toCommand(record));
    } catch (e) { return fail(c, e); }
  });

  // GET /:id/process/session/:sessionId/command/:commandId/logs[?follow=true]
  //
  // text/plain, because that is what the vendor's client returns to its caller
  // — a JSON envelope here would be handed to a human as a quoted string.
  route.get('/:id/process/session/:sessionId/command/:commandId/logs', async (c) => {
    try {
      const auth = c.get('auth');
      const sessionId = c.req.param('sessionId');
      const commandId = c.req.param('commandId');
      const { full, state } = await loadSession(auth, c.req.param('id'), sessionId);
      const record = state.commands.get(commandId);
      if (!record) throw new CompatError(404, `command ${commandId} not found in session ${sessionId}`, 'not_found');
      const follow = c.req.query('follow') === 'true' || c.req.query('follow') === '1';

      if (!follow || record.done) {
        if (!record.done) await drain(auth, full, sessionId, state);
        // The content type is set explicitly rather than left to the framework:
        // the generated vendor client deserializes this endpoint as a string,
        // and an absent type is a body it has to guess at.
        return c.body(record.output, 200, { 'content-type': 'text/plain; charset=utf-8' });
      }

      // Follow: hand back what is already buffered, then keep forwarding as the
      // command produces more, until its marker arrives. The stream ends when
      // the command ends — never on a timer — so a client tailing a build sees
      // the last line before the connection closes.
      //
      // What is forwarded is the growth of the command's OWN attributed output,
      // never the raw read: the raw stream carries the framing markers, and
      // sending those to a caller would put this shim's internals into the log
      // it prints.
      const encoderText = new TextEncoder();
      let sent = 0;
      const stream = new ReadableStream<Uint8Array>({
        async start(controller) {
          const flush = () => {
            if (record.output.length <= sent) return;
            const chunk = record.output.slice(sent);
            sent = record.output.length;
            try { controller.enqueue(encoderText.encode(chunk)); } catch { /* client hung up */ }
          };
          flush();
          try {
            await drain(auth, full, sessionId, state, {
              untilId: commandId,
              deadline: Date.now() + SESSION_EXEC_MAX_MS,
              onProgress: flush,
            });
            flush();
          } catch {
            // The stream is already committed as a 200, so a mid-follow failure
            // can only be reported by ending it. The command's status is still
            // available from the non-following endpoints.
          }
          controller.close();
        },
      });
      return c.body(stream as any, 200, { 'content-type': 'text/plain; charset=utf-8' });
    } catch (e) { return fail(c, e); }
  });
}
