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
  const m = body.match(/timeout_ms:\s*z\.number\(\)\.int\(\)\.min\(\d+\)\.max\((\d+)\)/);
  expect(m, 'ExecBody must still declare a timeout_ms max').toBeTruthy();
  return Number(m![1]);
}

/** What the public docs promise. */
function docsAdvertisedMaxMs(): number {
  const m = read('docs/exec.md').match(/The maximum is (\d+)\s*s\./);
  expect(m, 'docs/exec.md must still state an exec maximum').toBeTruthy();
  return Number(m![1]) * 1000;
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
    expect(apiAdvertisedMaxMs()).toBe(300000);
    expect(docsAdvertisedMaxMs()).toBe(300000);
  });

  test('the transport must be able to wait as long as the API admits', () => {
    // THE REGRESSION GUARD. Was 300 000 admitted vs 60 000 enforceable.
    expect(hostAgentVsockDeadlineMs()).toBeGreaterThanOrEqual(apiAdvertisedMaxMs());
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

  test('the backstop still exists, and leaves headroom over the API cap', () => {
    // It is a backstop against a wedged guest, not the per-request deadline —
    // the CP owns that (it aborts at the caller's timeout_ms + 2 s). So it must
    // sit ABOVE the API cap, but must not be removed altogether.
    const backstop = hostAgentVsockDeadlineMs();
    expect(backstop).toBeGreaterThan(apiAdvertisedMaxMs());
    expect(backstop).toBeLessThanOrEqual(apiAdvertisedMaxMs() + 60_000);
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
  if (execError) throw execError;
  return execResult;
};
const actualInvm = await import('./invmAgent');
mock.module('./invmAgent', () => ({ ...actualInvm, execInvm: stubExec, execInvmRetry: stubExec }));
const actualPolicy = await import('./hostCommandPolicy');
mock.module('./hostCommandPolicy', () => ({ ...actualPolicy, enqueueHostCommand: async () => 'cmd_stub' }));
const actualHelpers = await import('./api/_helpers');
mock.module('./api/_helpers', () => ({ ...actualHelpers, waitForCommand: async () => ({ result: { ok: true }, errorMessage: null }) }));

const { sandboxesRoute, MAX_EXEC_TIMEOUT_MS } = await import('./api/sandboxes');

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
  selectQueue = [[RUNNING_SBX]];
  return app.request('/sbx_336/exec', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ cmd: ['sh', '-c', 'sleep 200'], timeout_ms }),
  });
};

const postRunCode = async (timeout_ms: number) => {
  selectQueue = [[RUNNING_SBX]];
  return app.request('/sbx_336/run-code', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ code: 'import time; time.sleep(200)', timeout_ms }),
  });
};

describe('#336 POST /:id/exec clamps an over-budget timeout_ms instead of refusing it', () => {
  test('timeout_ms over the zod max is a clean 400', async () => {
    execError = null;
    const res = await postExec(300_001);
    const body = await res.json() as any;
    console.log(`[#336] timeout_ms=300001 -> ${res.status} ${JSON.stringify(body).slice(0, 120)}`);
    expect(res.status).toBe(400);
    expect(body.code).toBe('bad_request');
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
    expect(timeoutHandedToGuest()).toBe(MAX_EXEC_TIMEOUT_MS);
    expect(body.result).toMatchObject({ ok: true, exit_code: 0 });
  });

  // Same shape as PUT /v1/billing/limits' usage_alert_clamped: the value that
  // applied, plus a flag saying it moved. Silently shortening a caller's
  // deadline would be the same defect in a different place.
  test('the clamp is reported on the response, never applied silently', async () => {
    execError = null;
    const res = await postExec(240_000);
    const body = await res.json() as any;
    expect(body.timeout_ms).toBe(MAX_EXEC_TIMEOUT_MS);
    expect(body.timeout_ms_clamped).toBe(true);
  });

  test('the first value past the budget is clamped; the budget itself is sent through', async () => {
    execError = null;
    execTimeoutSeen = null;
    const over = await postExec(MAX_EXEC_TIMEOUT_MS + 1);
    expect(over.status).toBe(200);
    expect(timeoutHandedToGuest()).toBe(MAX_EXEC_TIMEOUT_MS);
    expect((await over.json() as any).timeout_ms_clamped).toBe(true);

    execTimeoutSeen = null;
    const at = await postExec(MAX_EXEC_TIMEOUT_MS);
    expect(at.status).toBe(200);
    expect(timeoutHandedToGuest()).toBe(MAX_EXEC_TIMEOUT_MS);
    expect((await at.json() as any).timeout_ms_clamped).toBeUndefined();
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
    expect(timeoutHandedToGuest()).toBe(MAX_EXEC_TIMEOUT_MS);
    expect(body.timeout_ms).toBe(MAX_EXEC_TIMEOUT_MS);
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
      expect(timeoutHandedToGuest()).toBe(MAX_EXEC_TIMEOUT_MS);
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
    expect(clampedBody.error).toContain(`${MAX_EXEC_TIMEOUT_MS}ms`);
    expect(clampedBody.timeout_ms_clamped).toBe(true);
  });
});
