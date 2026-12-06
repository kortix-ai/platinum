// Contract test for issue #336 — "hosted API returns 504 before a long SDK exec
// timeout can complete".
//
// The issue blamed a Cloudflare front-door timeout. It was not the front door.
// Cloudflare's origin timeout emits 524, not 504, and on dev — with no CDN,
// Caddy or Vercel anywhere in the path — the same failure reproduced exactly.
//
// The real defect: POST /v1/sandboxes/:id/exec accepts `timeout_ms` up to
// 300 000 (ExecBody), and the OpenAPI schema, the MCP server and docs/exec.md
// all advertise 300 s — but the host-agent put a fixed 60 s deadline on the
// guest RPC connection that carries every exec (vsockrpc.go). Every exec in the
// 60–300 s band was admitted and then guaranteed to fail. The guest kept running
// and finished the work; only its stdout/exit_code were destroyed, with no
// retention on that path. The 504 the CP returned quoted a deadline nothing had
// actually waited for.
//
// Live-measured on dev (local CP :3002 -> allen-metal), identical call both times:
//   BEFORE  sleep 90 @ timeout_ms=130000 -> 123 s, {"result":null,"error":"[reconcile:
//                                            in_progress past visibility_timeout...]"}
//   AFTER   sleep 90 @ timeout_ms=130000 ->  90 s, {"result":{"ok":true,
//                                            "stdout":"SURVIVED-90s\n","exit_code":0}}
//
// THE FIX raises the enforceable ceiling to match what is advertised, rather
// than lowering the API to 60 s. Two reasons that direction is right: the same
// file already used 300 s for file reads and the PTY path sets no deadline at
// all, so long-lived connections are well within what the host-agent handles;
// and 300 s is the number four other surfaces already promise.
//
// SINCE THEN, measured against the hosted API: `sleep 30` returned in 30.2s, but
// `sleep 110` FAILED at 90.2s with an HTML error page and an undefined error
// code — the reverse proxy's 90s response_header_timeout, which no change in
// this repo can raise.
//
// So the route CLAMPS an over-budget timeout_ms to MAX_EXEC_TIMEOUT_MS rather
// than refusing it. Refusing would break calls that work today: everything up
// to ~90s completes, and a caller passing timeout_ms=300000 for a command that
// finishes in 80s is asking for nothing it will not get. With the clamp the
// request is admitted, the guest stops the command at the budget, and the
// caller receives the product's own timeout result — not markup from the edge —
// plus `timeout_ms` / `timeout_ms_clamped` saying what actually applied.
//
// This file guards the invariant that made the bug possible — the transport
// ceiling drifting below what the API admits. It is a source-level check on
// purpose: the two numbers live in different languages, in different processes,
// that deploy independently, so nothing else would catch them diverging again.
import { test, expect, mock, describe } from 'bun:test';
import { Hono } from 'hono';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const REPO = join(import.meta.dir, '..', '..', '..');
const read = (p: string) => readFileSync(join(REPO, p), 'utf8');

// ── the three numbers, read from the sources that actually own them ──────────

/** The host-agent's backstop deadline on the guest RPC connection exec travels. */
function hostAgentVsockDeadlineMs(): number {
  const src = read('hosts/host-agent/cmd/host-agent/vsockrpc.go');
  const m = src.match(/const\s+execVsockDeadline\s*=\s*(\d+)\s*\*\s*time\.Second/);
  expect(m, 'vsockrpc.go must still declare execVsockDeadline').toBeTruthy();
  // And it must actually be applied to the JSON-reply path, which is the one
  // exec travels (the stream path below it has its own, for big file reads).
  const jsonPath = src.slice(src.indexOf('mux.HandleFunc("/v1/vsock-rpc/"'));
  const jsonOnly = jsonPath.slice(0, jsonPath.indexOf('mux.HandleFunc("/v1/vsock-rpc-stream/'));
  expect(jsonOnly).toContain('conn.SetDeadline(time.Now().Add(execVsockDeadline))');
  return Number(m![1]) * 1000;
}

/** What POST /:id/exec will accept in `timeout_ms`. */
function apiAdvertisedMaxMs(): number {
  const src = read('apps/api/src/api/sandboxes.ts');
  const body = src.slice(src.indexOf('const ExecBody = z.object('));
  expect(body, 'ExecBody must bound timeout_ms by EXEC_TIMEOUT_FIELD_MAX_MS')
    .toMatch(/timeout_ms:\s*z\.number\(\)\.int\(\)\.min\(\d+\)\.max\(EXEC_TIMEOUT_FIELD_MAX_MS\)/);
  const m = src.match(/export const EXEC_TIMEOUT_FIELD_MAX_MS = ([\d_]+);/);
  expect(m, 'EXEC_TIMEOUT_FIELD_MAX_MS must be a literal').toBeTruthy();
  return Number(m![1].replace(/_/g, ''));
}

/** What the public docs promise: the ceiling one call can actually wait for,
 *  and the field limit `timeout_ms` accepts (clamped down to that ceiling). */
