// flags.browser_fast_claim (browsers/warmPool.ts claimPooled `fast`, browsers/service.ts claimFromPool):
// how many sequential database round trips a create served from the warm pool waits for, through the
// REAL request path (a user's API key through authenticateRequest, the audit net, the write gate's
// suspension and tombstone reads, the browsers gate and route), against a REAL Postgres with every reply
// held back 10 ms (test/roundTrips.ts); and that a fast claim leaves exactly what the default claim leaves
// (the row, the sandbox, its exposure and token, its billing from the claim, its events), replays a key,
// and rolls the whole claim back on every refusal (no room, the credit gate, an unpaid residential proxy,
// a sandbox that did not leave the pool). The sandbox layer is faked at internalRequest, the guest at
// execInvm, as in warmPool.claimSpeed.int.test.ts.
//
// Installs module mocks: run in its own process (scripts/test-files.sh does).
import { afterAll, beforeAll, beforeEach, describe, expect, mock } from 'bun:test';
import { Hono } from 'hono';
import { dbTest, intPg, DB_READY } from '../test/integration';
import { makeOrg, makeTemplate, makeSandbox, makeCreditAccount, cleanupOrg } from '../test/factories';
import { roundTrips } from '../test/roundTrips';
import { BROWSER_PORT, BROWSER_TEMPLATE } from './image';
process.env.PT_SECRETS_KEY ??= '5e'.repeat(32);
// A residential provider "configured" for the managed bucket's create to be admitted (checkProxy); nothing
// here dials it (residentialProxy.paid.int.test.ts sets the same pair).
const savedResi = { u: process.env.IPROYAL_PROXY_USERNAME, p: process.env.IPROYAL_PROXY_PASSWORD };
process.env.IPROYAL_PROXY_USERNAME = 'fastclaimuser';
process.env.IPROYAL_PROXY_PASSWORD = 'fastclaimpass';
const pg = intPg(6);
let templateId = '';

// The regular path's sandbox create, and the guest: as the other warm-pool route suites fake them.
let coldAnswer: { status: number; body: any } = { status: 503, body: { error: 'no capacity', code: 'capacity' } };
mock.module('../compat/core/dispatch', () => ({
  internalRequestRaw: async () => { throw new Error('unused'); },
  internalRequest: async (_auth: any, method: string, path: string) => {
    if (method === 'POST' && path === '/') return coldAnswer;
    if (method === 'DELETE' && !path.includes('/expose/')) {
      await pg`UPDATE sandboxes SET state = 'deleted', deleted_at = now() WHERE id = ${path.slice(1)}`;
      return { status: 200, body: { ok: true } };
    }
    return { status: 404, body: { error: 'not faked', code: 'not_found' } };
  },
}));
const realInvm = await import('../invmAgent');
/** Run inside the guest step of a viewport's claim (its windows sized), before its hand-out. */
let duringGuest: ((sandboxId: string) => Promise<void>) | null = null;
mock.module('../invmAgent', () => ({
  ...realInvm,
  execInvm: async (sandboxId: string) => { if (duringGuest) await duringGuest(sandboxId); return { ok: true, exit_code: 0, stdout: '' }; },
}));

const { browsersRoute, browsersGate } = await import('../api/browsers');
const { K, __setConfigValueForTest, loadConfig } = await import('../config');
const { poolKeyFor, __resetKeptTemplatesForTests } = await import('./service');
const { claimPooled, __resetWarmPoolForTests } = await import('./warmPool');
const { authenticateRequest } = await import('../auth');
const { auditSafetyNet, flushAudit } = await import('../audit');
const { getOrgSuspension, _resetOrgSuspensionCache } = await import('../orgSuspension');
const { isOrgTombstoned, _resetOrgTombstoneCache } = await import('../orgTombstone');
const { isOverLimit } = await import('../spendLimits');
const { isUserOverLimit } = await import('../userSpendLimits');
const { tombstoneAllows, suspensionAllows } = await import('../writeGatePolicy');
const { sha256Hex } = await import('../crypto');
const { resetRegionSupplyCache } = await import('../orgPool');

