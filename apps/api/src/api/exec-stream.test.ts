// POST /:id/exec with a timeout_ms over MAX_EXEC_TIMEOUT_MS STREAMS for an org
// with long commands on (flags.exec_long_stream, or the org's execLongStream
// override; off by default): 200 at once, a space every keepalive, then the
// JSON body the synchronous path would have sent (sandboxes.ts streamExec).
//
// Before: the route clamped such a timeout_ms to ~85 s, because the edge cuts a
// request that has sent no response bytes at ~90 s. On Dev (2026-12-05)
// `sleep 100; echo done` with timeout_ms 150000 came back
// {"result":{"ok":false,"exit_code":-1,"error":"timeout","timed_out":true},…,
// "timeout_ms":85000,"timeout_ms_clamped":true} after 85.2 s.
//
// Drives the REAL handler over a stubbed DB, a stubbed execInvm and a stubbed
// host_commands queue (the rig of exec-no-requeue.test.ts), with the real
// apiOnError, ensureErrorCode and auditSafetyNet around it as in server.ts, so
// a streamed body can be compared with the synchronous answer it stands for.
// The keepalive is shortened through PT_EXEC_STREAM_KEEPALIVE_MS. The setting is
// on for this file's org; the last block pins how the route resolves it.
import { afterAll, afterEach, beforeEach, describe, expect, mock, test } from 'bun:test';
import { Hono } from 'hono';

const KEEPALIVE_MS = 40;
const prevKeepalive = process.env.PT_EXEC_STREAM_KEEPALIVE_MS;
process.env.PT_EXEC_STREAM_KEEPALIVE_MS = String(KEEPALIVE_MS);

// A clock the tick test can move: bumpActivity writes at most once per 10 s per
// sandbox, so only a clock that moves faster than the ticks shows every one.
// It only ever moves forward (the route's token buckets read it too).
let nowSkewMs = 0;
const prevNow = Date.now;
Date.now = () => prevNow() + nowSkewMs;

const ORG = 'org_stream';
const SBX = {
  id: 'sbx_stream', orgId: ORG, templateId: 'tpl_1', hostId: 'host_1',
  state: 'running', deletedAt: null as Date | null, internalIp: '10.0.0.2' as string | null, vsockCid: 4242, envVars: null,
};
/** What every sandbox read returns; a test swaps it to move the sandbox under a call. */
let rows: any[] = [SBX];
const selectChain: any = {
  from() { return this; }, where() { return this; }, innerJoin() { return this; }, leftJoin() { return this; },
  orderBy() { return this; }, offset() { return this; },
  limit() { return Promise.resolve(rows); },
  then(resolve: any, reject: any) { return Promise.resolve(rows).then(resolve, reject); },
};
/** UPDATE … SET last_activity_at writes: bumpActivity's, the only one this rig can make. */
let activityWrites = 0;
const sqlText = (q: any) => (q?.queryChunks ?? []).map((ch: any) => (Array.isArray(ch?.value) ? ch.value.join('') : '')).join('');
mock.module('../db/client', () => ({
  db: {
    select: () => selectChain,
    execute: async (q: any) => { if (sqlText(q).includes('last_activity_at')) activityWrites++; return []; },
    insert: () => ({ values: async () => undefined, onConflictDoNothing: () => ({}) }),
    update: () => ({ set: () => ({ where: async () => undefined }) }),
    transaction: async (cb: any) => cb({}),
  },
  sql: {}, url: '',
}));

const OK = { ok: true, stdout: 'done\n', exit_code: 0 };
let execCalls = 0;
let execTimeoutSeen: number | null = null;
let execDelayMs = 0;
let execError: (() => Error) | null = null;
let onExec: (() => void) | null = null;
let execDone: Promise<void> = Promise.resolve();
const actualInvm = await import('../invmAgent');
mock.module('../invmAgent', () => ({
  ...actualInvm,
  execInvm: async (_id: string, _cmd: string[], timeoutMs: number) => {
    execCalls++;
    execTimeoutSeen = timeoutMs;
    let finished!: () => void;
    execDone = new Promise((r) => { finished = r; });
    try {
      if (execDelayMs) await Bun.sleep(execDelayMs);
      onExec?.();
      if (execError) throw execError();
      return OK;
    } finally {
      finished();
    }
  },
}));

