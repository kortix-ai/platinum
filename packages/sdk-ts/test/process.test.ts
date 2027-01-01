// Managed-process unit tests — every request goes through an injected fetch, so
// `bun test` passes with no control plane, no network, no credentials.
//
// The contract under test is docs/internal/guest-proc-protocol.md as the REST
// layer exposes it: base64 payloads, ABSOLUTE offsets, dropped-byte holes, and
// a stream that resumes exactly where it stopped.
import { describe, test, expect } from 'bun:test';
import {
  Platinum, Sandbox, ProcessHandle, isManagedProcessesUnsupported,
  PlatinumError, PlatinumTimeoutError, PlatinumConnectionError, NotFoundError, ConflictError,
  type ProcessStreamEvent,
} from '../src/index.js';

type Call = { method: string; url: URL; body?: string };

function mockFetch(routes: (call: Call) => Response | Promise<Response>) {
  const calls: Call[] = [];
  const f = (async (url: any, init?: any) => {
    const call: Call = { method: init?.method ?? 'GET', url: new URL(String(url)), body: init?.body };
    calls.push(call);
    return routes(call);
  }) as typeof fetch;
  return { calls, fetch: f };
}

const json = (status: number, body: unknown, headers?: Record<string, string>) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });

function client(routes: (call: Call) => Response | Promise<Response>) {
  const m = mockFetch(routes);
  return { dn: new Platinum({ token: 'tok', apiUrl: 'http://t', fetch: m.fetch }), calls: m.calls };
}

function sandbox(routes: (call: Call) => Response | Promise<Response>) {
  const { dn, calls } = client(routes);
  return { sbx: new Sandbox(dn, 'sbx_1'), calls };
}

/** A finished SSE response: the frames, then the connection closes. A close
 *  WITHOUT an `exit` frame is exactly what a dropped connection looks like, so
 *  the same helper drives both the happy path and the reconnect tests. */
const sse = (...frames: string[]) =>
  new Response(new Blob([frames.join('')]).stream(), {
    status: 200, headers: { 'content-type': 'text/event-stream' },
  });

const frame = (event: string, data: unknown) => `event: ${event}\nid: 1\ndata: ${JSON.stringify(data)}\n\n`;
const b64 = (s: string) => Buffer.from(s, 'utf8').toString('base64');

/** Records the whole event sequence, with a hard cap so a bug that loops
 *  forever fails the test instead of hanging the suite. */
async function collect(it: AsyncIterable<ProcessStreamEvent>, max = 50): Promise<ProcessStreamEvent[]> {
  const out: ProcessStreamEvent[] = [];
  for await (const ev of it) {
    out.push(ev);
    if (out.length >= max) break;
  }
  return out;
}

const PROC = {
  handle: 'p_a1b2c3d4e5f60718', pid: 142, cmd: ['npm', 'run', 'dev'],
  started_at: 1754650000, running: true, exit_code: 0, exited_at: 0,
  pty: false, timed_out: false, stdout_len: 4096, stderr_len: 0,
};

describe('process.start', () => {
  test('posts argv and omits every unset optional (guest defaults stay authoritative)', async () => {
    const { sbx, calls } = sandbox(() => json(201, { handle: PROC.handle, pid: 142, pty: false }));
    const p = await sbx.process.start({ cmd: ['npm', 'run', 'dev'] });
    expect(calls[0].method).toBe('POST');
    expect(calls[0].url.pathname).toBe('/v1/sandboxes/sbx_1/processes');
    expect(JSON.parse(calls[0].body!)).toEqual({ cmd: ['npm', 'run', 'dev'] });
    expect(p).toBeInstanceOf(ProcessHandle);
    expect(p.handle).toBe(PROC.handle);
    expect(p.pid).toBe(142);
    expect(p.pty).toBe(false);
  });

  test('string cmd passes through unchanged (the API wraps it in sh -c)', async () => {
    const { sbx, calls } = sandbox(() => json(201, { handle: PROC.handle, pid: 7 }));
    await sbx.process.start('tail -f /var/log/app.log');
    expect(JSON.parse(calls[0].body!).cmd).toBe('tail -f /var/log/app.log');
  });

  test('full spec maps to wire names; timeoutMs is the GUEST deadline, not the HTTP one', async () => {
    const { sbx, calls } = sandbox(() => json(201, { handle: PROC.handle, pid: 9, pty: true }));
    const p = await sbx.process.start({
      cmd: ['bash'], cwd: '/app', env: { FOO: 'bar' }, pty: true, cols: 120, rows: 40,
      timeoutMs: 60_000, requestTimeoutMs: 5_000,
    });
    expect(JSON.parse(calls[0].body!)).toEqual({
      cmd: ['bash'], cwd: '/app', env: { FOO: 'bar' }, pty: true, cols: 120, rows: 40, timeout_ms: 60_000,
    });
    // requestTimeoutMs is the SDK's own deadline and never reaches the body.
    expect('requestTimeoutMs' in JSON.parse(calls[0].body!)).toBe(false);
    expect(p.pty).toBe(true);
  });

  test('timeoutMs: 0 is sent explicitly (0 is the guest\'s own "no deadline")', async () => {
    const { sbx, calls } = sandbox(() => json(201, { handle: PROC.handle, pid: 1 }));
    await sbx.process.start({ cmd: ['sleep', 'inf'], timeoutMs: 0 });
    expect(JSON.parse(calls[0].body!).timeout_ms).toBe(0);
  });

  test('a failed fork is a 400, surfaced typed and never retried', async () => {
    let hits = 0;
    const { sbx } = sandbox(() => { hits++; return json(400, { error: 'fork/exec /nope: no such file or directory', code: 'process_start_failed' }); });
    await expect(sbx.process.start({ cmd: ['/nope'] })).rejects.toThrow(PlatinumError);
    expect(hits).toBe(1);
  });
});

