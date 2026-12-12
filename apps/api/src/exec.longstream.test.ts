// Contract test for long commands over one POST /:id/exec (flags.exec_long_stream,
// per org; sandboxes.ts streamExec). The sibling of src/exec.timeoutcap.test.ts,
// which pins the default — every org without the setting — and passes unchanged.
//
// THE PROBLEM. /exec clamps timeout_ms to MAX_EXEC_TIMEOUT_MS (~85 s) because the
// edge cuts a request that has sent no response bytes at ~90 s (Caddy's
// response_header_timeout; the CDN waits ~100 s between reads). On Dev
// (2026-12-05) `sleep 100; echo done` with timeout_ms 150000 came back
// {"result":{"ok":false,"exit_code":-1,"error":"timeout","timed_out":true},…,
// "timeout_ms":85000,"timeout_ms_clamped":true} after 85.2 s. Benchmark clients
// call /exec with long timeouts through adapters we cannot change.
//
// THE CONTRACT, for an org with the setting on. A timeout_ms over
// MAX_EXEC_TIMEOUT_MS answers 200 at once, writes a space every keepalive, then
// the JSON body the synchronous path would have sent. The guest gets what was
// asked, up to STREAMED_EXEC_MAX_MS (290 s, under the host-agent's 305 s vsock
// backstop); only above that is it clamped, with the usual echo. The
// direct-then-queued run is the same routine as the synchronous path
// (runExecUnderBudget) under the streamed call's own budget, so #336's rule
// holds inside the stream: a queued re-dispatch spends what is LEFT of that
// budget, and exec_timeout when too little is left. An outcome the synchronous
// path answers with another status keeps its body and `code` under the 200.
//
// The route mechanics (keepalive bytes on a real socket, the idle timeout,
// activity bumps, audit, each failure body against its synchronous twin, the
// flag's on/off resolution at the route) are in src/api/exec-stream.test.ts.
import { test, expect, mock, describe, afterAll } from 'bun:test';
import { Hono } from 'hono';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const REPO = join(import.meta.dir, '..', '..', '..');
const read = (p: string) => readFileSync(join(REPO, p), 'utf8');

// ── the numbers, read from the sources that own them ────────────────────────