function docsAdvertisedMaxMs(): number {
  const m = read('docs/exec.md').match(/\| Longest run \| About (\d+)\s*s \|/);
  expect(m, 'docs/exec.md must still give the exec ceiling in the "Longest run" row').toBeTruthy();
  return Number(m![1]) * 1000;
}
function docsAdvertisedFieldMaxMs(): number {
  const m = read('docs/exec.md').match(/accepts up to (\d+)/);
  expect(m, 'docs/exec.md must still state the timeout_ms field limit').toBeTruthy();
  return Number(m![1]);
}

/** The slack execInvm adds to the guest RPC dial on top of the command's own
 *  deadline — how much longer than `timeout_ms` this route can be stuck for. */
function execInvmRpcSlackMs(): number {
  const src = read('apps/api/src/invmAgent.ts');
  const m = src.match(/rpcJSON<ExecResult>\(sandboxId,[^)]*timeoutMs \+ (\d+)\)/);
  expect(m, 'invmAgent.ts must still add fixed slack to the exec RPC deadline').toBeTruthy();
  return Number(m![1]);
}

/**
 * One of the exec route's stage constants. They are module-private on purpose —
 * nothing outside the route gets to spend the request's budget — so this reads
 * them from source, the same way this file reads Caddy's number and the
 * host-agent's.
 */
function execRouteConstMs(name: string): number {
  const src = read('apps/api/src/api/sandboxes.ts');
  const m = src.match(new RegExp(`const ${name} = ([0-9_]+);`));
  expect(m, `sandboxes.ts must still declare ${name}`).toBeTruthy();
  return Number(m![1].replace(/_/g, ''));
}

/**
 * The reverse proxy in front of the CP. `api.platinum.dev` imports the
 * `proxy_to_bun` snippet, whose `response_header_timeout` bounds how long the
 * edge will wait for the CP's response headers — so for hosted callers this,
 * not the host-agent, is the real ceiling.
 */
function caddyResponseHeaderTimeoutMs(): number {
  const m = read('infra/caddy/Caddyfile').match(/response_header_timeout\s+(\d+)s/);
  expect(m, 'Caddyfile must still set response_header_timeout').toBeTruthy();
  return Number(m![1]) * 1000;
}