let enqueued: any[] = [];
let waitResult: () => Promise<any> = async () => ({ result: { ok: true }, errorMessage: null });
const actualPolicy = await import('../hostCommandPolicy');
mock.module('../hostCommandPolicy', () => ({
  ...actualPolicy,
  enqueueHostCommand: async (row: any) => { enqueued.push(row); return 'cmd_stub'; },
}));
const actualHelpers = await import('./_helpers');
mock.module('./_helpers', () => ({
  ...actualHelpers,
  waitForCommand: async () => waitResult(),
}));

const { sandboxesRoute, MAX_EXEC_TIMEOUT_MS, STREAMED_EXEC_MAX_MS } = await import('./sandboxes');
const { apiOnError } = await import('../apiOnError');
const { ensureErrorCode } = await import('../apiError');
const { auditSafetyNet, _test: auditBuffer } = await import('../audit');
const { K, __setConfigValueForTest } = await import('../config');
const { finishStreams, streamHolds, _resetStreamHoldsForTests } = await import('../streamHolds');
const { sandboxHoldsOpen, sandboxHoldRefusalBody, _resetSandboxHoldsForTests } = await import('../sandboxHolds');
const LONG_ON = { [ORG]: { execLongStream: true } };
__setConfigValueForTest(K.ORG_OVERRIDES, LONG_ON);

const app = new Hono<{ Variables: { auth: any } }>();
app.use('*', ensureErrorCode);
app.use('*', async (c, next) => { c.set('auth', { role: 'org', orgId: ORG, apiKeyId: 'key_x', userId: 'usr_x' }); await next(); });
app.use('*', auditSafetyNet);
app.onError(apiOnError);
app.route('/v1/sandboxes', sandboxesRoute);

const post = (timeout_ms: number, env?: unknown) =>
  app.request(`/v1/sandboxes/${SBX.id}/exec`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ cmd: ['sh', '-c', 'sleep 100; echo done'], timeout_ms }),
  }, env as any);

const LONG = 150_000;
const CONNECT_FAILED = () =>
  Object.assign(new Error('connect ECONNREFUSED /var/platinum/data/vms/sbx_stream/vsock.sock'), { code: 'ECONNREFUSED' });