/** The host-agent's backstop deadline on the guest RPC connection exec travels. */
function hostAgentVsockDeadlineMs(): number {
  const m = read('hosts/host-agent/cmd/host-agent/vsockrpc.go').match(/const\s+execVsockDeadline\s*=\s*(\d+)\s*\*\s*time\.Second/);
  expect(m, 'vsockrpc.go must still declare execVsockDeadline').toBeTruthy();
  return Number(m![1]) * 1000;
}
/** What POST /:id/exec will accept in `timeout_ms`. */
function apiAdvertisedMaxMs(): number {
  const src = read('apps/api/src/api/sandboxes.ts');
  // The max is a literal or a named constant (EXEC_TIMEOUT_FIELD_MAX_MS, 3_600_000).
  const m = src.slice(src.indexOf('const ExecBody = z.object(')).match(/timeout_ms:\s*z\.number\(\)\.int\(\)\.min\(\d+\)\.max\(([A-Z_]+|[\d_]+)\)/);
  expect(m, 'ExecBody must still declare a timeout_ms max').toBeTruthy();
  if (/^[\d_]+$/.test(m![1])) return Number(m![1].replace(/_/g, ''));
  const c = src.match(new RegExp(`export const ${m![1]}\\s*=\\s*([\\d_]+);`));
  expect(c, `${m![1]} must be a numeric constant`).toBeTruthy();
  return Number(c![1].replace(/_/g, ''));
}
/** The slack execInvm adds to the guest RPC dial on top of the command's deadline. */
function execInvmRpcSlackMs(): number {
  const m = read('apps/api/src/invmAgent.ts').match(/rpcJSON<ExecResult>\(sandboxId,[^)]*timeoutMs \+ (\d+)\)/);
  expect(m, 'invmAgent.ts must still add fixed slack to the exec RPC deadline').toBeTruthy();
  return Number(m![1]);
}
/** One of the exec route's module-private stage constants. */
function execRouteConstMs(name: string): number {
  const m = read('apps/api/src/api/sandboxes.ts').match(new RegExp(`const ${name} = ([0-9_]+);`));
  expect(m, `sandboxes.ts must still declare ${name}`).toBeTruthy();
  return Number(m![1].replace(/_/g, ''));
}
/** The proxy's wait for response headers: what the keepalive has to beat. */
function caddyResponseHeaderTimeoutMs(): number {
  const m = read('infra/caddy/Caddyfile').match(/response_header_timeout\s+(\d+)s/);
  expect(m, 'Caddyfile must still set response_header_timeout').toBeTruthy();
  return Number(m![1]) * 1000;
}
/** What docs/exec.md promises an org with long commands on. */
function docsLongCommandMs(): { maxMs: number; overMs: number } {
  const doc = read('docs/exec.md');
  const max = doc.match(/### Run a command for up to (\d+) s/);
  const over = doc.match(/an `exec` call with `timeout_ms` over (\d+) runs the command for up to (\d+) s/);
  expect(max, 'docs/exec.md must still have the long-commands section').toBeTruthy();
  expect(over, 'docs/exec.md must still say when a call runs long').toBeTruthy();
  expect(Number(over![2])).toBe(Number(max![1]));
  return { maxMs: Number(max![1]) * 1000, overMs: Number(over![1]) };
}

// ── route rig (src/exec.timeoutcap.test.ts's): real handler, fake DB, fake guest ──

let execError: Error | null = null;
let selectQueue: any[][] = [];
const selectChain: any = {
  from() { return this; }, where() { return this; },
  orderBy() { return this; }, offset() { return this; },
  limit() { return Promise.resolve(selectQueue.shift() ?? []); },
};
mock.module('./db/client', () => ({
  db: {
    select: () => selectChain,
    execute: async () => [],
    insert: () => ({ values: async () => undefined, onConflictDoNothing: () => ({}) }),
    update: () => ({ set: () => ({ where: async () => undefined }) }),
    transaction: async (cb: any) => cb({}),
  },
  sql: {}, url: '',
}));

// A simulated wall clock that only moves forward: the exec stub burns budget by
// moving it, because no test can really wait 200 s.
let nowSkewMs = 0;
const prevNow = Date.now;
Date.now = () => prevNow() + nowSkewMs;
let execBurnMs = 0;
let execTimeoutSeen: number | null = null;
const timeoutHandedToGuest = (): number | null => execTimeoutSeen;
const OK_RESULT = { ok: true, stdout: 'hi\n', exit_code: 0 };
let execResult: Record<string, unknown> = OK_RESULT;
const stubExec = async (_id: string, _cmd: string[], timeoutMs: number) => {
  execTimeoutSeen = timeoutMs;
  if (execBurnMs) nowSkewMs += execBurnMs;
  if (execError) throw execError;
  return execResult;
};
const actualInvm = await import('./invmAgent');
mock.module('./invmAgent', () => ({ ...actualInvm, execInvm: stubExec, execInvmRetry: stubExec }));

let queuedPayloadTimeoutMs: number | null = null;
/** The queued row's visibility timeout as the route set it (undefined: the op's default). */
let queuedVisibilityS: number | undefined | null = null;
let queuedWaitMs: number | null = null;
let queuedAtElapsedMs: number | null = null;
let waitStartElapsedMs: number | null = null;
let enqueueBurnMs = 0;
let requestStartedAt = 0;
const actualPolicy = await import('./hostCommandPolicy');
mock.module('./hostCommandPolicy', () => ({
  ...actualPolicy,
  enqueueHostCommand: async (row: any) => {
    queuedPayloadTimeoutMs = row?.payload?.timeoutMs ?? null;
    queuedVisibilityS = row?.visibilityTimeoutS;
    queuedAtElapsedMs = Date.now() - requestStartedAt;
    if (enqueueBurnMs) nowSkewMs += enqueueBurnMs;
    return 'cmd_stub';
  },
}));
const actualHelpers = await import('./api/_helpers');
mock.module('./api/_helpers', () => ({
  ...actualHelpers,
  waitForCommand: async (_cmdId: string, timeoutMs: number) => {
    queuedWaitMs = timeoutMs;
    waitStartElapsedMs = Date.now() - requestStartedAt;
    return { result: { ok: true }, errorMessage: null };
  },
}));

const { sandboxesRoute, MAX_EXEC_TIMEOUT_MS, STREAMED_EXEC_MAX_MS } = await import('./api/sandboxes');
const { SERVER_IDLE_TIMEOUT_S } = await import('./limits');
const { K, __setConfigValueForTest } = await import('./config');

// The setting, on for this file's org only. ORG_OFF is an org without it.
const ORG = 'org_long';
const ORG_OFF = 'org_long_off';
__setConfigValueForTest(K.ORG_OVERRIDES, { [ORG]: { execLongStream: true } });
afterAll(() => {
  __setConfigValueForTest(K.ORG_OVERRIDES, undefined);
  Date.now = prevNow;
});

let callerOrg = ORG;
const app = new Hono<{ Variables: { auth: any } }>();
app.use('*', async (c, next) => { c.set('auth', { role: 'org', orgId: callerOrg, apiKeyId: 'key_x', userId: 'usr_x' }); await next(); });
app.onError((err: any, c: any) => c.json({ error: String(err?.message ?? err), code: 'internal' }, 500));
app.route('/', sandboxesRoute);

const RUNNING_SBX = {
  id: 'sbx_long', orgId: ORG, templateId: 'tpl_1', hostId: 'host_1',
  state: 'running', deletedAt: null, internalIp: '10.0.0.2', vsockCid: 4242, envVars: null,
};
const postExec = async (timeout_ms: number, org = ORG) => {
  callerOrg = org;
  // A row for every read the route can make: the row lookup and the env read
  // (cached until the simulated clock runs past their TTLs, which the 200+ s
  // burns below do), and the UNCACHED re-read before a queued fallback.
  selectQueue = Array.from({ length: 4 }, () => [{ ...RUNNING_SBX, orgId: org }]);
  queuedPayloadTimeoutMs = null; queuedVisibilityS = null; queuedWaitMs = null; queuedAtElapsedMs = null; waitStartElapsedMs = null;
  requestStartedAt = Date.now();
  return app.request(org === ORG ? '/sbx_long/exec' : '/sbx_long_off/exec', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ cmd: ['sh', '-c', 'sleep 200'], timeout_ms }),
  });
};