describe('process.list / get', () => {
  test('list unwraps {procs} and normalizes fields the guest omitted', async () => {
    const { sbx, calls } = sandbox(() => json(200, { procs: [PROC, { handle: 'p_ffff0000ffff0000' }] }));
    const rows = await sbx.process.list();
    expect(calls[0].url.pathname).toBe('/v1/sandboxes/sbx_1/processes');
    expect(rows).toHaveLength(2);
    expect(rows[0].cmd).toEqual(['npm', 'run', 'dev']);
    expect(rows[0].running).toBe(true);
    // A record with nothing but a handle still lands on the documented defaults
    // rather than a pile of undefined.
    expect(rows[1]).toEqual({
      handle: 'p_ffff0000ffff0000', pid: 0, cmd: [], started_at: 0, running: false,
      exit_code: 0, exited_at: 0, pty: false, timed_out: false, stdout_len: 0, stderr_len: 0,
    });
  });

  test('list on a guest with no processes returns [] (procs omitted on the wire)', async () => {
    const { sbx } = sandbox(() => json(200, {}));
    expect(await sbx.process.list()).toEqual([]);
  });

  test('get reconnects to an existing handle and hydrates pid/pty', async () => {
    const { sbx, calls } = sandbox(() => json(200, { ...PROC, pty: true }));
    const p = await sbx.process.get(PROC.handle);
    expect(calls[0].method).toBe('GET');
    expect(calls[0].url.pathname).toBe(`/v1/sandboxes/sbx_1/processes/${PROC.handle}`);
    expect(p.handle).toBe(PROC.handle);
    expect(p.pid).toBe(142);
    expect(p.pty).toBe(true);
    expect(p.last?.stdout_len).toBe(4096);
  });

  test('get on a garbage-collected handle throws NotFoundError', async () => {
    const { sbx } = sandbox(() => json(404, { error: 'no such process in this sandbox', code: 'process_not_found' }));
    await expect(sbx.process.get('p_deadbeefdeadbeef')).rejects.toBeInstanceOf(NotFoundError);
  });
});