// The /v1 middleware a create meets, as server.ts mounts it (and scripts/cp-roundtrips.ts rebuilds it):
// the credential, the audit net, the write gate (suspension and tombstone read together, then the spend
// caps). The org write limiter and the scope gate are in memory for a '*' key and are left out.
const app = new Hono<any>();
app.use('/v1/*', async (c, next) => {
  const auth = await authenticateRequest(c.req.header('authorization'), c.req.header('cookie'), c.req.raw);
  if (!auth) return c.json({ error: 'unauthorized' }, 401);
  c.set('auth', auth);
  await next();
});
app.use('/v1/*', auditSafetyNet);
app.use('/v1/*', async (c, next) => {
  const auth = c.get('auth');
  const path = new URL(c.req.url).pathname;
  let tombstoneEarly: Promise<boolean> | null = null;
  if (!tombstoneAllows(path)) { tombstoneEarly = isOrgTombstoned(auth.orgId); tombstoneEarly.catch(() => {}); }
  if (!suspensionAllows(path) && await getOrgSuspension(auth.orgId)) return c.json({ code: 'organization_suspended' }, 403);
  if (!tombstoneAllows(path) && await (tombstoneEarly ?? isOrgTombstoned(auth.orgId))) return c.json({ code: 'organization_deleted' }, 410);
  if (isOverLimit(auth.orgId)) return c.json({ code: 'usage_limit_exceeded' }, 402);
  if (auth.userId && isUserOverLimit(auth.orgId, auth.userId)) return c.json({ code: 'user_usage_limit_exceeded' }, 402);
  return next();
});
app.use('/v1/browsers', browsersGate);
app.route('/v1/browsers', browsersRoute);

type Tenant = { org: string; user: string; token: string };
let seq = 0;
/** An org with credit, an owner, and the owner's '*' API key; `paid`: it has paid cash (the residential proxy). */
async function tenant(opts: { balance?: number; paid?: boolean } = {}): Promise<Tenant> {
  const org = await makeOrg(pg);
  await makeCreditAccount(pg, org, opts.balance ?? 100_000_000);
  if (opts.paid !== false) {
    await pg`INSERT INTO credit_ledger (id, org_id, amount_micros, balance_after_micros, type, idempotency_key, cash_delta_cents, created_at)
             VALUES (${'cl_fastclaim_' + org}, ${org}, 5000000, 0, 'purchase', ${'fastclaim:' + org}, 500, now() - interval '1 day')`;
  }
  const user = `usr_fastclaim_${process.pid}_${seq++}`;
  await pg`INSERT INTO bauth_user (id, email, email_verified, name) VALUES (${user}, ${`${user}@fastclaim.invalid`}, true, 'fastclaim')`;
  await pg`INSERT INTO bauth_member (id, organization_id, user_id, role) VALUES (${`mem_${user}`}, ${org}, ${user}, 'owner')`;
  const pub = `fc${process.pid}x${seq++}`.toLowerCase();
  const token = `pt_live_${pub}_${'f'.repeat(32)}`;
  await pg`INSERT INTO api_keys (id, org_id, user_id, prefix, hash, scopes, name)
           VALUES (${`key_fastclaim_${pub}`}, ${org}, ${user}, ${`pt_live_${pub}`}, ${await sha256Hex(token)}, ${pg.json(['*'])}, 'fastclaim')`;
  return { org, user, token };
}
const tenants: Tenant[] = [];
async function newTenant(opts?: { balance?: number; paid?: boolean }) { const t = await tenant(opts); tenants.push(t); return t; }