describe('#336 the advertised exec timeout must be one the transport can honour', () => {
  test('CONTEXT: the three numbers', () => {
    console.log(`[#336] ExecBody max          = ${apiAdvertisedMaxMs()} ms  (api/sandboxes.ts)`);
    console.log(`[#336] docs/exec.md max      = ${docsAdvertisedMaxMs()} ms  (docs/exec.md)`);
    console.log(`[#336] host-agent vsock cap  = ${hostAgentVsockDeadlineMs()} ms  (vsockrpc.go)`);
    expect(apiAdvertisedMaxMs()).toBe(3_600_000);
    // The docs state the field limit AND the clamp it is lowered to.
    expect(docsAdvertisedFieldMaxMs()).toBe(apiAdvertisedMaxMs());
    expect(docsAdvertisedMaxMs()).toBe(MAX_EXEC_TIMEOUT_MS);
  });

  test('the transport must be able to wait as long as the API applies', () => {
    // THE REGRESSION GUARD. Was 300 000 admitted vs 60 000 enforceable, when an
    // admitted timeout reached the host as asked. Every exec path now clamps to
    // MAX_EXEC_TIMEOUT_MS before the deadline leaves the CP, so that, not the
    // field's own bound, is what the host must be able to wait for.
    expect(hostAgentVsockDeadlineMs()).toBeGreaterThanOrEqual(MAX_EXEC_TIMEOUT_MS);
  });

  test('the transport must be able to honour what the docs promise', () => {
    expect(hostAgentVsockDeadlineMs()).toBeGreaterThanOrEqual(docsAdvertisedMaxMs());
  });

  // ── the hop that actually binds for hosted callers ──────────────────────
  //
  // Raising the host-agent deadline moved the enforceable ceiling off the host
  // — but only as far as the reverse proxy. Measured against caddy 2.8.4 using
  // this repo's exact transport block: an exec that the CP completes at 120s is
  // cut by the edge at 90.01s, and the client gets an EMPTY 504 instead of the
  // CP's structured `{code:"exec_timeout"}`. So for api.platinum.dev the ceiling
  // is 90s, not the 300s four other surfaces advertise.
  //
  // The gap is now closed by clamping rather than by config: an exec that would
  // outlive the edge is stopped by the GUEST first, so the answer the caller
  // reads is ours. Raising the edge is not an option from this repo (the
  // Caddyfile's own comment notes the CDN's ~100s origin ceiling sits above it,
  // and raising it globally would let ANY hung handler hold an edge connection
  // far longer).
  test('the effective exec ceiling stays inside the edge budget, with room for the RPC slack', () => {
    const caddy = caddyResponseHeaderTimeoutMs();
    console.log(`[#336] caddy response_header_timeout = ${caddy} ms  (infra/caddy/Caddyfile)`);
    console.log(`[#336] MAX_EXEC_TIMEOUT_MS          = ${MAX_EXEC_TIMEOUT_MS} ms  (api/sandboxes.ts)`);
    // The Caddyfile owns the budget; MAX_EXEC_TIMEOUT_MS is derived from it.
    expect(MAX_EXEC_TIMEOUT_MS).toBeLessThan(caddy);
    // The headroom is not decorative. execInvm dials the guest RPC with
    // `timeout_ms + 2000` (invmAgent.ts), so a guest too wedged to answer its
    // own deadline still lets this route return its typed exec_timeout 504
    // BEFORE the edge substitutes an error page. Anything under ~2s of headroom
    // would put that 504 outside the budget it exists to stay inside.
    const rpcSlackMs = execInvmRpcSlackMs();
    console.log(`[#336] execInvm RPC slack          = ${rpcSlackMs} ms  (invmAgent.ts)`);
    expect(caddy - MAX_EXEC_TIMEOUT_MS).toBeGreaterThan(rpcSlackMs);
    // …and it must not shrink so far that it starts cutting commands the edge
    // would have carried. 90.2s was the measured cut; 85s keeps 5s.
    expect(caddy - MAX_EXEC_TIMEOUT_MS).toBeLessThanOrEqual(5_000);
    // And it is still bounded by the transport that actually carries the exec.
    expect(MAX_EXEC_TIMEOUT_MS).toBeLessThanOrEqual(hostAgentVsockDeadlineMs());
  });

  // ── the budget, shared by every stage of one request ────────────────────
  //
  // Clamping the COMMAND is only half of it. The request is what the edge is
  // timing, and it has more than one wait in it: the direct vsock attempt, and
  // — when that fails with a transport error — an enqueue plus a wait on the
  // host_commands row. Each of those used to take its allowance from the
  // caller's `timeout_ms` afresh: an 85s command, then `waitForCommand(cmdId,
  // timeoutMs + 5000)` for another 90s, on top of everything the request had
  // already spent. A clamp on the command cannot hold that down, so the caller
  // still got the edge's HTML 504 with `code === undefined` — the exact failure
  // the clamp exists to remove.
  //
  // So there is ONE deadline, stamped when the request is accepted, and every
  // stage takes what is LEFT of it. These pin that the pieces still add up.
  describe('one request, one budget', () => {
    const budget   = () => execRouteConstMs('EXEC_REQUEST_BUDGET_MS');
    const reserve  = () => execRouteConstMs('EXEC_RESPONSE_RESERVE_MS');
    const rpcSlack = () => execRouteConstMs('EXEC_RPC_SLACK_MS');
    const qSlack   = () => execRouteConstMs('QUEUED_DISPATCH_SLACK_MS');
    const qFloor   = () => execRouteConstMs('MIN_QUEUED_EXEC_MS');

    test('CONTEXT: the stages', () => {
      console.log(`[#336] EXEC_REQUEST_BUDGET_MS    = ${budget()} ms`);
      console.log(`[#336] EXEC_RPC_SLACK_MS         = ${rpcSlack()} ms`);
      console.log(`[#336] QUEUED_DISPATCH_SLACK_MS  = ${qSlack()} ms`);
      console.log(`[#336] EXEC_RESPONSE_RESERVE_MS  = ${reserve()} ms`);
      console.log(`[#336] MAX_EXEC_TIMEOUT_MS       = ${MAX_EXEC_TIMEOUT_MS} ms (derived)`);
    });

    test('the whole request budget is inside the edge cutoff, reserve included', () => {
      expect(budget()).toBeLessThan(caddyResponseHeaderTimeoutMs());
    });

    test('the command ceiling is the budget minus what comes after it', () => {
      // MAX_EXEC_TIMEOUT_MS is derived, not chosen: the guest RPC slack and the
      // response reserve are both spent AFTER the command's own deadline fires.
      expect(MAX_EXEC_TIMEOUT_MS).toBe(budget() - rpcSlack() - reserve());
    });

    test('the RPC slack the route reserves is the one invmAgent actually adds', () => {
      // If execInvm's `timeoutMs + 2000` ever changes, the budget must move
      // with it — that slack is real time the route can be stuck for.
      expect(rpcSlack()).toBe(execInvmRpcSlackMs());
    });

    test('the queued wait is derived from the remainder, never from timeout_ms again', () => {
      const src = read('apps/api/src/api/sandboxes.ts');
      // THE DEFECT, in the shape it had: a second full allowance.
      expect(src).not.toMatch(/waitForCommand\(cmdId, timeoutMs \+ \d/);
      expect(src).toContain('remainingMs() - QUEUED_DISPATCH_SLACK_MS - EXEC_RESPONSE_RESERVE_MS');
      // …and the wait is re-read from the deadline AFTER the enqueue.
      const exec = src.slice(src.indexOf(".post('/:id/exec',"));
      expect(exec.indexOf('remainingMs() - EXEC_RESPONSE_RESERVE_MS'))
        .toBeGreaterThan(exec.indexOf('await enqueueHostCommand({'));
      expect(src).toContain('waitForCommand(cmdId, queuedWaitMs, 25)');
    });

    // THE INVARIANT THIS PR IS ABOUT: whatever the request already spent, the
    // sum of every stage's allowance that follows — plus the reserve for
    // writing the answer — is still inside the edge's cutoff. Modelled on the
    // route's own arithmetic; the handler itself is driven below.
    test('spent + enqueue + queued wait + reserve stays under the edge cutoff', () => {
      const caddy = caddyResponseHeaderTimeoutMs();
      // `spent` stops at `budget - reserve` because that is the most the direct
      // attempt can leave spent: it is given `remaining - rpcSlack - reserve`
      // and can be stuck for `+ rpcSlack`, which lands on the deadline minus
      // the reserve. There is no path that reaches the queue later.
      //
      // `enqueue` is the insert of the host_commands row, an awaited step with
      // no deadline of its own. The wait is re-sized from what is left AFTER
      // it, so the insert's latency comes out of the wait. The one thing the
      // route cannot bound is an insert that itself outlives the deadline, so
      // the sweep keeps `spent + enqueue` inside `budget - reserve`.
      for (const requested of [500, 30_000, 300_000]) {
        for (const spent of [0, 200, 1_000, 30_000, 60_000, 84_000, budget() - reserve()]) {
          for (const enqueue of [0, 50, 1_000, 5_000, 20_000]) {
            if (spent + enqueue > budget() - reserve()) continue;
            const commandMs = Math.min(requested, budget() - spent - rpcSlack() - reserve());  // the clamp
            const queueBudget = budget() - spent - qSlack() - reserve();
            let total: number;
            if (queueBudget < qFloor()) {
              total = spent + reserve();            // 504 from the route, nothing enqueued
            } else {
              const queuedMs = Math.min(commandMs, queueBudget);
              // The floor is on the budget, never on the command: a deadline
              // that fits what is left is queued exactly as asked, however short.
              if (requested <= queueBudget) expect(queuedMs).toBe(requested);
              const afterEnqueue = spent + enqueue;
              const waitMs = Math.max(0, Math.min(queuedMs + qSlack(), budget() - afterEnqueue - reserve()));
              total = afterEnqueue + waitMs + reserve();
            }
            expect(total).toBeLessThanOrEqual(budget());
            expect(total).toBeLessThan(caddy);
          }
        }
      }
    });
  });

  test('the backstop still exists, and leaves headroom over the API cap', () => {
    // It is a backstop against a wedged guest, not the per-request deadline —
    // the CP owns that (it aborts at the caller's timeout_ms + 2 s). So it must
    // sit ABOVE the API cap, but must not be removed altogether.
    // The cap a deadline can reach the host with is the applied one: every exec
    // path clamps to MAX_EXEC_TIMEOUT_MS before the RPC leaves the CP (the field
    // itself admits up to an hour). The upper bound is the 360 s this backstop
    // was always held to when the field max was 300 s: other JSON vsock RPCs
    // share execVsockDeadline, so lowering it is a host change of its own.
    const backstop = hostAgentVsockDeadlineMs();
    expect(backstop).toBeGreaterThan(MAX_EXEC_TIMEOUT_MS);
    expect(backstop).toBeLessThanOrEqual(300_000 + 60_000);
  });
});

// ── route behaviour ─────────────────────────────────────────────────────────
// Same stub rig as src/api/exec-no-requeue.test.ts: real handler, fake DB,
// fake invmAgent, so the failure mode is deterministic and needs no VM.

let execError: Error | null = null;
const selectChain: any = {
  from() { return this; }, where() { return this; },
  orderBy() { return this; }, offset() { return this; },
  limit() { return Promise.resolve(selectQueue.shift() ?? []); },
};
let selectQueue: any[][] = [];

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

// A simulated wall clock. The queued fallback only misbehaves once the request
// has ALREADY spent part of its budget, and no test can really sleep 30 s, so
// the exec stub below burns budget by moving the clock forward mid-request.
// The skew only ever INCREASES: a backwards jump would hand the route's own
// token buckets (execFlood) time they never had, and start 429ing later tests.
let nowSkewMs = 0;
const realNow = Date.now;
Date.now = () => realNow() + nowSkewMs;
/** Budget the vsock attempt burns before it answers or fails. */
let execBurnMs = 0;

// What the route actually handed the guest — the clamp is only real if THIS
// moves, not just the number echoed back.
let execTimeoutSeen: number | null = null;
/** Read through a function so a test that resets the variable first doesn't get
 *  it narrowed to `null` by the type checker. */
const timeoutHandedToGuest = (): number | null => execTimeoutSeen;
const OK_RESULT = { ok: true, stdout: 'hi\n', exit_code: 0 };
let execResult: Record<string, unknown> = OK_RESULT;
const stubExec = async (_id: string, _cmd: string[], timeoutMs: number) => {
  execTimeoutSeen = timeoutMs;
  if (execBurnMs) nowSkewMs += execBurnMs;   // the attempt took this long
  if (execError) throw execError;
  return execResult;
};
const actualInvm = await import('./invmAgent');
mock.module('./invmAgent', () => ({ ...actualInvm, execInvm: stubExec, execInvmRetry: stubExec }));

// What the QUEUED fallback asked for: the deadline it handed the host, how long
// it then waited for the row, and how much of the budget was already gone when
// it did. All three have to come out of the request's remainder.
let queuedPayloadTimeoutMs: number | null = null;
let queuedWaitMs: number | null = null;
let queuedAtElapsedMs: number | null = null;
/** Budget already gone when the route STARTED waiting on the row. */
let waitStartElapsedMs: number | null = null;
/** How long inserting the host_commands row takes (a slow or contended DB). */
let enqueueBurnMs = 0;
let requestStartedAt = 0;
const actualPolicy = await import('./hostCommandPolicy');
mock.module('./hostCommandPolicy', () => ({
  ...actualPolicy,
  enqueueHostCommand: async (row: any) => {
    queuedPayloadTimeoutMs = row?.payload?.timeoutMs ?? null;
    queuedAtElapsedMs = Date.now() - requestStartedAt;
    if (enqueueBurnMs) nowSkewMs += enqueueBurnMs;   // the insert took this long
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

const { sandboxesRoute, MAX_EXEC_TIMEOUT_MS } = await import('./api/sandboxes');

/**
 * The clamped deadline, as the guest and the caller now see it.
 *
 * It is taken out of what is LEFT of the request budget, so it is
 * MAX_EXEC_TIMEOUT_MS minus whatever the request had already spent — a
 * millisecond or two on this stub rig, ~200 ms against the hosted API. That
 * subtraction is the point: a stage that restates the ceiling instead of
 * spending the remainder is how the total outgrew the edge. Pinned from both
 * sides, so it can neither exceed the ceiling nor quietly collapse.
 */
const expectClampedToBudget = (ms: number | null | undefined) => {
  expect(typeof ms).toBe('number');
  expect(ms!).toBeLessThanOrEqual(MAX_EXEC_TIMEOUT_MS);
  expect(ms!).toBeGreaterThan(MAX_EXEC_TIMEOUT_MS - 1_000);
};

const ORG = 'org_336';
const app = new Hono<{ Variables: { auth: any } }>();
app.use('*', async (c, next) => { c.set('auth', { role: 'org', orgId: ORG, apiKeyId: 'key_x', userId: 'usr_x' }); await next(); });
app.onError((err: any, c: any) => {
  if (err?.name === 'ZodError') {
    const first = err.issues?.[0];
    const field = first?.path?.length ? first.path.join('.') : '';
    return c.json({ error: field ? `${field}: ${first.message}` : first?.message, code: 'bad_request' }, 400);
  }
  return c.json({ error: String(err?.message ?? err), code: 'internal' }, 500);
});
app.route('/', sandboxesRoute);

const RUNNING_SBX = {
  id: 'sbx_336', orgId: ORG, templateId: 'tpl_1', hostId: 'host_1',
  state: 'running', deletedAt: null, internalIp: '10.0.0.2', vsockCid: 4242, envVars: null,
};
const postExec = async (timeout_ms: number) => {
  // Two rows: the fallback re-reads the sandbox UNCACHED before it queues.
  selectQueue = [[RUNNING_SBX], [RUNNING_SBX]];
  queuedPayloadTimeoutMs = null; queuedWaitMs = null; queuedAtElapsedMs = null; waitStartElapsedMs = null;
  requestStartedAt = Date.now();
  return app.request('/sbx_336/exec', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ cmd: ['sh', '-c', 'sleep 200'], timeout_ms }),
  });
};

const postRunCode = async (timeout_ms: number) => {
  selectQueue = [[RUNNING_SBX], [RUNNING_SBX]];
  requestStartedAt = Date.now();
  return app.request('/sbx_336/run-code', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ code: 'import time; time.sleep(200)', timeout_ms }),
  });
};