describe('process.logs', () => {
  const logsBody = (over: Record<string, unknown> = {}) => ({
    handle: PROC.handle, stdout: b64('hello\n'), stderr: '', encoding: 'base64',
    stdout_offset: 6, stderr_offset: 0, stdout_dropped: 0, stderr_dropped: 0,
    running: true, exit_code: 0, ...over,
  });

  test('asks for base64 and decodes to exact bytes + a printable text view', async () => {
    const { sbx, calls } = sandbox(() => json(200, logsBody()));
    const l = await new ProcessHandle(sbx.client, 'sbx_1', PROC.handle).logs({ stdoutOffset: 0 });
    expect(calls[0].url.pathname).toBe(`/v1/sandboxes/sbx_1/processes/${PROC.handle}/logs`);
    // base64 is not optional: text encoding would U+FFFD every invalid sequence.
    expect(calls[0].url.searchParams.get('encoding')).toBe('base64');
    expect(calls[0].url.searchParams.get('stdout_offset')).toBe('0');
    expect(Array.from(l.stdout)).toEqual([104, 101, 108, 108, 111, 10]);
    expect(l.stdout_text).toBe('hello\n');
    expect(l.stdout_offset).toBe(6);
    expect(l.running).toBe(true);
  });

  test('offsets and limit are threaded; unset ones are not sent', async () => {
    const { sbx, calls } = sandbox(() => json(200, logsBody()));
    const p = new ProcessHandle(sbx.client, 'sbx_1', PROC.handle);
    await p.logs({ stdoutOffset: 4096, stderrOffset: 12, limit: 1024 });
    expect(calls[0].url.searchParams.get('stdout_offset')).toBe('4096');
    expect(calls[0].url.searchParams.get('stderr_offset')).toBe('12');
    expect(calls[0].url.searchParams.get('limit')).toBe('1024');
    await p.logs();
    expect(calls[1].url.searchParams.has('stdout_offset')).toBe(false);
    expect(calls[1].url.searchParams.has('limit')).toBe(false);
  });

  test('non-UTF-8 output survives byte-for-byte', async () => {
    const raw = new Uint8Array([0x00, 0xff, 0xfe, 0x41, 0x80]);
    const { sbx } = sandbox(() => json(200, logsBody({ stdout: Buffer.from(raw).toString('base64'), stdout_offset: 5 })));
    const l = await new ProcessHandle(sbx.client, 'sbx_1', PROC.handle).logs();
    expect(Array.from(l.stdout)).toEqual(Array.from(raw));
  });

  test('a dropped-byte hole is surfaced, not swallowed', async () => {
    const { sbx } = sandbox(() => json(200, logsBody({ stdout_dropped: 4096, timed_out: false, drained: true })));
    const l = await new ProcessHandle(sbx.client, 'sbx_1', PROC.handle).logs({ stdoutOffset: 0 });
    expect(l.stdout_dropped).toBe(4096);
    expect(l.timed_out).toBe(false);
    expect(l.drained).toBe(true);
  });

  test('logs() never advances an implicit cursor — two readers cannot steal bytes', async () => {
    const { sbx, calls } = sandbox(() => json(200, logsBody()));
    const p = new ProcessHandle(sbx.client, 'sbx_1', PROC.handle);
    await p.logs({ stdoutOffset: 0 });
    await p.logs({ stdoutOffset: 0 });
    expect(calls[1].url.searchParams.get('stdout_offset')).toBe('0');
  });
});

describe('process stdin / signal / resize / kill', () => {
  test('a string goes as utf8 text, bytes go as base64', async () => {
    const { sbx, calls } = sandbox(() => json(200, { written: 4, closed: false }));
    const p = new ProcessHandle(sbx.client, 'sbx_1', PROC.handle);
    const r = await p.stdin('yes\n');
    expect(calls[0].url.pathname).toBe(`/v1/sandboxes/sbx_1/processes/${PROC.handle}/stdin`);
    expect(JSON.parse(calls[0].body!)).toEqual({ data: 'yes\n', encoding: 'utf8' });
    expect(r.written).toBe(4);

    await p.stdin(new Uint8Array([0x03, 0xff]));
    expect(JSON.parse(calls[1].body!)).toEqual({ data: 'A/8=', encoding: 'base64' });
  });

  test('close is only sent when asked; closeStdin() writes nothing', async () => {
    const { sbx, calls } = sandbox(() => json(200, { written: 0, closed: true }));
    const p = new ProcessHandle(sbx.client, 'sbx_1', PROC.handle);
    const r = await p.closeStdin();
    expect(JSON.parse(calls[0].body!)).toEqual({ data: '', encoding: 'utf8', close: true });
    expect(r.closed).toBe(true);
    await p.stdin('x');
    expect('close' in JSON.parse(calls[1].body!)).toBe(false);
  });

  test('signal takes a number or a name, and only forwards group when set', async () => {
    const { sbx, calls } = sandbox(() => json(200, { ok: true, signal: 15 }));
    const p = new ProcessHandle(sbx.client, 'sbx_1', PROC.handle);
    await p.signal(15);
    expect(JSON.parse(calls[0].body!)).toEqual({ signal: 15 });
    await p.signal('SIGTERM');
    expect(JSON.parse(calls[1].body!)).toEqual({ signal: 'SIGTERM' });
    // group defaults to true IN THE GUEST — sending it would re-state a default
    // this layer does not own.
    await p.signal('SIGINT', { group: false });
    expect(JSON.parse(calls[2].body!)).toEqual({ signal: 'SIGINT', group: false });
  });

  test('signalling an exited process surfaces ConflictError', async () => {
    const { sbx } = sandbox(() => json(409, { error: 'process not running', code: 'process_not_running' }));
    await expect(new ProcessHandle(sbx.client, 'sbx_1', PROC.handle).signal(15)).rejects.toBeInstanceOf(ConflictError);
  });

  test('resize posts cols/rows; a non-PTY process is a typed conflict', async () => {
    const { sbx, calls } = sandbox(() => json(200, { ok: true, cols: 120, rows: 40 }));
    const r = await new ProcessHandle(sbx.client, 'sbx_1', PROC.handle).resize(120, 40);
    expect(calls[0].url.pathname).toBe(`/v1/sandboxes/sbx_1/processes/${PROC.handle}/resize`);
    expect(JSON.parse(calls[0].body!)).toEqual({ cols: 120, rows: 40 });
    expect(r.cols).toBe(120);

    const notPty = sandbox(() => json(409, { error: 'not a pty', code: 'not_a_pty' }));
    await expect(new ProcessHandle(notPty.sbx.client, 'sbx_1', PROC.handle).resize(80, 24))
      .rejects.toBeInstanceOf(ConflictError);
  });

  test('kill DELETEs the handle and is idempotent', async () => {
    const { sbx, calls } = sandbox(() => json(200, { ok: true, handle: PROC.handle }));
    const p = new ProcessHandle(sbx.client, 'sbx_1', PROC.handle);
    expect((await p.kill()).ok).toBe(true);
    expect((await p.kill()).ok).toBe(true);
    expect(calls.map((c) => c.method)).toEqual(['DELETE', 'DELETE']);
  });
});

