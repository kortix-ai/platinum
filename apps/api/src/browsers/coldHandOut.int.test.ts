// A cold create's hand-out (browsers/service.ts initializeSteps, handOutInOneTrip): once its guest steps are done,
// a create that took no warm-pool browser marks the browser ready, starts its billing from that mark, records
// browser.ready, and reads back its row and its sandbox's exposure (the first CDP URL) in ONE database round trip,
// one transaction, where it used to take six sequential ones (a maximum run time's clock restart stays its own
// statement just before it: seven become two). Against a REAL Postgres with every reply held back 10 ms
// (test/roundTrips.ts):
//   - the round trips from the ready mark to the answer;
//   - that the trip leaves exactly what the step-by-step hand-out leaves (the row, its billing from the mark, its
//     events, its clock, the answer and its CDP token): the transaction made to fail (db/pipeline.ts mocked) takes
//     the step-by-step path, which is the hand-out as it was before;
//   - the races: a browser deleted before its hand-out, one deleted while the hand-out waits on its row, and one
//     failed meanwhile, each answered and cleaned up as the step-by-step hand-out does, from the trip's own reads;
//   - a warm-pool fill, which reads back its pooled row and mints no URL.
// The sandbox layer is faked at internalRequest, the guest at execInvm, as in api/browsers.int.test.ts.
//
// Installs module mocks: run in its own process (scripts/test-files.sh does).
import { afterAll, beforeAll, beforeEach, describe, expect, mock } from 'bun:test';
import { dbTest, intPg, DB_READY } from '../test/integration';
import { makeOrg, makeTemplate, makeSandbox, cleanupOrg } from '../test/factories';
import { roundTrips } from '../test/roundTrips';
import { BROWSER_PORT, BROWSER_TEMPLATE } from './image';
process.env.PT_SECRETS_KEY ??= '5e'.repeat(32);

const pg = intPg(6);
let templateId = '';
const orgs: string[] = [];

// How the faked sandbox create says the box came up: restored from the template's image (the create then waits
// for the CDP proxy to listen), or cold-booted (it waits for Chromium to answer a CDP probe).
let via: 'restore' | 'cold-boot' = 'restore';
let lastSandbox = '';
mock.module('../compat/core/dispatch', () => ({
  internalRequestRaw: async () => { throw new Error('unused'); },
  internalRequest: async (auth: any, method: string, path: string, body?: any, _query?: any, service?: any) => {
    if (method === 'POST' && path === '/') {
      // As the real create: the caller's metadata (a maximum run time's policy) and the service's tag on the row,
      // the port exposed privately, and the billing hold on the watermark (billingHold.ts), billed through an
      // hour ago so a start of billing shows.
      const { browserBillingHeld: held, ...serviceMeta } = service ?? {};
      const id = await makeSandbox(pg, { orgId: auth.orgId, templateId: body.template }, { state: 'running', billedThrough: new Date(Date.now() - 3_600_000).toISOString() });
      const metadata = { ...(body.metadata ?? {}), ...serviceMeta, exposures: { [String(BROWSER_PORT)]: { public: false, has_token: true, generation: 0 } } };
      await pg`UPDATE sandboxes SET exposed_ports = ${pg.json([BROWSER_PORT])}, metadata = ${pg.json(metadata)} WHERE id = ${id}`;
      if (held === true) await pg`UPDATE sandbox_billing_watermark SET held = true WHERE sandbox_id = ${id}`;
      lastSandbox = id;
      return { status: 201, body: { id, state: 'running', via, exposed: [{ port: BROWSER_PORT, public: false }] } };
    }
    if (method === 'POST' && path.endsWith('/expose')) return { status: 200, body: {} };
    if (method === 'DELETE' && !path.includes('/expose/')) {
      await pg`UPDATE sandboxes SET state = 'deleted', deleted_at = now() WHERE id = ${path.slice(1)}`;
      return { status: 200, body: { ok: true } };
    }
    return { status: 404, body: { error: 'not faked', code: 'not_found' } };
  },
}));
/** Run once, at the guest's next answer: the last guest step before a plain create's hand-out (a restored create's
 *  listening check, a cold one's CDP probe). */