/** The synchronous clamp: inside the ~85 s budget, less a moment. */
const expectClampedToBudget = (ms: number | null | undefined) => {
  expect(typeof ms).toBe('number');
  expect(ms!).toBeLessThanOrEqual(MAX_EXEC_TIMEOUT_MS);
  expect(ms!).toBeGreaterThan(MAX_EXEC_TIMEOUT_MS - 1_000);
};
/** The streamed clamp: STREAMED_EXEC_MAX_MS, less the moment between stamping
 *  the streamed budget and reading it (a millisecond at most here). */
const expectClampedToStreamedMax = (ms: number | null | undefined) => {
  expect(typeof ms).toBe('number');
  expect(ms!).toBeLessThanOrEqual(STREAMED_EXEC_MAX_MS);
  expect(ms!).toBeGreaterThan(STREAMED_EXEC_MAX_MS - 1_000);
};
/** A streamed answer: 200, the header, leading whitespace, then one JSON value. */
const readStreamed = async (res: Response) => {
  expect(res.status).toBe(200);
  expect(res.headers.get('x-pt-exec-streamed')).toBe('1');
  const text = await res.text();
  expect(text.startsWith(' ')).toBe(true);
  return JSON.parse(text) as any;
};

// ── the streamed ceiling and its budget ─────────────────────────────────────