type Bucket = { kind: 'headless'; country: string | null };
const PLAIN: Bucket = { kind: 'headless', country: null };
const MANAGED: Bucket = { kind: 'headless', country: 'US' };
/** A ready pooled browser of the tenant's pool, as a fill leaves it (port unexposed, billing at the fill). */
async function pooled(t: Tenant, b: Bucket = PLAIN): Promise<{ id: string; sandboxId: string }> {
  const key = await poolKeyFor(t.org, b);
  if (!key) throw new Error('no pool key');
  const sandboxId = await makeSandbox(pg, { orgId: t.org, templateId }, { state: 'running', billedThrough: new Date(Date.now() - 60_000).toISOString() });
  const id = `brw_FC${process.pid}X${seq++}${Date.now().toString(36)}`.toUpperCase().replace(/[^0-9A-Z_]/g, '');
  await pg`UPDATE sandboxes SET metadata = ${pg.json({ pool: true, browser_id: id })} WHERE id = ${sandboxId}`;
  await pg`INSERT INTO browsers (id, org_id, sandbox_id, pool_key, ready_at, chromium_answered_at, created_at, updated_at, idle_timeout_minutes, cdp_access, fingerprint)
           VALUES (${id}, ${t.org}, ${sandboxId}, ${key}, now() - interval '30 seconds', now() - interval '29 seconds', now() - interval '1 minute', now(), 0, 'full',
                   ${pg.json({ seed: id, platform: 'linux' })})`;
  return { id, sandboxId };
}
const create = async (t: Tenant, body: unknown, headers: Record<string, string> = {}) => {
  const res = await app.request('/v1/browsers', {
    method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${t.token}`, ...headers }, body: JSON.stringify(body),
  });
  return { status: res.status, body: await res.json() as any };
};
const setFast = (t: Tenant, on: boolean, extra: Record<string, unknown> = {}) =>
  __setConfigValueForTest(K.ORG_OVERRIDES, { [t.org]: { browserWarmPool: true, browserFastClaim: on, ...extra } });

beforeAll(async () => {
  if (!DB_READY) return;
  templateId = await makeTemplate(pg);
  await pg`UPDATE templates SET name = ${BROWSER_TEMPLATE}, org_id = NULL, state = 'ready' WHERE id = ${templateId}`;
  await loadConfig();
});
beforeEach(() => {
  if (!DB_READY) return;
  coldAnswer = { status: 503, body: { error: 'no capacity', code: 'capacity' } };
  duringGuest = null;
  __resetWarmPoolForTests();
  __setConfigValueForTest(K.BROWSERS_ENABLED, true);
  __setConfigValueForTest(K.BROWSERS_WARM_POOL_SIZE, 1);
  __setConfigValueForTest(K.BROWSERS_WARM_POOL_BUCKETS, 'headless,headless:US');
  __setConfigValueForTest(K.RESIDENTIAL_PROXY, true);
  // As on Prod: prepaid credit enforced for every org.
  __setConfigValueForTest(K.BILLING_ENFORCED, true);
});
afterAll(async () => {
  if (savedResi.u === undefined) delete process.env.IPROYAL_PROXY_USERNAME; else process.env.IPROYAL_PROXY_USERNAME = savedResi.u;
  if (savedResi.p === undefined) delete process.env.IPROYAL_PROXY_PASSWORD; else process.env.IPROYAL_PROXY_PASSWORD = savedResi.p;
  if (!DB_READY) return;
  for (const k of [K.BROWSERS_ENABLED, K.BROWSERS_WARM_POOL_SIZE, K.BROWSERS_WARM_POOL_BUCKETS, K.ORG_OVERRIDES, K.BILLING_ENFORCED, K.RESIDENTIAL_PROXY]) __setConfigValueForTest(k, undefined);
  await flushAudit();
  for (const t of tenants) {
    await pg`DELETE FROM browser_events WHERE org_id = ${t.org}`;
    await pg`DELETE FROM browsers WHERE org_id = ${t.org}`;
    await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id IN (SELECT id FROM sandboxes WHERE org_id = ${t.org})`;
    await pg`DELETE FROM sandboxes WHERE org_id = ${t.org}`;
    await pg`DELETE FROM api_keys WHERE org_id = ${t.org}`;
    await pg`DELETE FROM bauth_member WHERE organization_id = ${t.org}`;
    await pg`DELETE FROM bauth_user WHERE id = ${t.user}`;
    await pg`DELETE FROM credit_ledger WHERE org_id = ${t.org}`;
    await cleanupOrg(pg, t.org);
  }
  await pg`DELETE FROM templates WHERE id = ${templateId}`;
  await pg.end();
});

/** The org-scoped caches a request finds cold when its org last wrote more than 3 s ago (orgSuspension.ts,
 *  orgTombstone.ts), and the 5 s template a fast claim keeps: dropped, for the "cold" count. */
function coldCaches() { _resetOrgSuspensionCache(); _resetOrgTombstoneCache(); __resetKeptTemplatesForTests(); }

