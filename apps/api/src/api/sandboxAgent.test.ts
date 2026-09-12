// /v1/sandboxes/:id/agent and /agent/upgrade — the operator surface for the
// in-VM agent, at route level.
//
// The REAL handlers run over a stubbed DB and a stubbed invmAgent, so what is
// under test is the control-plane half: who is allowed to reach these routes at
// all, what is refused before a byte goes near the guest, and the two outcomes
// that no single response field could express —
//
//   1. AUTHORIZATION. These routes swap the binary that IS the guest's control
//      plane, and they live inside a tenant router that two of its four mounts
//      reach with no scope gate. Every non-operator credential must be refused
//      here, in the handler, and must not even cause an RPC. Asserted
//      explicitly, including for the `sandbox:<id>` key that lives inside the
//      box and grades as `sandboxes:write` on this path.
//   2. THE LOST REPLY. The guest answers and then execve()s itself, closing the
//      connection the answer travelled on. A dropped connection after a working
//      upgrade and a dropped connection after a crash are the same event at the
//      transport, so the route must resolve them by re-probing rather than by
//      choosing a story — success when the agent comes back on a new version,
//      an explicit "unverified" when it does not.
//
// Run: cd apps/api && bun test src/api/sandboxAgent.test.ts

import { test, expect, mock, beforeEach } from 'bun:test';
import { Hono } from 'hono';

// ── the DB stub ─────────────────────────────────────────────────────────────
// One select (loadAgentTarget). Ownership is simulated rather than executed —
// orgScope() builds the real predicate and this stands in for Postgres honouring
// it, which is what makes "wrong org ⇒ no row ⇒ 404" testable without a DB.

const ORG = 'org_agent';
// A FRESH id per test: nothing here memoises, but sharing an id across tests is
// how a row's state leaks into the next assertion the day something does.
let ID = 'sbx_agent0';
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

let audits: { action: string; opts: any }[] = [];
const actualAudit = await import('../audit');
mock.module('../audit', () => ({
  ...actualAudit,
  audit: async (_c: any, action: string, opts: any = {}) => { audits.push({ action, opts }); },
}));

// ── the guest stub ──────────────────────────────────────────────────────────
// isUnknownOpError stays REAL: the old-guest classification is the thing under
// test in two cases below, and a stubbed predicate would assert nothing.

type Call = { op: string; args: any[] };
let calls: Call[] = [];
/** Replies keyed by verb. A function is called with the invocation index, so a
 *  post-upgrade probe can answer differently from the pre-upgrade one. */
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

const actualInvm = await import('../invmAgent');
mock.module('../invmAgent', () => ({
  ...actualInvm,
  agentInfo: stub('agentInfo'),
  agentUpgrade: stub('agentUpgrade'),
}));

const { sandboxesRoute } = await import('./sandboxes');

// ── app ─────────────────────────────────────────────────────────────────────
// Mounted through sandboxesRoute, not through sandboxAgentRoute directly: the
// routes have to be reachable at the paths the API actually publishes, and an
// earlier `/:id/...` pattern shadowing them would otherwise pass unnoticed.

const app = new Hono<{ Variables: { auth: any } }>();
app.use('*', async (c, next) => { c.set('auth', currentAuth); await next(); });
app.onError((e: any, c: any) => c.json({ error: String(e?.message ?? e), code: 'internal' }, 500));
app.route('/', sandboxesRoute);

const ADMIN = { role: 'admin', orgId: ORG, userId: 'usr_op', apiKeyId: null };