/** A streamed answer: 200, the header, whitespace first, then one JSON value. */
async function readStreamed(res: Response) {
  expect(res.status).toBe(200);
  expect(res.headers.get('x-pt-exec-streamed')).toBe('1');
  expect(res.headers.get('content-type')).toBe('application/json');
  const text = await res.text();
  expect(text).toMatch(/^ +\{/);
  return { text, body: JSON.parse(text) as any };
}

beforeEach(() => {
  rows = [SBX];
  execCalls = 0; execTimeoutSeen = null; execDelayMs = 0; execError = null; onExec = null;
  enqueued = [];
  waitResult = async () => ({ result: { ok: true }, errorMessage: null });
  auditBuffer.drain();
});

afterAll(() => {
  __setConfigValueForTest(K.ORG_OVERRIDES, undefined);
  __setConfigValueForTest(K.EXEC_LONG_STREAM, undefined);
  if (prevKeepalive === undefined) delete process.env.PT_EXEC_STREAM_KEEPALIVE_MS;
  else process.env.PT_EXEC_STREAM_KEEPALIVE_MS = prevKeepalive;
  Date.now = prevNow;
});

describe('POST /:id/exec over MAX_EXEC_TIMEOUT_MS streams', () => {
  test('200 at once, keepalive spaces while the command runs, then the result', async () => {
    execDelayMs = KEEPALIVE_MS * 15;
    const t0 = performance.now();
    const res = await post(LONG);
    const headersMs = performance.now() - t0;
    const { text, body } = await readStreamed(res);
    const totalMs = performance.now() - t0;
    console.log(`[exec-stream] headers ${headersMs.toFixed(0)} ms, body ${totalMs.toFixed(0)} ms, ${text.length - text.trimStart().length} spaces`);
    // The status went out before the command finished, not with its result.
    expect(headersMs).toBeLessThan(execDelayMs / 2);
    expect(totalMs).toBeGreaterThanOrEqual(execDelayMs);
    // One space at once, then one per keepalive.
    expect(text.length - text.trimStart().length).toBeGreaterThanOrEqual(3);
    // After the whitespace, the exact bytes the synchronous path sends.
    expect(text.trimStart()).toBe(JSON.stringify({ result: OK }));
    expect(body.result).toEqual(OK);
    // The guest got what was asked: nothing clamped below STREAMED_EXEC_MAX_MS.
    expect(execTimeoutSeen).toBe(LONG);
    expect(body.timeout_ms_clamped).toBeUndefined();
    expect(enqueued).toHaveLength(0);
  });

  test('a timeout_ms over STREAMED_EXEC_MAX_MS is clamped to it, and says so', async () => {
    const { body } = await readStreamed(await post(300_000));
    expect(execTimeoutSeen!).toBeLessThanOrEqual(STREAMED_EXEC_MAX_MS);
    expect(execTimeoutSeen!).toBeGreaterThan(STREAMED_EXEC_MAX_MS - 1_000);
    expect(body.timeout_ms).toBe(execTimeoutSeen);
    expect(body.timeout_ms_clamped).toBe(true);
  });

  test('every keepalive tick bumps the sandbox activity', async () => {
    execDelayMs = KEEPALIVE_MS * 10;
    // Move the clock past bumpActivity's 10 s throttle faster than the ticks.
    const clock = setInterval(() => { nowSkewMs += 11_000; }, KEEPALIVE_MS / 8);
    try {
      activityWrites = 0;
      const { text } = await readStreamed(await post(LONG));
      const spaces = text.length - text.trimStart().length;
      console.log(`[exec-stream] ${spaces} spaces, ${activityWrites} activity writes`);
      // One bump before the command (as on the synchronous path, and possibly
      // inside the throttle of the test before), then one per tick. Timers on
      // a loaded machine can land two ticks between two clock moves, so this
      // asks for most ticks, not every one; without the ticks it is at most 1.
      expect(spaces).toBeGreaterThanOrEqual(4);
      expect(activityWrites).toBeGreaterThanOrEqual(3);
      expect(activityWrites).toBeGreaterThanOrEqual((spaces - 1) / 2);
    } finally {
      clearInterval(clock);
    }
  });

  test("the server's idle timeout is held for the call and restored after", async () => {
    execDelayMs = KEEPALIVE_MS * 2;
    const timeouts: number[] = [];
    const server = { timeout: (_req: Request, s: number) => { timeouts.push(s); } };
    const res = await post(LONG, server);
    expect(timeouts).toEqual([255]);          // suspended when the stream began
    await readStreamed(res);
    expect(timeouts).toEqual([255, 255]);     // restored when it ended
    // A synchronous call never touches it.
    timeouts.length = 0;
    await post(30_000, server);
    expect(timeouts).toEqual([]);
  });

  test('the call writes its own audit row; the safety net writes none', async () => {
    await readStreamed(await post(LONG));
    const actions = auditBuffer.drain().map((r: any) => `${r.action}:${r.status}`);
    expect(actions).toEqual(['sandbox.exec:ok']);
  });

  test('the bytes reach a real socket before the result', async () => {
    execDelayMs = 1_000;
    const server = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: (req, srv) => app.fetch(req, srv) });
    try {
      const t0 = performance.now();
      const res = await fetch(`http://127.0.0.1:${server.port}/v1/sandboxes/${SBX.id}/exec`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ cmd: 'sleep 100; echo done', timeout_ms: LONG }),
      });
      const headersMs = performance.now() - t0;
      expect(res.headers.get('x-pt-exec-streamed')).toBe('1');
      const reader = res.body!.getReader();
      const first = await reader.read();
      const firstMs = performance.now() - t0;
      let text = new TextDecoder().decode(first.value);
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        text += new TextDecoder().decode(value);
      }
      console.log(`[exec-stream] socket: headers ${headersMs.toFixed(0)} ms, first byte ${firstMs.toFixed(0)} ms, end ${(performance.now() - t0).toFixed(0)} ms`);
      expect(headersMs).toBeLessThan(execDelayMs / 2);
      expect(firstMs).toBeLessThan(execDelayMs / 2);
      expect(new TextDecoder().decode(first.value).trim()).toBe('');
      expect(JSON.parse(text)).toEqual({ result: OK });
    } finally {
      server.stop(true);
    }
  });

  test('a client that goes away stops the writes, not the command', async () => {
    execDelayMs = KEEPALIVE_MS * 4;
    const res = await post(LONG);
    const reader = res.body!.getReader();
    await reader.read();                      // the first space
    await reader.cancel();
    await execDone;
    await Bun.sleep(KEEPALIVE_MS * 2);
    // The command ran to its end and was audited, as a dropped synchronous call is.
    expect(execCalls).toBe(1);
    expect(auditBuffer.drain().map((r: any) => r.action)).toEqual(['sandbox.exec']);
  });
});