/** `n` creates of `body`, each served from a fresh pooled browser of `bucket`, each with every database reply
 *  held back 10 ms: the median time from the request to its answer, and the most sequential round trips any
 *  one waited for (statements listed with their depth). `cold`: the org caches dropped before each. */
async function claims(t: Tenant, n: number, body: Record<string, unknown>, bucket: Bucket, opts: { cold?: boolean; keyed?: boolean } = {}) {
  const times: number[] = [];
  let rt = 0, stmts: string[] = [];
  for (let i = 0; i < n; i++) {
    const p = await pooled(t, bucket);
    if (opts.cold) coldCaches();
    const headers: Record<string, string> = opts.keyed ? { 'idempotency-key': `fastclaim-${process.pid}-${seq++}` } : {};
    const t0 = performance.now();
    const r = await roundTrips(() => create(t, body, headers), 10);
    times.push(performance.now() - t0);
    expect(r.result.status, JSON.stringify(r.result.body)).toBe(201);
    expect(r.result.body.id).toBe(p.id);
    if (r.rt >= rt) { rt = r.rt; stmts = r.stmts.map((x) => `d${x.depth} ${x.sql.slice(0, 110)}`); }
  }
  times.sort((a, b) => a - b);
  return { ms: Math.round(times[Math.floor(n / 2)]!), rt, stmts };
}

const CASES: Array<{ name: string; body: Record<string, unknown>; bucket: Bucket; keyed?: boolean; fastMax: number }> = [
  { name: 'plain', body: { name: 'fc' }, bucket: PLAIN, fastMax: 1 },
  { name: 'keyed (Idempotency-Key)', body: { name: 'fc' }, bucket: PLAIN, keyed: true, fastMax: 2 },
  { name: 'managed proxy (US)', body: { proxy: { type: 'managed', country: 'US' } }, bucket: MANAGED, fastMax: 1 },
  { name: 'viewport 800x600 (guest step faked)', body: { viewport: { width: 800, height: 600 } }, bucket: PLAIN, fastMax: 3 },
];

describe('round trips through the request path, 10 ms a reply, flag off then on', () => {
  for (const c of CASES) {
    dbTest(`${c.name}: at most ${c.fastMax} with the flag on, fewer than with it off`, async () => {
      const t = await newTenant();
      const out: Record<string, { hot: Awaited<ReturnType<typeof claims>>; cold: Awaited<ReturnType<typeof claims>> }> = {};
      for (const on of [false, true]) {
        setFast(t, on);
        resetRegionSupplyCache();
        // Warm what a busy control plane has warm (the API key, statement preparation, the template's copy check,
        // the residential budget), then count: hot (the org wrote within 3 s), and cold (it did not).
        await pooled(t, c.bucket);
        expect((await create(t, c.body)).status).toBe(201);
        const hot = await claims(t, 5, c.body, c.bucket, { keyed: c.keyed });
        const cold = await claims(t, 3, c.body, c.bucket, { keyed: c.keyed, cold: true });
        out[on ? 'on' : 'off'] = { hot, cold };
        console.log(`[fast-claim] ${c.name} flag ${on ? 'on' : 'off'}: hot ${hot.rt} round trips, median ${hot.ms} ms; cold org caches ${cold.rt} round trips, median ${cold.ms} ms\n  ${hot.stmts.join('\n  ')}`);
      }
      expect(out.on!.hot.rt).toBeLessThanOrEqual(c.fastMax);
      expect(out.on!.hot.rt).toBeLessThan(out.off!.hot.rt);
      expect(out.on!.cold.rt).toBeLessThan(out.off!.cold.rt);
    }, 120_000);
  }
});

/** What a claim leaves behind for one browser, with the values a claim makes fresh (ids, times, tokens) as
 *  their shape: compared between the flag off and on. */
