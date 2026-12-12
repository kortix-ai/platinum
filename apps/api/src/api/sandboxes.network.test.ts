// POST/GET /v1/sandboxes/:id/network — the write path, at route level.
//
// The REAL handlers run over a stubbed DB whose selects are dispatched per TABLE
// and whose updates/execute()s are recorded WITH the handle that issued them
// ('db' or 'tx'). That last part is the point of this file: three of the four
// properties under test are statements about ORDER and about WHICH connection
// did what, and none of them is visible from a response body.
//
// What is pinned here, and what each one broke when it was missing:
//   1. the whole apply runs under ONE per-sandbox advisory lock, held across the
//      host round trip — without it a concurrent pusher re-applies the policy
//      this call is replacing, AFTER it lands, and the control fails OPEN while
//      answering 200 {ok:true}
//   2. the row is updated only AFTER the host confirms — a stored policy the
//      datapath never installed is replayed by every later start, so the lie
//      becomes permanent
//   3. `metadata` is written with a jsonb MERGE — a whole-object write reverts
//      anything else committed during that window, and `revoked_generations`
//      (DELETE /:id/expose/:port, which kills a leaked preview-URL token) is one
//      of them
//   4. a policy that would leave an attached org-secret binding unarmable is
//      REFUSED — the host answers an unarmable binding by refusing the whole
//      lease while the derived rule still writes the placeholder, so every
//      request to that hostname 503s forever
//
// Run: cd apps/api && bun test src/api/sandboxes.network.test.ts

import { test, expect, mock, beforeEach } from 'bun:test';
import { Hono } from 'hono';
import { SQL, Param, getTableName } from 'drizzle-orm';
import { sandboxes } from '../db/schema';
import { orgSecrets, sandboxSecretBindings } from '../orgSecrets/schema';
import { ALL_TRAFFIC } from './network';

// ── the recorder ────────────────────────────────────────────────────────────

type Row = Record<string, any>;
const tableName = (t: any) => {
  try { return getTableName(t); } catch { return 'other'; }
};

/** Queued select results, per table. Consumed in order. */
let selects: Record<string, Row[][]> = {};
/** Every select actually issued, per table — so a test can assert a read the
 *  handler must NOT have made (the no-binding fast path). */
let reads: string[] = [];
let updates: Array<{ table: string; via: string; set: Record<string, any>; sql: Record<string, { text: string; params: any[] }> }> = [];
let executed: Array<{ via: string; text: string; params: any[] }> = [];
let enqueued: Array<{ hostId: string; sandboxId?: string | null; op: string; payload: any }> = [];
/** Ordered trace of the things whose ORDER is the property under test. */
let trace: string[] = [];
/** What the conditional store UPDATE (a not-running sandbox) RETURNs: one row
 *  when the state still allowed it, none when a start claim won the row. */
let storeRows: Row[] = [{ id: 'sbx_net1' }];

/** Flatten a drizzle sql`` node to text + params.
 *
 *  A `sql` template keeps its interpolations as RAW values in queryChunks (they
 *  only become Params when the driver builds the query), so anything that is
 *  not a StringChunk, a column or a nested SQL is a bound parameter. Getting
 *  that wrong reads as "the statement mentions nothing", which would make the
 *  no-clobber assertions below pass vacuously. */
function render(node: any): { text: string; params: any[] } {
  const parts: string[] = [];
  const params: any[] = [];
  const bind = (v: any) => { params.push(v); parts.push(`$${params.length}`); };
  const walk = (n: any): void => {
    if (n == null) return;
    if (n instanceof SQL) { (n.queryChunks ?? []).forEach((c: any) => walk(c)); return; }
    if (n instanceof Param) { bind(n.value); return; }
    if (typeof n === 'object' && n.table && n.name) { parts.push(`"${tableName(n.table)}"."${n.name}"`); return; }
    if (typeof n === 'object' && Array.isArray(n.value)) { parts.push(n.value.join('')); return; }  // StringChunk
    bind(n);
  };
  walk(node);
  return { text: parts.join(''), params };
}

const take = (t: string) => { reads.push(t); return (selects[t] ??= []).shift() ?? []; };