describe('the boundary: everything at or under MAX_EXEC_TIMEOUT_MS is answered as before', () => {
  test('a short timeout is not streamed: same status, same bytes, no header', async () => {
    const res = await post(30_000);
    expect(res.status).toBe(200);
    expect(res.headers.get('x-pt-exec-streamed')).toBeNull();
    expect(await res.text()).toBe(JSON.stringify({ result: OK }));
    expect(execTimeoutSeen).toBe(30_000);
  });

  test('MAX_EXEC_TIMEOUT_MS itself is synchronous; one more streams', async () => {
    const at = await post(MAX_EXEC_TIMEOUT_MS);
    expect(at.headers.get('x-pt-exec-streamed')).toBeNull();
    expect((await at.text()).startsWith('{')).toBe(true);
    await readStreamed(await post(MAX_EXEC_TIMEOUT_MS + 1));
  });

  test('a sandbox with no guest address is never streamed (queued and clamped, as before)', async () => {
    rows = [{ ...SBX, id: 'sbx_noip', internalIp: null }];
    const res = await app.request('/v1/sandboxes/sbx_noip/exec', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ cmd: 'true', timeout_ms: LONG }),
    });
    expect(res.status).toBe(200);
    expect(res.headers.get('x-pt-exec-streamed')).toBeNull();
    const body = await res.json() as any;
    expect(enqueued).toHaveLength(1);
    expect(enqueued[0].payload.timeoutMs).toBeLessThan(MAX_EXEC_TIMEOUT_MS);
    expect(body.timeout_ms).toBe(enqueued[0].payload.timeoutMs);
    expect(body.timeout_ms_clamped).toBe(true);
  });

  test('a refusal before the command is still its own status, never streamed', async () => {
    rows = [{ ...SBX, id: 'sbx_stopped', state: 'stopped' }];
    const res = await app.request('/v1/sandboxes/sbx_stopped/exec', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ cmd: 'true', timeout_ms: LONG }),
    });
    expect(res.status).toBe(409);
    expect(res.headers.get('x-pt-exec-streamed')).toBeNull();
    expect(((await res.json()) as any).code).toBe('sandbox_not_running');
    expect(execCalls).toBe(0);
  });
});