const req = (method: string, path: string, body?: any, auth?: any) => {
  currentAuth = auth ?? ADMIN;
  return app.request(path, {
    method,
    headers: { 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
};
const jsonOf = async (r: Response) => (await r.json()) as any;
const argsOf = (op: string) => calls.find((c) => c.op === op)?.args;

const SHA = 'a'.repeat(64);
const OLD_SHA = 'b'.repeat(64);
// Deliberately NOT under /tmp: the staging location is the caller's, and this
// asserts the route never substitutes one of its own.
const STAGED = '/opt/platinum/stage/invm-agent.next';

const info = (over: Record<string, any> = {}) => ({
  ok: true, agent_version: '1.4.0', caps: ['proc', 'upgrade', 'resize'],
  image_sha256: OLD_SHA, pid: 1, uptime_sec: 900, proc_count: 2, ...over,
});

beforeEach(() => {
  calls = []; replies = {}; audits = [];
  ID = `sbx_agent${++seq}`;
  row = {
    id: ID, orgId: ORG, state: 'running', hostId: 'host_1', deletedAt: null,
    internalIp: '10.0.0.9', envVars: {}, metadata: {},
  };
});

// ── 1. GET /agent — the capability probe ────────────────────────────────────

test('GET /agent returns the guest capability probe verbatim', async () => {
  replies.agentInfo = info();
  const r = await req('GET', `/${ID}/agent`);
  expect(r.status).toBe(200);
  const b = await jsonOf(r);
  expect(b).toEqual({
    sandbox_id: ID,
    agent_version: '1.4.0',
    image_sha256: OLD_SHA,
    caps: ['proc', 'upgrade', 'resize'],
    pid: 1,
    uptime_sec: 900,
    proc_count: 2,
  });
  expect(argsOf('agentInfo')![0]).toBe(ID);
});

// ── 2. authorization — the security-sensitive half ──────────────────────────

// One case per credential class that can physically reach this path. Each must
// 403 AND must not touch the guest: a refusal that still spends a vsock round
// trip is a refusal an attacker can use as an oracle.
const NON_OPERATORS: [string, any][] = [
  ['a plain org API key', { role: 'org', orgId: ORG, userId: 'usr_a', apiKeyId: 'key_a' }],
  ['an org owner session', { role: 'org', orgId: ORG, orgRole: 'owner', userId: 'usr_o', sessionId: 'sess_o' }],
  // The credential injected INTO the sandbox. It passes requiredScope()'s
  // `sandboxes:write` grading on this exact path, so the handler check is the
  // only thing standing between a box and its own agent binary.
  ['the sandbox\'s own scoped key', { role: 'org', orgId: ORG, apiKeyId: 'key_s', scopes: [`sandbox:${'x'}`] }],
  // A machine credential on hardware that runs untrusted guests.
  ['a host credential', { role: 'host', orgId: ORG, apiKeyId: 'key_h', hostId: 'host_1', scopes: ['host:*'] }],
];

for (const [label, auth] of NON_OPERATORS) {
  test(`GET /agent is refused for ${label}`, async () => {
    replies.agentInfo = info();
    const r = await req('GET', `/${ID}/agent`, undefined, { ...auth, scopes: auth.scopes ?? undefined });
    expect(r.status).toBe(403);
    expect((await jsonOf(r)).code).toBe('forbidden');
    expect(calls).toEqual([]);
  });

  test(`POST /agent/upgrade is refused for ${label}`, async () => {
    replies.agentInfo = info();
    replies.agentUpgrade = { ok: true, agent_version: '1.5.0' };
    const r = await req('POST', `/${ID}/agent/upgrade`, { path: STAGED, sha256: SHA }, auth);
    expect(r.status).toBe(403);
    expect((await jsonOf(r)).code).toBe('forbidden');
    // Nothing reached the guest, and nothing was audited as an upgrade.
    expect(calls).toEqual([]);
    expect(audits).toEqual([]);
  });
}

test('an admin credential that is bound to a host is still refused', async () => {
  // Belt-and-braces: role 'host' already fails the gate, but a credential that
  // somehow carried both must not be admitted by the role alone.
  const r = await req('GET', `/${ID}/agent`, undefined, { role: 'admin', orgId: ORG, apiKeyId: 'key_h', hostId: 'host_1' });
  expect(r.status).toBe(403);
  expect(calls).toEqual([]);
});

// ── 3. upgrade happy path ───────────────────────────────────────────────────

test('POST /agent/upgrade drives the guest and verifies the new version', async () => {
  replies.agentInfo = (n: number) => (n === 0 ? info() : info({ agent_version: '1.5.0', image_sha256: SHA }));
  replies.agentUpgrade = { ok: true, agent_version: '1.5.0' };

  const r = await req('POST', `/${ID}/agent/upgrade`, { path: STAGED, sha256: SHA });
  expect(r.status).toBe(200);
  const b = await jsonOf(r);
  expect(b.ok).toBe(true);
  expect(b.previous_version).toBe('1.4.0');
  expect(b.agent_version).toBe('1.5.0');
  expect(b.observed_version).toBe('1.5.0');
  expect(b.observed_sha256).toBe(SHA);
  expect(b.verified).toBe(true);
  expect(b.reply_dropped).toBe(false);

  // The path is passed through EXACTLY as given — no staging directory of the
  // route's own invention, which is the whole point of taking it from the caller.
  expect(argsOf('agentUpgrade')).toEqual([ID, STAGED, SHA]);
  // Probed before and after: the baseline is what makes a lost reply resolvable.
  expect(nth('agentInfo')).toBeGreaterThanOrEqual(2);

  const a = audits.find((x) => x.action === 'sandbox.agent_upgrade');
  expect(a?.opts.status).toBe('ok');
  expect(a?.opts.resourceId).toBe(ID);
  expect(a?.opts.metadata.path).toBe(STAGED);
  expect(a?.opts.metadata.verified).toBe(true);
});

test('a same-version reinstall is verified by the running image digest', async () => {
  replies.agentInfo = (n: number) => n === 0 ? info() : info({ image_sha256: SHA });
  replies.agentUpgrade = { ok: true, agent_version: '1.4.0' };
  const r = await req('POST', `/${ID}/agent/upgrade`, { path: STAGED, sha256: SHA });
  expect(r.status).toBe(200);
  const b = await jsonOf(r);
  expect(b.ok).toBe(true);
  // Human version strings may be reused. Exact bytes, not the label, prove the
  // execve adopted the staged image.
  expect(b.verified).toBe(true);
  expect(b.observed_version).toBe('1.4.0');
  expect(b.observed_sha256).toBe(SHA);
});

test('a same-version failed exec cannot falsely verify the old image', async () => {
  replies.agentInfo = info(); // the old image keeps answering on its old digest
  replies.agentUpgrade = { ok: true, agent_version: '1.4.0' };
  const r = await req('POST', `/${ID}/agent/upgrade`, { path: STAGED, sha256: SHA });
  expect(r.status).toBe(200);
  const b = await jsonOf(r);
  expect(b.verified).toBe(false);
  expect(b.observed_sha256).toBe(OLD_SHA);
});

// ── 4. sha256 validation ────────────────────────────────────────────────────

const BAD_DIGESTS: [string, string][] = [
  ['too short', 'a'.repeat(63)],
  ['too long', 'a'.repeat(65)],
  ['uppercase hex', 'A'.repeat(64)],
  ['not hex', 'g'.repeat(64)],
  ['empty', ''],
  ['a prefixed digest', `sha256:${'a'.repeat(64)}`],
];

for (const [label, sha] of BAD_DIGESTS) {
  test(`POST /agent/upgrade rejects ${label} before touching the guest`, async () => {
    replies.agentInfo = info();
    replies.agentUpgrade = { ok: true, agent_version: '1.5.0' };
    const r = await req('POST', `/${ID}/agent/upgrade`, { path: STAGED, sha256: sha });
    expect(r.status).toBe(400);
    expect((await jsonOf(r)).code).toBe('bad_request');
    expect(calls).toEqual([]);
  });
}

test('POST /agent/upgrade rejects a relative path and a NUL byte', async () => {
  for (const path of ['invm-agent.next', 'stage/agent', `/opt/agent\0/../../etc/passwd`]) {
    calls = [];
    const r = await req('POST', `/${ID}/agent/upgrade`, { path, sha256: SHA });
    expect(r.status).toBe(400);
    expect(calls).toEqual([]);
  }
});

// ── 5. old guests — 409, never 500 ──────────────────────────────────────────

test('GET /agent on a guest that predates agent_info is a 409, not a 500', async () => {
  replies.agentInfo = { ok: false, error: 'unknown op: agent_info' };
  const r = await req('GET', `/${ID}/agent`);
  expect(r.status).toBe(409);
  const b = await jsonOf(r);
  expect(b.code).toBe('agent_info_unsupported');
  expect(b.agent_error).toBe('unknown op: agent_info');
  expect(b.error).toContain('rebuild the template');
});

test('POST /agent/upgrade on a guest that predates agent_upgrade is a 409', async () => {
  // The probe answers (so this is not the pre-flight 409), the verb does not.
  replies.agentInfo = info();
  replies.agentUpgrade = { ok: false, error: 'unknown op: agent_upgrade' };
  const r = await req('POST', `/${ID}/agent/upgrade`, { path: STAGED, sha256: SHA });
  expect(r.status).toBe(409);
  const b = await jsonOf(r);
  expect(b.code).toBe('agent_upgrade_unsupported');
  expect(b.agent_error).toBe('unknown op: agent_upgrade');
  expect(audits.find((x) => x.action === 'sandbox.agent_upgrade')?.opts.status).toBe('error');
});

test('a guest too old for agent_info 409s the upgrade before anything is attempted', async () => {
  replies.agentInfo = { ok: false, error: 'unknown op: agent_info' };
  const r = await req('POST', `/${ID}/agent/upgrade`, { path: STAGED, sha256: SHA });
  expect(r.status).toBe(409);
  expect((await jsonOf(r)).code).toBe('agent_info_unsupported');
  expect(nth('agentUpgrade')).toBe(0);
});

// ── 6. the reply that is lost to the execve ─────────────────────────────────

test('a dropped connection after a successful upgrade is SUCCESS', async () => {
  // The classic shape: the guest wrote ok:true, execve'd, and the socket died
  // before we read it. The new image answers on a new version.
  replies.agentInfo = (n: number) => (n === 0 ? info() : info({ agent_version: '1.5.0', image_sha256: SHA }));
  replies.agentUpgrade = new Error('socket hang up');

  const r = await req('POST', `/${ID}/agent/upgrade`, { path: STAGED, sha256: SHA });
  expect(r.status).toBe(200);
  const b = await jsonOf(r);
  expect(b.ok).toBe(true);
  expect(b.reply_dropped).toBe(true);
  expect(b.verified).toBe(true);
  // With the reply lost, the reported version can only be what the box says.
  expect(b.agent_version).toBe('1.5.0');
  expect(b.previous_version).toBe('1.4.0');
  expect(audits.find((x) => x.action === 'sandbox.agent_upgrade')?.opts.status).toBe('ok');
});

test('a dropped connection with the agent still on the old version is reported unverified', async () => {
  // A failed execve leaves the OLD image serving. Claiming success here would
  // tell an operator a fleet had moved when it had not.
  replies.agentInfo = info();
  replies.agentUpgrade = new Error('vsock-rpc proxy 502: connection reset');

  const r = await req('POST', `/${ID}/agent/upgrade`, { path: STAGED, sha256: SHA });
  expect(r.status).toBe(502);
  const b = await jsonOf(r);
  expect(b.code).toBe('agent_upgrade_unverified');
  expect(b.observed_version).toBe('1.4.0');
  expect(b.reachable).toBe(true);
  expect(audits.find((x) => x.action === 'sandbox.agent_upgrade')?.opts.status).toBe('error');
});

test('a dropped connection with a guest that never comes back says so', async () => {
  replies.agentInfo = (n: number) => (n === 0 ? info() : new Error('connect ENOENT vsock.sock'));
  replies.agentUpgrade = new Error('socket hang up');

  const r = await req('POST', `/${ID}/agent/upgrade`, { path: STAGED, sha256: SHA });
  expect(r.status).toBe(502);
  const b = await jsonOf(r);
  expect(b.code).toBe('agent_upgrade_unverified');
  expect(b.reachable).toBe(false);
  expect(b.error).toContain('has not answered');
});

// ── 7. guest-side refusals and lifecycle ────────────────────────────────────

test('a rejected staged binary is the caller\'s 400, not a bad gateway', async () => {
  replies.agentInfo = info();
  replies.agentUpgrade = { ok: false, error: 'sha256 mismatch: staged deadbeef…, expected aaaa…' };
  const r = await req('POST', `/${ID}/agent/upgrade`, { path: STAGED, sha256: SHA });
  expect(r.status).toBe(400);
  expect((await jsonOf(r)).code).toBe('staged_binary_rejected');
});

test('a concurrent upgrade is a 409, not a retry-forever 502', async () => {
  replies.agentInfo = info();
  replies.agentUpgrade = { ok: false, error: 'agent upgrade already in progress' };
  const r = await req('POST', `/${ID}/agent/upgrade`, { path: STAGED, sha256: SHA });
  expect(r.status).toBe(409);
  expect((await jsonOf(r)).code).toBe('agent_upgrade_in_progress');
});

test('a stopped sandbox is a 409 and never dials the guest', async () => {
  row.state = 'stopped';
  const r = await req('GET', `/${ID}/agent`);
  expect(r.status).toBe(409);
  const b = await jsonOf(r);
  expect(b.code).toBe('sandbox_not_running');
  expect(b.state).toBe('stopped');
  expect(calls).toEqual([]);
});

test('another org\'s sandbox is a 404 for an org-scoped caller', async () => {
  const r = await req('GET', `/${ID}/agent`, undefined, { role: 'org', orgId: 'org_other', apiKeyId: 'key_x' });
  // 403 first: this surface is not tenant-reachable at all, so the caller never
  // learns whether the id exists.
  expect(r.status).toBe(403);
  expect(calls).toEqual([]);
});

test('a deleted sandbox is a 404', async () => {
  row.deletedAt = new Date();
  const r = await req('GET', `/${ID}/agent`);
  expect(r.status).toBe(404);
  expect((await jsonOf(r)).code).toBe('sandbox_not_found');
});
