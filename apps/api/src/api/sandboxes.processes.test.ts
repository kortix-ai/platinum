// /v1/sandboxes/:id/processes/* — the managed-process routes, at route level.
//
// The REAL handlers run over a stubbed DB and a stubbed invmAgent, so what is
// under test is the control-plane half: the auth/ownership guards, the argument
// translation into the guest's wire contract, and the two behaviours that are
// invisible from a single response body —
//
//   1. an old guest ("unknown op: proc_start") is a 409 with an actionable
//      message, NEVER a 500. It is the outcome for every sandbox built from a
//      template that predates this feature, i.e. all of them on the day it
//      ships, so getting it wrong pages someone for a working system.
//   2. the SSE loop TERMINATES — on exit, on client disconnect, and on a guest
//      that stops answering. A leaked poller is an RPC every 100ms against a
//      guest for as long as the process lives, and nothing in a passing
//      response body would ever reveal it.
//
// Run: cd apps/api && bun test src/api/sandboxes.processes.test.ts

import { test, expect, mock, beforeEach } from 'bun:test';
import { Hono } from 'hono';

// ── the DB stub ─────────────────────────────────────────────────────────────
// Only two things touch it here: loadSbxCached (one select) and bumpActivity
// (one execute). Ownership is simulated rather than executed — orgScope() built
// the real predicate, and this stands in for Postgres honouring it, which is
// what makes "wrong org ⇒ no row ⇒ 404" testable without a database.

const ORG = 'org_proc';
// A FRESH id per test. loadSbxCached memoises the row for 1s keyed (org, id),
// so a shared id would let one test's row — and its state — answer the next
// test's request, which is exactly how the first draft of this file "passed"
// a stopped-sandbox assertion against a running row.
let ID = 'sbx_proc0';
let seq = 0;
let row: any = null;
let currentAuth: any;

const rowsFor = () => (row && (currentAuth?.role === 'admin' || currentAuth?.orgId === row.orgId) ? [row] : []);

const dbFake: any = {
  select: () => {
    const chain: any = {
      from: () => chain,
      where: () => chain,
      orderBy: () => chain,
      limit: () => Promise.resolve(rowsFor()),
      then: (res: any, rej: any) => Promise.resolve(rowsFor()).then(res, rej),
    };
    return chain;
  },
  insert: () => ({ values: async () => undefined, returning: async () => [] }),
  update: () => ({ set: () => ({ where: async () => undefined }) }),
  delete: () => ({ where: async () => undefined }),
  execute: async () => [],
};
dbFake.transaction = async (cb: any) => cb(dbFake);
mock.module('../db/client', () => ({ db: dbFake, sql: {}, url: '' }));

let audits: string[] = [];
const actualAudit = await import('../audit');
mock.module('../audit', () => ({
  ...actualAudit,
  audit: async (_c: any, action: string) => { audits.push(action); },
}));

// ── the guest stub ──────────────────────────────────────────────────────────
// isUnknownOpError stays REAL: the old-guest classification is the thing under
// test in two of the cases below, and a stubbed predicate would assert nothing.

type Call = { op: string; args: any[] };
let calls: Call[] = [];
/** Replies keyed by verb. A function is called per invocation (so a stream can
 *  answer differently on each poll); anything else is returned as-is. */
let replies: Record<string, any> = {};
const nth = (op: string) => calls.filter((c) => c.op === op).length;

function stub(op: string) {
  return async (...args: any[]) => {
    const n = nth(op);
    calls.push({ op, args });
    const r = replies[op];
    const out = typeof r === 'function' ? r(n) : r;
    if (out instanceof Error) throw out;
    return out ?? { ok: true };
  };
}

const logs = (over: Partial<Record<string, any>> = {}) => ({
  ok: true,
  stdout: Buffer.alloc(0), stderr: Buffer.alloc(0),
  stdout_offset: 0, stderr_offset: 0,
  stdout_dropped: 0, stderr_dropped: 0,
  running: true, exit_code: 0,
  ...over,
});

const actualInvm = await import('../invmAgent');
mock.module('../invmAgent', () => ({
  ...actualInvm,
  procStart: stub('procStart'),
  procList: stub('procList'),
  procLogs: stub('procLogs'),
  procStdin: stub('procStdin'),
  procSignal: stub('procSignal'),
  procKill: stub('procKill'),
  procResize: stub('procResize'),
  procWait: stub('procWait'),
  // A start that never left for the guest: the real mark is private to invmAgent.ts.
  rpcRequestNotSent: (e: any) => e?.notSent === true,
}));