// A non-200 outcome after the stream began cannot change the status: its body
// is kept with the `code` the synchronous answer carries (ensureErrorCode's, when
// the route set none). Each case runs the synchronous call too and compares.
describe('a streamed failure is the synchronous body, with the same code, under 200', () => {
  async function bothWays(arrange: () => void) {
    arrange();
    const sync = await post(30_000);
    const syncBody = await sync.json() as any;
    const syncTimeout = execTimeoutSeen;
    auditBuffer.drain();
    arrange();
    const { body } = await readStreamed(await post(LONG));
    return { syncStatus: sync.status, syncBody, syncTimeout, body };
  }

  test('a lost dial goes through the queued fallback, inside the stream', async () => {
    execError = CONNECT_FAILED;
    const { body } = await readStreamed(await post(LONG));
    expect(execCalls).toBe(1);
    expect(enqueued).toHaveLength(1);
    expect(enqueued[0].op).toBe('sandbox.exec');
    expect(enqueued[0].payload.timeoutMs).toBe(LONG);
    expect(body).toEqual({ result: { ok: true }, error: null });
  });

  test('output over the cap: output_too_large, never re-sent', async () => {
    const { syncStatus, syncBody, body } = await bothWays(() => {
      execError = () => new (actualInvm as any).RpcReplyTooLarge('vsock-rpc proxy 502: oversized framed reply 17000123\n', 17_000_123);
    });
    expect(syncStatus).toBe(413);
    expect(body.code).toBe('output_too_large');
    expect(body).toEqual(syncBody);
    expect(enqueued).toHaveLength(0);
    const rows = auditBuffer.drain();
    expect(rows.map((r: any) => [r.action, r.status, r.metadata?.code])).toEqual([['sandbox.exec', 'error', 'output_too_large']]);
  });

  test('a delivered command that timed out: exec_timeout, never re-queued', async () => {
    const { syncStatus, syncBody, body } = await bothWays(() => {
      execError = () => Object.assign(new Error('The operation was aborted'), { name: 'AbortError' });
    });
    expect(syncStatus).toBe(504);
    expect(syncBody.code).toBe('exec_timeout');
    expect(body.code).toBe('exec_timeout');
    expect(body.error).toBe(`exec timed out after ${LONG}ms (the command may still be running in the sandbox)`);
    expect(enqueued).toHaveLength(0);
  });

  test('the sandbox deleted under a lost dial: sandbox_not_found', async () => {
    const { syncStatus, syncBody, body } = await bothWays(() => {
      rows = [SBX];
      execError = CONNECT_FAILED;
      onExec = () => { rows = [{ ...SBX, deletedAt: new Date() }]; };
    });
    expect(syncStatus).toBe(404);
    expect(body).toEqual(syncBody);
    expect(body.code).toBe('sandbox_not_found');
    expect(enqueued).toHaveLength(0);
  });

  test('the sandbox stopped under a lost dial: sandbox_not_running, and no audit row', async () => {
    const { syncStatus, syncBody, body } = await bothWays(() => {
      rows = [SBX];
      execError = CONNECT_FAILED;
      onExec = () => { rows = [{ ...SBX, state: 'stopped' }]; };
    });
    expect(syncStatus).toBe(409);
    expect(body).toEqual(syncBody);
    expect(body).toMatchObject({ code: 'sandbox_not_running', state: 'stopped' });
    // A refusal changed nothing; the safety net records none for the 409 either.
    expect(auditBuffer.drain()).toHaveLength(0);
  });

  test('the host agent never answering the queue: the status-derived code', async () => {
    const { syncStatus, syncBody, body } = await bothWays(() => {
      execError = CONNECT_FAILED;
      waitResult = async () => null;
    });
    expect(syncStatus).toBe(504);
    expect(body).toEqual(syncBody);
    expect(body.code).toBe('upstream_timeout');
  });

  test('a fault (the database) is what the error boundary would have answered', async () => {
    const { syncStatus, syncBody, body } = await bothWays(() => {
      execError = CONNECT_FAILED;
      waitResult = async () => { throw Object.assign(new Error('write CONNECTION_ENDED db:6432'), { code: 'CONNECTION_ENDED' }); };
    });
    expect(syncStatus).toBe(503);
    expect(body).toEqual(syncBody);
    expect(body.code).toBe('unavailable');
  });
});