describe('process.wait', () => {
  test('blocks server-side in 55 s slices and returns the final record', async () => {
    const { sbx, calls } = sandbox(() => json(200, { ...PROC, running: false, exit_code: 3, exited_at: 1754650100 }));
    const rec = await new ProcessHandle(sbx.client, 'sbx_1', PROC.handle).wait();
    // The slice stays below the control-plane HTTP edge; waiting longer is more
    // held requests, never a client-side poll loop.
    expect(calls[0].url.searchParams.get('wait_ms')).toBe('55000');
    expect(rec.running).toBe(false);
    expect(rec.exit_code).toBe(3);
  });

  test('a caller deadline throws PlatinumTimeoutError and leaves the process running', async () => {
    const { sbx } = sandbox(() => json(200, { ...PROC, running: true, wait_timed_out: true }));
    let err: unknown;
    try { await new ProcessHandle(sbx.client, 'sbx_1', PROC.handle).wait({ timeoutMs: 30 }); } catch (e) { err = e; }
    expect(err).toBeInstanceOf(PlatinumTimeoutError);
    expect((err as PlatinumTimeoutError).body).toMatchObject({ running: true });
  });

  test('info({waitMs}) sends wait_ms and surfaces wait_timed_out separately from timed_out', async () => {
    const { sbx, calls } = sandbox(() => json(200, { ...PROC, running: true, timed_out: false, wait_timed_out: true }));
    const rec = await new ProcessHandle(sbx.client, 'sbx_1', PROC.handle).info({ waitMs: 1_000 });
    expect(calls[0].url.searchParams.get('wait_ms')).toBe('1000');
    // The WAIT gave up; the PROCESS was not killed. Fusing these would report a
    // healthy long build as having been timed out.
    expect(rec.wait_timed_out).toBe(true);
    expect(rec.timed_out).toBe(false);
  });
});