describe('the streamed ceiling and its budget', () => {
  const rpcSlack = () => execRouteConstMs('EXEC_RPC_SLACK_MS');
  const reserve = () => execRouteConstMs('EXEC_RESPONSE_RESERVE_MS');
  const qSlack = () => execRouteConstMs('QUEUED_DISPATCH_SLACK_MS');
  const qFloor = () => execRouteConstMs('MIN_QUEUED_EXEC_MS');
  const sBudget = () => STREAMED_EXEC_MAX_MS + rpcSlack() + reserve();

  test('CONTEXT', () => {
    console.log(`[long] MAX_EXEC_TIMEOUT_MS   = ${MAX_EXEC_TIMEOUT_MS} ms (over it: streamed, for an org with the setting)`);
    console.log(`[long] STREAMED_EXEC_MAX_MS  = ${STREAMED_EXEC_MAX_MS} ms`);
    console.log(`[long] host-agent vsock cap  = ${hostAgentVsockDeadlineMs()} ms (vsockrpc.go)`);
    console.log(`[long] keepalive             = ${execRouteConstMs('STREAMED_EXEC_KEEPALIVE_MS')} ms`);
  });

  test('the docs promise what the route does', () => {
    const { maxMs, overMs } = docsLongCommandMs();
    expect(maxMs).toBe(STREAMED_EXEC_MAX_MS);
    expect(overMs).toBe(MAX_EXEC_TIMEOUT_MS);
  });

  test('the streamed budget is its ceiling plus what comes after it, and it streams only past the sync one', () => {
    expect(execRouteConstMs('STREAMED_EXEC_MAX_MS')).toBe(STREAMED_EXEC_MAX_MS);
    expect(read('apps/api/src/api/sandboxes.ts'))
      .toContain('const STREAMED_EXEC_BUDGET_MS = STREAMED_EXEC_MAX_MS + EXEC_RPC_SLACK_MS + EXEC_RESPONSE_RESERVE_MS;');
    expect(STREAMED_EXEC_MAX_MS).toBeGreaterThan(MAX_EXEC_TIMEOUT_MS);
    expect(STREAMED_EXEC_MAX_MS).toBeLessThanOrEqual(apiAdvertisedMaxMs());
  });

  test('a streamed command and its RPC slack end before the host-agent backstop', () => {
    // execInvm dials with `timeoutMs + 2000`; past execVsockDeadline the
    // host-agent cuts that connection and the result is lost (#336's bug).
    expect(rpcSlack()).toBe(execInvmRpcSlackMs());
    expect(STREAMED_EXEC_MAX_MS + rpcSlack()).toBeLessThan(hostAgentVsockDeadlineMs());
  });

  test('the keepalive is far inside every cut it holds open', () => {
    const keepalive = execRouteConstMs('STREAMED_EXEC_KEEPALIVE_MS');
    // Several ticks inside the proxy's header timeout (the first byte goes out
    // at once; this is the gap between two), so one late tick never costs the
    // call. The CDN's ~100 s between reads sits above Caddy's 90 s.
    expect(keepalive * 4).toBeLessThanOrEqual(caddyResponseHeaderTimeoutMs());
    // And inside Bun's own idle timeout, which the call also suspends.
    expect(keepalive).toBeLessThan(SERVER_IDLE_TIMEOUT_S * 1000);
  });

  test('spent + enqueue + queued wait + reserve stays inside the streamed budget', () => {
    // The synchronous sweep of exec.timeoutcap.test.ts, with the streamed budget.
    for (const requested of [MAX_EXEC_TIMEOUT_MS + 1, 150_000, STREAMED_EXEC_MAX_MS, 300_000]) {
      for (const spent of [0, 200, 30_000, 120_000, 200_000, 287_000, sBudget() - reserve()]) {
        for (const enqueue of [0, 50, 1_000, 5_000, 20_000]) {
          if (spent + enqueue > sBudget() - reserve()) continue;
          const commandMs = Math.min(requested, sBudget() - spent - rpcSlack() - reserve());  // the clamp
          // From the budget's first millisecond the guest gets min(asked, ceiling).
          if (spent === 0) expect(commandMs).toBe(Math.min(requested, STREAMED_EXEC_MAX_MS));
          const queueBudget = sBudget() - spent - qSlack() - reserve();
          let total: number;
          if (queueBudget < qFloor()) {
            total = spent + reserve();
          } else {
            const queuedMs = Math.min(commandMs, queueBudget);
            if (requested <= queueBudget) expect(queuedMs).toBe(Math.min(requested, STREAMED_EXEC_MAX_MS));
            const afterEnqueue = spent + enqueue;
            const waitMs = Math.max(0, Math.min(queuedMs + qSlack(), sBudget() - afterEnqueue - reserve()));
            total = afterEnqueue + waitMs + reserve();
          }
          expect(total).toBeLessThanOrEqual(sBudget());
        }
      }
    }
  });
});

// ── the route, for an org with the setting ──────────────────────────────────
//
// Each test is the streamed twin of one in exec.timeoutcap.test.ts.