// Off by default; the org's own override wins over the global flag either way
// (config.ts execLongStreamEnabled). Off, a long call is the synchronous one it
// has always been: clamped to the budget, no header, no whitespace.
describe('the setting decides, per org', () => {
  async function streamedFor(overrides: unknown, globalFlag: boolean | undefined) {
    __setConfigValueForTest(K.ORG_OVERRIDES, overrides);
    __setConfigValueForTest(K.EXEC_LONG_STREAM, globalFlag);
    try {
      const res = await post(LONG);
      const text = await res.text();
      return { streamed: res.headers.get('x-pt-exec-streamed') === '1', text, guest: execTimeoutSeen };
    } finally {
      __setConfigValueForTest(K.ORG_OVERRIDES, LONG_ON);
      __setConfigValueForTest(K.EXEC_LONG_STREAM, undefined);
    }
  }

  test('off by default: the long call is clamped, exactly as before', async () => {
    const r = await streamedFor(undefined, undefined);
    expect(r.streamed).toBe(false);
    expect(r.text.startsWith('{')).toBe(true);
    const body = JSON.parse(r.text);
    expect(r.guest!).toBeLessThanOrEqual(MAX_EXEC_TIMEOUT_MS);
    expect(body.timeout_ms).toBe(r.guest);
    expect(body.timeout_ms_clamped).toBe(true);
  });

  test('another org with the setting does not turn it on for this one', async () => {
    expect((await streamedFor({ org_someone_else: { execLongStream: true } }, undefined)).streamed).toBe(false);
  });

  test('the org override on: streamed while the global flag is off', async () => {
    const r = await streamedFor({ [ORG]: { execLongStream: true } }, false);
    expect(r.streamed).toBe(true);
    expect(r.guest).toBe(LONG);
  });

  test('the global flag on: streamed for an org with no override', async () => {
    expect((await streamedFor(undefined, true)).streamed).toBe(true);
  });

  test('the org override off: synchronous while the global flag is on', async () => {
    const r = await streamedFor({ [ORG]: { execLongStream: false } }, true);
    expect(r.streamed).toBe(false);
    expect(JSON.parse(r.text).timeout_ms_clamped).toBe(true);
  });
});

const decoder = new TextDecoder();
async function readAll(reader: { read(): Promise<{ value?: Uint8Array; done: boolean }> }, first = "") {
  let text = first;
  for (;;) {
    const { value, done } = await reader.read();
    if (done) return text;
    text += decoder.decode(value);
  }
}