let atLastGuestStep: ((sandboxId: string) => Promise<void>) | null = null;
const realInvm = await import('../invmAgent');
mock.module('../invmAgent', () => ({
  ...realInvm,
  execInvm: async (sandboxId: string) => {
    if (atLastGuestStep) { const f = atLastGuestStep; atLastGuestStep = null; await f(sandboxId); }
    // The listening check, a CDP probe and a fill's name probe all pass on exit 0; a probe reads this answer.
    return { ok: true, exit_code: 0, stdout: '{"protocolVersion":"1.3","product":"Chrome/131"}\n' };
  },
}));
// The hand-out's transaction, made to fail on demand before it sends anything: the create then hands out step by
// step, which is the hand-out as it was before the one round trip (service.ts handOutInOneTrip returns null).
const realPipeline = await import('../db/pipeline');
// Taken before the mock: the module's live binding is the mock's once it is installed.
const realPipelinedTransaction = realPipeline.pipelinedTransaction;
let failTrip = false;
let trips = 0;
mock.module('../db/pipeline', () => ({
  ...realPipeline,
  pipelinedTransaction: (db: unknown, run: (tx: any) => Promise<unknown>) => {
    trips++;
    return failTrip ? Promise.reject(new Error('the hand-out transaction failed (test)')) : realPipelinedTransaction(db, run);
  },
}));

const { createBrowser, fillPoolBrowser } = await import('./service');
const { K, __setConfigValueForTest, loadConfig } = await import('../config');
const { LIFETIME_KEY } = await import('./limits');

const authOf = (org: string) => ({ orgId: org, apiKeyId: null, role: 'org', orgRole: 'owner' }) as any;
async function newOrg(): Promise<string> { const o = await makeOrg(pg); orgs.push(o); return o; }
const browserOf = async (sandboxId: string): Promise<string> => (await pg`SELECT id FROM browsers WHERE sandbox_id = ${sandboxId}`)[0]!.id;