async function claimedState(id: string, sandboxId: string, body: any) {
  const [b] = await pg`SELECT pool_key, name, metadata, idle_timeout_minutes, created_by, ready_at IS NOT NULL AS ready, viewport, region,
                              deleted_at IS NULL AS live, failed_at IS NULL AS unfailed FROM browsers WHERE id = ${id}`;
  const [s] = await pg`SELECT metadata - 'browser_id' AS metadata, exposed_ports, auto_stop_minutes, created_by, state FROM sandboxes WHERE id = ${sandboxId}`;
  const [w] = await pg`SELECT held, billed_through > now() - interval '1 minute' AS billed_from_claim FROM sandbox_billing_watermark WHERE sandbox_id = ${sandboxId}`;
  const ev = await pg`SELECT seq, type, status FROM browser_events WHERE browser_id = ${id} ORDER BY seq`;
  const url = new URL(body.cdp_url.replace(/^ws/, 'http'));
  const payload = JSON.parse(Buffer.from(url.searchParams.get('t')!.split('.')[0]!, 'base64url').toString('utf8'));
  const shape = (o: any): any => Array.isArray(o) ? o.map(shape) : o && typeof o === 'object' ? Object.fromEntries(Object.keys(o).sort().map((k) => [k, shape(o[k])])) : typeof o;
  return {
    row: b, sandbox: { ...s, created_by: s.created_by ? 'user' : null }, billing: w, events: ev.map((e: any) => `${e.seq} ${e.type} ${e.status}`),
    token: { s: payload.s === sandboxId, p: payload.p, g: payload.g, host: url.hostname.startsWith(`${BROWSER_PORT}-`) },
    answer: shape({ ...body, created_by: undefined }), status: body.status,
  };
}

describe('a fast claim leaves what the default claim leaves', () => {
  for (const c of CASES) {
    dbTest(`${c.name}: the row, the sandbox, its exposure and token, its billing, its events and the answer's shape`, async () => {
      const t = await newTenant();
      const state: any[] = [];
      for (const on of [false, true]) {
        setFast(t, on);
        const p = await pooled(t, c.bucket);
        const r = await create(t, { ...c.body, name: 'same', metadata: { k: 'v' }, idle_timeout_minutes: 7 }, c.keyed ? { 'idempotency-key': `fc-same-${on}-${process.pid}` } : {});
        expect(r.status, JSON.stringify(r.body)).toBe(201);
        expect(r.body.id).toBe(p.id);
        state.push(await claimedState(p.id, p.sandboxId, r.body));
      }
      expect(state[1]).toEqual(state[0]);
      // And what that is: handed out, billed from the claim, its port exposed privately, created then ready.
      expect(state[1].row).toMatchObject({ pool_key: null, name: 'same', metadata: { k: 'v' }, idle_timeout_minutes: 7, ready: true, live: true });
      expect(state[1].billing).toEqual({ held: null, billed_from_claim: true });
      expect(state[1].sandbox.metadata.pool).toBeUndefined();
      expect(state[1].sandbox.metadata.exposures[String(BROWSER_PORT)]).toMatchObject({ public: false, has_token: true });
      expect(state[1].events).toEqual(['1 browser.created starting', '2 browser.ready running']);
      expect(state[1].token).toMatchObject({ s: true, p: BROWSER_PORT, host: true });
      expect(state[1].status).toBe('running');
    }, 60_000);
  }
});

describe('a fast claim: replays and conflicts of an Idempotency-Key', () => {
  dbTest('the same key again answers 200 with the same browser and claims nothing more', async () => {
    const t = await newTenant();
    setFast(t, true);
    const a = await pooled(t), b = await pooled(t);
    const key = `fc-replay-${process.pid}`;
    const first = await create(t, {}, { 'idempotency-key': key });
    const again = await create(t, {}, { 'idempotency-key': key });
    expect([first.status, again.status]).toEqual([201, 200]);
    expect(again.body.id).toBe(first.body.id);
    const left = await pg`SELECT id FROM browsers WHERE org_id = ${t.org} AND pool_key IS NOT NULL`;
    expect(left.map((r: any) => r.id).sort()).toEqual([a.id, b.id].filter((x) => x !== first.body.id).sort());
  }, 30_000);

  dbTest('two creates with one key at once: one browser claimed, the other answer names it or says in progress, the other pooled browser stays pooled', async () => {
    const t = await newTenant();
    setFast(t, true);
    await pooled(t); await pooled(t);
    const key = `fc-race-${process.pid}`;
    const [x, y] = await Promise.all([create(t, {}, { 'idempotency-key': key }), create(t, {}, { 'idempotency-key': key })]);
    const statuses = [x.status, y.status].sort();
    expect(statuses[1]).toBe(201);
    expect([200, 409]).toContain(statuses[0]);
    const winner = x.status === 201 ? x : y, other = x.status === 201 ? y : x;
    if (other.status === 200) expect(other.body.id).toBe(winner.body.id);
    expect((await pg`SELECT count(*)::int AS n FROM browsers WHERE org_id = ${t.org} AND pool_key IS NULL`)[0].n).toBe(1);
    expect((await pg`SELECT count(*)::int AS n FROM sandboxes WHERE org_id = ${t.org} AND metadata->>'pool' = 'true'`)[0].n).toBe(1);
  }, 30_000);
});