// The process start keys (procIdempotency.ts), in memory: what the route does
// with each answer is under test here; the table itself in procIdempotency.int.test.ts.
const idemRows = new Map<string, { hash: string; handle: string | null; pid: number | null; pty: boolean }>();
mock.module('../procIdempotency', () => ({
  claimProcKey: async (sbx: string, actor: string, key: string, hash: string) => {
    const k = `${sbx}|${actor}|${key}`;
    const row = idemRows.get(k);
    if (!row) { idemRows.set(k, { hash, handle: null, pid: null, pty: false }); return { kind: 'fresh' }; }
    if (row.hash !== hash) return { kind: 'mismatch' };
    if (row.handle == null) return { kind: 'pending' };
    return { kind: 'replay', handle: row.handle, pid: row.pid, pty: row.pty };
  },
  recordProcStart: async (sbx: string, actor: string, key: string, r: { handle: string; pid: number | null; pty: boolean }) => {
    Object.assign(idemRows.get(`${sbx}|${actor}|${key}`)!, r);
  },
  releaseProcKey: async (sbx: string, actor: string, key: string) => {
    const k = `${sbx}|${actor}|${key}`;
    if (idemRows.get(k)?.handle == null) idemRows.delete(k);
  },
}));

const { sandboxesRoute } = await import('./sandboxes');

// ── app ─────────────────────────────────────────────────────────────────────

const app = new Hono<{ Variables: { auth: any } }>();
app.use('*', async (c, next) => { c.set('auth', currentAuth); await next(); });
app.onError((e: any, c: any) => c.json({ error: String(e?.message ?? e), code: 'internal' }, 500));
app.route('/', sandboxesRoute);