describe('POST /:id/exec over MAX_EXEC_TIMEOUT_MS, long commands on', () => {
  test("the issue's value (240000) streams, and the guest gets all of it", async () => {
    execError = null;
    execTimeoutSeen = null;
    const body = await readStreamed(await postExec(240_000));
    console.log(`[long] timeout_ms=240000 -> 200 streamed ${JSON.stringify(body).slice(0, 200)}`);
    expect(timeoutHandedToGuest()).toBe(240_000);
    expect(body.result).toMatchObject({ ok: true, exit_code: 0 });
    expect(body.timeout_ms_clamped).toBeUndefined();
  });

  test('the same call from an org without the setting is clamped as it always was', async () => {
    execError = null;
    execTimeoutSeen = null;
    const res = await postExec(240_000, ORG_OFF);
    expect(res.status).toBe(200);
    expect(res.headers.get('x-pt-exec-streamed')).toBeNull();
    const body = await res.json() as any;
    expectClampedToBudget(timeoutHandedToGuest());
    expectClampedToBudget(body.timeout_ms);
    expect(body.timeout_ms_clamped).toBe(true);
  });

  // Review of #4066: docs/exec.md promised 290 s to every call of an org with
  // the setting; without the guest's address there is no direct attempt to
  // hold the connection for, and the call stays synchronous and clamped.
  test('a sandbox without an internal address stays synchronous and clamped, and the docs say so', async () => {
    const m = read('docs/exec.md').match(/does not know the sandbox's network address yet, the call stays synchronous, and a `timeout_ms` over (\d+) is lowered to about (\d+) s/);
    expect(m, 'docs/exec.md must state the no-address exception to long commands').toBeTruthy();
    expect(Number(m![1])).toBe(MAX_EXEC_TIMEOUT_MS);
    expect(Number(m![2])).toBe(Math.round(MAX_EXEC_TIMEOUT_MS / 1000));
    execError = null;
    execTimeoutSeen = null;
    callerOrg = ORG;
    selectQueue = Array.from({ length: 4 }, () => [{ ...RUNNING_SBX, id: 'sbx_noip', internalIp: null }]);
    queuedPayloadTimeoutMs = null;
    requestStartedAt = Date.now();
    const res = await app.request('/sbx_noip/exec', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ cmd: ['sh', '-c', 'sleep 200'], timeout_ms: 240_000 }),
    });
    expect(res.status).toBe(200);
    expect(res.headers.get('x-pt-exec-streamed')).toBeNull();
    // Queued, inside the synchronous budget (less the queued dispatch slack).
    expect(queuedPayloadTimeoutMs!).toBeLessThanOrEqual(MAX_EXEC_TIMEOUT_MS);
    expect(queuedPayloadTimeoutMs!).toBeGreaterThan(MAX_EXEC_TIMEOUT_MS - execRouteConstMs('QUEUED_DISPATCH_SLACK_MS') - 1_000);
  });

  // Same shape as PUT /v1/billing/limits' usage_alert_clamped: the value that
  // applied, plus a flag saying it moved. 300000 is the field's own max.
  test('above STREAMED_EXEC_MAX_MS the clamp is reported, never applied silently', async () => {
    execError = null;
    execTimeoutSeen = null;
    const body = await readStreamed(await postExec(300_000));
    expectClampedToStreamedMax(body.timeout_ms);
    expect(body.timeout_ms_clamped).toBe(true);
    expect(timeoutHandedToGuest()).toBe(body.timeout_ms);
  });

  test('MAX_EXEC_TIMEOUT_MS + 1 is the first value that streams; MAX_EXEC_TIMEOUT_MS stays synchronous', async () => {
    execError = null;
    execTimeoutSeen = null;
    const over = await readStreamed(await postExec(MAX_EXEC_TIMEOUT_MS + 1));
    expect(timeoutHandedToGuest()).toBe(MAX_EXEC_TIMEOUT_MS + 1);
    expect(over.timeout_ms_clamped).toBeUndefined();

    execTimeoutSeen = null;
    const at = await postExec(MAX_EXEC_TIMEOUT_MS);
    expect(at.status).toBe(200);
    expect(at.headers.get('x-pt-exec-streamed')).toBeNull();
    expectClampedToBudget(timeoutHandedToGuest());

    // An in-budget exec is byte-identical to what this route has always returned.
    execTimeoutSeen = null;
    const under = await postExec(30_000);
    expect(timeoutHandedToGuest()).toBe(30_000);
    expect(await under.text()).toBe(JSON.stringify({ result: OK_RESULT }));
  });

  // invm-agent answers {ok:false, error:"timeout", timed_out:true} when it stops
  // a command at its deadline (hosts/invm-agent/cmd/invm-agent/wirecompat_test.go).
  test('past the streamed ceiling the caller gets the guest timeout result, with the clamp on it', async () => {
    execError = null;
    execTimeoutSeen = null;
    execResult = { ok: false, exit_code: -1, error: 'timeout', timed_out: true };
    try {
      const body = await readStreamed(await postExec(300_000));
      expectClampedToStreamedMax(timeoutHandedToGuest());
      expect(body.result).toMatchObject({ ok: false, error: 'timeout', timed_out: true });
      expect(body.error).toBe('timeout');
      expect(body.timeout_ms_clamped).toBe(true);
    } finally {
      execResult = OK_RESULT;
    }
  });

  test("a delivered command's transport failure is exec_timeout in the body, quoting what was waited for", async () => {
    // The synchronous path answers this 504; the stream's 200 is already sent,
    // so it is the body's `code`, with the same error text and echo.
    execError = new Error('vsock read header: i/o timeout');
    try {
      const body = await readStreamed(await postExec(300_000));
      expect(body.code).toBe('exec_timeout');
      expectClampedToStreamedMax(body.timeout_ms);
      expect(body.error).toContain(`${body.timeout_ms}ms`);
      expect(body.timeout_ms_clamped).toBe(true);
      expect(queuedPayloadTimeoutMs).toBeNull();   // a timeout is never re-queued
    } finally {
      execError = null;
    }
  });
});