// A deploy's drain (server.ts gracefulShutdown) used to count a streamed exec as
// done once its handler returned the 200, and exit under the open body: the
// client read 200, spaces and EOF. The stream now holds the drain open
// (streamHolds.ts) and, asked to finish before the drain deadline, ends with a
// typed answer and its audit row.
describe('a deploy drain ends an open stream with a typed answer', () => {
  afterEach(() => { _resetStreamHoldsForTests(); });

  test('the open stream holds the drain; asked to finish, it answers exec_interrupted with the clamp echo', async () => {
    execDelayMs = KEEPALIVE_MS * 15;
    const res = await post(300_000);
    expect(res.headers.get('x-pt-exec-streamed')).toBe('1');
    const reader = res.body!.getReader();
    const first = decoder.decode((await reader.read()).value);
    expect(streamHolds()).toBe(1);
    finishStreams();
    const text = await readAll(reader, first);
    expect(text).toMatch(/^ +\{/);
    expect(JSON.parse(text)).toEqual({
      error: 'the control plane restarted while the command ran; it may still be running in the sandbox',
      code: 'exec_interrupted',
      timeout_ms: execTimeoutSeen,
      timeout_ms_clamped: true,
    });
    expect(execTimeoutSeen!).toBeLessThanOrEqual(STREAMED_EXEC_MAX_MS);
    expect(streamHolds()).toBe(0);   // the drain may exit now
    expect(auditBuffer.drain().map((r: any) => [r.action, r.status, r.metadata?.code]))
      .toEqual([['sandbox.exec', 'error', 'exec_interrupted']]);
    // The command still ends in the guest; it writes its own row and no second body.
    await execDone;
    await Bun.sleep(KEEPALIVE_MS);
    expect(auditBuffer.drain().map((r: any) => `${r.action}:${r.status}`)).toEqual(['sandbox.exec:ok']);
  });

  test('a command that ends before the ask answers normally and releases the drain', async () => {
    const res = await post(LONG);
    const { body } = await readStreamed(res);
    expect(body).toEqual({ result: OK });
    expect(streamHolds()).toBe(0);
  });

  test('a client that goes away releases the drain at once', async () => {
    execDelayMs = KEEPALIVE_MS * 6;
    const res = await post(LONG);
    const reader = res.body!.getReader();
    await reader.read();
    expect(streamHolds()).toBe(1);
    await reader.cancel();
    expect(streamHolds()).toBe(0);
    await execDone;
  });

  test('once the drain is finishing streams, a new long call is refused before the 200 and nothing runs', async () => {
    finishStreams();
    const res = await post(LONG);
    expect(res.status).toBe(503);
    expect(res.headers.get('x-pt-exec-streamed')).toBeNull();
    expect(res.headers.get('retry-after')).toBe('5');
    expect(await res.json()).toEqual({ error: 'shutting down', code: 'shutting_down' });
    expect(execCalls).toBe(0);
    // A synchronous call is the drain gate's business (server.ts), not this route's.
    expect((await post(30_000)).status).toBe(200);
  });
});

// A streamed exec holds one guest RPC for up to 290 s, so it takes one slot of
// the per-sandbox / per-org cap on long-held guest calls (sandboxHolds.ts),
// decided before the 200: a refusal is the same 429 the other long-held calls
// answer, and the slot is back when the run settles.
describe('a streamed exec holds one slot of the long-held-call cap', () => {
  const prevCap = process.env.PT_SBX_HOLDS_PER_SANDBOX_MAX;
  afterEach(() => {
    if (prevCap === undefined) delete process.env.PT_SBX_HOLDS_PER_SANDBOX_MAX;
    else process.env.PT_SBX_HOLDS_PER_SANDBOX_MAX = prevCap;
    _resetSandboxHoldsForTests();
  });

  test('held for the run, refused past the cap with the same 429 before any 200, released after', async () => {
    process.env.PT_SBX_HOLDS_PER_SANDBOX_MAX = '1';
    execDelayMs = KEEPALIVE_MS * 6;
    const first = await post(LONG);
    expect(first.headers.get('x-pt-exec-streamed')).toBe('1');
    expect(sandboxHoldsOpen(SBX.id)).toBe(1);
    const second = await post(LONG);
    expect(second.status).toBe(429);
    expect(second.headers.get('x-pt-exec-streamed')).toBeNull();
    expect(second.headers.get('retry-after')).toBeTruthy();
    expect(await second.json()).toEqual(sandboxHoldRefusalBody({ ok: false, scope: 'sandbox', limit: 1 }));
    expect(execCalls).toBe(1);   // the refused call ran nothing
    await readStreamed(first);
    await Bun.sleep(5);
    expect(sandboxHoldsOpen(SBX.id)).toBe(0);
  });

  test('a synchronous call takes no slot', async () => {
    process.env.PT_SBX_HOLDS_PER_SANDBOX_MAX = '1';
    execDelayMs = KEEPALIVE_MS * 4;
    const long = await post(LONG);
    expect(sandboxHoldsOpen(SBX.id)).toBe(1);
    const short = await post(30_000);
    expect(short.status).toBe(200);
    await readStreamed(long);
  });
});