function mkHandle(via: string) {
  const select = () => {
    let tbl = 'other';
    const chain: any = {
      from(t: any) { tbl = tableName(t); return chain; },
      where() { return chain; },
      orderBy() { return chain; },
      limit() { return Promise.resolve(take(tbl)); },
      for() { return chain; },
      then(res: any, rej: any) { return Promise.resolve(take(tbl)).then(res, rej); },
    };
    return chain;
  };
  return {
    select,
    insert: (t: any) => ({ values: async () => undefined, returning: () => Promise.resolve([]) }),
    update: (t: any) => ({
      set: (v: Row) => ({
        // `where` is awaited directly by most callers, but the expose-revoke
        // path chains `.returning()` onto it (it reports the committed
        // exposed_ports rather than the snapshot it loaded). So this is a
        // thenable that also carries `.returning`, and recording happens once
        // either way.
        where: () => {
          let recorded = false;
          const record = () => {
            if (recorded) return;
            recorded = true;
            const sql: Record<string, { text: string; params: any[] }> = {};
            for (const [k, val] of Object.entries(v)) if (val instanceof SQL) sql[k] = render(val);
            updates.push({ table: tableName(t), via, set: v, sql });
            trace.push(`update:${tableName(t)}:${via}`);
          };
          return {
            then: (res: any, rej: any) => { record(); return Promise.resolve(undefined).then(res, rej); },
            returning: () => { record(); return Promise.resolve([{ exposedPorts: [] }]); },
          };
        },
      }),
    }),
    delete: () => ({ where: async () => undefined }),
    execute: async (q: any) => {
      const r = render(q);
      executed.push({ via, ...r });
      if (/pg_advisory_xact_lock/.test(r.text)) trace.push(`lock:${via}:${r.params[0]}`);
      if (/^\s*UPDATE\b[\s\S]*RETURNING/.test(r.text)) { trace.push(`store:${via}`); return storeRows; }
      return [];
    },
  };
}

const dbFake: any = {
  ...mkHandle('db'),
  transaction: async (cb: any) => cb(mkHandle('tx')),
};
mock.module('../db/client', () => ({ db: dbFake, sql: {}, url: '' }));

// ── collaborators ───────────────────────────────────────────────────────────

let applyResult: any = { status: 'done', result: { v: 2 } };
const actualPolicy = await import('../hostCommandPolicy');
mock.module('../hostCommandPolicy', () => ({
  ...actualPolicy,
  enqueueHostCommand: async (a: any) => { enqueued.push(a); trace.push('enqueue'); return `cmd_${enqueued.length}`; },
}));

const actualHelpers = await import('./_helpers');
mock.module('./_helpers', () => ({
  ...actualHelpers,                       // orgScope must stay REAL: it is the tenant boundary
  waitForCommand: async () => { trace.push('host-applied'); return applyResult; },
}));

let audits: string[] = [];
const actualAudit = await import('../audit');
mock.module('../audit', () => ({
  ...actualAudit,
  audit: async (_c: any, action: string) => { audits.push(action); },
}));

// The residential proxy's switches and payment gate, on, for the browser-sandbox tests below
// (their own modules are tested in residentialGrants.test.ts and residentialProxy.int.test.ts).
process.env.IPROYAL_PROXY_USERNAME ??= 'resiuser';
process.env.IPROYAL_PROXY_PASSWORD ??= 'resipass';
const actualGrants = await import('../residentialGrants');
mock.module('../residentialGrants', () => ({
  ...actualGrants,
  residentialProxyEnabled: () => true,
  residentialProxyPaidFor: async () => true,
  residentialBudgetRefusal: async () => null,
}));

const { sandboxesRoute } = await import('./sandboxes');

// ── app + fixtures ──────────────────────────────────────────────────────────

const ORG = 'org_net';
const ID = 'sbx_net1';
let currentAuth: any;
const app = new Hono<{ Variables: { auth: any } }>();
app.use('*', async (c, next) => { c.set('auth', currentAuth); await next(); });
app.onError((e: any, c: any) => c.json({ error: String(e?.message ?? e), code: 'internal' }, 500));
app.route('/', sandboxesRoute);

/** A policy that CAN carry a credential for api.stripe.com. */
const CARRYING = {
  v: 2, allow: [], deny: [ALL_TRAFFIC], domains: ['api.stripe.com'],
  allowDns: ['1.1.1.1/32', '8.8.8.8/32'], rules: [], proxy: true,
};

/** The metadata of a sandbox that ALSO holds state this handler never looks at:
 *  a revoked preview-URL generation, and an unrelated key. Both must survive. */
const OTHER_STATE = {
  revoked_generations: { '3000': 7 },
  agent: { at: '2026-07-30T00:00:00Z', ready: true },
};