// The guest reports a signal death as BOTH exit_code 128+N and an explicit
// `signal: N`, and the SDK used to drop the second half — which is the half
// that carries the answer, because 128+N is ambiguous: `exit(143)` and a
// SIGTERM are the same exit_code and only `signal` separates them.
describe('signal deaths', () => {
  const SIGTERMED = { ...PROC, running: false, exit_code: 143, signal: 15, exited_at: 1754650100 };
  const CHOSE_143 = { ...PROC, running: false, exit_code: 143, exited_at: 1754650100 };

  test('a signal death surfaces which signal it was', async () => {
    const { sbx } = sandbox(() => json(200, SIGTERMED));
    const rec = await new ProcessHandle(sbx.client, 'sbx_1', PROC.handle).info();
    expect(rec.exit_code).toBe(143);
    expect(rec.signal).toBe(15);
  });

  test('a normal exit does not carry signal at all', async () => {
    const { sbx } = sandbox(() => json(200, { ...PROC, running: false, exit_code: 0, exited_at: 1754650100 }));
    const rec = await new ProcessHandle(sbx.client, 'sbx_1', PROC.handle).info();
    // Absent, not 0: 0 is not a signal anything can be killed by, so a zero here
    // would make `rec.signal !== undefined` true for every process that ever
    // exited cleanly.
    expect(rec.signal).toBeUndefined();
    expect('signal' in rec).toBe(false);
  });

  test('a real exit(143) is distinguishable from a SIGTERM', async () => {
    const a = sandbox(() => json(200, SIGTERMED));
    const b = sandbox(() => json(200, CHOSE_143));
    const killed = await new ProcessHandle(a.sbx.client, 'sbx_1', PROC.handle).wait();
    const chose = await new ProcessHandle(b.sbx.client, 'sbx_1', PROC.handle).wait();
    // The exit codes are IDENTICAL — this is the case the arithmetic cannot
    // resolve, and the only thing separating a SIGTERM from a program that
    // chose to exit 143 is the presence of `signal`.
    expect(killed.exit_code).toBe(chose.exit_code);
    expect(killed.signal).toBe(15);
    expect(chose.signal).toBeUndefined();
  });

  test('an explicit signal: 0 from the wire is normalized back to absent', async () => {
    const { sbx } = sandbox(() => json(200, { ...PROC, running: false, exit_code: 0, signal: 0 }));
    const rec = await new ProcessHandle(sbx.client, 'sbx_1', PROC.handle).info();
    expect('signal' in rec).toBe(false);
  });

  test('list() carries signal per record, and only where there was one', async () => {
    const { sbx } = sandbox(() => json(200, { procs: [SIGTERMED, CHOSE_143] }));
    const [killed, chose] = await sbx.process.list();
    expect([killed.exit_code, killed.signal]).toEqual([143, 15]);
    expect(chose.exit_code).toBe(143);
    expect(chose.signal).toBeUndefined();
  });

  test('logs() carries signal when the reply has one', async () => {
    const { sbx } = sandbox(() => json(200, {
      handle: PROC.handle, stdout: b64('bye\n'), stderr: '', encoding: 'base64',
      stdout_offset: 4, stderr_offset: 0, stdout_dropped: 0, stderr_dropped: 0,
      running: false, exit_code: 143, signal: 15,
    }));
    const l = await new ProcessHandle(sbx.client, 'sbx_1', PROC.handle).logs();
    expect(l.exit_code).toBe(143);
    expect(l.signal).toBe(15);
  });

  test('the stream exit event carries signal, and omits it for a plain exit', async () => {
    const killedSse = () => sse(frame('exit', {
      type: 'exit', exit_code: 143, signal: 15, stdout_offset: 0, stderr_offset: 0,
    }));
    const { sbx } = sandbox(() => killedSse());
    const evs = await collect(new ProcessHandle(sbx.client, 'sbx_1', PROC.handle).stream());
    expect(evs[0]).toEqual({
      type: 'exit', exit_code: 143, signal: 15, stdout_offset: 0, stderr_offset: 0,
    });

    const plain = sandbox(() => sse(frame('exit', {
      type: 'exit', exit_code: 143, stdout_offset: 0, stderr_offset: 0,
    })));
    const evs2 = await collect(new ProcessHandle(plain.sbx.client, 'sbx_1', PROC.handle).stream());
    expect(evs2[0]).toEqual({
      type: 'exit', exit_code: 143, stdout_offset: 0, stderr_offset: 0,
    });
  });
});