beforeAll(async () => {
  if (!DB_READY) return;
  templateId = await makeTemplate(pg);
  await pg`UPDATE templates SET name = ${BROWSER_TEMPLATE}, org_id = NULL, state = 'ready' WHERE id = ${templateId}`;
  await loadConfig();
});
beforeEach(() => {
  if (!DB_READY) return;
  via = 'restore'; atLastGuestStep = null; failTrip = false;
  __setConfigValueForTest(K.BROWSERS_ENABLED, true);
});
afterAll(async () => {
  if (!DB_READY) return;
  for (const k of [K.BROWSERS_ENABLED, K.BROWSERS_WARM_POOL_SIZE, K.BROWSERS_WARM_POOL_BUCKETS, K.ORG_OVERRIDES]) __setConfigValueForTest(k, undefined);
  for (const org of orgs) {
    await pg`DELETE FROM browser_events WHERE org_id = ${org}`;
    await pg`DELETE FROM browsers WHERE org_id = ${org}`;
    await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id IN (SELECT id FROM sandboxes WHERE org_id = ${org})`;
    await pg`DELETE FROM sandboxes WHERE org_id = ${org}`;
    await cleanupOrg(pg, org);
  }
  await pg`DELETE FROM templates WHERE id = ${templateId}`;
  await pg.end();
});

/** `n` creates, every database reply held back 10 ms: the most round trips one waited for in all, and from its first
 *  hand-out statement (the clock's restart, else the ready mark) to its answer; and the median create's time. */
async function counted(org: string, input: Record<string, unknown>, n = 5) {
  let total = 0, handOut = 0, stmts: string[] = [];
  const ms: number[] = [];
  for (let i = 0; i < n; i++) {
    const t0 = performance.now();
    const r = await roundTrips(() => createBrowser(authOf(org), input as any, null), 10);
    ms.push(performance.now() - t0);
    expect(r.result.status).toBe(201);
    const first = r.stmts.filter((s) => /^update "browsers" set "ready_at"/i.test(s.sql) || /^UPDATE sandboxes SET metadata = jsonb_set/.test(s.sql));
    expect(first.length).toBeGreaterThan(0);
    const from = Math.min(...first.map((s) => s.depth));
    if (r.rt - from + 1 >= handOut) { handOut = r.rt - from + 1; stmts = r.stmts.filter((s) => s.depth >= from).map((s) => `d${s.depth} ${s.sql.slice(0, 100)}`); }
    total = Math.max(total, r.rt);
  }
  ms.sort((a, b) => a - b);
  return { total, handOut, stmts, ms: Math.round(ms[Math.floor(n / 2)]!) };
}

const CASES: Array<{ name: string; via: 'restore' | 'cold-boot'; input: Record<string, unknown>; before: number; after: number }> = [
  { name: 'restored', via: 'restore', input: { name: 'cold' }, before: 6, after: 1 },
  { name: 'cold-booted (waits for Chromium)', via: 'cold-boot', input: { name: 'cold' }, before: 6, after: 1 },
  // The clock's restart is its own statement before the trip (service.ts initializeSteps): never in the trip's locks.
  { name: 'with a maximum run time (its clock restarted)', via: 'restore', input: { name: 'cold', max_duration_minutes: 30 }, before: 7, after: 2 },
];

describe('the cold hand-out in one round trip, 10 ms a reply', () => {
  for (const c of CASES) {
    dbTest(`${c.name}: ${c.after} round trip(s) from its first hand-out statement to the answer (step by step: ${c.before})`, async () => {
      const org = await newOrg();
      via = c.via;
      // Warm what a busy control plane has warm (the event prune's first run, statement preparation).
      expect((await createBrowser(authOf(org), { name: 'warm' } as any, null)).status).toBe(201);
      const out: Record<string, Awaited<ReturnType<typeof counted>>> = {};
      for (const fail of [true, false]) {
        failTrip = fail;
        out[fail ? 'stepwise' : 'oneTrip'] = await counted(org, c.input);
      }
      console.log(`[cold-hand-out] ${c.name}: step by step ${out.stepwise!.handOut} round trips in the hand-out (${out.stepwise!.total} in all, median create ${out.stepwise!.ms} ms), `
        + `one trip ${out.oneTrip!.handOut} (${out.oneTrip!.total} in all, median create ${out.oneTrip!.ms} ms)\n  stepwise:\n    ${out.stepwise!.stmts.join('\n    ')}\n  one trip:\n    ${out.oneTrip!.stmts.join('\n    ')}`);
      expect(out.stepwise!.handOut).toBe(c.before);
      expect(out.oneTrip!.handOut).toBe(c.after);
      expect(out.oneTrip!.total).toBe(out.stepwise!.total - (c.before - c.after));
    }, 60_000);
  }
});

/** What a create leaves behind for its browser, with the values a create makes fresh (ids, times, tokens) as
 *  their shape or as a relation (billed from the ready mark, the clock restarted at it). */
async function stateOf(sandboxId: string, answer: { status: number; body?: any; error?: any }) {
  const [b] = await pg`SELECT id, ready_at IS NOT NULL AS ready, chromium_answered_at IS NOT NULL AS answered, chromium_answered_at = ready_at AS answered_at_ready,
                              deleted_at IS NOT NULL AS deleted, failed_at IS NOT NULL AS failed, last_error, pool_key IS NOT NULL AS pooled, sandbox_id = ${sandboxId} AS recorded
                         FROM browsers WHERE id = (SELECT metadata ->> 'browser_id' FROM sandboxes WHERE id = ${sandboxId})`;
  const [s] = await pg`SELECT state, deleted_at IS NOT NULL AS deleted,
                              (metadata -> ${LIFETIME_KEY} ->> 'started_ms')::bigint AS started_ms FROM sandboxes WHERE id = ${sandboxId}`;
  const [w] = await pg`SELECT w.held, w.billed_through = b.ready_at AS billed_from_ready, w.billed_through > now() - interval '30 minutes' AS moved
                         FROM sandbox_billing_watermark w LEFT JOIN browsers b ON b.sandbox_id = w.sandbox_id WHERE w.sandbox_id = ${sandboxId}`;
  const ev = await pg`SELECT seq, type, status FROM browser_events WHERE browser_id = ${b!.id} ORDER BY seq`;
  const [clock] = await pg`SELECT abs(${s!.started_ms ?? 0}::bigint - floor(EXTRACT(EPOCH FROM ready_at) * 1000)::bigint) < 2000 AS at_ready FROM browsers WHERE id = ${b!.id}`;
  const shape = (o: any): any => Array.isArray(o) ? o.map(shape) : o && typeof o === 'object' ? Object.fromEntries(Object.keys(o).sort().map((k) => [k, shape(o[k])])) : typeof o;
  let token: unknown = null;
  if (answer.body?.cdp_url) {
    const url = new URL(answer.body.cdp_url.replace(/^ws/, 'http'));
    const payload = JSON.parse(Buffer.from(url.searchParams.get('t')!.split('.')[0]!, 'base64url').toString('utf8'));
    token = { s: payload.s === sandboxId, p: payload.p, g: payload.g, host: url.hostname.startsWith(`${BROWSER_PORT}-`) };
  }
  const { id: _id, ...row } = b!;
  return {
    row, sandbox: { state: s!.state, deleted: s!.deleted, clockAtReady: s!.started_ms === null ? null : !!clock?.at_ready },
    billing: w, events: ev.map((e: any) => `${e.seq} ${e.type} ${e.status}`), token,
    answer: answer.body ? { status: answer.status, shape: shape(answer.body), browserStatus: answer.body.status } : { status: answer.status, error: answer.error },
  };
}

/** A create as a caller makes it: its answer, or its error's status and code. */
async function attempt(org: string, input: Record<string, unknown>): Promise<{ status: number; body?: any; error?: any }> {
  try { const r = await createBrowser(authOf(org), input as any, null); return { status: r.status, body: r.body }; }
  catch (e: any) { return { status: e?.status ?? 0, error: e?.code ?? String(e?.message ?? e) }; }
}

/** What runs at a create's last guest step: the guest answers once it resolves; its `rest`, if any, carries on
 *  beside the rest of the create (`done` resolves once the create has answered). */
type During = (sandboxId: string, done: Promise<unknown>) => Promise<{ rest: Promise<void> } | void>;

/** A read of a browser's whole row (db.select().from(browsers)): cleanIfDeleted's, which the trip's own read replaces. */
const ROW_READ = /^select "id", "org_id", "sandbox_id", "name", /;

/** `fn`'s statements that read a browser's whole row (ROW_READ), its own and the test's alike. */
async function rowReadsOf<R>(fn: () => Promise<R>): Promise<{ result: R; rowReads: number }> {
  const r = await roundTrips(fn, 0);
  return { result: r.result, rowReads: r.stmts.filter((x) => ROW_READ.test(x.sql)).length };
}

/** The same create twice, its hand-out step by step then in one trip, `during` run at its last guest step: both
 *  states, how many hand-out transactions the one-trip create sent, and how many whole-row reads of its browser each
 *  made (the one-trip create one fewer: it judged a deletion from its own trip's read, as `rowReads` proves). */
async function bothWays(org: string, input: Record<string, unknown>, during?: During) {
  const seen: Array<Awaited<ReturnType<typeof stateOf>>> = [];
  const rowReads: number[] = [];
  let sent = 0;
  for (const fail of [true, false]) {
    failTrip = fail;
    const before = trips;
    let staged: Promise<void> | null = null;
    let resolveDone!: (x: unknown) => void;
    const done = new Promise((r) => { resolveDone = r; });
    if (during) atLastGuestStep = async (sid) => { staged = (await during(sid, done))?.rest ?? null; };
    const { result: answer, rowReads: n } = await rowReadsOf(() => attempt(org, input));
    resolveDone(answer);
    if (staged) await staged;
    if (!fail) sent = trips - before;
    rowReads.push(n);
    seen.push(await stateOf(lastSandbox, answer));
  }
  return { stepwise: seen[0]!, oneTrip: seen[1]!, sent, rowReads: { stepwise: rowReads[0]!, oneTrip: rowReads[1]! } };
}

/** The one-trip create sent one hand-out transaction and judged the browser from what it read there. */
function usedTheTrip(r: Awaited<ReturnType<typeof bothWays>>) {
  expect(r.sent).toBe(1);
  expect(r.rowReads.stepwise).toBeGreaterThan(0);
  expect(r.rowReads.oneTrip).toBe(r.rowReads.stepwise - 1);
}

describe('the one trip leaves what the step-by-step hand-out leaves', () => {
  for (const c of CASES) {
    dbTest(`${c.name}: the row, its billing from the ready mark, its events, its clock, the answer and its CDP token`, async () => {
      const org = await newOrg();
      via = c.via;
      const r = await bothWays(org, { ...c.input, metadata: { k: 'v' }, idle_timeout_minutes: 7 });
      usedTheTrip(r);
      expect(r.oneTrip).toEqual(r.stepwise);
      // And what that is: handed out and running, billed from its ready mark, created then ready.
      expect(r.oneTrip.answer).toMatchObject({ status: 201, browserStatus: 'running' });
      expect(r.oneTrip.row).toMatchObject({ ready: true, deleted: false, failed: false, pooled: false, recorded: true, last_error: null });
      // Chromium is marked answered at the ready mark only where the create waited for it (a cold boot).
      expect(r.oneTrip.row.answered).toBe(c.via === 'cold-boot');
      expect(r.oneTrip.billing).toEqual({ held: null, billed_from_ready: true, moved: true });
      expect(r.oneTrip.events).toEqual(['1 browser.created starting', '2 browser.ready running']);
      expect(r.oneTrip.token).toEqual({ s: true, p: BROWSER_PORT, g: 0, host: true });
      expect(r.oneTrip.sandbox.clockAtReady).toBe(c.input.max_duration_minutes !== undefined ? true : null);
    }, 60_000);
  }
});

/** Not handed out: no ready mark, no browser.ready, nothing billed, its sandbox deleted. */
const NOT_HANDED_OUT = { ready: false, pooled: false, recorded: true };

describe('a cold hand-out that loses a race, as the step-by-step hand-out loses it', () => {
  dbTest('a browser deleted before its hand-out (a DELETE that found no sandbox to remove): 404, its sandbox deleted, unbilled, no browser.ready', async () => {
    const org = await newOrg();
    const r = await bothWays(org, { name: 'deleted' }, async (sid) => { await pg`UPDATE browsers SET deleted_at = now() WHERE id = ${await browserOf(sid)}`; });
    usedTheTrip(r);
    expect(r.oneTrip).toEqual(r.stepwise);
    expect(r.oneTrip.answer).toEqual({ status: 404, error: 'not_found' });
    expect(r.oneTrip.row).toMatchObject({ ...NOT_HANDED_OUT, deleted: true, failed: false });
    expect(r.oneTrip.sandbox.deleted).toBe(true);
    expect(r.oneTrip.billing!.held).toBe(true);
    expect(r.oneTrip.events).toEqual(['1 browser.created starting']);
  }, 60_000);

  dbTest('a browser deleted while its hand-out waits on its row (the delete commits first): 404, its sandbox deleted, unbilled, no browser.ready', async () => {
    const org = await newOrg();
    // Another session holds the browser's row from the last guest step on; once the hand-out's ready mark waits
    // behind it, that session marks the browser deleted and commits, and the mark re-reads the row.
    const r = await bothWays(org, { name: 'deleted-under-the-mark' }, async (sid, done) => {
      const id = await browserOf(sid);
      const other = await pg.reserve();
      await other`BEGIN`;
      const [{ pid: holder }] = await other`SELECT pg_backend_pid() AS pid`;
      await other`SELECT 1 FROM browsers WHERE id = ${id} FOR UPDATE`;
      return { rest: (async () => {
        try {
          let waited = false;
          const until = Date.now() + 10_000;
          while (!waited && Date.now() < until) {
            const [{ n }] = await pg`SELECT count(*)::int AS n FROM pg_stat_activity
                                      WHERE ${holder}::int = ANY(pg_blocking_pids(pid)) AND query ILIKE 'update "browsers" set "ready_at"%'`;
            waited = n > 0;
            if (!waited) await new Promise((res) => setTimeout(res, 10));
          }
          expect(waited).toBe(true);
          await other`UPDATE browsers SET deleted_at = now() WHERE id = ${id}`;
          await other`COMMIT`;
        } finally {
          await other`ROLLBACK`.catch(() => {});
          other.release();
        }
        await done;
      })() };
    });
    usedTheTrip(r);
    expect(r.oneTrip).toEqual(r.stepwise);
    expect(r.oneTrip.answer).toEqual({ status: 404, error: 'not_found' });
    expect(r.oneTrip.row).toMatchObject({ ...NOT_HANDED_OUT, deleted: true, failed: false });
    expect(r.oneTrip.sandbox.deleted).toBe(true);
    expect(r.oneTrip.billing!.held).toBe(true);
    expect(r.oneTrip.events).toEqual(['1 browser.created starting']);
  }, 60_000);

  dbTest('a browser failed before its hand-out (the stale-start sweep, the deadline): browser_init_failed with its error, its sandbox deleted, unbilled, no browser.ready', async () => {
    const org = await newOrg();
    const r = await bothWays(org, { name: 'failed' }, async (sid) => {
      await pg`UPDATE browsers SET failed_at = now(), last_error = 'the browser never answered (test)' WHERE id = ${await browserOf(sid)}`;
    });
    usedTheTrip(r);
    expect(r.oneTrip).toEqual(r.stepwise);
    expect(r.oneTrip.answer).toEqual({ status: 500, error: 'browser_init_failed' });
    expect(r.oneTrip.row).toMatchObject({ ...NOT_HANDED_OUT, failed: true, deleted: true, last_error: 'the browser never answered (test)' });
    expect(r.oneTrip.sandbox.deleted).toBe(true);
    expect(r.oneTrip.billing!.held).toBe(true);
    expect(r.oneTrip.events).toEqual(['1 browser.created starting']);
  }, 60_000);
});

describe('a warm-pool fill\'s cold hand-out', () => {
  dbTest('reads back its pooled row in the trip and mints no URL: the same pooled, ready, billed browser with no event, as step by step', async () => {
    const org = await newOrg();
    __setConfigValueForTest(K.BROWSERS_WARM_POOL_SIZE, 1);
    __setConfigValueForTest(K.BROWSERS_WARM_POOL_BUCKETS, 'headless');
    __setConfigValueForTest(K.ORG_OVERRIDES, { [org]: { browserWarmPool: true } });
    try {
      const seen: any[] = [];
      const rowReads: number[] = [];
      for (const fail of [true, false]) {
        failTrip = fail;
        const before = trips;
        const { result: id, rowReads: n } = await rowReadsOf(() => fillPoolBrowser(org, { kind: 'headless', country: null }));
        rowReads.push(n);
        if (!fail) expect(trips - before).toBe(1);
        const [b] = await pg`SELECT pool_key IS NOT NULL AS pooled, ready_at IS NOT NULL AS ready, chromium_answered_at IS NOT NULL AS answered,
                                    deleted_at IS NULL AS live, sandbox_id FROM browsers WHERE id = ${id}`;
        const [w] = await pg`SELECT w.held, w.billed_through = b.ready_at AS billed_from_ready FROM sandbox_billing_watermark w JOIN browsers b ON b.sandbox_id = w.sandbox_id WHERE b.id = ${id}`;
        const [s] = await pg`SELECT metadata -> 'pool' AS pool FROM sandboxes WHERE id = ${b!.sandbox_id}`;
        const [e] = await pg`SELECT count(*)::int AS n FROM browser_events WHERE browser_id = ${id}`;
        const { sandbox_id: _sid, ...row } = b!;
        seen.push({ row, billing: w, pool: s!.pool, events: e!.n });
      }
      // The one-trip fill judged its pooled row from the trip's own read.
      expect(rowReads[1]).toBe(rowReads[0]! - 1);
      expect(seen[1]).toEqual(seen[0]);
      expect(seen[1]).toEqual({ row: { pooled: true, ready: true, answered: true, live: true }, billing: { held: null, billed_from_ready: true }, pool: true, events: 0 });
    } finally {
      for (const k of [K.BROWSERS_WARM_POOL_SIZE, K.BROWSERS_WARM_POOL_BUCKETS, K.ORG_OVERRIDES]) __setConfigValueForTest(k, undefined);
    }
  }, 60_000);
});