/** The pooled browser untouched: still pooled, its sandbox still marked and unexposed, its billing where the
 *  fill left it, no event. */
async function untouched(p: { id: string; sandboxId: string }) {
  const [b] = await pg`SELECT pool_key IS NOT NULL AS pooled, name FROM browsers WHERE id = ${p.id}`;
  const [s] = await pg`SELECT metadata->>'pool' AS pool, metadata->'exposures' AS exposures FROM sandboxes WHERE id = ${p.sandboxId}`;
  const [w] = await pg`SELECT billed_through < now() - interval '30 seconds' AS billed_at_fill FROM sandbox_billing_watermark WHERE sandbox_id = ${p.sandboxId}`;
  const [e] = await pg`SELECT count(*)::int AS n FROM browser_events WHERE browser_id = ${p.id}`;
  return { pooled: b.pooled, name: b.name, pool: s.pool, exposures: s.exposures, billedAtFill: w.billed_at_fill, events: e.n };
}
const UNTOUCHED = { pooled: true, name: null, pool: 'true', exposures: null, billedAtFill: true, events: 0 };

describe('a fast claim refused rolls the whole claim back, and the create takes the regular path', () => {
  dbTest('no room in the org\'s pool: cap one browser, four pooled, four claims at once, exactly one served', async () => {
    const t = await newTenant();
    setFast(t, true, { maxTotalCpu: 1, maxTotalRamMb: 100_000, maxTotalDiskGb: 1000 });
    const key = (await poolKeyFor(t.org, PLAIN))!;
    for (let i = 0; i < 4; i++) await pooled(t);
    const fields = () => ({ name: null, metadata: null, idleTimeoutMinutes: 0, idempotencyKey: null, actorKey: null, createdBy: null,
      sandboxMetadata: {}, createdAt: new Date(), creditGate: true, fast: true });
    const got = await Promise.all(Array.from({ length: 4 }, () => claimPooled(t.org, key, fields())));
    expect(got.filter(Boolean).length).toBe(1);
    expect((await pg`SELECT count(*)::int AS n FROM browsers WHERE org_id = ${t.org} AND pool_key IS NOT NULL`)[0].n).toBe(3);
    expect((await pg`SELECT count(*)::int AS n FROM sandboxes WHERE org_id = ${t.org} AND metadata->>'pool' = 'true'`)[0].n).toBe(3);
  }, 30_000);

  dbTest('the credit gate: an org at zero balance gets the regular path\'s 402, the pooled browser untouched', async () => {
    const t = await newTenant({ balance: 0 });
    setFast(t, true);
    const p = await pooled(t);
    coldAnswer = { status: 402, body: { error: 'insufficient credits', code: 'insufficient_credits' } };
    const r = await create(t, {});
    expect([r.status, r.body.code]).toEqual([402, 'insufficient_credits']);
    expect(await untouched(p)).toEqual(UNTOUCHED);
  }, 30_000);

  dbTest('the residential pay check: an org that never paid cash gets the regular path for a managed proxy, the pooled browser untouched', async () => {
    const t = await newTenant({ paid: false });
    setFast(t, true);
    const p = await pooled(t, MANAGED);
    coldAnswer = { status: 402, body: { error: 'the residential proxy needs a paid account', code: 'residential_proxy_requires_payment' } };
    const r = await create(t, { proxy: { type: 'managed', country: 'US' } });
    expect(r.status).toBe(402);
    expect(await untouched(p)).toEqual(UNTOUCHED);
    // Paid, the same create is served from the pool.
    await pg`INSERT INTO credit_ledger (id, org_id, amount_micros, balance_after_micros, type, idempotency_key, cash_delta_cents, created_at)
             VALUES (${'cl_fastclaim_late_' + t.org}, ${t.org}, 5000000, 0, 'purchase', ${'fastclaim-late:' + t.org}, 500, now())`;
    const paid = await create(t, { proxy: { type: 'managed', country: 'US' } });
    expect([paid.status, paid.body.id]).toEqual([201, p.id]);
  }, 30_000);

  dbTest('a sandbox that left the pool under the claim (its mark taken while the claim waited on its row): nothing claimed, as the default claim', async () => {
    const t = await newTenant();
    const seen: any[] = [];
    for (const on of [false, true]) {
      setFast(t, on);
      const p = await pooled(t);
      // Another transaction takes the pool mark and holds the row: the claim picks the browser on its
      // snapshot (the mark still there), waits on the sandbox row, and re-reads it once that commits.
      const other = await pg.reserve();
      try {
        await other`BEGIN`;
        await other`UPDATE sandboxes SET metadata = metadata - 'pool' WHERE id = ${p.sandboxId}`;
        const pending = create(t, {});
        const until = Date.now() + 10_000;
        while ((await pg`SELECT count(*)::int AS n FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND query LIKE '%WITH pick AS%'`)[0].n === 0) {
          if (Date.now() > until) throw new Error('the claim never waited on the sandbox row');
          await new Promise((r) => setTimeout(r, 20));
        }
        await other`COMMIT`;
        const r = await pending;
        const [b] = await pg`SELECT pool_key IS NOT NULL AS pooled, name FROM browsers WHERE id = ${p.id}`;
        const [e] = await pg`SELECT count(*)::int AS n FROM browser_events WHERE browser_id = ${p.id}`;
        const [w] = await pg`SELECT billed_through < now() - interval '30 seconds' AS billed_at_fill FROM sandbox_billing_watermark WHERE sandbox_id = ${p.sandboxId}`;
        seen.push({ status: r.status, pooled: b.pooled, name: b.name, events: e.n, billedAtFill: w.billed_at_fill });
      } finally { other.release(); }
    }
    expect(seen[1]).toEqual(seen[0]);
    expect(seen[1]).toEqual({ status: 503, pooled: true, name: null, events: 0, billedAtFill: true });
  }, 60_000);
});