describe('process.stream', () => {
  test('parses SSE into decoded chunks and terminates on exit', async () => {
    const { sbx, calls } = sandbox(() => sse(
      frame('stdout', { type: 'stdout', data: b64('hello\n'), encoding: 'base64', offset: 6 }),
      frame('stderr', { type: 'stderr', data: b64('warn\n'), encoding: 'base64', offset: 5 }),
      frame('exit', { type: 'exit', exit_code: 0, stdout_offset: 6, stderr_offset: 5 }),
    ));
    const events = await collect(new ProcessHandle(sbx.client, 'sbx_1', PROC.handle).stream());
    expect(calls[0].url.pathname).toBe(`/v1/sandboxes/sbx_1/processes/${PROC.handle}/stream`);
    expect(calls[0].url.searchParams.get('encoding')).toBe('base64');
    expect(events.map((e) => e.type)).toEqual(['stdout', 'stderr', 'exit']);
    expect((events[0] as { text: string }).text).toBe('hello\n');
    expect(Array.from((events[0] as { data: Uint8Array }).data)).toEqual([...Buffer.from('hello\n')]);
    expect((events[2] as { exit_code: number }).exit_code).toBe(0);
    // Exactly one connection: nothing reconnects after a clean exit.
    expect(calls).toHaveLength(1);
  });

  test('keepalive comment frames are skipped, not surfaced as events', async () => {
    const { sbx } = sandbox(() => sse(
      ': keepalive\n\n',
      frame('exit', { type: 'exit', exit_code: 0, stdout_offset: 0, stderr_offset: 0 }),
    ));
    const events = await collect(new ProcessHandle(sbx.client, 'sbx_1', PROC.handle).stream());
    expect(events.map((e) => e.type)).toEqual(['exit']);
  });

  test('a dropped connection resumes from the last offset seen — no byte twice, none skipped', async () => {
    const { sbx, calls } = sandbox((c) =>
      calls.length === 1
        // First connection: 6 bytes, then the socket dies without an exit.
        ? sse(frame('stdout', { type: 'stdout', data: b64('hello\n'), encoding: 'base64', offset: 6 }))
        : sse(
            frame('stdout', { type: 'stdout', data: b64('world\n'), encoding: 'base64', offset: 12 }),
            frame('exit', { type: 'exit', exit_code: 0, stdout_offset: 12, stderr_offset: 0 }),
          ));
    const events = await collect(new ProcessHandle(sbx.client, 'sbx_1', PROC.handle)
      .stream({ maxReconnects: 2, reconnectDelayMs: 1 }));
    expect(events.map((e) => e.type)).toEqual(['stdout', 'reconnect', 'stdout', 'exit']);
    // THE point of the offset protocol: the resume asks for byte 6, so the
    // caller sees 'hello\nworld\n' exactly once.
    expect(calls[1].url.searchParams.get('stdout_offset')).toBe('6');
    expect(calls[1].url.searchParams.get('stderr_offset')).toBe('0');
    const text = events.filter((e) => e.type === 'stdout').map((e) => (e as { text: string }).text).join('');
    expect(text).toBe('hello\nworld\n');
    expect((events[1] as { reason: string }).reason).toBe('disconnected');
  });

  test('the server\'s per-connection cap continues the stream without spending the retry budget', async () => {
    const { sbx, calls } = sandbox(() =>
      calls.length === 1
        ? sse(frame('end', { type: 'end', reason: 'max_duration', stdout_offset: 4096, stderr_offset: 7 }))
        : sse(frame('exit', { type: 'exit', exit_code: 0, stdout_offset: 4096, stderr_offset: 7 })));
    const events = await collect(new ProcessHandle(sbx.client, 'sbx_1', PROC.handle)
      .stream({ maxSeconds: 60, reconnectDelayMs: 1 }));
    expect(events.map((e) => e.type)).toEqual(['reconnect', 'exit']);
    expect((events[0] as { reason: string }).reason).toBe('max_duration');
    // Offsets come from the `end` frame, which is authoritative for where the
    // server stopped — and max_seconds is echoed back on the resume.
    expect(calls[1].url.searchParams.get('stdout_offset')).toBe('4096');
    expect(calls[1].url.searchParams.get('stderr_offset')).toBe('7');
    expect(calls[1].url.searchParams.get('max_seconds')).toBe('60');
  });

  test('a ring-buffer hole is emitted as a gap event, in the position it occupies', async () => {
    const { sbx } = sandbox(() => sse(
      frame('stdout', { type: 'stdout', data: b64('tail'), encoding: 'base64', offset: 9000, dropped: 4096 }),
      frame('exit', { type: 'exit', exit_code: 0, stdout_offset: 9000, stderr_offset: 0 }),
    ));
    const events = await collect(new ProcessHandle(sbx.client, 'sbx_1', PROC.handle).stream({ stdoutOffset: 800 }));
    expect(events.map((e) => e.type)).toEqual(['gap', 'stdout', 'exit']);
    // The hole starts where we ASKED from — the ring evicted the 4096 bytes
    // that begin there, so the chunk that follows starts at 800 + 4096.
    expect(events[0]).toMatchObject({ type: 'gap', stream: 'stdout', dropped: 4096, offset: 800 });
    expect((events[1] as { dropped: number }).dropped).toBe(4096);
  });

  test('reconnect:false ends the iterator instead of resuming', async () => {
    const { sbx, calls } = sandbox(() => sse(frame('stdout', { type: 'stdout', data: b64('x'), encoding: 'base64', offset: 1 })));
    const events = await collect(new ProcessHandle(sbx.client, 'sbx_1', PROC.handle).stream({ reconnect: false }));
    expect(events.map((e) => e.type)).toEqual(['stdout', 'end']);
    expect(calls).toHaveLength(1);
  });

  // Same outcome as the Python SDK for the same frames: a spent budget raises,
  // it never ends the iterator quietly (the tail is incomplete).
  test('the retry budget is finite — a permanently dead stream throws, it does not spin or end quietly', async () => {
    const { sbx, calls } = sandbox(() => sse());   // connects, yields nothing, closes
    const seen: string[] = [];
    let err: unknown;
    try {
      for await (const e of new ProcessHandle(sbx.client, 'sbx_1', PROC.handle).stream({ maxReconnects: 2, reconnectDelayMs: 1 })) seen.push(e.type);
    } catch (e) { err = e; }
    expect(seen).toEqual(['reconnect', 'reconnect']);
    expect(err).toBeInstanceOf(PlatinumConnectionError);
    expect(String((err as Error).message)).toContain('kept dropping (2 reconnects');
    expect(calls).toHaveLength(3);
  });

  test('an instant, empty `end` spends the budget (a fake cap is not a continuation)', async () => {
    const { sbx, calls } = sandbox(() => sse(frame('end', { type: 'end', reason: 'max_duration', stdout_offset: 0, stderr_offset: 0 })));
    let err: unknown;
    try { await collect(new ProcessHandle(sbx.client, 'sbx_1', PROC.handle).stream({ maxReconnects: 2, reconnectDelayMs: 1 })); } catch (e) { err = e; }
    expect(err).toBeInstanceOf(PlatinumConnectionError);
    expect(String((err as Error).message)).toContain('capped the connection with no output');
    expect(calls).toHaveLength(3);
  });

  test('a connection that delivered output clears the budget', async () => {
    let n = 0;
    const { sbx } = sandbox(() => {
      n++;
      if (n === 6) return sse(frame('exit', { type: 'exit', exit_code: 0, stdout_offset: 3, stderr_offset: 0 }));
      // Every other connection delivers a byte, then drops.
      return n % 2 === 0 ? sse(frame('stdout', { type: 'stdout', data: b64('x'), encoding: 'base64', offset: n })) : sse();
    });
    const events = await collect(new ProcessHandle(sbx.client, 'sbx_1', PROC.handle).stream({ maxReconnects: 1, reconnectDelayMs: 1 }));
    expect(events.at(-1)?.type).toBe('exit');
  });

  test('reconnect: false still ends a lone connection with `end`', async () => {
    const { sbx } = sandbox(() => sse());
    const events = await collect(new ProcessHandle(sbx.client, 'sbx_1', PROC.handle).stream({ reconnect: false }));
    expect(events.map((e) => e.type)).toEqual(['end']);
  });

  test('a 404 on resume is an answer, not a blip — it throws instead of retrying', async () => {
    const { sbx, calls } = sandbox(() =>
      calls.length === 1
        ? sse(frame('stdout', { type: 'stdout', data: b64('x'), encoding: 'base64', offset: 1 }))
        : json(404, { error: 'no such process in this sandbox', code: 'process_not_found' }));
    const it = new ProcessHandle(sbx.client, 'sbx_1', PROC.handle).stream({ maxReconnects: 5, reconnectDelayMs: 1 });
    let err: unknown;
    try { await collect(it); } catch (e) { err = e; }
    expect(err).toBeInstanceOf(NotFoundError);
    expect(calls).toHaveLength(2);   // no third attempt
  });

  test('a 501 is an answer too: this runtime has no processes, so it throws at once with that error', async () => {
    const { sbx, calls } = sandbox(() => json(501, { error: "runtime 'cell' has no processes", code: 'runtime_capability_unsupported' }));
    let err: unknown;
    try { await collect(new ProcessHandle(sbx.client, 'sbx_1', PROC.handle).stream({ maxReconnects: 5, reconnectDelayMs: 1 })); } catch (e) { err = e; }
    expect(err).toBeInstanceOf(PlatinumError);
    expect([(err as PlatinumError).status, (err as PlatinumError).code]).toEqual([501, 'runtime_capability_unsupported']);
    expect(calls).toHaveLength(1);
  });

  test('a 5xx on resume IS a blip — it is retried', async () => {
    const { sbx, calls } = sandbox(() => {
      if (calls.length === 1) return sse();
      if (calls.length === 2) return json(502, { error: 'could not reach the in-VM agent', code: 'guest_unreachable' });
      return sse(frame('exit', { type: 'exit', exit_code: 0, stdout_offset: 0, stderr_offset: 0 }));
    });
    const events = await collect(new ProcessHandle(sbx.client, 'sbx_1', PROC.handle)
      .stream({ maxReconnects: 5, reconnectDelayMs: 1 }));
    expect(events.map((e) => e.type)).toEqual(['reconnect', 'reconnect', 'exit']);
    expect((events[1] as { error?: string }).error).toContain('502');
  });

  test('an error event throws typed — the control plane already retried it five times', async () => {
    const { sbx } = sandbox(() => sse(frame('error', { type: 'error', error: 'lost contact with the in-VM agent' })));
    let err: unknown;
    try { await collect(new ProcessHandle(sbx.client, 'sbx_1', PROC.handle).stream({ reconnectDelayMs: 1 })); }
    catch (e) { err = e; }
    expect(err).toBeInstanceOf(PlatinumError);
    expect((err as PlatinumError).code).toBe('process_stream_error');
    expect(String(err)).toContain('lost contact');
  });

  test('a UTF-8 character split across two frames is not mangled into two U+FFFDs', async () => {
    const { sbx } = sandbox(() => sse(
      frame('stdout', { type: 'stdout', data: 'ww==', encoding: 'base64', offset: 1 }),   // 0xC3
      frame('stdout', { type: 'stdout', data: 'qQ==', encoding: 'base64', offset: 2 }),   // 0xA9
      frame('exit', { type: 'exit', exit_code: 0, stdout_offset: 2, stderr_offset: 0 }),
    ));
    const events = await collect(new ProcessHandle(sbx.client, 'sbx_1', PROC.handle).stream());
    const text = events.filter((e) => e.type === 'stdout').map((e) => (e as { text: string }).text).join('');
    expect(text).toBe('é');
  });

  test('an aborted signal ends the iterator cleanly (return, not throw)', async () => {
    const ac = new AbortController();
    // A stream that stays open until the fetch signal fires — a live tail.
    const dn = new Platinum({
      token: 't', apiUrl: 'http://t',
      fetch: ((_url: any, init: any) => Promise.resolve(new Response(new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode(frame('stdout', { type: 'stdout', data: b64('tick'), encoding: 'base64', offset: 4 })));
          const sig: AbortSignal | undefined = init?.signal;
          const onAbort = () => { try { controller.error(new DOMException('aborted', 'AbortError')); } catch { /* closed */ } };
          if (sig) { if (sig.aborted) onAbort(); else sig.addEventListener('abort', onAbort); }
        },
      }), { status: 200 }))) as typeof fetch,
    });
    const events: ProcessStreamEvent[] = [];
    for await (const ev of new ProcessHandle(dn, 'sbx_1', PROC.handle).stream({ signal: ac.signal })) {
      events.push(ev);
      ac.abort();
    }
    expect(events.map((e) => e.type)).toEqual(['stdout']);
  });

  test('breaking out of the loop closes the connection instead of leaving it polling', async () => {
    let aborted = false;
    const dn = new Platinum({
      token: 't', apiUrl: 'http://t',
      fetch: ((_url: any, init: any) => Promise.resolve(new Response(new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode(frame('stdout', { type: 'stdout', data: b64('tick'), encoding: 'base64', offset: 4 })));
          const sig: AbortSignal | undefined = init?.signal;
          sig?.addEventListener('abort', () => {
            aborted = true;
            try { controller.error(new DOMException('aborted', 'AbortError')); } catch { /* closed */ }
          });
        },
      }), { status: 200 }))) as typeof fetch,
    });
    for await (const ev of new ProcessHandle(dn, 'sbx_1', PROC.handle).stream()) {
      if (ev.type === 'stdout') break;
    }
    // An abandoned SSE stream is a poll against the guest every 100 ms for as
    // long as the process lives, so the teardown is load-bearing.
    expect(aborted).toBe(true);
  });
});