const PLACEHOLDER = 'pt_secret_ABCDEFGHJKMNPQRSTVWXYZ0123';
const BINDING = { id: 'sb_1', sandboxId: ID, secretId: 'sec_1', placeholder: PLACEHOLDER };
const SECRET = { id: 'sec_1', allow: ['api.stripe.com'], headers: ['authorization'] };

function seedSandbox(over: Row = {}) {
  const row = {
    id: ID, orgId: ORG, state: 'running', hostId: 'host_1', deletedAt: null,
    exposedPorts: [3000, 8080],
    metadata: { network: { ...CARRYING, applied_at: '2026-07-01T00:00:00Z' }, ...OTHER_STATE },
    ...over,
  };
  selects.sandboxes = [[row], [row], [row]];   // loadSbx and/or the locked re-read
  return row;
}

/** Seed the two reads the binding derive makes. Absent ⇒ no bindings. */
function seedBinding() {
  selects[getTableName(sandboxSecretBindings)] = [[BINDING], [BINDING]];
  selects[getTableName(orgSecrets)] = [[SECRET], [SECRET]];
}

const req = (method: string, path: string, body?: any) => {
  currentAuth = { role: 'org', orgId: ORG, userId: 'usr_a', apiKeyId: 'key_a' };
  return app.request(path, {
    method,
    headers: { 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
};
const jsonOf = async (r: Response) => (await r.json()) as any;
const metaUpdate = () => updates.find((u) => u.table === 'sandboxes' && 'metadata' in u.set);

beforeEach(() => {
  selects = {}; reads = []; updates = []; executed = []; enqueued = []; trace = []; audits = [];
  storeRows = [{ id: ID }];
  applyResult = { status: 'done', result: { v: 2 } };
});

// ── 1. the lock, and what it is held across ─────────────────────────────────

test('the apply runs under the per-sandbox policy lock, held across the host round trip', async () => {
  seedSandbox();
  const r = await req('POST', `/${ID}/network`, { allow_internet_access: false });
  expect(r.status, JSON.stringify(await r.clone().json())).toBe(200);

  const locks = executed.filter((e) => /pg_advisory_xact_lock/.test(e.text));
  expect(locks.length, 'exactly one lock acquisition').toBe(1);
  expect(locks[0].params).toEqual([`sbx-policy:${ID}`]);
  // hashtext(<text>) — the same shape the spawn path uses, so an operator
  // reading pg_locks sees one namespace for the whole control plane.
  expect(locks[0].text).toContain('hashtext');
  // Transaction-scoped, never session-scoped: a session lock on a pooled
  // connection is not guaranteed to be released by the same connection.
  expect(locks[0].text).not.toMatch(/pg_advisory_lock\(/);

  // The lock, the read, the push, the host's confirm and the write are ONE
  // transaction on ONE handle. If the lock is released at the enqueue, ordering
  // the reads is all it buys: two pushers can still have their commands run by
  // the host in the other order, and the loser's bytes are what stays installed.
  expect(trace).toEqual([`lock:tx:sbx-policy:${ID}`, 'enqueue', 'host-applied', 'update:sandboxes:tx']);
  expect(metaUpdate()!.via).toBe('tx');
});

test('the row is updated only AFTER the host confirms — a timeout writes nothing', async () => {
  seedSandbox();
  applyResult = null;                                   // waitForCommand gave up
  const r = await req('POST', `/${ID}/network`, { allow_internet_access: false });
  expect(r.status).toBe(504);
  expect((await jsonOf(r)).code).toBe('network_apply_timeout');
  // A stored policy the datapath never installed is what every later start and
  // migration replays, so the lie would become permanent.
  expect(metaUpdate()).toBeUndefined();
});

test('a host that FAILS the apply leaves the stored policy alone', async () => {
  seedSandbox();
  applyResult = { status: 'failed', errorMessage: 'nft: no such chain' };
  const r = await req('POST', `/${ID}/network`, { allow_internet_access: false });
  expect(r.status).toBe(500);
  expect(metaUpdate()).toBeUndefined();
});

// ── 2. the metadata write is a MERGE ────────────────────────────────────────

test('metadata is written with a jsonb merge, so a concurrent revoked_generations bump survives', async () => {
  seedSandbox();
  expect((await req('POST', `/${ID}/network`, { allow_internet_access: false })).status).toBe(200);

  const u = metaUpdate()!;
  // A plain object here is a read-modify-write across the ~15s host round trip:
  // whatever else committed to this row in that window is silently reverted.
  expect(u.set.metadata instanceof SQL, 'metadata must be a SQL merge expression').toBe(true);
  const { text, params } = u.sql.metadata;
  expect(text).toContain('"sandboxes"."metadata"');      // composed FROM the live row
  expect(text).toContain('||');
  expect(text).toContain("- 'egress'");                  // the legacy shape still goes

  // The ONLY thing this statement carries is the tenant's new policy. It cannot
  // rewrite `revoked_generations` (a revoked preview-URL token becoming valid
  // again) or `agent` (the heartbeat writer's field) because it never mentions
  // them.
  expect(params.length).toBe(1);
  const written = JSON.parse(params[0]);
  expect(Object.keys(written)).toEqual(['network']);
  expect(written.network.deny).toEqual([ALL_TRAFFIC]);
  expect(typeof written.network.applied_at).toBe('string');
  expect(JSON.stringify(params)).not.toContain('revoked_generations');
  expect(JSON.stringify(params)).not.toContain('agent');
});

test('DELETE /:id/expose/:port bumps the generation with a jsonb merge too', async () => {
  seedSandbox({
    metadata: {
      network: { ...CARRYING, applied_at: '2026-07-01T00:00:00Z' },
      exposures: { '3000': { public: false, has_token: true, generation: 2 } },
      ...OTHER_STATE,
    },
  });
  const r = await req('DELETE', `/${ID}/expose/3000`);
  expect(r.status).toBe(200);

  const u = metaUpdate()!;
  // Same hazard in the other direction: this handler's own read-modify-write
  // reverted the `network` key a concurrent POST /:id/network had just stored,
  // so a lockdown the API reported as applied silently vanished from the row.
  expect(u.set.metadata instanceof SQL, 'metadata must be a SQL merge expression').toBe(true);
  const { text, params } = u.sql.metadata;
  expect(text).toContain('"sandboxes"."metadata"');
  expect(text).toContain('revoked_generations');
  expect(text).toContain('greatest');                     // never lowers the counter
  expect(params).toContain('3000');
  // Nothing else on the row is even named, so nothing else can be lost.
  expect(JSON.stringify(params)).not.toContain('network');

  // `exposed_ports` is computed in SQL for the same reason `metadata` is. It
  // used to be written back from the array this handler loaded, which is a
  // read-modify-write in the other half of the same statement: a concurrent
  // expose landing in between either resurrected the port being revoked or
  // dropped an unrelated one. The column is jsonb, not a Postgres array, so
  // removal is a jsonb_agg rebuild rather than array_remove.
  expect(u.set.exposedPorts instanceof SQL, 'exposedPorts must be a SQL expression').toBe(true);
  const ports = u.sql.exposedPorts;
  expect(ports.text).toContain('"sandboxes"."exposed_ports"');
  expect(ports.text).toContain('jsonb_agg');
  expect(ports.params).toContain(3000);          // the port being revoked
  // The loaded snapshot ([8080, 3000]) must not appear anywhere in the write.
  expect(JSON.stringify(ports.params)).not.toContain('8080');
});

// ── 2b. the bare form keeps its lists when it also says allow_internet_access ─

// The 400 for a domain without a default deny tells callers to "set
// allow_internet_access:false alongside the domains in allow_out". In the bare
// form the SDKs send, that key used to switch the body to the wrapped reading,
// which looks for the lists under `network`: allow_out was dropped, the sandbox
// got plain deny-all, and the response said allow_out: [] (2026-11-15, prod).
for (const [label, body] of [
  ['snake_case', { allow_internet_access: false, allow_out: ['api.example.com'] }],
  ['camelCase', { allowInternetAccess: false, allowOut: ['api.example.com'] }],
] as const) {
  test(`bare ${label} allow_internet_access:false + allow_out keeps the hostname`, async () => {
    seedSandbox();
    const r = await req('POST', `/${ID}/network`, body);
    expect(r.status, JSON.stringify(await r.clone().json())).toBe(200);
    const res = await jsonOf(r);
    expect(res.allow_internet_access).toBe(false);
    expect(res.allow_out).toEqual(['api.example.com']);
    const payload = enqueued[0].payload;
    expect(payload.deny).toContain(ALL_TRAFFIC);
    expect(payload.domains).toEqual(['api.example.com']);
    const written = JSON.parse(metaUpdate()!.sql.metadata.params[0]);
    expect(written.network.domains).toEqual(['api.example.com']);
  });
}

test('bare allow_internet_access:false alone is still deny-all with no hostnames', async () => {
  seedSandbox();
  const r = await req('POST', `/${ID}/network`, { allow_internet_access: false });
  expect(r.status).toBe(200);
  const payload = enqueued[0].payload;
  expect(payload.deny).toContain(ALL_TRAFFIC);
  expect(payload.domains).toEqual([]);
});

// ── 3. a policy edit cannot disarm an attached credential ───────────────────

test('POST /:id/network can switch to allow-all while preserving the bound transform', async () => {
  seedSandbox();
  seedBinding();
  const r = await req('POST', `/${ID}/network`, { allow_internet_access: true });
  expect(r.status).toBe(200);
  const body = await jsonOf(r);
  expect(body.allow_internet_access).toBe(true);
  expect(body.managed.destinations).toEqual(['api.stripe.com']);
  expect(enqueued[0].payload).toMatchObject({ deny: [], domains: [], proxy: true });
  expect(enqueued[0].payload.rules).toEqual([{ host: 'api.stripe.com', headers: { authorization: PLACEHOLDER } }]);
  const written = JSON.parse(metaUpdate()!.sql.metadata.params[0]);
  expect(written.network).toMatchObject({ deny: [], domains: [], proxy: false });
});

// A policy that keeps deny-all but never names the secret's host used to be
// refused with "add api.stripe.com to allow_out". It is now ACCEPTED, and the
// hostname (plus the resolvers needed to look it up) is merged into the pushed
// policy — the tenant's stored policy is left exactly as they wrote it.
test('a policy that keeps deny-all but drops the hostname is merged, not refused', async () => {
  seedSandbox();
  seedBinding();
  const r = await req('POST', `/${ID}/network`, {
    network: { deny_out: [ALL_TRAFFIC], allow_out: ['api.openai.com'] },
  });
  expect(r.status, JSON.stringify(await r.clone().json())).toBe(200);
  const payload = enqueued[0].payload;
  expect(payload.domains).toEqual(['api.openai.com', 'api.stripe.com']);
  // Without resolvers a default-deny chain has :53 closed and the guest can
  // never resolve the host it was just granted.
  expect(payload.allowDns.length).toBeGreaterThan(0);
  expect(payload.rules).toEqual([{ host: 'api.stripe.com', headers: { authorization: PLACEHOLDER } }]);
  // The ROW keeps only what the tenant wrote.
  const written = JSON.parse(metaUpdate()!.sql.metadata.params[0]);
  expect(written.network.domains).toEqual(['api.openai.com']);
});

// The read-back's split: `owned` is the exact subset POST replaces, so a
// dashboard that hydrates from it and re-posts does not freeze the derived
// hostname (or the `<org-secret>` marker) into the tenant's own policy.
test('the response separates the tenant policy (`owned`) from the derived half (`managed`)', async () => {
  seedSandbox();
  seedBinding();
  const r = await req('POST', `/${ID}/network`, {
    network: { deny_out: [ALL_TRAFFIC], allow_out: ['api.openai.com'] },
  });
  const body = await jsonOf(r);
  expect(body.owned.allow_out).toEqual(['api.openai.com']);
  expect(body.owned.rules).toEqual({});
  expect(body.managed.allow_out).toEqual(['api.stripe.com']);
  expect(body.managed.bindings).toBe(1);
  // In force: both. Writable: only `owned`.
  expect(body.allow_out).toEqual(['api.openai.com', 'api.stripe.com']);
  expect(JSON.stringify(body)).not.toContain(PLACEHOLDER);
});

test('the LEGACY /egress-policy allow-all surface preserves the transform too', async () => {
  seedSandbox();
  seedBinding();
  const r = await req('POST', `/${ID}/egress-policy`, { mode: 'allow', cidrs: [] });
  expect(r.status).toBe(200);
  expect(enqueued[0].payload).toMatchObject({ deny: [], domains: [], proxy: true });
  expect(enqueued[0].payload.rules).toEqual([{ host: 'api.stripe.com', headers: { authorization: PLACEHOLDER } }]);
});

test('a policy that STILL carries the credential is applied, with the derived rule merged in', async () => {
  seedSandbox();
  seedBinding();
  const r = await req('POST', `/${ID}/network`, {
    network: { deny_out: [ALL_TRAFFIC], allow_out: ['api.stripe.com', '9.9.9.9/32'] },
  });
  expect(r.status, JSON.stringify(await r.clone().json())).toBe(200);
  const payload = enqueued[0].payload;
  expect(payload.rules).toEqual([{ host: 'api.stripe.com', headers: { authorization: PLACEHOLDER } }]);
  expect(payload.allow).toEqual(['9.9.9.9/32']);
  // The ROW gets the tenant's policy only — the derived rule is never stored.
  const written = JSON.parse(metaUpdate()!.sql.metadata.params[0]);
  expect(written.network.rules).toEqual([]);
});

test('a sandbox with NO bindings is completely unaffected, and pays no extra read', async () => {
  seedSandbox();
  const r = await req('POST', `/${ID}/network`, { allow_internet_access: true });
  expect(r.status).toBe(200);
  expect(enqueued.length).toBe(1);
  // One bindings read, and the empty result short-circuits the secrets read —
  // the same cost effectivePolicy paid before the gate existed.
  expect(reads.filter((t) => t === getTableName(sandboxSecretBindings)).length).toBe(1);
  expect(reads.filter((t) => t === getTableName(orgSecrets)).length).toBe(0);
});

// ── 4. the placeholder never leaves through /network ────────────────────────

test('GET /:id/network reports the derived rule but REDACTS the placeholder', async () => {
  seedSandbox();
  seedBinding();
  const r = await req('GET', `/${ID}/network`);
  expect(r.status).toBe(200);
  const raw = await r.text();
  // A `sandboxes:read` key can call this — including the sandbox:<id>-scoped key
  // injected into the guest, i.e. the one principal transform-only exists to
  // keep the credential away from.
  expect(raw).not.toContain('pt_secret_');
  const body = JSON.parse(raw);
  // Still honest about what is in force: the host and the header name stay.
  expect(body.rules['api.stripe.com'][0].transform.headers).toEqual({ authorization: '<org-secret>' });
  expect(body.proxy).toBe(true);
});

test('POST /:id/network answers with the applied policy, redacted the same way', async () => {
  seedSandbox();
  seedBinding();
  const r = await req('POST', `/${ID}/network`, {
    network: { deny_out: [ALL_TRAFFIC], allow_out: ['api.stripe.com'] },
  });
  expect(r.status).toBe(200);
  const raw = await r.text();
  expect(raw).not.toContain('pt_secret_');
  expect(JSON.parse(raw).rules['api.stripe.com'][0].transform.headers.authorization).toBe('<org-secret>');
  // …while the HOST still gets the real token. Redaction is a read-path
  // projection, never a change to what is enforced.
  expect(enqueued[0].payload.rules[0].headers.authorization).toBe(PLACEHOLDER);
});

// ── 5. the pre-existing refusals still refuse ───────────────────────────────

test('a stopping sandbox is a retryable 409 and a deleted one a 404, both before any push', async () => {
  seedSandbox({ state: 'stopping' });
  const stopping = await req('POST', `/${ID}/network`, { allow_internet_access: false });
  expect(stopping.status).toBe(409);
  expect(await jsonOf(stopping)).toMatchObject({ code: 'sandbox_not_running', state: 'stopping', retryable: true });
  expect(executed.some((e) => /^\s*UPDATE\b/.test(e.text))).toBe(false);

  selects = {}; enqueued = []; updates = [];
  seedSandbox({ deletedAt: new Date() });
  expect((await req('POST', `/${ID}/network`, { allow_internet_access: false })).status).toBe(404);
  expect(enqueued).toEqual([]);
  expect(metaUpdate()).toBeUndefined();
});

test('a v1 host gets the conservative approximation and the caller is told', async () => {
  seedSandbox();
  applyResult = { status: 'done', result: { v: 1 } };
  const r = await req('POST', `/${ID}/network`, {
    network: { deny_out: [ALL_TRAFFIC], allow_out: ['api.stripe.com'] },
  });
  expect(r.status).toBe(200);
  expect((await jsonOf(r)).warning).toContain('has not been upgraded');
});

// ── 6. a stopped sandbox: stored under the lock, pushed nowhere ─────────────

test('a stopped sandbox stores the policy under the lock with a state-conditional UPDATE, and pushes nothing', async () => {
  seedSandbox({ state: 'stopped' });
  const r = await req('POST', `/${ID}/network`, { allow_internet_access: false });
  const body = await jsonOf(r);
  expect(r.status, JSON.stringify(body)).toBe(200);
  expect(body).toMatchObject({ ok: true, pending: true, applied_at: null, allow_internet_access: false });
  expect(enqueued).toEqual([]);
  expect(trace).toEqual([`lock:tx:sbx-policy:${ID}`, 'store:tx']);
  const store = executed.find((e) => /^\s*UPDATE\b/.test(e.text))!;
  // The state re-check lives IN the write: that is what serializes it with a
  // start claim on the row lock.
  expect(store.text).toMatch(/"sandboxes"\."state" IN \(\$\d+, \$\d+, \$\d+\)/);
  expect(store.params).toEqual(expect.arrayContaining(['stopped', 'archived', 'failed-start']));
  expect(store.text).toContain('"sandboxes"."deleted_at" IS NULL');
  expect(store.text).toContain('||');                     // a jsonb merge
  const written = JSON.parse(store.params.find((p: any) => typeof p === 'string' && p.startsWith('{'))!);
  expect(written.network.applied_at).toBeNull();
  expect(written.network.deny).toEqual([ALL_TRAFFIC]);
});

test('a stopped sandbox whose start claim won the row answers a retryable 409', async () => {
  seedSandbox({ state: 'stopped' });
  selects.sandboxes = [[{ id: ID, orgId: ORG, state: 'stopped', hostId: 'host_1', deletedAt: null, metadata: {} }], [{ state: 'starting', deletedAt: null }]];
  storeRows = [];
  const r = await req('POST', `/${ID}/network`, { allow_internet_access: false });
  expect(r.status).toBe(409);
  expect(await jsonOf(r)).toMatchObject({ code: 'sandbox_not_running', state: 'starting', retryable: true });
  expect(enqueued).toEqual([]);
});

test('the legacy /egress-policy surface stores for a stopped sandbox too, with its own shape', async () => {
  seedSandbox({ state: 'stopped' });
  const r = await req('POST', `/${ID}/egress-policy`, { mode: 'allow', cidrs: ['10.0.0.0/8'] });
  expect(r.status).toBe(200);
  expect(await jsonOf(r)).toEqual({ ok: true, mode: 'allow', cidrs: ['10.0.0.0/8'] });
  expect(enqueued).toEqual([]);
});

// ── 7. GET /:id/network/blocked ─────────────────────────────────────────────

test('blocked: a running sandbox asks its host and gets the clamped, newest-first view', async () => {
  seedSandbox();
  applyResult = { status: 'done', result: { ok: true, capacity: 200, evicted: 3, firewall: false, entries: [
    { destination: 'old.example.org', port: 443, protocol: 'tcp', via: 'proxy', count: 2, first_seen: '2026-11-30T00:00:00.123456789Z', last_seen: '2026-11-30T00:00:01.5Z' },
    { destination: '203.0.113.7', port: 5432, protocol: 'tcp', via: 'firewall', count: 9, first_seen: '2026-11-30T00:00:00.000Z', last_seen: '2026-11-30T00:00:05.000Z' },
    { destination: 'evil.example/secret?token=1', port: 80, protocol: 'tcp', via: 'proxy', count: 1, first_seen: '2026-11-30T00:00:02.000Z', last_seen: '2026-11-30T00:00:02.000Z' },
    { destination: 'x.example', port: 53, protocol: 'carrier-pigeon', via: 'dns', count: 1, first_seen: '2026-11-30T00:00:02.000Z', last_seen: '2026-11-30T00:00:02.000Z' },
  ] } };
  const r = await req('GET', `/${ID}/network/blocked`);
  expect(r.status).toBe(200);
  const body = await jsonOf(r);
  expect(enqueued).toEqual([{ hostId: 'host_1', sandboxId: ID, op: 'sandbox.egress_blocked', payload: { sandboxId: ID } }]);
  expect(body).toMatchObject({ sandbox_id: ID, live: true, state: 'running', capacity: 200, evicted: 3, firewall_recording: false });
  // Go's RFC3339Nano becomes a millisecond ISO string.
  expect(body.entries.at(-1)).toMatchObject({ first_seen: '2026-11-30T00:00:00.123Z', last_seen: '2026-11-30T00:00:01.500Z' });
  expect(body.entries.map((e: any) => e.destination)).toEqual(['203.0.113.7', 'evil.example', 'old.example.org']);
  expect(JSON.stringify(body)).not.toContain('secret');
  expect(JSON.stringify(body)).not.toContain('token');
});

test('blocked: a stopped sandbox answers live:false without a host call', async () => {
  seedSandbox({ state: 'stopped' });
  const r = await req('GET', `/${ID}/network/blocked`);
  expect(r.status).toBe(200);
  expect(await jsonOf(r)).toEqual({ sandbox_id: ID, live: false, state: 'stopped', capacity: 200, evicted: 0, firewall_recording: false, entries: [], reason: 'sandbox_not_running' });
  expect(enqueued).toEqual([]);
});

test('blocked: an old host, a timeout and a failure each say what happened', async () => {
  seedSandbox();
  applyResult = { status: 'failed', errorMessage: 'unknown op: sandbox.egress_blocked' };
  let r = await req('GET', `/${ID}/network/blocked`);
  expect(r.status).toBe(200);
  expect(await jsonOf(r)).toMatchObject({ live: false, reason: 'host_unsupported', entries: [] });

  seedSandbox(); applyResult = null;
  r = await req('GET', `/${ID}/network/blocked`);
  expect(r.status).toBe(504);
  expect((await jsonOf(r)).code).toBe('blocked_read_timeout');

  seedSandbox(); applyResult = { status: 'failed', errorMessage: 'boom' };
  r = await req('GET', `/${ID}/network/blocked`);
  expect(r.status).toBe(502);
  expect((await jsonOf(r)).code).toBe('blocked_read_failed');

  seedSandbox({ deletedAt: new Date() });
  expect((await req('GET', `/${ID}/network/blocked`)).status).toBe(404);
});

// ── a managed-proxy browser's sandbox ───────────────────────────────────────
//
// Its policy is the browser's residential shape (network.ts browserResidential): webOnly, only
// the platform API host bypassed, the image's resolvers. A POST that re-sends GET's `owned`
// block, or names its own bypass, keeps that shape; one that drops the managed proxy is a 409.

const BROWSER_ID = 'brw_01KZ00000000000000000000AA';
const BROWSER_NET = {
  v: 2, allow: [], deny: [], domains: [], allowDns: ['1.1.1.1/32', '8.8.8.8/32'], rules: [], proxy: true,
  residential: { country: 'us', bypass: ['api.platinum.dev'], webOnly: true },
};
const seedBrowser = () => seedSandbox({ metadata: { browser_id: BROWSER_ID, network: { ...BROWSER_NET, applied_at: '2026-12-03T00:00:00Z' } } });

test('a browser sandbox shows web_only, and re-sending its owned block keeps webOnly, the bypass and the resolvers', async () => {
  seedBrowser();
  const got = await jsonOf(await req('GET', `/${ID}/network`));
  expect(got.residential_proxy).toEqual({ country: 'us', bypass: ['api.platinum.dev'], web_only: true });
  seedBrowser();
  const r = await req('POST', `/${ID}/network`, { network: got.owned });
  expect(r.status).toBe(200);
  expect(enqueued[0].payload).toMatchObject({ upstream: true, webOnly: true, bypass: ['api.platinum.dev'], allowDns: ['1.1.1.1/32', '8.8.8.8/32'] });
  expect(metaUpdate()).toBeTruthy();
  expect((await jsonOf(r)).residential_proxy).toEqual({ country: 'us', bypass: ['api.platinum.dev'], web_only: true });
  // A bypass of the caller's own is not kept: the browser's traffic goes through the exit.
  seedBrowser(); enqueued = [];
  const own = await req('POST', `/${ID}/network`, { network: { residential_proxy: { country: 'de', bypass: ['github.com'] } } });
  expect(own.status).toBe(200);
  expect(enqueued[0].payload).toMatchObject({ webOnly: true, bypass: ['api.platinum.dev'], residential: { country: 'de' } });
});

test('a browser sandbox refuses a policy that drops its managed proxy, or adds an address allow, before any push', async () => {
  seedBrowser();
  const off = await req('POST', `/${ID}/network`, { network: { deny_out: ['198.51.100.0/24'] } });
  expect(off.status).toBe(409);
  expect((await jsonOf(off)).code).toBe('browser_managed_proxy');
  seedBrowser();
  const allow = await req('POST', `/${ID}/network`, { network: { residential_proxy: true, allow_out: ['203.0.113.0/24'] } });
  expect(allow.status).toBe(400);
  expect((await jsonOf(allow)).code).toBe('network_policy_invalid');
  expect(enqueued).toEqual([]);
  expect(metaUpdate()).toBeUndefined();
});

test('a sandbox that is no browser\'s keeps the plain residential shape: no webOnly, the default bypass', async () => {
  seedSandbox({ metadata: { network: { ...CARRYING, applied_at: '2026-07-01T00:00:00Z' } } });
  const r = await req('POST', `/${ID}/network`, { network: { residential_proxy: { country: 'us' } } });
  expect(r.status).toBe(200);
  expect('webOnly' in enqueued[0].payload).toBe(false);
  expect(enqueued[0].payload.bypass).toContain('github.com');
});