describe('a fast viewport claim\'s hand-out', () => {
  dbTest('a browser deleted while its viewport went in is not handed out, billed or announced ready: as the default claim', async () => {
    const t = await newTenant();
    const seen: any[] = [];
    for (const on of [false, true]) {
      setFast(t, on);
      const p = await pooled(t);
      duringGuest = async (sandboxId) => { if (sandboxId === p.sandboxId) await pg`UPDATE browsers SET deleted_at = now() WHERE id = ${p.id}`; };
      const r = await create(t, { viewport: { width: 800, height: 600 } });
      duringGuest = null;
      const [w] = await pg`SELECT held FROM sandbox_billing_watermark WHERE sandbox_id = ${p.sandboxId}`;
      const ev = await pg`SELECT type FROM browser_events WHERE browser_id = ${p.id} ORDER BY seq`;
      const [b] = await pg`SELECT ready_at IS NOT NULL AS ready FROM browsers WHERE id = ${p.id}`;
      seen.push({ status: r.status, held: w.held, events: ev.map((e: any) => e.type), ready: b.ready });
    }
    expect(seen[1]).toEqual(seen[0]);
    expect(seen[1].status).not.toBe(201);
    expect(seen[1].held).toBe(true);
    expect(seen[1].events).not.toContain('browser.ready');
    expect(seen[1].ready).toBe(false);
  }, 30_000);
});