describe('#336 POST /:id/exec clamps an over-budget timeout_ms instead of refusing it', () => {
  test('timeout_ms over the field max is a clean 400', async () => {
    execError = null;
    const res = await postExec(3_600_001);
    const body = await res.json() as any;
    console.log(`[#336] timeout_ms=3600001 -> ${res.status} ${JSON.stringify(body).slice(0, 120)}`);
    expect(res.status).toBe(400);
    expect(body.code).toBe('bad_request');
  });

  // A benchmark client's cpu, fs-io and dax benchmarks pass 600000 as a safety margin
  // for commands that finish in seconds. The old field max (300000) answered
  // every such call with a 400 (Dev 2026-12-04); it is a generous timeout, so it
  // is admitted and clamped like 240000.
  test('a benchmark harness timeout of 600000 is admitted and clamped, not refused', async () => {
    execError = null;
    execTimeoutSeen = null;
    const res = await postExec(600_000);
    const body = await res.json() as any;
    expect(res.status).toBe(200);
    expectClampedToBudget(timeoutHandedToGuest());
    expect(body.timeout_ms_clamped).toBe(true);
  });

  // Measured against the hosted API: `sleep 30` returned in 30.2s, `sleep 110`
  // FAILED at 90.2s with an HTML error page and no error code at all, because
  // the edge had already replaced our response. Refusing the request would also
  // have broken the far more common case — a generous timeout_ms on a command
  // that finishes in seconds — so it is admitted, and the DEADLINE is what
  // shrinks.
  test("the issue's value (240000) is accepted, and the guest gets the budget", async () => {
    execError = null;
    execTimeoutSeen = null;
    const res = await postExec(240_000);
    const body = await res.json() as any;
    console.log(`[#336] timeout_ms=240000 -> ${res.status} ${JSON.stringify(body).slice(0, 200)}`);
    expect(res.status).toBe(200);
    expectClampedToBudget(timeoutHandedToGuest());
    expect(body.result).toMatchObject({ ok: true, exit_code: 0 });
  });

  // Same shape as PUT /v1/billing/limits' usage_alert_clamped: the value that
  // applied, plus a flag saying it moved. Silently shortening a caller's
  // deadline would be the same defect in a different place.
  test('the clamp is reported on the response, never applied silently', async () => {
    execError = null;
    const res = await postExec(240_000);
    const body = await res.json() as any;
    expectClampedToBudget(body.timeout_ms);
    expect(body.timeout_ms_clamped).toBe(true);
  });

  test('a value past the budget is clamped; one inside it is handed over untouched', async () => {
    execError = null;
    execTimeoutSeen = null;
    const over = await postExec(MAX_EXEC_TIMEOUT_MS + 1);
    expect(over.status).toBe(200);
    expectClampedToBudget(timeoutHandedToGuest());
    expect((await over.json() as any).timeout_ms_clamped).toBe(true);

    // MAX_EXEC_TIMEOUT_MS is the ceiling for a request at its first
    // millisecond; by the time the route reaches the command it has spent a
    // little of the budget, so asking for exactly the ceiling is now (just)
    // over it and is reported as clamped rather than silently shortened.
    execTimeoutSeen = null;
    const at = await postExec(MAX_EXEC_TIMEOUT_MS);
    expect(at.status).toBe(200);
    expectClampedToBudget(timeoutHandedToGuest());

    // A deadline that fits is handed over exactly, with no echo at all.
    execTimeoutSeen = null;
    const under = await postExec(MAX_EXEC_TIMEOUT_MS - 5_000);
    expect(under.status).toBe(200);
    expect(timeoutHandedToGuest()).toBe(MAX_EXEC_TIMEOUT_MS - 5_000);
    expect((await under.json() as any).timeout_ms_clamped).toBeUndefined();
  });

  // The whole point of clamping rather than refusing: a request inside the
  // budget must be indistinguishable from one made before any of this existed —
  // same status, same keys, same order, no new fields to trip a strict parser.
  test('an in-budget exec is byte-identical to what this route has always returned', async () => {
    execError = null;
    execTimeoutSeen = null;
    const res = await postExec(30_000);
    expect(res.status).toBe(200);
    expect(timeoutHandedToGuest()).toBe(30_000);
    expect(await res.text()).toBe(JSON.stringify({ result: { ok: true, stdout: 'hi\n', exit_code: 0 } }));
  });

  test('/run-code clamps the same deadline and reports it the same way', async () => {
    execError = null;
    execTimeoutSeen = null;
    const res = await postRunCode(240_000);
    const body = await res.json() as any;
    console.log(`[#336] run-code timeout_ms=240000 -> ${res.status} ${JSON.stringify(body).slice(0, 160)}`);
    expect(res.status).toBe(200);
    expectClampedToBudget(timeoutHandedToGuest());
    expectClampedToBudget(body.timeout_ms);
    expect(body.timeout_ms_clamped).toBe(true);
  });

  test('an in-budget /run-code gains no new fields', async () => {
    execError = null;
    const res = await postRunCode(30_000);
    const body = await res.json() as any;
    expect(res.status).toBe(200);
    expect(Object.keys(body).sort()).toEqual(['duration_ms', 'exit_code', 'lang', 'stderr', 'stdout']);
  });

  // A command that outruns the budget is stopped by the GUEST, which answers
  // {ok:false, error:"timeout", timed_out:true} (invm-agent wirecompat_test.go).
  // That is a 200 carrying the product's own timeout result — the shape /exec
  // has always used for a timed-out command — and it is what the clamp buys:
  // the alternative at 240000 was an HTML 504 from the edge with no code at all.
  test('past the budget the caller gets the guest timeout result, with the clamp on it', async () => {
    execError = null;
    execTimeoutSeen = null;
    // What invm-agent really answers when it stops a command at its deadline
    // (hosts/invm-agent/cmd/invm-agent/wirecompat_test.go).
    execResult = { ok: false, exit_code: -1, error: 'timeout', timed_out: true };
    try {
      const res = await postExec(240_000);
      const body = await res.json() as any;
      console.log(`[#336] over-budget command -> ${res.status} ${JSON.stringify(body).slice(0, 200)}`);
      expect(res.status).toBe(200);
      expectClampedToBudget(timeoutHandedToGuest());
      expect(body.result).toMatchObject({ ok: false, error: 'timeout', timed_out: true });
      expect(body.error).toBe('timeout');
      expect(body.timeout_ms_clamped).toBe(true);
    } finally {
      execResult = OK_RESULT;
    }
  });

  test('a genuine transport failure still surfaces as 504, not a hang or a 500', async () => {
    // The backstop is still real; it just fires past the API cap now. If the
    // guest RPC dies for any reason, the caller must still get a timeout status.
    execError = new Error(
      'vsock-rpc proxy 502: vsock read header: read unix @->/var/platinum/data/vms/sbx_336/vsock.sock: i/o timeout',
    );
    const res = await postExec(60_000);
    const body = await res.json() as any;
    console.log(`[#336] transport failure -> ${res.status} ${JSON.stringify(body).slice(0, 160)}`);
    expect(res.status).toBe(504);
    expect(body.code).toBe('exec_timeout');
    // And it quotes a deadline that was really waited for, not the one asked
    // for: an over-budget request's 504 must name the budget.
    execError = new Error('vsock read header: i/o timeout');
    const clampedRes = await postExec(240_000);
    const clampedBody = await clampedRes.json() as any;
    expect(clampedRes.status).toBe(504);
    // …the deadline that was really waited for, which is the one echoed back.
    expectClampedToBudget(clampedBody.timeout_ms);
    expect(clampedBody.error).toContain(`${clampedBody.timeout_ms}ms`);
    expect(clampedBody.timeout_ms_clamped).toBe(true);
  });
});