// ── the queued fallback INSIDE a stream ─────────────────────────────────────
//
// A lost dial still falls back to the host_commands queue, under the streamed
// call's own budget (STREAMED_EXEC_BUDGET_MS = STREAMED_EXEC_MAX_MS + RPC slack +
// reserve), stamped when the stream starts. #336's rule: the queue gets what is
// LEFT of that budget, never a fresh `timeout_ms + 5 s`.
//
// Two rules only a streamed call has (review of 2d7de857b):
//   - it re-queues only a dial lost within STREAMED_REQUEUE_WINDOW_MS (5 s) of
//     dispatch. isRetryableExecFailure reads a reset as "never delivered", and a
//     host-agent restart 200 s into a run is a reset; re-queueing it then ran
//     the command twice. Past the window: exec_transport, nothing queued. So the
//     budget can no longer be spent before the queue (the exhausted branch is the
//     synchronous path's; exec.timeoutcap.test.ts drives it).
//   - its queued row's visibility timeout is its command's deadline + slack, not
//     sandbox.exec's 60 s, after which the reaper fails an in_progress row.
describe('#336 streamed: the queued fallback spends what is left of ITS budget', () => {
  const RESERVE = execRouteConstMs('EXEC_RESPONSE_RESERVE_MS');
  const Q_SLACK = execRouteConstMs('QUEUED_DISPATCH_SLACK_MS');
  const S_BUDGET = STREAMED_EXEC_MAX_MS + execRouteConstMs('EXEC_RPC_SLACK_MS') + RESERVE;
  const WINDOW = execRouteConstMs('STREAMED_REQUEUE_WINDOW_MS');
  const VIS_SLACK_S = execRouteConstMs('STREAMED_QUEUED_VISIBILITY_SLACK_S');
  // queuedAtElapsedMs is sampled a beat after the route read the clock; the
  // bound is the property, not that beat.
  const SAMPLING_SLOP_MS = 50;
  const CONNECT_FAILED = () =>
    Object.assign(new Error('connect ECONNREFUSED /var/platinum/data/vms/sbx_long/vsock.sock'), { code: 'ECONNREFUSED' });
  const visibilityFor = (queuedMs: number) => Math.max(60, Math.ceil((queuedMs + Q_SLACK) / 1000) + VIS_SLACK_S);

  test('a lost dial at once: the queue runs the whole command, inside the stream', async () => {
    execBurnMs = 0;
    execError = CONNECT_FAILED();
    try {
      const body = await readStreamed(await postExec(240_000));
      expect(queuedPayloadTimeoutMs).toBe(240_000);
      expect(queuedWaitMs).toBe(240_000 + Q_SLACK);
      expect(body).toEqual({ result: { ok: true }, error: null });   // the synchronous queued body
      // The row outlives sandbox.exec's 60 s visibility: the reaper must not
      // fail a 240 s command at 60 s.
      expect(queuedVisibilityS).toBe(visibilityFor(240_000));
      expect(queuedVisibilityS!).toBeGreaterThan((240_000 + Q_SLACK) / 1000);
    } finally {
      execError = null;
    }
  });

  test("the synchronous path's queued row keeps the op's default visibility", async () => {
    execBurnMs = 0;
    execError = CONNECT_FAILED();
    try {
      const res = await postExec(30_000);
      expect(res.status).toBe(200);
      expect(queuedPayloadTimeoutMs).toBe(30_000);
      expect(queuedVisibilityS).toBeUndefined();
    } finally {
      execError = null;
    }
  });

  test('a dial lost within the window leaves the queue what is left of the budget, not the whole deadline again', async () => {
    execError = CONNECT_FAILED();
    execBurnMs = WINDOW - 1_000;
    try {
      const body = await readStreamed(await postExec(300_000));
      console.log(`[long] queued after ${execBurnMs}ms spent -> payload=${queuedPayloadTimeoutMs}ms wait=${queuedWaitMs}ms vis=${queuedVisibilityS}s`);
      // The direct attempt had the streamed ceiling; the queue gets the rest.
      expect(queuedPayloadTimeoutMs).toBeLessThan(STREAMED_EXEC_MAX_MS);
      expect(Math.abs(queuedPayloadTimeoutMs! - (S_BUDGET - execBurnMs - Q_SLACK - RESERVE))).toBeLessThanOrEqual(SAMPLING_SLOP_MS);
      expect(Math.abs(queuedWaitMs! - (queuedPayloadTimeoutMs! + Q_SLACK))).toBeLessThanOrEqual(SAMPLING_SLOP_MS);
      const total = queuedAtElapsedMs! + queuedWaitMs! + RESERVE;
      expect(total).toBeLessThanOrEqual(S_BUDGET + SAMPLING_SLOP_MS);
      expect(queuedVisibilityS).toBe(visibilityFor(queuedPayloadTimeoutMs!));
      // Shortened, so it is reported, as on the synchronous path.
      expect(body.timeout_ms).toBe(queuedPayloadTimeoutMs);
      expect(body.timeout_ms_clamped).toBe(true);
    } finally {
      execBurnMs = 0;
      execError = null;
    }
  });

  test('a dial lost 200 s into the run is exec_transport, never re-queued (it may have run)', async () => {
    execError = CONNECT_FAILED();
    execBurnMs = 200_000;
    try {
      const body = await readStreamed(await postExec(240_000));
      console.log(`[long] lost after 200s -> ${JSON.stringify(body).slice(0, 200)}`);
      expect(queuedPayloadTimeoutMs).toBeNull();
      expect(body.code).toBe('exec_transport');
      expect(body.error).toContain('may still be running');
      expect(body.timeout_ms_clamped).toBeUndefined();
    } finally {
      execBurnMs = 0;
      execError = null;
    }
  });

  test('time spent enqueueing comes out of the streamed wait, not on top of it', async () => {
    execError = CONNECT_FAILED();
    execBurnMs = WINDOW - 1_000;
    enqueueBurnMs = 5_000;
    try {
      await readStreamed(await postExec(300_000));
      expect(queuedWaitMs).not.toBeNull();
      const total = waitStartElapsedMs! + queuedWaitMs! + RESERVE;
      console.log(`[long] 5s enqueue -> wait=${queuedWaitMs}ms, total=${total}ms (streamed budget ${S_BUDGET})`);
      expect(total).toBeLessThanOrEqual(S_BUDGET + SAMPLING_SLOP_MS);
    } finally {
      execBurnMs = 0;
      enqueueBurnMs = 0;
      execError = null;
    }
  });
});