// THE ORG'S ADMISSION LOCK IS TAKEN BY THE ROOM CHECK, AFTER THE CLAIM (warmPool.ts claimPooled): a claim's own
// writes do not hold it. Prod 2026-12-10: claims that took it first held every admission of a burst past ~450 ms
// (sandboxPool.ts, the same order); last night's c50 browser creates were 1.3-1.6 s against 0.38 s at c1. Here a
// claim is stalled on its sandbox's billing watermark row (another session holds it), and an admission of the
// same org must still settle at once, on both claim paths.
/** A claim stalled on its sandbox's billing watermark row (another session holds it, let go after `releaseMs`), and how
 *  long an admission of the same org then takes. Waits until the claim is really blocked behind that session.
 *  Prod 2026-12-10: claims that took the org's admission lock first held every admission of a burst past ~450 ms
 *  (sandboxPool.ts, the same order); the night before, c50 browser creates were 1.3-1.6 s against 0.38 s at c1. */
async function admissionBesideStalledClaim(fast: boolean, idempotencyKey: string | null, releaseMs: number) {
  const t = await newTenant();
  const caps = { maxTotalCpu: 100_000, maxTotalRamMb: 100_000_000, maxTotalDiskGb: 1_000_000 };
  setFast(t, fast, caps);
  const key = (await poolKeyFor(t.org, PLAIN))!;
  const p = await pooled(t);
  const { admitInflight, releaseInflight } = await import('../spawnInflightGate');
  const hold = intPg(1);
  await hold.unsafe('BEGIN');
  const [{ pid: holdPid }] = await hold`SELECT pg_backend_pid() AS pid`;
  await hold`SELECT 1 FROM sandbox_billing_watermark WHERE sandbox_id = ${p.sandboxId} FOR UPDATE`;
  let release: ReturnType<typeof setTimeout> | undefined;
  const claiming = claimPooled(t.org, key, { name: null, metadata: null, idleTimeoutMinutes: 0, idempotencyKey, actorKey: idempotencyKey ? 'actor-test' : null,
    createdBy: null, sandboxMetadata: {}, createdAt: new Date(), creditGate: false, fast });
  let admissionId: string | null = null;
  try {
    // The claim is blocked behind the held row (its writes started), not merely sent; the row is let go
    // `releaseMs` from then, so a slow machine cannot shorten what the admission is measured against.
    let blocked = false;
    for (let i = 0; i < 250 && !blocked; i++) {
      const [{ n }] = await pg`SELECT count(*)::int AS n FROM pg_stat_activity WHERE ${holdPid} = ANY(pg_blocking_pids(pid))`;
      blocked = n > 0;
      if (!blocked) await new Promise((r) => setTimeout(r, 20));
    }
    expect(blocked).toBe(true);
    release = setTimeout(() => { hold.unsafe('COMMIT').catch(() => {}); }, releaseMs);
    const t0 = performance.now();
    const adm = await admitInflight(t.org, 1000, { cpu: 1, ramMb: 512, diskGb: 2, ...caps });
    const ms = performance.now() - t0;
    if (adm.admitted) admissionId = adm.id;
    return { ms, admitted: adm.admitted, claimed: (await claiming)?.id ?? null, id: p.id };
  } finally {
    clearTimeout(release);
    await hold.unsafe('COMMIT').catch(() => {});
    await hold.end();
    if (admissionId) await releaseInflight(admissionId);
  }
}

// warmPool.ts claimPooled: an unkeyed claim takes the org's admission lock only in its room check; a keyed one first.
describe("a claim's own writes do not hold the org's admission lock", () => {
  for (const fast of [true, false]) {
    dbTest(`${fast ? 'fast' : 'transactional'} unkeyed claim stalled on its writes: an admission of the org settles at once`, async () => {
      const r = await admissionBesideStalledClaim(fast, null, 2_000);
      expect(r.admitted).toBe(true);
      expect(r.ms).toBeLessThan(1_000);   // the lock-first order: ~2 s, until the watermark row is let go
      expect(r.claimed).toBe(r.id);
    }, 20_000);
    dbTest(`${fast ? 'fast' : 'transactional'} keyed claim still takes the lock first (its key in the unique index must not wait on a create holding it)`, async () => {
      const r = await admissionBesideStalledClaim(fast, `key-${process.pid}-${fast}`, 1_500);
      expect(r.admitted).toBe(true);
      expect(r.ms).toBeGreaterThan(1_000);
      expect(r.claimed).toBe(r.id);
    }, 20_000);
  }
});