describe('old guests', () => {
  const tooOld = json(409, {
    error: "this sandbox's in-VM agent predates managed processes, so /processes is not available on it",
    code: 'managed_procs_unsupported',
    agent_error: 'unknown op: proc_start',
  });

  test('409 managed_procs_unsupported is recognisable, so a caller can fall back to exec', async () => {
    const { sbx } = sandbox(() => tooOld.clone());
    let err: unknown;
    try { await sbx.process.start({ cmd: ['true'] }); } catch (e) { err = e; }
    expect(isManagedProcessesUnsupported(err)).toBe(true);
    expect(err).toBeInstanceOf(ConflictError);
    // …and nothing else is mistaken for it.
    expect(isManagedProcessesUnsupported(new PlatinumError(409, {}, 'x', 'sandbox_not_running'))).toBe(false);
    expect(isManagedProcessesUnsupported(new Error('unknown op: proc_start'))).toBe(false);
  });

  test('the stream endpoint reports it as a real status, not a 200 carrying an error', async () => {
    const { sbx } = sandbox(() => tooOld.clone());
    let err: unknown;
    try { await collect(new ProcessHandle(sbx.client, 'sbx_1', PROC.handle).stream({ reconnectDelayMs: 1 })); }
    catch (e) { err = e; }
    expect(isManagedProcessesUnsupported(err)).toBe(true);
  });
});

describe('sandbox wiring', () => {
  test('sbx.process is bound to the sandbox that owns it', async () => {
    const { dn } = client(() => json(200, { procs: [] }));
    const a = new Sandbox(dn, 'sbx_a');
    const b = new Sandbox(dn, 'sbx_b');
    expect(a.process.sandboxId).toBe('sbx_a');
    expect(b.process.sandboxId).toBe('sbx_b');
    expect(a.process).not.toBe(b.process);
  });

  test('a hydrated handle survives a round trip through JSON (reconnect after a restart)', async () => {
    const { dn } = client(() => json(200, { ...PROC, running: true }));
    const sbx = new Sandbox(dn, 'sbx_1');
    const saved = JSON.parse(JSON.stringify({ handle: PROC.handle, offset: 4096 }));
    const p = await sbx.process.get(saved.handle);
    expect(p.handle).toBe(PROC.handle);
  });
});