// ── the queued fallback, driven through the real handler ────────────────────
//
// The clamp bounded the COMMAND. It did not bound the REQUEST: a transport
// failure on the vsock path drops into the host_commands queue, and that path
// used to take a brand-new allowance out of the caller's `timeout_ms` —
// `waitForCommand(cmdId, timeout_ms + 5000)` — with no memory of the time
// already spent getting there. A clamped 85s command that failed at 84s then
// waited another 90s: 174s against a 90s edge, answered by the edge, in HTML,
// with `code === undefined`. Exactly the failure the clamp exists to remove.
//
// These drive the handler with a vsock failure that BURNS budget first (the
// stub moves the clock), and assert against the real Caddy number.
describe('#336 the queued fallback spends what is left of the budget, not a fresh one', () => {
  const CADDY = caddyResponseHeaderTimeoutMs();
  const BUDGET = execRouteConstMs('EXEC_REQUEST_BUDGET_MS');
  const RESERVE = execRouteConstMs('EXEC_RESPONSE_RESERVE_MS');
  const Q_SLACK = execRouteConstMs('QUEUED_DISPATCH_SLACK_MS');
  // A never-delivered transport failure — the one case the fallback exists for
  // (CH crash, agent restart, listener rebinding after a pause/resume). A
  // timeout must NOT reach the queue, and doesn't: src/api/exec-no-requeue.
  // `queuedAtElapsedMs` is sampled at the enqueue — a beat AFTER the route read
  // the clock to size the wait — so a sum built from it can land a millisecond
  // or two over the budget on a real machine. The property under test is the
  // bound, not that beat; the edge cutoff below is asserted exactly.
  const SAMPLING_SLOP_MS = 50;
  const CONNECT_FAILED = () =>
    Object.assign(new Error('connect ECONNREFUSED /var/platinum/data/vms/sbx_336/vsock.sock'), { code: 'ECONNREFUSED' });

  test('an in-budget exec that falls through to the queue is unchanged', async () => {
    execBurnMs = 0;
    execError = CONNECT_FAILED();
    const res = await postExec(30_000);
    expect(res.status).toBe(200);
    // Nothing of the budget was spent, so both stages are what they always were.
    expect(queuedPayloadTimeoutMs).toBe(30_000);
    expect(queuedWaitMs).toBe(30_000 + Q_SLACK);
    expect(await res.text()).toBe(JSON.stringify({ result: { ok: true }, error: null }));
  });

  test('a vsock attempt that burned 30s leaves the queue 30s less, not the same again', async () => {
    execError = CONNECT_FAILED();
    execBurnMs = 30_000;
    try {
      const res = await postExec(240_000);
      expect(res.status).toBe(200);
      console.log(`[#336] queued after 30s spent -> payload=${queuedPayloadTimeoutMs}ms wait=${queuedWaitMs}ms`);
      // THE REGRESSION: `timeout_ms + 5000` off the clamped command deadline.
      expect(queuedWaitMs).not.toBe(MAX_EXEC_TIMEOUT_MS + Q_SLACK);
      // The wait is the remainder, and the host's own deadline is the remainder
      // less what the host needs to claim the row and answer.
      // BOTH SIDES ARE DERIVED FROM A CLOCK READ, so this is the one assertion
      // in the file that cannot be exact. queuedPayloadTimeoutMs is the budget
      // remaining when the route computed it; queuedWaitMs is computed from a
      // second read a moment later. A single millisecond ticking between the
      // two makes them differ by 1 and reds the BLOCKING suite that gates
      // deploy-cp -- observed on the prod release of 2026-09-21:
      // "Expected: 57000  Received: 56999".
      //
      // The regression this guards is `timeout_ms + 5000` off the clamped
      // deadline -- 245_000 against ~57_000. A slop of tens of milliseconds
      // cannot hide that, and the assertion below already uses the same
      // constant for the same reason. Exactness here buys nothing and costs a
      // coin-flip on every release.
      expect(Math.abs(queuedWaitMs! - (queuedPayloadTimeoutMs! + Q_SLACK))).toBeLessThanOrEqual(SAMPLING_SLOP_MS);
      expect(queuedAtElapsedMs).toBeGreaterThanOrEqual(30_000);
      // THE INVARIANT: spent + wait + reserve is inside the budget, and the
      // budget is inside the edge cutoff. Before, this total was 120_000.
      const total = queuedAtElapsedMs! + queuedWaitMs! + RESERVE;
      console.log(`[#336] queued-path total = ${total} ms  (budget ${BUDGET}, edge ${CADDY})`);
      expect(total).toBeLessThanOrEqual(BUDGET + SAMPLING_SLOP_MS);
      expect(total).toBeLessThan(CADDY);
      // …and the caller is told the deadline that really applied.
      expect((await res.json() as any).timeout_ms).toBe(queuedPayloadTimeoutMs);
    } finally {
      execBurnMs = 0;
    }
  });

  test('the same holds for an in-budget timeout_ms once the budget is nearly gone', async () => {
    execError = CONNECT_FAILED();
    execBurnMs = 60_000;
    try {
      const res = await postExec(30_000);
      expect(res.status).toBe(200);
      console.log(`[#336] 30s asked, 60s spent -> payload=${queuedPayloadTimeoutMs}ms wait=${queuedWaitMs}ms`);
      // The caller's own 30s no longer fits: 60s gone + 30s + 5s + 1s = 96s.
      expect(queuedPayloadTimeoutMs).toBeLessThan(30_000);
      const total = queuedAtElapsedMs! + queuedWaitMs! + RESERVE;
      expect(total).toBeLessThanOrEqual(BUDGET + SAMPLING_SLOP_MS);
      expect(total).toBeLessThan(CADDY);
      // Shortened, so it is reported — the same rule as the direct path.
      const body = await res.json() as any;
      expect(body.timeout_ms).toBe(queuedPayloadTimeoutMs);
      expect(body.timeout_ms_clamped).toBe(true);
    } finally {
      execBurnMs = 0;
    }
  });

  test('a vsock attempt that spends the budget answers 504 instead of queueing a doomed command', async () => {
    execError = CONNECT_FAILED();
    execBurnMs = 84_000;
    try {
      const res = await postExec(240_000);
      const body = await res.json() as any;
      console.log(`[#336] budget gone -> ${res.status} ${JSON.stringify(body).slice(0, 160)}`);
      // Nothing left to dispatch into: the row would be a second execution of
      // the payload with nobody waiting for the result.
      expect(queuedPayloadTimeoutMs).toBeNull();
      expect(queuedWaitMs).toBeNull();
      // And the answer is still OURS — typed, inside the edge's window.
      expect(res.status).toBe(504);
      expect(body.code).toBe('exec_timeout');
      expect(Date.now() - requestStartedAt).toBeLessThan(CADDY);
    } finally {
      execBurnMs = 0;
    }
  });

  // The 1 s floor is about the BUDGET, not the command. A short command with
  // the whole budget ahead of it is exactly what the fallback is for; only a
  // request that is nearly out of time has nothing worth queueing.
  test('a short timeout_ms with the budget intact is queued, not refused', async () => {
    execBurnMs = 0;
    execError = CONNECT_FAILED();
    const res = await postExec(500);
    const body = await res.text();
    console.log(`[#336] timeout_ms=500 via queue -> ${res.status} ${body.slice(0, 160)}`);
    expect(res.status).toBe(200);
    expect(queuedPayloadTimeoutMs).toBe(500);
    expect(queuedWaitMs).toBe(500 + Q_SLACK);
    expect(body).toBe(JSON.stringify({ result: { ok: true }, error: null }));
  });

  // Inserting the row is an awaited step that takes real time. The wait has to
  // be sized from what is left AFTER it, or a slow insert pushes the end of the
  // wait past the deadline by exactly as long as the insert took.
  test('time spent enqueueing comes out of the wait, not on top of it', async () => {
    execBurnMs = 0;
    execError = CONNECT_FAILED();
    enqueueBurnMs = 5_000;
    try {
      const res = await postExec(240_000);
      expect(res.status).toBe(200);
      const total = waitStartElapsedMs! + queuedWaitMs! + RESERVE;
      console.log(`[#336] 5s enqueue -> wait=${queuedWaitMs}ms, total=${total}ms (budget ${BUDGET}, edge ${CADDY})`);
      expect(total).toBeLessThanOrEqual(BUDGET + SAMPLING_SLOP_MS);
      expect(total).toBeLessThan(CADDY);
    } finally {
      enqueueBurnMs = 0;
    }
  });

  test('/run-code cannot buy a second full allowance by failing once', async () => {
    // execInvmRetry retries a never-delivered attempt. The retry is a second
    // stage of the same request, so it gets the remainder — not `timeout_ms`
    // all over again, which on its own put this route past the edge.
    execError = CONNECT_FAILED();
    execBurnMs = 60_000;
    execTimeoutSeen = null;
    try {
      const res = await postRunCode(240_000);
      console.log(`[#336] run-code retry after 60s -> ${res.status}, guest got ${timeoutHandedToGuest()}ms`);
      // The stub throws on both attempts, so the route answers 502; what is
      // pinned here is the deadline the SECOND attempt was given.
      expect(timeoutHandedToGuest()).toBeLessThanOrEqual(BUDGET - 60_000);
      expect(60_000 + timeoutHandedToGuest()! + execInvmRpcSlackMs() + RESERVE).toBeLessThanOrEqual(BUDGET);
      expect(res.status).toBe(502);
    } finally {
      execBurnMs = 0;
      execError = null;
    }
  });
});