const req = (method: string, path: string, body?: any, auth?: any) => {
  currentAuth = auth ?? { role: 'org', orgId: ORG, userId: 'usr_a', apiKeyId: 'key_a' };
  return app.request(path, {
    method,
    headers: { 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
};
const jsonOf = async (r: Response) => (await r.json()) as any;
const argsOf = (op: string) => calls.find((c) => c.op === op)?.args;

beforeEach(() => {
  calls = []; replies = {}; audits = [];
  ID = `sbx_proc${++seq}`;
  row = {
    id: ID, orgId: ORG, state: 'running', hostId: 'host_1', deletedAt: null,
    internalIp: '10.0.0.7', envVars: {}, metadata: {},
  };
});

// ── 1. start ────────────────────────────────────────────────────────────────

test('POST /processes starts a process and answers 201 with the handle', async () => {
  replies.procStart = { ok: true, handle: 'p_00112233445566aa', pid: 4242 };
  const r = await req('POST', `/${ID}/processes`, { cmd: ['python', '-m', 'http.server'], cwd: '/workspace' });
  expect(r.status, JSON.stringify(await r.clone().json())).toBe(201);
  expect(await jsonOf(r)).toEqual({ handle: 'p_00112233445566aa', pid: 4242, pty: false });

  const [sandboxId, opts] = argsOf('procStart')!;
  expect(sandboxId).toBe(ID);
  expect(opts.cmd).toEqual(['python', '-m', 'http.server']);
  expect(opts.cwd).toBe('/workspace');
  // 0 = no timeout, and it must be SENT: a managed process that silently died
  // at /exec's 30s default would defeat the whole point of starting one.
  expect(opts.timeoutMs).toBe(0);
  expect(audits).toContain('sandbox.proc_start');
});

test('a string cmd is wrapped in sh -c, exactly like /exec', async () => {
  replies.procStart = { ok: true, handle: 'p_00112233445566ab', pid: 7 };
  await req('POST', `/${ID}/processes`, { cmd: 'npm run dev' });
  expect(argsOf('procStart')![1].cmd).toEqual(['sh', '-c', 'npm run dev']);
});

test('sandbox envVars are injected, and request env wins over them', async () => {
  row.envVars = { API_KEY: 'from-sandbox', SHARED: 'sandbox' };
  replies.procStart = { ok: true, handle: 'p_00112233445566ac', pid: 8 };
  await req('POST', `/${ID}/processes`, { cmd: ['env'], env: { SHARED: 'request' } });
  const env: string[] = argsOf('procStart')![1].env;
  expect(env).toContain('API_KEY=from-sandbox');
  expect(env).toContain('SHARED=request');
  expect(env).not.toContain('SHARED=sandbox');
});

test('a failed fork is the caller’s 400, not a bad gateway', async () => {
  replies.procStart = { ok: false, error: 'fork/exec /bin/nope: no such file or directory' };
  const r = await req('POST', `/${ID}/processes`, { cmd: ['/bin/nope'] });
  expect(r.status).toBe(400);
  expect((await jsonOf(r)).code).toBe('process_start_failed');
});

// ── 1b. start with an Idempotency-Key ─────────────────────────────────────────

const keyed = (body: any, key = 'stage-key-0001') => {
  currentAuth = { role: 'org', orgId: ORG, userId: 'usr_a', apiKeyId: 'key_a' };
  return app.request(`/${ID}/processes`, {
    method: 'POST', headers: { 'content-type': 'application/json', 'idempotency-key': key }, body: JSON.stringify(body),
  });
};

test('a keyed start retried after a lost answer gets the original handle; the process starts once', async () => {
  replies.procStart = { ok: true, handle: 'p_00112233445566b0', pid: 11 };
  const a = await keyed({ cmd: ['bash', '-c', 'make test'] });
  expect(a.status).toBe(201);
  expect(await jsonOf(a)).toEqual({ handle: 'p_00112233445566b0', pid: 11, pty: false, replayed: false, idempotency_key: 'stage-key-0001' });
  const b = await keyed({ cmd: ['bash', '-c', 'make test'] });
  expect(b.status).toBe(200);
  expect(await jsonOf(b)).toEqual({ handle: 'p_00112233445566b0', pid: 11, pty: false, replayed: true, idempotency_key: 'stage-key-0001' });
  expect(nth('procStart')).toBe(1);
});

test('the same key for a different process is refused, and starts nothing', async () => {
  replies.procStart = { ok: true, handle: 'p_00112233445566b1', pid: 12 };
  expect((await keyed({ cmd: ['true'] })).status).toBe(201);
  const r = await keyed({ cmd: ['false'] });
  expect(r.status).toBe(422);
  expect((await jsonOf(r)).code).toBe('idempotency_key_reused');
  expect(nth('procStart')).toBe(1);
});

test('a keyed start whose guest answer was lost: a retry is 409 in progress, never a second process', async () => {
  replies.procStart = new Error('vsock: connection reset');
  const a = await keyed({ cmd: ['make'] });
  expect(a.status).toBeGreaterThanOrEqual(500);
  replies.procStart = { ok: true, handle: 'p_00112233445566b2', pid: 13 };
  const b = await keyed({ cmd: ['make'] });
  expect(b.status).toBe(409);
  expect((await jsonOf(b)).code).toBe('idempotency_in_progress');
  expect(nth('procStart')).toBe(1);
});

test('a keyed start that never reached the guest releases its key: a retry starts it', async () => {
  replies.procStart = (n: number) => (n === 0 ? Object.assign(new Error('dial vsock: connection refused'), { notSent: true }) : { ok: true, handle: 'p_00112233445566b4', pid: 15 });
  expect((await keyed({ cmd: ['make'] })).status).toBe(502);
  expect((await keyed({ cmd: ['make'] })).status).toBe(201);
  expect(nth('procStart')).toBe(2);
});

test('a keyed start the guest refused outright never ran: the same key may start it', async () => {
  replies.procStart = (n: number) => (n === 0 ? { ok: false, error: 'fork/exec /bin/x: no such file or directory' } : { ok: true, handle: 'p_00112233445566b3', pid: 14 });
  expect((await keyed({ cmd: ['/bin/x'] })).status).toBe(400);
  expect((await keyed({ cmd: ['/bin/x'] })).status).toBe(201);
  expect(nth('procStart')).toBe(2);
});

test('an invalid Idempotency-Key is a 400 before any start', async () => {
  const r = await keyed({ cmd: ['true'] }, 'short');
  expect(r.status).toBe(400);
  expect((await jsonOf(r)).code).toBe('idempotency_key_invalid');
  expect(nth('procStart')).toBe(0);
});

// ── 2. list ─────────────────────────────────────────────────────────────────

test('GET /processes returns the registry, exited records included', async () => {
  const procs = [
    { handle: 'p_00112233445566aa', pid: 4242, cmd: ['python'], running: true, exit_code: 0 },
    { handle: 'p_00112233445566bb', pid: 4243, cmd: ['sh'], running: false, exit_code: 3 },
  ];
  replies.procList = { ok: true, procs };
  const r = await req('GET', `/${ID}/processes`);
  expect(r.status).toBe(200);
  expect(await jsonOf(r)).toEqual({ procs });
});

test('GET /processes/:handle 404s a handle the registry does not know', async () => {
  replies.procList = { ok: true, procs: [] };
  const r = await req('GET', `/${ID}/processes/p_00112233445566aa`);
  expect(r.status).toBe(404);
  expect((await jsonOf(r)).code).toBe('process_not_found');
});

test('wait_ms is capped below the 60s HTTP edge and forwarded at the boundary', async () => {
  const proc = { handle: 'p_00112233445566aa', pid: 42, cmd: ['sleep'], running: true, exit_code: 0 };
  replies.procWait = { ok: true, running: true, timed_out: true };
  replies.procList = { ok: true, procs: [proc] };
  const r = await req('GET', `/${ID}/processes/${proc.handle}?wait_ms=55000`);
  expect(r.status).toBe(200);
  expect(argsOf('procWait')).toEqual([ID, proc.handle, 55_000]);

  calls = [];
  const tooLong = await req('GET', `/${ID}/processes/${proc.handle}?wait_ms=60000`);
  expect(tooLong.status).toBe(400);
  expect(calls.some((c) => c.op === 'procWait')).toBe(false);
});

test('a malformed handle is rejected without spending a guest round trip', async () => {
  const r = await req('GET', `/${ID}/processes/not-a-handle/logs`);
  expect(r.status).toBe(400);
  expect(calls.length).toBe(0);
});

// ── 3. logs: offsets in, offsets out ────────────────────────────────────────

test('GET /logs passes the offsets and limit through, and decodes the payloads', async () => {
  replies.procLogs = logs({
    stdout: Buffer.from('hello\n'), stderr: Buffer.from('warn\n'),
    stdout_offset: 4102, stderr_offset: 205, stdout_dropped: 12,
    running: false, exit_code: 0,
  });
  const r = await req('GET', `/${ID}/processes/p_00112233445566aa/logs?stdout_offset=4096&stderr_offset=200&limit=1024`);
  expect(r.status).toBe(200);
  const b = await jsonOf(r);
  expect(b.stdout).toBe('hello\n');
  expect(b.stderr).toBe('warn\n');
  expect(b.encoding).toBe('utf8');
  // The offsets the caller must send back next time — the whole reconnect story.
  expect(b.stdout_offset).toBe(4102);
  expect(b.stderr_offset).toBe(205);
  // A hole, surfaced rather than silently concatenated over.
  expect(b.stdout_dropped).toBe(12);
  expect(b.running).toBe(false);

  const [, handle, opts] = argsOf('procLogs')!;
  expect(handle).toBe('p_00112233445566aa');
  expect(opts).toEqual({ offset: 4096, stderrOffset: 200, limit: 1024 });
});

test('?encoding=base64 returns the exact bytes (utf8 would mangle them)', async () => {
  // 0xff is not valid UTF-8: decoded as text it becomes U+FFFD and the caller
  // silently receives different bytes than the process wrote.
  const raw = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0xff]);
  replies.procLogs = logs({ stdout: raw, stdout_offset: 5 });
  const r = await req('GET', `/${ID}/processes/p_00112233445566aa/logs?encoding=base64`);
  const b = await jsonOf(r);
  expect(b.encoding).toBe('base64');
  expect(Buffer.from(b.stdout, 'base64').equals(raw)).toBe(true);
});

test('a garbage offset is a 400 before the RPC, not a silent 0', async () => {
  const r = await req('GET', `/${ID}/processes/p_00112233445566aa/logs?stdout_offset=-5`);
  expect(r.status).toBe(400);
  expect(calls.length).toBe(0);
});

// ── 4. write paths ──────────────────────────────────────────────────────────

test('POST /stdin base64-encodes the body for the guest and reports the write', async () => {
  replies.procStdin = { ok: true, written: 6 };
  const r = await req('POST', `/${ID}/processes/p_00112233445566aa/stdin`, { data: 'hello\n' });
  expect(r.status).toBe(200);
  expect(await jsonOf(r)).toEqual({ written: 6, closed: false });
  const [, , data, close] = argsOf('procStdin')!;
  expect(Buffer.from(data).toString('utf8')).toBe('hello\n');
  expect(close).toBe(false);
});

test('a per-sandbox stdin flood is refused by the sandbox RPC bucket, with a code', async () => {
  // Process I/O no longer draws from the org write budget (writeLimit.ts), so this
  // per-sandbox bucket is now the one that answers a single-sandbox flood. It used
  // to answer a bare {error} with no code; SDKs could not tell it from any 429.
  process.env.PT_SBX_RPC_RATE = '1';
  process.env.PT_SBX_RPC_BURST = '3';
  try {
    replies.procStdin = { ok: true, written: 1 };
    const codes: number[] = [];
    let refusal: any = null, retryAfter: string | null = null;
    for (let i = 0; i < 5; i++) {
      const r = await req('POST', `/${ID}/processes/p_00112233445566aa/stdin`, { data: 'x' });
      codes.push(r.status);
      if (r.status === 429 && !refusal) { refusal = await jsonOf(r); retryAfter = r.headers.get('retry-after'); }
    }
    expect(codes.filter((c) => c === 200).length).toBe(3);
    expect(codes.filter((c) => c === 429).length).toBe(2);
    expect(refusal.code).toBe('rate_limited');
    expect(refusal.bucket).toBe('sandbox_rpc');
    expect(refusal.limit_per_s).toBe(1);
    expect(Number(retryAfter)).toBeGreaterThanOrEqual(1);
    // a refused write never reached the guest
    expect(nth('procStdin')).toBe(3);
  } finally {
    delete process.env.PT_SBX_RPC_RATE;
    delete process.env.PT_SBX_RPC_BURST;
  }
});

test('POST /signal accepts a name and forwards the number; group stays the guest’s default', async () => {
  replies.procSignal = { ok: true };
  const r = await req('POST', `/${ID}/processes/p_00112233445566aa/signal`, { signal: 'SIGTERM' });
  expect(r.status).toBe(200);
  const [, , signal, group] = argsOf('procSignal')!;
  expect(signal).toBe(15);
  // NOT false, NOT true: unsent, so the guest applies its own default (true).
  expect(group).toBeUndefined();
});

test('signalling an exited process is a 409, not a 500', async () => {
  replies.procSignal = { ok: false, error: 'process not running' };
  const r = await req('POST', `/${ID}/processes/p_00112233445566aa/signal`, { signal: 15 });
  expect(r.status).toBe(409);
  expect((await jsonOf(r)).code).toBe('process_not_running');
});

test('stdin to an exited process is a 409 process_not_running, not a 502 the edge replaces', async () => {
  // procmgr.go returns the write error verbatim; an exited reader means EPIPE.
  replies.procStdin = { ok: false, error: 'write |1: broken pipe', written: 0 };
  const r = await req('POST', `/${ID}/processes/p_00112233445566aa/stdin`, { data: 'hi\n' });
  expect(r.status).toBe(409);
  const body = await jsonOf(r);
  expect(body.code).toBe('process_not_running');
  expect(body.written).toBe(0);
  expect(String(body.message ?? body.error)).toContain('broken pipe');
});

test('a stdin write the process is not reading is a 409 stdin_not_read with the bytes written', async () => {
  replies.procStdin = { ok: false, error: 'stdin write timed out after 10s: the process is not reading its input', written: 65536 };
  const r = await req('POST', `/${ID}/processes/p_00112233445566aa/stdin`, { data: 'x'.repeat(70000) });
  expect(r.status).toBe(409);
  const body = await jsonOf(r);
  expect(body.code).toBe('stdin_not_read');
  expect(body.written).toBe(65536);
});

test('resize on a non-PTY process is a 409 that says why', async () => {
  replies.procResize = { ok: false, error: 'not a pty' };
  const r = await req('POST', `/${ID}/processes/p_00112233445566aa/resize`, { cols: 120, rows: 40 });
  expect(r.status).toBe(409);
  expect((await jsonOf(r)).code).toBe('not_a_pty');
});

test('DELETE kills and audits; the record is retained, so it stays idempotent', async () => {
  replies.procKill = { ok: true };
  const r = await req('DELETE', `/${ID}/processes/p_00112233445566aa`);
  expect(r.status).toBe(200);
  expect(await jsonOf(r)).toEqual({ ok: true, handle: 'p_00112233445566aa' });
  expect(audits).toContain('sandbox.proc_kill');
});

// ── 5. the old-guest contract ───────────────────────────────────────────────

test('an agent that predates managed processes is a 409, never a 500', async () => {
  replies.procStart = { ok: false, error: 'unknown op: proc_start' };
  const r = await req('POST', `/${ID}/processes`, { cmd: ['true'] });
  expect(r.status).toBe(409);
  const b = await jsonOf(r);
  expect(b.code).toBe('managed_procs_unsupported');
  // The message has to tell an operator what to DO. "guest error" does not.
  expect(b.error).toMatch(/rebuild the template/i);
  expect(b.agent_error).toBe('unknown op: proc_start');
});

test('every verb maps the old-guest answer the same way', async () => {
  for (const [verb, path, method, body] of [
    ['procList', `/${ID}/processes`, 'GET', undefined],
    ['procLogs', `/${ID}/processes/p_00112233445566aa/logs`, 'GET', undefined],
    ['procKill', `/${ID}/processes/p_00112233445566aa`, 'DELETE', undefined],
  ] as const) {
    replies[verb] = { ok: false, error: `unknown op: ${verb}` };
    const r = await req(method, path, body);
    expect(r.status, `${method} ${path}`).toBe(409);
    expect((await jsonOf(r)).code).toBe('managed_procs_unsupported');
  }
});

test('the SSE endpoint reports an old guest as a 409 BEFORE opening the stream', async () => {
  // Once streamSSE has answered 200 the status code is spent, and the only way
  // left to say "your template is too old" is an error event inside a stream
  // the client has already been told is healthy. So the first poll runs first.
  replies.procLogs = { ok: false, error: 'unknown op: proc_logs' };
  const r = await req('GET', `/${ID}/processes/p_00112233445566aa/stream`);
  expect(r.status).toBe(409);
  expect(r.headers.get('content-type') ?? '').not.toContain('text/event-stream');
  expect((await jsonOf(r)).code).toBe('managed_procs_unsupported');
});

// ── 6. SSE termination ──────────────────────────────────────────────────────

test('the stream emits output, then exit, and STOPS polling', async () => {
  replies.procLogs = (n: number) => (n === 0
    ? logs({ stdout: Buffer.from('building…\n'), stdout_offset: 10, running: true })
    // Exited AND drained. The drain matters: checking `running` alone would cut
    // the last chunk of a process that wrote and exited between two polls.
    : logs({ running: false, exit_code: 0, stdout_offset: 10 }));

  const r = await req('GET', `/${ID}/processes/p_00112233445566aa/stream`);
  expect(r.status).toBe(200);
  expect(r.headers.get('content-type')).toContain('text/event-stream');
  const text = await r.text();               // resolves only once the loop returns

  expect(text).toContain('event: stdout');
  expect(text).toContain('"data":"building…\\n"');
  expect(text).toContain('"offset":10');
  expect(text).toContain('event: exit');
  expect(text).toContain('"exit_code":0');

  // …and nothing keeps polling afterwards. This is the assertion the feature
  // lives or dies on: a leaked loop is one RPC every 100ms, forever, and it is
  // invisible in every response body above.
  const after = nth('procLogs');
  await Bun.sleep(400);
  expect(nth('procLogs')).toBe(after);
});

test('the stream waits for explicit output drain after process exit', async () => {
  replies.procLogs = (n: number) => (n === 0
    // cmd.Wait won the race, but the stdout pump has not committed its final
    // bytes yet. One quiet read is not proof that output is complete.
    ? logs({ running: false, drained: false, exit_code: 0 })
    : logs({ stdout: Buffer.from('final\n'), stdout_offset: 6, running: false, drained: true, exit_code: 0 }));

  const r = await req('GET', `/${ID}/processes/p_00112233445566aa/stream`);
  const text = await r.text();
  expect(text).toContain('event: stdout');
  expect(text).toContain('final\\n');
  expect(text).toContain('event: exit');
  expect(nth('procLogs')).toBe(2);
});

test('a client that hangs up ends the loop', async () => {
  replies.procLogs = () => logs({ stdout: Buffer.from('tick\n'), stdout_offset: 5, running: true });
  const r = await req('GET', `/${ID}/processes/p_00112233445566aa/stream`);
  expect(r.status).toBe(200);
  // Cancelling the body is what a disconnected client looks like from in here:
  // the next writeSSE rejects. The loop must treat that as "stop", not as an
  // error to retry through — the process runs forever, so a retry never ends.
  await r.body!.cancel();
  await Bun.sleep(350);
  const after = nth('procLogs');
  await Bun.sleep(400);
  expect(nth('procLogs')).toBe(after);
});

test('a guest that stops answering ends the stream instead of hammering it', async () => {
  let n = 0;
  replies.procLogs = () => {
    // First poll succeeds (it happens before the stream opens, so it has to),
    // then the guest goes away for good.
    if (n++ === 0) return logs({ running: true });
    return new Error('connect ECONNREFUSED /var/platinum/data/vms/sbx_proc1/vsock.sock');
  };
  const r = await req('GET', `/${ID}/processes/p_00112233445566aa/stream`);
  expect(r.status).toBe(200);
  const text = await r.text();
  expect(text).toContain('event: error');
  expect(text).toContain('lost contact with the in-VM agent');
  // Bounded: it gave up after the failure budget rather than retrying forever.
  expect(nth('procLogs')).toBeLessThanOrEqual(7);
});

// ── 6b. SSE throughput: the tail must outrun the guest ring ─────────────────
//
// giga L7 (twin 2026-10-17): 16 streams writing 1 MB/s each delivered 38.5 of
// 60 MB; the rest was evicted from the guest's 256 KiB ring before the tail read
// it. The tail read 64 KiB per 100 ms, a ceiling of ~640 KB/s per stream.

/** The guest's proc_logs over a process writing `bytesPerS` for `seconds`, with
 *  the guest ring's exact semantics (procmgr.go procRing): the writer never
 *  blocks, only the newest `ring` bytes are retained, and a read from an evicted
 *  offset reports the hole as `dropped`. The writer is caught up lazily on each
 *  read, which leaves the ring in the same state as a writer on a timer. */
function guestFirehose(bytesPerS: number, seconds: number, opts: { ring?: number; rpcMs?: number } = {}) {
  const ring = opts.ring ?? 256 * 1024;
  const lines: string[] = [];
  for (let i = 0; i * 100 < bytesPerS * seconds; i++) lines.push(`${String(i).padStart(10, '0')} ${'x'.repeat(79)} firehose\n`);
  const source = Buffer.from(lines.join(''));
  const t0 = Date.now();
  return {
    source,
    procLogs: async () => {
      const { offset = 0, limit = 65536 } = calls[calls.length - 1].args[2] ?? {};
      await Bun.sleep(opts.rpcMs ?? 5);
      const written = Math.min(source.length, Math.floor(((Date.now() - t0) / 1000) * bytesPerS));
      const earliest = Math.max(0, written - ring);
      const from = Math.max(offset, earliest);
      const to = Math.min(written, from + limit);
      return logs({
        stdout: source.subarray(from, to), stdout_offset: to,
        stdout_dropped: offset < earliest ? earliest - offset : 0,
        running: written < source.length, drained: to === source.length,
      });
    },
  };
}

/** Every stdout frame of an SSE body: the bytes in order, and the holes. */
function sseStdout(text: string) {
  let bytes = '';
  let dropped = 0;
  let frames = 0;
  for (const block of text.split('\n\n')) {
    if (!block.includes('event: stdout')) continue;
    const data = block.split('\n').find((l) => l.startsWith('data: '));
    const d = JSON.parse(data!.slice(6));
    bytes += d.data;
    dropped += d.dropped ?? 0;
    frames++;
  }
  return { bytes, dropped, frames };
}

test('a process writing 1 MB/s streams every byte: the tail keeps up with the guest ring', async () => {
  const g = guestFirehose(1_000_000, 1.5);
  replies.procLogs = g.procLogs;
  const r = await req('GET', `/${ID}/processes/p_00112233445566aa/stream`);
  expect(r.status).toBe(200);
  const out = sseStdout(await r.text());
  // Before the fix: ~0.3 MB of the 1.5 MB was evicted, reported as dropped.
  expect(out.dropped).toBe(0);
  expect(out.bytes.length).toBe(g.source.length);
  expect(out.bytes === g.source.toString()).toBe(true);
  // ...and the price is a few more reads, not a tight loop: ~13/s at 1 MB/s,
  // never more than the 25 ms floor allows.
  expect(nth('procLogs')).toBeLessThanOrEqual(Math.ceil(1.5 * 1000 / 25) + 2);
});

test('a reader that fell behind catches up in one read, not 64 KiB at a time', async () => {
  // 200 KiB already waiting when the stream opens (a client reconnecting from
  // offset 0, or a burst): one read takes it all.
  const g = guestFirehose(200 * 1024 * 10, 0.1, { rpcMs: 0 });
  await Bun.sleep(120);
  replies.procLogs = g.procLogs;
  const r = await req('GET', `/${ID}/processes/p_00112233445566aa/stream`);
  const out = sseStdout(await r.text());
  expect(out.dropped).toBe(0);
  expect(out.bytes.length).toBe(g.source.length);
  expect(out.frames).toBe(1);
  expect(calls.find((c) => c.op === 'procLogs')!.args[2].limit).toBeGreaterThanOrEqual(1024 * 1024);
});

// ── 7. auth / ownership / lifecycle ─────────────────────────────────────────

test('another org gets a 404 and never reaches the guest', async () => {
  replies.procList = { ok: true, procs: [] };
  const r = await req('GET', `/${ID}/processes`, undefined, {
    role: 'org', orgId: 'org_someone_else', userId: 'usr_b', apiKeyId: 'key_b',
  });
  // 404, not 403: a 403 would confirm the id exists, which is a free existence
  // oracle for anyone enumerating sandbox ids.
  expect(r.status).toBe(404);
  expect((await jsonOf(r)).code).toBe('sandbox_not_found');
  expect(calls.length).toBe(0);
});

test('every /processes route is org-scoped, not just the list', async () => {
  const other = { role: 'org', orgId: 'org_someone_else', userId: 'usr_b', apiKeyId: 'key_b' };
  for (const [method, path, body] of [
    ['POST', `/${ID}/processes`, { cmd: ['true'] }],
    ['GET', `/${ID}/processes/p_00112233445566aa`, undefined],
    ['GET', `/${ID}/processes/p_00112233445566aa/logs`, undefined],
    ['POST', `/${ID}/processes/p_00112233445566aa/stdin`, { data: 'x' }],
    ['POST', `/${ID}/processes/p_00112233445566aa/signal`, { signal: 15 }],
    ['POST', `/${ID}/processes/p_00112233445566aa/resize`, { cols: 80, rows: 24 }],
    ['DELETE', `/${ID}/processes/p_00112233445566aa`, undefined],
    ['GET', `/${ID}/processes/p_00112233445566aa/stream`, undefined],
  ] as const) {
    const r = await req(method, path, body, other);
    expect(r.status, `${method} ${path}`).toBe(404);
  }
  expect(calls.length).toBe(0);
});

test('a stopped sandbox is a 409 with its state, not a vsock dial into nothing', async () => {
  row.state = 'stopped';
  const r = await req('POST', `/${ID}/processes`, { cmd: ['true'] });
  expect(r.status).toBe(409);
  const b = await jsonOf(r);
  expect(b.code).toBe('sandbox_not_running');
  expect(b.state).toBe('stopped');
  expect(calls.length).toBe(0);
});

test('a transport timeout is a 504 that says the work may have happened', async () => {
  replies.procStart = new Error('vsock-rpc proxy: The operation timed out');
  const r = await req('POST', `/${ID}/processes`, { cmd: ['true'] });
  expect(r.status).toBe(504);
  const b = await jsonOf(r);
  expect(b.code).toBe('guest_timeout');
  // A proc_start whose REPLY was lost may well have forked. Telling the caller
  // it failed would have them start a second copy of the same server.
  expect(b.error).toMatch(/may still have taken effect/i);
});

test('SOURCE GUARD: every sustained SSE poll is metered before procLogs', async () => {
  const source = await Bun.file(new URL('./sandboxes.ts', import.meta.url)).text();
  const anchor = source.indexOf('// Opening the SSE response was one admission');
  expect(anchor).toBeGreaterThan(-1);
  const block = source.slice(anchor, source.indexOf('if (!poll.ok)', anchor));
  expect(block.indexOf('execFlood(t.id, t.auth)')).toBeGreaterThan(-1);
  expect(block.indexOf('execFlood(t.id, t.auth)')).toBeLessThan(block.indexOf('await procLogs('));
});
