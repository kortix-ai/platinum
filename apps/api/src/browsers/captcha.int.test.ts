// CAPTCHA solving against a REAL Postgres, with a mock solver (the adapter's own HTTP stubbed):
// what is billed, how often, and what is never billed (docs/browsers-captcha.md, BILLING-MODEL §8).
//
//   - one billing event per SUCCESSFUL solve, however often it is settled (replay, two processes,
//     the sweep after a crash), and the org is debited once;
//   - a failed solve, an unsolvable CAPTCHA, a solver that is down or out of balance: $0, an event,
//     and the agent is answered (never blocked);
//   - a Kortix-internal org gets the event at list price and no debit;
//   - caps (per browser, per org per day) refuse BEFORE the solver is asked;
//   - the tenant reads the charge: GET /v1/billing/events (sandbox_id = the browser's sandbox)
//     and GET /v1/browsers/:id/captcha, in both write modes that still write rows;
//   - the exit rung moves only a managed browser, only to an exit that keeps its country and
//     offset, goes back to its own exit when none does, and stops at the per-browser cap.
//
// Run: `bun test src/browsers/captcha.int.test.ts` (DATABASE_URL at a migrated database)
import { ulid } from 'ulid';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect } from 'bun:test';
import { DB_READY, dbTest, intPg } from '../test/integration';
import { cleanupOrg, makeCreditAccount, makeOrg, makeSandbox, makeTemplate } from '../test/factories';
import { K, loadConfig, setConfig, __resetPolicyForTest } from '../config';
import { listBillingEvents } from '../billingEvents';
import {
  GUEST_PREFIX, __setCaptchaEventSinkForTests, __setCaptchaHoldForTests, __setCaptchaSleepForTests, __setExitLookupForTests, __setExitMoveDepsForTests, captchaGuestRoute, captchaReport, solverExitFor,
  checkSolverBalance, mintCaptchaToken, settleSolved, sweepCaptchaSolves, type CaptchaEvent,
} from './captcha';
import { __setSolverFetchForTests } from './captchaSolver';
import type { CaptchaSettings } from './captchaBody';

const ACTOR = 'captcha.int';
const pg = intPg(2);
const RUN = `${process.pid}_${Date.now().toString(36)}`;
const CFG_KEYS = [K.BILLING_WRITE_MODE, K.BILLING_ENFORCED, K.ENFORCE_ORG_ALLOWLIST, K.ORG_OVERRIDES, K.CAPTCHA_SOLVING_ENABLED,
  K.BROWSERS_ENABLED, K.CAPTCHA_PRICES, K.CAPTCHA_MARKUP_PCT, K.CAPTCHA_ORG_MAX_SOLVES_PER_DAY, K.CAPTCHA_MAX_EXIT_MOVES_PER_BROWSER,
  K.CAPTCHA_MAX_ATTEMPTS_PER_BROWSER, K.CAPTCHA_EXIT_MOVE, K.CAPTCHA_HEDGE, K.CAPTCHA_HEDGE_TASKS] as const;
let snapshot: Array<{ key: string; value: unknown; updated_by: string; updated_at: string }> = [];
let templateId = '';
const orgs: string[] = [];
const events: Array<{ orgId: string; event: CaptchaEvent; payload: Record<string, any> }> = [];

// ── the mock solver: what the adapter's HTTP sees ──
type Mock = { creates: number; results: number; createReply: () => any; resultReply: (body?: any) => any; down: boolean; bodies: string[] };
const mock: Mock = { bodies: [], creates: 0, results: 0, createReply: () => ({ errorId: 0, taskId: 't1' }), resultReply: () => ({ errorId: 0, status: 'ready', solution: { token: 'TOKEN-1' } }), down: false };
const reset = () => { Object.assign(mock, { bodies: [], creates: 0, results: 0, down: false,
  createReply: () => ({ errorId: 0, taskId: `t${++seqTask}` }), resultReply: () => ({ errorId: 0, status: 'ready', solution: { token: 'TOKEN-1' } }) }); };
let seqTask = 0;
const fakeFetch = async (url: string, init?: RequestInit): Promise<Response> => {
  mock.bodies.push(String(init?.body ?? ''));
  if (mock.down) throw new Error('connect ECONNREFUSED');
  const j = (o: unknown) => new Response(JSON.stringify(o), { status: 200 });
  if (url.endsWith('/createTask')) { mock.creates++; return j(mock.createReply()); }
  if (url.endsWith('/getTaskResult')) { mock.results++; return j(mock.resultReply(JSON.parse(String(init?.body ?? '{}')))); }
  if (url.endsWith('/getBalance')) return j({ errorId: 0, balance: 12.5 });
  return new Response('{}', { status: 404 });
};

let seq = 0;
const uniq = (p: string) => `${p}_${RUN}_${seq++}`;

type Fx = { orgId: string; browserId: string; sandboxId: string; token: string };
/** An org (granted), a sandbox and a browser row with its per-browser token. */
async function fixture(o: { internal?: boolean; captcha?: CaptchaSettings; grant?: boolean; balance?: number } = {}): Promise<Fx> {
  const orgId = await makeOrg(pg, { internal: o.internal });
  orgs.push(orgId);
  await makeCreditAccount(pg, orgId, o.balance ?? 50_000_000);
  const sandboxId = await makeSandbox(pg, { orgId, templateId });
  const browserId = `brw_${ulid()}`;
  const cap = mintCaptchaToken(browserId);
  await pg`INSERT INTO browsers (id, org_id, sandbox_id, ready_at, captcha, captcha_token_hash)
           VALUES (${browserId}, ${orgId}, ${sandboxId}, now(), ${pg.json((o.captcha ?? { solve: 'auto' }) as any)}, ${cap.hash})`;
  if (o.grant !== false) await grant(orgId);
  return { orgId, browserId, sandboxId, token: cap.token };
}
async function grant(orgId: string, extra: Record<string, unknown> = {}) {
  const cur = ((await pg`SELECT value FROM app_config WHERE key = ${K.ORG_OVERRIDES}`)[0]?.value ?? {}) as Record<string, unknown>;
  await setConfig(K.ORG_OVERRIDES, { ...cur, [orgId]: { captchaSolving: true, ...extra } }, ACTOR);
  await loadConfig();
}

const api = (fx: Fx) => (method: string, path: string, body?: unknown) => captchaGuestRoute.request(`${GUEST_PREFIX}${path}`, {
  method, headers: { authorization: `Bearer ${fx.token}`, 'content-type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}),
});
const TURNSTILE = { type: 'turnstile', url: 'https://shop.example.com/login', sitekey: '0x4AAAAAAAkg0s2VIOD34y5h' };
const billed = (id: string) => pg`SELECT * FROM billing_events WHERE sandbox_id = ${id} AND event_type = 'browser.captcha_solve'`;
const rows = (browserId: string) => pg`SELECT * FROM browser_captcha_solves WHERE browser_id = ${browserId} ORDER BY created_at`;
const balanceOf = async (orgId: string) => Number((await pg`SELECT balance_micros FROM credit_accounts WHERE org_id = ${orgId}`)[0].balance_micros);
const sbxOf = async (id: string) => (await pg`SELECT sandbox_id FROM browsers WHERE id = ${id}`)[0].sandbox_id as string;

beforeAll(async () => {
  if (!DB_READY) return;
  snapshot = await pg`SELECT key, value, updated_by, updated_at::text AS updated_at FROM app_config WHERE key IN ${pg(CFG_KEYS as unknown as string[])}` as any;
  __resetPolicyForTest();
  process.env.PT_SECRETS_KEY ??= 'a'.repeat(64);
  __setCaptchaHoldForTests(150);
  process.env.PT_CAPTCHA_SOLVER_KEY = 'test-key-not-real';
  process.env.PT_CAPTCHA_SOLVER_URL = 'https://solver.invalid';
  await setConfig(K.BILLING_WRITE_MODE, 'events', ACTOR);
  await setConfig(K.BILLING_ENFORCED, true, ACTOR);
  await setConfig(K.ENFORCE_ORG_ALLOWLIST, [], ACTOR);
  await setConfig(K.BROWSERS_ENABLED, true, ACTOR);
  await setConfig(K.CAPTCHA_SOLVING_ENABLED, true, ACTOR);
  await setConfig(K.CAPTCHA_PRICES, { turnstile: 1200, recaptcha_v2: 800, recaptcha_v3: 1000, geetest: 1200, cloudflare_challenge: 1200, aws_waf: 2000 }, ACTOR);
  await setConfig(K.CAPTCHA_MARKUP_PCT, 0, ACTOR);
  await loadConfig();
  templateId = await makeTemplate(pg);
  __setSolverFetchForTests(fakeFetch as any);
  __setCaptchaSleepForTests((ms) => new Promise((r) => setTimeout(r, Math.min(ms, 5))));
  __setCaptchaEventSinkForTests((orgId, event, payload) => { events.push({ orgId, event, payload }); });
  __setExitLookupForTests(async () => 'http://exit.invalid:8080');
});
beforeEach(() => { reset(); events.length = 0; });
afterEach(async () => { await setConfig(K.BILLING_WRITE_MODE, 'events', ACTOR); await loadConfig(); });
afterAll(async () => {
  __setSolverFetchForTests(null); __setCaptchaSleepForTests(null); __setCaptchaHoldForTests(null); __setCaptchaEventSinkForTests(null); __setExitMoveDepsForTests(null);
  if (DB_READY) {
    for (const org of orgs) {
      await pg`DELETE FROM browser_captcha_solves WHERE org_id = ${org}`;
      await pg`DELETE FROM billing_settlement_outbox WHERE org_id = ${org}`;
      await pg`DELETE FROM billing_events WHERE org_id = ${org}`;
      await pg`DELETE FROM browsers WHERE org_id = ${org}`;
      await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id IN (SELECT id FROM sandboxes WHERE org_id = ${org})`;
      await pg`DELETE FROM sandboxes WHERE org_id = ${org}`;
      await cleanupOrg(pg, org);
    }
    if (templateId) await pg`DELETE FROM templates WHERE id = ${templateId}`;
    for (const k of CFG_KEYS) await pg`DELETE FROM app_config WHERE key = ${k} AND updated_by = ${ACTOR}`;
    for (const r of snapshot) await pg`INSERT INTO app_config (key, value, updated_by, updated_at) VALUES (${r.key}, ${pg.json(r.value as any)}, ${r.updated_by}, ${r.updated_at}) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_by = EXCLUDED.updated_by, updated_at = EXCLUDED.updated_at`;
  }
  await pg.end();
});

describe('a successful solve is billed once', () => {
  dbTest('one event at the stamped price, the org debited once, the token handed to the agent', async () => {
    const fx = await fixture();
    const before = await balanceOf(fx.orgId);
    const res = await api(fx)('POST', '/solves', { challenge: TURNSTILE });
    const body = await res.json() as any;
    expect(res.status).toBe(200);
    expect(body).toMatchObject({ status: 'solved', type: 'turnstile', solution: { token: 'TOKEN-1' }, price_usd: 0.0012 });
    expect(mock.creates).toBe(1);
    const ev = await billed(fx.sandboxId);
    expect(ev).toHaveLength(1);
    expect(ev[0]).toMatchObject({ id: `bill_captcha:${fx.browserId}:${body.id}`, event_type: 'browser.captcha_solve', size_class: 'turnstile', org_id: fx.orgId });
    expect(Number(ev[0].quantity)).toBe(1);
    expect(Number(ev[0].unit_price_micros)).toBe(1200);
    expect(before - await balanceOf(fx.orgId)).toBe(1200);
    expect(events.map((e) => e.event)).toEqual(['browser.captcha_solved']);
    expect(events[0].payload).toMatchObject({ browser_id: fx.browserId, type: 'turnstile', host: 'shop.example.com', price_usd: 0.0012, method: 'solver' });
  });

  dbTest('settled again (replay, a second process, the sweep): still one event and one debit', async () => {
    const fx = await fixture();
    const before = await balanceOf(fx.orgId);
    const body = await (await api(fx)('POST', '/solves', { challenge: TURNSTILE })).json() as any;
    expect(await settleSolved(body.id, { token: 'X' })).toBe(false);
    await Promise.all([settleSolved(body.id, { token: 'X' }), settleSolved(body.id, { token: 'X' })]);
    await sweepCaptchaSolves(Date.now() + 3_600_000);
    expect(await billed(fx.sandboxId)).toHaveLength(1);
    expect(before - await balanceOf(fx.orgId)).toBe(1200);
  });

  dbTest('the same solve settled by two processes at once (a pending row both read) bills once', async () => {
    const fx = await fixture();
    mock.createReply = () => ({ errorId: 0, taskId: 'slow' });
    mock.resultReply = () => ({ errorId: 0, status: 'processing' });
    const body = await (await api(fx)('POST', '/solves', { challenge: TURNSTILE })).json() as any;
    expect(body.status).toBe('pending');
    const results = await Promise.all([1, 2, 3, 4].map(() => settleSolved(body.id, { token: 'Y' })));
    expect(results.filter(Boolean)).toHaveLength(1);
    expect(await billed(fx.sandboxId)).toHaveLength(1);
  });

  dbTest('the price is config, stamped when asked: a later change does not move an earlier solve; markup applies', async () => {
    const fx = await fixture();
    await setConfig(K.CAPTCHA_MARKUP_PCT, 50, ACTOR); await loadConfig();
    try {
      const body = await (await api(fx)('POST', '/solves', { challenge: TURNSTILE })).json() as any;
      expect(body.price_usd).toBe(0.0018);
      const [r] = await rows(fx.browserId);
      expect(Number(r.price_micros)).toBe(1800);
      expect(Number(r.provider_micros)).toBe(1200);
      expect(Number((await billed(fx.sandboxId))[0].unit_price_micros)).toBe(1800);
    } finally { await setConfig(K.CAPTCHA_MARKUP_PCT, 0, ACTOR); await loadConfig(); }
  });
});

describe('a solve that does not succeed is free', () => {
  dbTest('the solver could not solve it: failed row, no billing event, no debit, an event, the agent answered', async () => {
    const fx = await fixture();
    const before = await balanceOf(fx.orgId);
    mock.resultReply = () => ({ errorId: 1, errorCode: 'ERROR_CAPTCHA_UNSOLVABLE' });
    const res = await api(fx)('POST', '/solves', { challenge: TURNSTILE });
    const body = await res.json() as any;
    expect(res.status).toBe(200);
    expect(body).toMatchObject({ status: 'failed', code: 'captcha_unsolvable' });
    expect(await billed(fx.sandboxId)).toHaveLength(0);
    expect(await balanceOf(fx.orgId)).toBe(before);
    expect((await rows(fx.browserId))[0]).toMatchObject({ status: 'failed', error_code: 'captcha_unsolvable' });
    expect(events.map((e) => e.event)).toEqual(['browser.captcha_failed']);
  });

  dbTest('the solver is down: failed (solver_unavailable), $0, the page untouched, an event', async () => {
    const fx = await fixture();
    mock.down = true;
    const res = await api(fx)('POST', '/solves', { challenge: TURNSTILE });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ status: 'failed', code: 'solver_unavailable' });
    expect(await billed(fx.sandboxId)).toHaveLength(0);
    expect(events.map((e) => [e.event, e.payload.code])).toEqual([['browser.captcha_failed', 'solver_unavailable']]);
  });

  dbTest('the solver is out of balance: failed (solver_out_of_balance), $0', async () => {
    const fx = await fixture();
    mock.createReply = () => ({ errorId: 1, errorCode: 'ERROR_ZERO_BALANCE' });
    const body = await (await api(fx)('POST', '/solves', { challenge: TURNSTILE })).json() as any;
    expect(body).toMatchObject({ status: 'failed', code: 'solver_out_of_balance' });
    expect(await billed(fx.sandboxId)).toHaveLength(0);
    expect(events[0]).toMatchObject({ event: 'browser.captcha_failed' });
  });

  dbTest('a crash between the solver charging us and the settle: the sweep finds the pending row and bills once', async () => {
    const fx = await fixture();
    mock.resultReply = () => ({ errorId: 0, status: 'processing' });
    const body = await (await api(fx)('POST', '/solves', { challenge: TURNSTILE })).json() as any;
    expect(body.status).toBe('pending');
    expect(await billed(fx.sandboxId)).toHaveLength(0);
    await pg`UPDATE browser_captcha_solves SET updated_at = now() - interval '5 minutes' WHERE id = ${body.id}`;
    mock.resultReply = () => ({ errorId: 0, status: 'ready', solution: { token: 'LATE' } });
    expect(await sweepCaptchaSolves()).toEqual({ settled: 1, failed: 0 });
    expect(await sweepCaptchaSolves()).toEqual({ settled: 0, failed: 0 });
    expect(await billed(fx.sandboxId)).toHaveLength(1);
    // The agent that asks again gets its token; nothing more is billed.
    const again = await (await api(fx)('GET', `/solves/${body.id}`)).json() as any;
    expect(again).toMatchObject({ status: 'solved', solution: { token: 'LATE' } });
    expect(await billed(fx.sandboxId)).toHaveLength(1);
  });

  dbTest('a solve the solver never took (no task id) is failed free after two minutes; one it dropped is failed free', async () => {
    const fx = await fixture();
    const id = `cap_test_${RUN}_${seq++}`;
    await pg`INSERT INTO browser_captcha_solves (id, org_id, browser_id, sandbox_id, type, mode, status, price_micros, provider_micros, created_at, updated_at)
             VALUES (${id}, ${fx.orgId}, ${fx.browserId}, ${fx.sandboxId}, 'turnstile', 'auto', 'pending', 1200, 1200, now() - interval '10 minutes', now() - interval '10 minutes')`;
    const r = await sweepCaptchaSolves();
    expect(r.failed).toBeGreaterThanOrEqual(1);
    expect((await pg`SELECT status, error_code FROM browser_captcha_solves WHERE id = ${id}`)[0]).toMatchObject({ status: 'failed', error_code: 'interrupted' });
    expect(await billed(fx.sandboxId)).toHaveLength(0);
  });
});

describe('a pass by the browser\'s own click is free', () => {
  dbTest('the click rung\'s pass: one passed row at $0, no billing event, no debit, the webhook says how many clicks', async () => {
    const fx = await fixture();
    const before = await balanceOf(fx.orgId);
    const res = await api(fx)('POST', '/events', { event: 'captcha.solved', type: 'cloudflare_challenge', url: 'https://www.example.com/', method: 'waited', clicks: 1, ms: 14_200, rung: 'click', outcome: 'passed' });
    expect(res.status).toBe(200);
    expect(mock.creates).toBe(0);
    expect(await billed(fx.sandboxId)).toHaveLength(0);
    expect(await balanceOf(fx.orgId)).toBe(before);
    const [row] = await rows(fx.browserId);
    expect(row).toMatchObject({ type: 'cloudflare_challenge', status: 'passed', host: 'www.example.com' });
    expect(Number(row.price_micros)).toBe(0);
    expect(events.map((e) => [e.event, e.payload.method, e.payload.price_usd, e.payload.clicks])).toEqual([['browser.captcha_solved', 'waited', 0, 1]]);
    const rep = await captchaReport({ id: fx.browserId, captcha: { solve: 'auto' } });
    expect(rep.totals).toMatchObject({ passed: 1, solved: 0, spend_usd: 0 });
    // A wait's pass says no clicks.
    events.length = 0;
    await api(fx)('POST', '/events', { event: 'captcha.solved', type: 'turnstile', url: 'https://www.example.com/', method: 'waited', ms: 900 });
    expect(events[0].payload.clicks).toBeUndefined();
  });
});

describe('a pass by the browser\'s own slide is free (DataDome\'s slider)', () => {
  dbTest('the slide rung\'s pass: one passed datadome row at $0, no solver, no billing event, the webhook says rung slide', async () => {
    const fx = await fixture();
    const before = await balanceOf(fx.orgId);
    expect((await api(fx)('POST', '/events', { event: 'captcha.detected', type: 'datadome', url: 'https://www.example.com/search?q=1' })).status).toBe(200);
    const res = await api(fx)('POST', '/events', { event: 'captcha.solved', type: 'datadome', url: 'https://www.example.com/search?q=1', method: 'waited', rung: 'slide', ms: 6_900 });
    expect(res.status).toBe(200);
    expect(mock.creates).toBe(0);
    expect(await billed(fx.sandboxId)).toHaveLength(0);
    expect(await balanceOf(fx.orgId)).toBe(before);
    const [row] = await rows(fx.browserId);
    expect(row).toMatchObject({ type: 'datadome', status: 'passed', host: 'www.example.com' });
    expect(Number(row.price_micros)).toBe(0);
    expect(events.map((e) => [e.event, e.payload.type, e.payload.method, e.payload.price_usd, e.payload.rung])).toEqual([
      ['browser.captcha_detected', 'datadome', undefined, undefined, undefined],
      ['browser.captcha_solved', 'datadome', 'waited', 0, 'slide'],
    ]);
    const rep = await captchaReport({ id: fx.browserId, captcha: { solve: 'auto' } });
    expect(rep.totals).toMatchObject({ passed: 1, solved: 0, spend_usd: 0 });
    // A slide the site rejected: an event, free; the click and wait rungs' passes still say no rung.
    events.length = 0;
    await api(fx)('POST', '/events', { event: 'captcha.failed', type: 'datadome', url: 'https://www.example.com/', code: 'slide_rejected', reason: 'DataDome did not take the slide' });
    expect(events.map((e) => [e.event, e.payload.type, e.payload.code])).toEqual([['browser.captcha_failed', 'datadome', 'slide_rejected']]);
    events.length = 0;
    await api(fx)('POST', '/events', { event: 'captcha.solved', type: 'turnstile', url: 'https://www.example.com/', method: 'waited', clicks: 1, rung: 'click' });
    expect(events[0].payload.rung).toBeUndefined();
  });
  dbTest('datadome is never a solver type: a solve asked for it is refused before the solver', async () => {
    const fx = await fixture();
    const res = await api(fx)('POST', '/solves', { challenge: { type: 'datadome', url: 'https://www.example.com/' } });
    expect(res.status).toBe(400);
    expect(mock.creates).toBe(0);
  });
});

describe('the platform rung\'s reports (platformAuto.ts)', () => {
  dbTest('a pass is remembered for the org and host, read back for its next browsers; a refusal of it forgets it; another org sees nothing', async () => {
    const { rememberedHosts } = await import('./platformAuto');
    const fx = await fixture({ captcha: { solve: 'auto', platform_auto: true } });
    const other = await fixture({ captcha: { solve: 'auto', platform_auto: true } });
    expect(await rememberedHosts(fx.orgId)).toEqual({});
    let r = await api(fx)('POST', '/platform', { url: 'https://www.yelp.com/search?q=1', platform: 'linux', ok: true, signal: 'datadome_device_ban' });
    expect(r.status).toBe(200);
    r = await api(fx)('POST', '/platform', { url: 'https://www.edinarealty.com/', platform: 'windows', ok: true, signal: 'cloudflare_ua_block' });
    expect(r.status).toBe(200);
    expect(await rememberedHosts(fx.orgId)).toEqual({ 'www.yelp.com': 'linux', 'www.edinarealty.com': 'windows' });
    expect(await rememberedHosts(other.orgId)).toEqual({});
    // A refusal of the remembered platform forgets it; a refusal of another leaves it.
    await api(fx)('POST', '/platform', { url: 'https://www.yelp.com/', platform: 'windows', ok: false });
    expect((await rememberedHosts(fx.orgId))['www.yelp.com']).toBe('linux');
    await api(fx)('POST', '/platform', { url: 'https://www.yelp.com/', platform: 'linux', ok: false, signal: 'remembered' });
    expect(await rememberedHosts(fx.orgId)).toEqual({ 'www.edinarealty.com': 'windows' });
    // The row names no org and lives under the exit records' prefix (pruned with them).
    const keys = (await pg`SELECT key FROM region_state WHERE key LIKE 'residential.exit.platform.%' AND value->>'orgId' = ${fx.orgId}`).map((x: any) => x.key);
    expect(keys).toHaveLength(1);
    expect(keys[0]).not.toContain(fx.orgId);
  });
  dbTest('a browser created without the rung is refused (409); a body out of shape is 400', async () => {
    const fx = await fixture({ captcha: { solve: 'auto' } });
    const r = await api(fx)('POST', '/platform', { url: 'https://www.yelp.com/', platform: 'linux', ok: true });
    expect([r.status, ((await r.json()) as any).code]).toEqual([409, 'platform_auto_off']);
    const on = await fixture({ captcha: { solve: 'auto', platform_auto: true } });
    expect((await api(on)('POST', '/platform', { url: 'https://www.yelp.com/', platform: 'beos', ok: true })).status).toBe(400);
    expect((await api(on)('POST', '/platform', { url: 'javascript:1', platform: 'linux', ok: true })).status).toBe(400);
  });
});

describe('who is debited', () => {
  dbTest('a Kortix-internal org: the event at list price, no debit', async () => {
    const fx = await fixture({ internal: true });
    const before = await balanceOf(fx.orgId);
    const body = await (await api(fx)('POST', '/solves', { challenge: TURNSTILE })).json() as any;
    expect(body.status).toBe('solved');
    const ev = await billed(fx.sandboxId);
    expect(ev).toHaveLength(1);
    expect(Number(ev[0].unit_price_micros)).toBe(1200);
    expect(await balanceOf(fx.orgId)).toBe(before);
    expect(await pg`SELECT 1 FROM billing_settlement_outbox WHERE org_id = ${fx.orgId} AND target = 'debit'`).toHaveLength(0);
  });

  dbTest('a paying org has one debit row in the settlement outbox, keyed by the solve', async () => {
    const fx = await fixture();
    const body = await (await api(fx)('POST', '/solves', { challenge: TURNSTILE })).json() as any;
    const out = await pg`SELECT key, kind, micros, metadata FROM billing_settlement_outbox WHERE org_id = ${fx.orgId} AND target = 'debit'`;
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({ key: `captcha:${fx.browserId}:${body.id}`, kind: 'captcha' });
    expect(Number(out[0].micros)).toBe(1200);
    expect(out[0].metadata).toMatchObject({ browser_id: fx.browserId, solve_id: body.id, type: 'turnstile', host: 'shop.example.com' });
  });
});

describe('caps refuse before the solver is asked', () => {
  dbTest('per browser: max_solves 1: the second is refused, free, with an event, and the solver is not called', async () => {
    const fx = await fixture({ captcha: { solve: 'auto', max_solves: 1 } });
    expect((await (await api(fx)('POST', '/solves', { challenge: TURNSTILE })).json() as any).status).toBe('solved');
    const second = await (await api(fx)('POST', '/solves', { challenge: { ...TURNSTILE, sitekey: '0x4BBBBBBBBBBBBBBBBBBBB' } })).json() as any;
    expect(second).toMatchObject({ status: 'failed', code: 'captcha_limit_reached' });
    expect(mock.creates).toBe(1);
    expect(await billed(fx.sandboxId)).toHaveLength(1);
    const limit = events.find((e) => e.event === 'browser.captcha_limit_reached');
    expect(limit?.payload).toMatchObject({ browser_id: fx.browserId, scope: 'browser', limit: 'solves' });
  });

  dbTest('per browser spend: max_spend_micros below two solves counts pending ones too', async () => {
    const fx = await fixture({ captcha: { solve: 'auto', max_spend_micros: 2000 } });
    mock.resultReply = () => ({ errorId: 0, status: 'processing' });
    expect((await (await api(fx)('POST', '/solves', { challenge: TURNSTILE })).json() as any).status).toBe('pending');
    const second = await (await api(fx)('POST', '/solves', { challenge: { ...TURNSTILE, sitekey: '0x4CCCCCCCCCCCCCCCCCCCC' } })).json() as any;
    expect(second).toMatchObject({ status: 'failed', code: 'captcha_limit_reached' });
    expect(mock.creates).toBe(1);
    expect(events.find((e) => e.event === 'browser.captcha_limit_reached')?.payload).toMatchObject({ scope: 'browser', limit: 'spend' });
  });

  dbTest('per org per day: the org override caps the day across its browsers', async () => {
    const a = await fixture();
    await grant(a.orgId, { captchaMaxSolvesPerDay: 1 });
    expect((await (await api(a)('POST', '/solves', { challenge: TURNSTILE })).json() as any).status).toBe('solved');
    const b = await (async () => {
      const sandboxId = await makeSandbox(pg, { orgId: a.orgId, templateId });
      const browserId = `brw_${ulid()}`;
      const cap = mintCaptchaToken(browserId);
      await pg`INSERT INTO browsers (id, org_id, sandbox_id, ready_at, captcha, captcha_token_hash) VALUES (${browserId}, ${a.orgId}, ${sandboxId}, now(), ${pg.json({ solve: 'auto' })}, ${cap.hash})`;
      return { ...a, browserId, sandboxId, token: cap.token };
    })();
    const second = await (await api(b)('POST', '/solves', { challenge: TURNSTILE })).json() as any;
    expect(second).toMatchObject({ status: 'failed', code: 'captcha_limit_reached' });
    expect(events.find((e) => e.event === 'browser.captcha_limit_reached')?.payload).toMatchObject({ scope: 'org', limit: 'solves' });
    expect(mock.creates).toBe(1);
  });
});

describe('who may solve', () => {
  dbTest('an org without the grant: refused free, the solver is never asked', async () => {
    const fx = await fixture({ grant: false });
    const body = await (await api(fx)('POST', '/solves', { challenge: TURNSTILE })).json() as any;
    expect(body).toMatchObject({ status: 'failed', code: 'solver_unavailable' });
    expect(mock.creates).toBe(0);
    expect(await billed(fx.sandboxId)).toHaveLength(0);
  });

  dbTest('a manual browser solves only inside a POST .../captcha/solve pass; a wrong token is 401', async () => {
    const fx = await fixture({ captcha: { solve: 'manual' } });
    const res = await api(fx)('POST', '/solves', { challenge: TURNSTILE });
    expect(res.status).toBe(409);
    expect((await res.json() as any).code).toBe('captcha_not_requested');
    await pg`UPDATE browsers SET captcha = captcha || ${pg.json({ manual_until: Date.now() + 60_000 })} WHERE id = ${fx.browserId}`;
    expect((await (await api(fx)('POST', '/solves', { challenge: TURNSTILE, manual: true })).json() as any).status).toBe('solved');
    const bad = await captchaGuestRoute.request(`${GUEST_PREFIX}/solves`, { method: 'POST', headers: { authorization: `Bearer ${fx.token.slice(0, -2)}xx` }, body: '{}' });
    expect(bad.status).toBe(401);
  });

  dbTest('an IP-bound type with no exit is refused free (needs_own_exit); with an exit it is asked through it', async () => {
    const fx = await fixture();
    __setExitLookupForTests(async () => null);
    const refused = await (await api(fx)('POST', '/solves', { challenge: { type: 'cloudflare_challenge', url: 'https://x.example.com/', user_agent: 'UA' } })).json() as any;
    expect(refused).toMatchObject({ status: 'failed', code: 'needs_own_exit' });
    expect(mock.creates).toBe(0);
    __setExitLookupForTests(async () => 'http://exit.invalid:8080');
    mock.resultReply = () => ({ errorId: 0, status: 'ready', solution: { cookies: { cf_clearance: 'CLR' }, userAgent: 'UA' } });
    const ok = await (await api(fx)('POST', '/solves', { challenge: { type: 'cloudflare_challenge', url: 'https://x.example.com/', user_agent: 'UA' } })).json() as any;
    expect(ok).toMatchObject({ status: 'solved', solution: { cookies: [{ name: 'cf_clearance', value: 'CLR' }] } });
    expect((await rows(fx.browserId)).find((r) => r.status === 'solved')?.via_exit).toBe(true);
  });

  dbTest('the solver is given a proxy only of the customer\'s own with share_custom_proxy; never a managed exit (its login is Platinum\'s provider account)', async () => {
    const { sealUpstream } = await import('./proxy');
    const id = `brw_${ulid()}`, orgId = 'org_exit_test';
    const custom = { type: 'custom' as const, server: 'http://proxy.example.com:8080', authenticated: true, exit_ip: null, country: null, timezone: null, locale: null };
    const proxyEnc = sealUpstream({ scheme: 'http', host: 'proxy.example.com', port: 8080, username: 'u', password: 'p@ss' }, orgId, id);
    expect(await solverExitFor({ id, orgId, proxy: custom, proxyEnc, captcha: { solve: 'auto', share_custom_proxy: true } })).toBe('http://u:p%40ss@proxy.example.com:8080');
    expect(await solverExitFor({ id, orgId, proxy: custom, proxyEnc, captcha: { solve: 'auto' } })).toBeNull();
    // A managed exit, shared or not: null, and nothing is read for it.
    const managed = { ...custom, type: 'managed' as const, server: null, authenticated: false };
    expect(await solverExitFor({ id, orgId, proxy: managed, proxyEnc: null, captcha: { solve: 'auto', share_custom_proxy: true } })).toBeNull();
    expect(await solverExitFor({ id, orgId, proxy: null, proxyEnc: null, captcha: { solve: 'auto' } })).toBeNull();
  });
});

describe('the tenant reads the charge', () => {
  dbTest('GET /v1/browsers/:id/captcha shows the solve and its spend; GET /v1/billing/events shows the event under the browser\'s sandbox', async () => {
    const fx = await fixture();
    const ok = await (await api(fx)('POST', '/solves', { challenge: TURNSTILE })).json() as any;
    mock.resultReply = () => ({ errorId: 1, errorCode: 'ERROR_CAPTCHA_UNSOLVABLE' });
    await api(fx)('POST', '/solves', { challenge: { ...TURNSTILE, sitekey: '0x4DDDDDDDDDDDDDDDDDDDD' } });
    const rep = await captchaReport({ id: fx.browserId, captcha: { solve: 'auto' } });
    expect(rep.totals).toMatchObject({ solved: 1, failed: 1, pending: 0, spend_usd: 0.0012 });
    expect(rep.solves.find((s) => s.id === ok.id)).toMatchObject({ status: 'solved', price_usd: 0.0012, type: 'turnstile', host: 'shop.example.com', charge_id: `bill_captcha:${fx.browserId}:${ok.id}` });
    // The feed holds back events younger than two minutes; age ours.
    await pg`UPDATE billing_events SET ts = now() - interval '10 minutes' WHERE sandbox_id = ${fx.sandboxId}`;
    const feed = await listBillingEvents(fx.orgId, { eventType: 'browser.captcha_solve', limit: 50, after: null });
    expect(feed.events).toHaveLength(1);
    expect(feed.events[0]).toMatchObject({ sandbox_id: fx.sandboxId, event_type: 'browser.captcha_solve', size_class: 'turnstile', quantity: 1, unit_price_micros: 1200, amount_micros: 1200 });
    expect(await sbxOf(fx.browserId)).toBe(fx.sandboxId);
  });

  dbTest('a solve the agent dropped (its page went away) says so on its row and in the report; still billed once; another browser\'s solve is not touched', async () => {
    const fx = await fixture();
    const other = await fixture();
    const kept = await (await api(fx)('POST', '/solves', { challenge: TURNSTILE })).json() as any;
    const dropped = await (await api(fx)('POST', '/solves', { challenge: { ...TURNSTILE, url: 'https://shop.example.com/signup' } })).json() as any;
    const theirs = await (await api(other)('POST', '/solves', { challenge: TURNSTILE })).json() as any;
    const ev = { event: 'captcha.failed', type: 'turnstile', url: 'https://shop.example.com/signup', code: 'page_navigated', reason: 'the token was not used' };
    expect((await api(fx)('POST', '/events', { ...ev, solve_id: dropped.id })).status).toBe(200);
    // A browser names only its own solves.
    expect((await api(fx)('POST', '/events', { ...ev, solve_id: theirs.id })).status).toBe(200);
    const rep = await captchaReport({ id: fx.browserId, captcha: { solve: 'auto' } });
    expect(rep.totals).toMatchObject({ solved: 2, spend_usd: 0.0024 });
    expect(rep.solves.find((s) => s.id === dropped.id)).toMatchObject({ status: 'solved', code: 'page_navigated', price_usd: 0.0012 });
    expect(rep.solves.find((s) => s.id === kept.id)).toMatchObject({ status: 'solved', code: null });
    expect((await rows(other.browserId))[0]).toMatchObject({ status: 'solved', error_code: null });
    expect(await billed(fx.sandboxId)).toHaveLength(2);
    expect(events.filter((e) => e.event === 'browser.captcha_failed').map((e) => e.payload.code)).toEqual(['page_navigated', 'page_navigated']);
  });

  dbTest('a solve carried to a widget that passed by itself meanwhile says so on its row (passed_meanwhile), still billed once, with no captcha_failed event', async () => {
    const fx = await fixture();
    const solved = await (await api(fx)('POST', '/solves', { challenge: TURNSTILE })).json() as any;
    events.length = 0;
    const res = await api(fx)('POST', '/events', { event: 'captcha.failed', type: 'turnstile', url: 'https://shop.example.com/login', code: 'passed_meanwhile',
      solve_id: solved.id, reason: 'the widget passed by itself while the solve was carried to it' });
    expect(res.status).toBe(200);
    const rep = await captchaReport({ id: fx.browserId, captcha: { solve: 'auto' } });
    expect(rep.solves.find((x) => x.id === solved.id)).toMatchObject({ status: 'solved', code: 'passed_meanwhile', price_usd: 0.0012 });
    expect(await billed(fx.sandboxId)).toHaveLength(1);
    // The widget did pass: no browser.captcha_failed for it.
    expect(events.filter((e) => e.event === 'browser.captcha_failed')).toEqual([]);
  });

  dbTest('in the dual write mode (rows and accumulators) the event and the accumulator both carry it; the report is unchanged', async () => {
    await setConfig(K.BILLING_WRITE_MODE, 'dual', ACTOR); await loadConfig();
    const fx = await fixture();
    const body = await (await api(fx)('POST', '/solves', { challenge: TURNSTILE })).json() as any;
    expect(await billed(fx.sandboxId)).toHaveLength(1);
    const org = await pg`SELECT 1 FROM billing_settlement_outbox WHERE org_id = ${fx.orgId} AND key = ${`captcha:${fx.browserId}:${body.id}#org`}`;
    expect(org).toHaveLength(1);
    expect((await captchaReport({ id: fx.browserId, captcha: { solve: 'auto' } })).totals.spend_usd).toBe(0.0012);
  });
});

describe('asking the solver: it holds an ask until the task is ready', () => {
  const realTime = async (holds: number[], readyAt: number, fn: (sent: number[]) => Promise<void>) => {
    let t0 = 0;
    const sent: number[] = [];
    mock.createReply = () => { t0 = Date.now(); return { errorId: 0, taskId: `held${++seqTask}` }; };
    __setCaptchaSleepForTests(null);
    __setCaptchaHoldForTests(4_000);
    __setSolverFetchForTests((async (url: string, init?: RequestInit) => {
      if (!url.endsWith('/getTaskResult')) return fakeFetch(url, init);
      sent.push(Date.now() - t0);
      await Bun.sleep(holds[sent.length - 1] ?? 0);
      const ready = sent.length >= readyAt;
      return new Response(JSON.stringify(ready ? { errorId: 0, status: 'ready', solution: { token: 'TOKEN-HELD' } } : { errorId: 0, status: 'processing' }));
    }) as any);
    try { await fn(sent); } finally {
      __setSolverFetchForTests(fakeFetch as any);
      __setCaptchaSleepForTests((ms) => new Promise((r) => setTimeout(r, Math.min(ms, 5))));
      __setCaptchaHoldForTests(150);
    }
  };

  dbTest('a new task is asked about at once, and again the moment a held answer comes back', async () => {
    const fx = await fixture();
    // The solver holds the first ask 1.2 s and answers processing, the second 0.3 s and answers ready.
    await realTime([1200, 300], 2, async (sent) => {
      const t = Date.now();
      const body = await (await api(fx)('POST', '/solves', { challenge: TURNSTILE })).json() as any;
      expect(body).toMatchObject({ status: 'solved', solution: { token: 'TOKEN-HELD' } });
      // Main asked after a 1 s sleep, and again 1 s after each answer: 1.0 + 1.2 + 1.0 + 0.3 = 3.5 s.
      expect(sent[0]).toBeLessThan(900);
      expect(sent[1] - sent[0]).toBeLessThan(2000);
      expect(Date.now() - t).toBeLessThan(3000);
    });
  }, 15_000);

  dbTest('a solver that answers at once: asks start 0.5 s apart while the task is young, never closer (120 asks per task)', async () => {
    const fx = await fixture();
    // Ready at the 4th ask, as the release lane's stub is (ready 1.5 s after the task is made, never holding an ask).
    await realTime([0, 0, 0, 0], 4, async (sent) => {
      const body = await (await api(fx)('POST', '/solves', { challenge: TURNSTILE })).json() as any;
      expect(body).toMatchObject({ status: 'solved' });
      expect(sent).toHaveLength(4);
      for (let i = 1; i < 4; i++) {
        expect(sent[i] - sent[i - 1]).toBeGreaterThanOrEqual(480);
        expect(sent[i] - sent[i - 1]).toBeLessThan(900);
      }
      // Main: the first ask after 1 s, then one every second: the 4th at about 4 s.
      expect(sent[3]).toBeLessThan(3000);
    });
  }, 15_000);

  dbTest('the agent asking again (after a call answered pending): the first ask of that call still waits one delay', async () => {
    const fx = await fixture();
    // Never held, ready at the 4th ask; the first call holds the agent 0.3 s and answers pending.
    await realTime([0, 0, 0, 0], 4, async (sent) => {
      __setCaptchaHoldForTests(300);
      const first = await (await api(fx)('POST', '/solves', { challenge: TURNSTILE })).json() as any;
      expect(first.status).toBe('pending');
      const asked = sent.length;
      const t = Date.now();
      __setCaptchaHoldForTests(4_000);
      const again = await (await api(fx)('GET', `/solves/${first.id}`)).json() as any;
      expect(again).toMatchObject({ status: 'solved' });
      // The continuation's first ask starts a delay (0.5 s at this age) after the last ask of the call before, never
      // at once: across the agent's calls the asks keep their pace, so a task stays within the solver's 120.
      expect(sent.length).toBeGreaterThan(asked);
      expect(sent[asked] - sent[asked - 1]).toBeGreaterThanOrEqual(480);
      expect(Date.now() - t).toBeLessThan(3000);
    });
  }, 15_000);
});

describe('a hedged solve (browsers.captcha_hedge): several tasks, the first answer taken, one solve billed', () => {
  const RECAPTCHA = { type: 'recaptcha_v2', url: 'https://shop.example.com/login', sitekey: 'test-sitekey-recaptcha-v2' };
  /** Hedging on for one org (its captchaHedge override), reCAPTCHA v2 at `n` tasks. */
  const hedged = async (fx: Fx, n = 2, on: boolean | null = true) => {
    await setConfig(K.CAPTCHA_HEDGE_TASKS, { recaptcha_v2: n }, ACTOR);
    await grant(fx.orgId, on === null ? {} : { captchaHedge: on });
  };
  /** The solver: task ids h1, h2, ... in order; each task answers what `answer(n)` says for it (n = its number). */
  const tasks = (answer: (n: number) => any) => {
    let made = 0;
    mock.createReply = () => ({ errorId: 0, taskId: `hedge-${RUN}-${++made}` });
    mock.resultReply = (body) => answer(Number(String(body?.taskId ?? '').split('-').pop()));
  };
  const processing = { errorId: 0, status: 'processing' };
  const ready = (token: string) => ({ errorId: 0, status: 'ready', solution: { gRecaptchaResponse: token } });

  dbTest('two tasks for one reCAPTCHA: the second, ready first, is the answer; one row, one event, one debit at one solve\'s price', async () => {
    const fx = await fixture();
    await hedged(fx, 2);
    // The first task never finishes within the hold; the second is ready at its first ask.
    tasks((n) => (n === 2 ? ready('TOKEN-SECOND') : processing));
    const before = await balanceOf(fx.orgId);
    const body = await (await api(fx)('POST', '/solves', { challenge: RECAPTCHA })).json() as any;
    expect(body).toMatchObject({ status: 'solved', type: 'recaptcha_v2', solution: { token: 'TOKEN-SECOND' }, price_usd: 0.0008 });
    expect(mock.creates).toBe(2);
    const [r, ...more] = await rows(fx.browserId);
    expect(more).toHaveLength(0);
    expect(r.task_id.split(',')).toHaveLength(2);
    expect(Number(r.price_micros)).toBe(800);
    // The provider may charge each task it solves: the row records the most, two solves.
    expect(Number(r.provider_micros)).toBe(1600);
    expect(await billed(fx.sandboxId)).toHaveLength(1);
    expect(before - await balanceOf(fx.orgId)).toBe(800);
  });

  dbTest('three tasks: one the solver failed drops out, the one still working is followed to its answer', async () => {
    const fx = await fixture();
    await hedged(fx, 3);
    let asks3 = 0;
    tasks((n) => (n === 1 ? { errorId: 1, errorCode: 'ERROR_CAPTCHA_UNSOLVABLE' } : n === 3 && ++asks3 >= 3 ? ready('TOKEN-THIRD') : processing));
    __setCaptchaHoldForTests(2_000);
    try {
      const body = await (await api(fx)('POST', '/solves', { challenge: RECAPTCHA })).json() as any;
      expect(body).toMatchObject({ status: 'solved', solution: { token: 'TOKEN-THIRD' } });
      expect(mock.creates).toBe(3);
      expect((await rows(fx.browserId))[0].status).toBe('solved');
    } finally { __setCaptchaHoldForTests(150); }
  });

  dbTest('every task failed: the solve failed (free), with the solver\'s code', async () => {
    const fx = await fixture();
    await hedged(fx, 2);
    tasks(() => ({ errorId: 1, errorCode: 'ERROR_CAPTCHA_UNSOLVABLE' }));
    const body = await (await api(fx)('POST', '/solves', { challenge: RECAPTCHA })).json() as any;
    expect(body).toMatchObject({ status: 'failed', code: 'captcha_unsolvable' });
    expect(mock.creates).toBe(2);
    const asked = new Set(mock.bodies.filter((b) => b.includes('"taskId"')).map((b) => JSON.parse(b).taskId));
    expect(asked.size).toBe(2);
    expect(await billed(fx.sandboxId)).toHaveLength(0);
  });

  dbTest('the solver took only one of the tasks: the solve goes on with that one', async () => {
    const fx = await fixture();
    await hedged(fx, 2);
    let made = 0;
    mock.createReply = () => (++made === 1 ? { errorId: 1, errorCode: 'ERROR_SERVICE_UNAVAILABLE' } : { errorId: 0, taskId: `hedge-${RUN}-only` });
    mock.resultReply = () => ready('TOKEN-ONLY');
    const body = await (await api(fx)('POST', '/solves', { challenge: RECAPTCHA })).json() as any;
    expect(body).toMatchObject({ status: 'solved', solution: { token: 'TOKEN-ONLY' } });
    const [only] = await rows(fx.browserId);
    expect(only.task_id).toBe(`hedge-${RUN}-only`);
    // The solver took one task: the most it can charge is one solve.
    expect(Number(only.provider_micros)).toBe(800);
  });

  dbTest('a pending hedged solve the agent left: the sweep settles it from whichever task is ready, once', async () => {
    const fx = await fixture();
    await hedged(fx, 2);
    tasks(() => processing);
    const body = await (await api(fx)('POST', '/solves', { challenge: RECAPTCHA })).json() as any;
    expect(body.status).toBe('pending');
    tasks((n) => (n === 2 ? ready('TOKEN-SWEPT') : processing));
    await pg`UPDATE browser_captcha_solves SET updated_at = now() - interval '1 minute' WHERE id = ${body.id}`;
    const out = await sweepCaptchaSolves();
    expect(out.settled).toBeGreaterThanOrEqual(1);
    expect((await rows(fx.browserId))[0].status).toBe('solved');
    expect(await billed(fx.sandboxId)).toHaveLength(1);
  });

  dbTest('one task failed and one still working: the agent\'s call and the sweep keep the solve pending (never failed while a task can answer)', async () => {
    const fx = await fixture();
    await hedged(fx, 2);
    tasks((n) => (n === 1 ? { errorId: 1, errorCode: 'ERROR_CAPTCHA_UNSOLVABLE' } : processing));
    const body = await (await api(fx)('POST', '/solves', { challenge: RECAPTCHA })).json() as any;
    expect(body.status).toBe('pending');
    await pg`UPDATE browser_captcha_solves SET updated_at = now() - interval '1 minute' WHERE id = ${body.id}`;
    await sweepCaptchaSolves();
    expect((await rows(fx.browserId))[0].status).toBe('pending');
    expect(await billed(fx.sandboxId)).toHaveLength(0);
  });

  dbTest('off (no override, browsers.captcha_hedge off), or a type it does not name: one task, as before', async () => {
    await setConfig(K.CAPTCHA_HEDGE, false, ACTOR);
    const fx = await fixture();
    await hedged(fx, 2, null);
    tasks(() => ready('TOKEN-ONE'));
    expect((await (await api(fx)('POST', '/solves', { challenge: RECAPTCHA })).json() as any).status).toBe('solved');
    expect(mock.creates).toBe(1);
    const fy = await fixture();
    await hedged(fy, 2);
    reset();
    expect((await (await api(fy)('POST', '/solves', { challenge: TURNSTILE })).json() as any).status).toBe('solved');
    expect(mock.creates).toBe(1);
    expect(Number((await rows(fy.browserId))[0].provider_micros)).toBe(1200);
  });
});

describe('the solver balance', () => {
  dbTest('is read and reported; a solver that does not answer reads as null, never throws', async () => {
    expect(await checkSolverBalance()).toBe(12.5);
    mock.down = true;
    expect(await checkSolverBalance()).toBeNull();
  });
});

describe('the exit rung: off by default (advice), never for a saved profile; with it on, another exit', () => {
  const MANAGED = { type: 'managed', server: null, authenticated: false, exit_ip: '198.51.100.7', country: 'US', timezone: 'America/New_York', locale: 'en-US' };
  const look = (ip: string, country: string, timezone: string, doh = true) => ({ lookup: { ip, country, timezone }, doh });
  /** Fake guest and host: each rotate is the next session; each look answers the next exit in `exits`. */
  function fakeExits(exits: ReturnType<typeof look>[], profile: { orgId: string; profileId: string } | null = null) {
    const calls = { reads: 0, rotate: 0, restored: [] as number[], session: 4 };
    __setExitMoveDepsForTests({
      sandbox: async () => { calls.reads++; return { session: 4, country: 'US', profile }; },
      rotate: async () => { calls.rotate++; return ++calls.session; },
      restore: async (_sid, n) => { calls.restored.push(n); calls.session = n; },
      look: async () => exits[Math.min(calls.rotate, exits.length) - 1]!,
    });
    return calls;
  }
  const moveOf = (fx: Fx) => api(fx)('POST', '/exit', { type: 'cloudflare_challenge', url: 'https://shop.example.com/' });
  const moveSwitch = async (on: boolean | null) => {
    if (on === null) await pg`DELETE FROM app_config WHERE key = ${K.CAPTCHA_EXIT_MOVE} AND updated_by = ${ACTOR}`;
    else await setConfig(K.CAPTCHA_EXIT_MOVE, on, ACTOR);
    await loadConfig();
  };
  // The move's own tests run with it on; the gate's tests turn it back off.
  beforeEach(() => moveSwitch(true));
  afterEach(async () => { __setExitMoveDepsForTests(null); await moveSwitch(null); });

  dbTest('off (the default): nothing is read, pushed, switched or counted; the agent is told to advise instead', async () => {
    await moveSwitch(null);
    const fx = await fixture();
    await pg`UPDATE browsers SET proxy = ${pg.json(MANAGED as any)} WHERE id = ${fx.browserId}`;
    await pg`UPDATE sandboxes SET metadata = COALESCE(metadata, '{}'::jsonb) || '{"residentialSession": 4}'::jsonb WHERE id = ${fx.sandboxId}`;
    // The REAL move path (no fakes): a move that ran would push the policy and change the session number.
    const r = await (await moveOf(fx)).json() as any;
    expect(r).toMatchObject({ moved: false, code: 'exit_move_off', tries: 0 });
    expect((await pg`SELECT metadata FROM sandboxes WHERE id = ${fx.sandboxId}`)[0].metadata.residentialSession).toBe(4);
    const row = (await pg`SELECT proxy, captcha FROM browsers WHERE id = ${fx.browserId}`)[0];
    expect(row.captcha.exit_moves).toBeUndefined();
    expect(row.proxy.exit_ip).toBe('198.51.100.7');
    expect(events.filter((e) => e.event === 'browser.captcha_exit_moved' || e.event === 'browser.captcha_limit_reached')).toEqual([]);
    // With fakes too: not one read, rotation or restore.
    const calls = fakeExits([look('203.0.113.4', 'US', 'America/New_York')]);
    expect(await (await moveOf(fx)).json()).toMatchObject({ moved: false, code: 'exit_move_off' });
    expect(calls).toMatchObject({ reads: 0, rotate: 0, restored: [] });
    // One org turned on by its override while the flag is off: it moves.
    await grant(fx.orgId, { captchaExitMove: true });
    expect(await (await moveOf(fx)).json()).toMatchObject({ moved: true, exit_ip: '203.0.113.4' });
  });

  dbTest('a browser from a saved profile never moves, with the move on: nothing pushed or counted', async () => {
    const fx = await fixture();
    await pg`UPDATE browsers SET proxy = ${pg.json(MANAGED as any)} WHERE id = ${fx.browserId}`;
    const calls = fakeExits([look('203.0.113.4', 'US', 'America/New_York')], { orgId: fx.orgId, profileId: 'bpr_test' });
    expect(await (await moveOf(fx)).json()).toMatchObject({ moved: false, code: 'exit_move_profile', tries: 0 });
    expect(calls).toMatchObject({ rotate: 0, restored: [] });
    expect((await pg`SELECT captcha FROM browsers WHERE id = ${fx.browserId}`)[0].captcha.exit_moves).toBeUndefined();
    expect(events.filter((e) => e.event === 'browser.captcha_exit_moved')).toEqual([]);
  });

  dbTest('on: a managed browser moves to the first exit in its country, at its offset, new, with DNS: the read shows it', async () => {
    const fx = await fixture();
    await pg`UPDATE browsers SET proxy = ${pg.json(MANAGED as any)} WHERE id = ${fx.browserId}`;
    const calls = fakeExits([
      look('203.0.113.1', 'US', 'America/New_York', false), // no DNS-over-HTTPS through it
      look('203.0.113.2', 'DE', 'Europe/Berlin'),             // another country
      look('203.0.113.3', 'US', 'America/Los_Angeles'),       // another offset
      look('203.0.113.4', 'US', 'America/Detroit'),           // same offset as New York: kept
    ]);
    const r = await (await moveOf(fx)).json() as any;
    expect(r).toMatchObject({ moved: true, exit_ip: '203.0.113.4', tries: 4 });
    expect(calls).toMatchObject({ rotate: 4, restored: [] });
    const row = (await pg`SELECT proxy, captcha FROM browsers WHERE id = ${fx.browserId}`)[0];
    expect(row.proxy).toMatchObject({ exit_ip: '203.0.113.4', country: 'US', timezone: 'America/New_York' });
    expect(row.captcha.exit_moves).toBe(1);
    expect(events.filter((e) => e.event === 'browser.captcha_exit_moved').map((e) => e.payload))
      .toEqual([expect.objectContaining({ browser_id: fx.browserId, moved: true, exit_ip: '203.0.113.4', host: 'shop.example.com', tries: 4 })]);
    expect((await captchaReport({ id: fx.browserId, captcha: row.captcha })).totals.exit_moves).toBe(1);
    // No solve was asked and nothing was billed by a move.
    expect(mock.creates).toBe(0);
    expect(await billed(fx.sandboxId)).toHaveLength(0);
  });

  dbTest('no exit keeps the identity: the browser goes back to its own session', async () => {
    const fx = await fixture();
    await pg`UPDATE browsers SET proxy = ${pg.json(MANAGED as any)} WHERE id = ${fx.browserId}`;
    const calls = fakeExits([look('203.0.113.9', 'US', 'America/Los_Angeles')]);
    const r = await (await moveOf(fx)).json() as any;
    expect(r).toMatchObject({ moved: false, code: 'no_matching_exit', tries: 6 });
    expect(calls).toMatchObject({ rotate: 6, restored: [4] });
    expect((await pg`SELECT proxy FROM browsers WHERE id = ${fx.browserId}`)[0].proxy.exit_ip).toBe('198.51.100.7');
    expect(events.find((e) => e.event === 'browser.captcha_exit_moved')?.payload).toMatchObject({ moved: false, code: 'no_matching_exit' });
  });

  dbTest('a browser without a managed proxy has no exit to move: nothing is touched', async () => {
    const fx = await fixture();
    const calls = fakeExits([look('203.0.113.4', 'US', 'America/New_York')]);
    expect(await (await moveOf(fx)).json()).toMatchObject({ moved: false, code: 'exit_not_movable', tries: 0 });
    await pg`UPDATE browsers SET proxy = ${pg.json({ ...MANAGED, type: 'custom', server: 'http://proxy.example.com:8080' } as any)} WHERE id = ${fx.browserId}`;
    expect(await (await moveOf(fx)).json()).toMatchObject({ moved: false, code: 'exit_not_movable' });
    expect(calls.rotate).toBe(0);
    expect((await pg`SELECT captcha FROM browsers WHERE id = ${fx.browserId}`)[0].captcha.exit_moves).toBeUndefined();
  });

  dbTest('the per-browser cap: a move past it is refused before the exit is touched, with a limit event', async () => {
    await setConfig(K.CAPTCHA_MAX_EXIT_MOVES_PER_BROWSER, 1, ACTOR); await loadConfig();
    try {
      const fx = await fixture();
      await pg`UPDATE browsers SET proxy = ${pg.json(MANAGED as any)} WHERE id = ${fx.browserId}`;
      const calls = fakeExits([look('203.0.113.4', 'US', 'America/New_York')]);
      expect(await (await moveOf(fx)).json()).toMatchObject({ moved: true });
      expect(await (await moveOf(fx)).json()).toMatchObject({ moved: false, code: 'exit_move_limit' });
      expect(calls.rotate).toBe(1);
      expect(events.find((e) => e.event === 'browser.captcha_limit_reached')?.payload).toMatchObject({ scope: 'browser', limit: 'exit_moves', value: 1 });
    } finally {
      await pg`DELETE FROM app_config WHERE key = ${K.CAPTCHA_MAX_EXIT_MOVES_PER_BROWSER} AND updated_by = ${ACTOR}`; await loadConfig();
    }
  });

  dbTest('a manual browser never moves its exit (its client decides)', async () => {
    const fx = await fixture({ captcha: { solve: 'manual' } });
    await pg`UPDATE browsers SET proxy = ${pg.json(MANAGED as any)} WHERE id = ${fx.browserId}`;
    const calls = fakeExits([look('203.0.113.4', 'US', 'America/New_York')]);
    const res = await moveOf(fx);
    expect(res.status).toBe(409);
    expect(calls.rotate).toBe(0);
  });
});

describe('the solver never gets Platinum\'s residential login', () => {
  // Every provider's account login, as residentialProxy.ts would put it in a managed exit's URL.
  const PROVIDER_ENV: Record<string, Record<string, string>> = {
    iproyal: { IPROYAL_PROXY_USERNAME: 'SENTINEL-iproyal-user', IPROYAL_PROXY_PASSWORD: 'SENTINEL-iproyal-pass' },
    brightdata: { BRIGHTDATA_CUSTOMER_ID: 'SENTINEL-bd-customer', BRIGHTDATA_ZONE: 'SENTINEL-bd-zone', BRIGHTDATA_ZONE_PASSWORD: 'SENTINEL-bd-pass' },
    massive: { MASSIVE_PROXY_USERNAME: 'SENTINEL-massive-user', MASSIVE_API_KEY: 'SENTINEL-massive-key' },
  };
  const CHALLENGES: Record<string, Record<string, unknown>> = {
    turnstile: { type: 'turnstile', url: 'https://shop.example.com/login', sitekey: '0x4AAAAAAAkg0s2VIOD34y5h' },
    recaptcha_v2: { type: 'recaptcha_v2', url: 'https://shop.example.com/login', sitekey: 'test-sitekey-recaptcha-v2' },
    recaptcha_v3: { type: 'recaptcha_v3', url: 'https://shop.example.com/login', sitekey: 'test-sitekey-recaptcha-v3', action: 'login' },
    geetest: { type: 'geetest', url: 'https://shop.example.com/login', version: 4, captcha_id: 'e392e1d7fd421dc63325744d5a2b9c73' },
    aws_waf: { type: 'aws_waf', url: 'https://shop.example.com/', aws_key: 'k', aws_iv: 'iv', aws_context: 'ctx', user_agent: 'UA' },
    cloudflare_challenge: { type: 'cloudflare_challenge', url: 'https://shop.example.com/', user_agent: 'UA' },
  };
  const MANAGED = { type: 'managed', server: null, authenticated: false, exit_ip: '198.51.100.7', country: 'US', timezone: 'America/New_York', locale: 'en-US' };
  afterEach(() => __setExitLookupForTests(async () => 'http://exit.invalid:8080'));

  dbTest('every task type x every provider: no request to the solver carries a managed exit or its login; the IP-bound challenge page is refused free', async () => {
    __setExitLookupForTests(solverExitFor);
    const saved = { ...process.env };
    try {
      for (const [provider, env] of Object.entries(PROVIDER_ENV)) {
        Object.assign(process.env, env);
        // Even a managed browser that set share_custom_proxy (it has no custom proxy to share).
        const fx = await fixture({ captcha: { solve: 'auto', share_custom_proxy: true } });
        await pg`UPDATE browsers SET proxy = ${pg.json(MANAGED as any)} WHERE id = ${fx.browserId}`;
        mock.resultReply = () => ({ errorId: 0, status: 'ready', solution: { token: 'TOKEN-1', gRecaptchaResponse: 'TOKEN-1', cookie: 'aws-waf-token=AWS', captcha_id: 'x', lot_number: 'l', pass_token: 'p', gen_time: '1', captcha_output: 'o' } });
        for (const [type, challenge] of Object.entries(CHALLENGES)) {
          const before = { creates: mock.creates, bodies: mock.bodies.length };
          const res = await (await api(fx)('POST', '/solves', { challenge })).json() as any;
          const sent = mock.bodies.slice(before.bodies);
          for (const body of sent) {
            for (const secret of Object.values(env)) expect({ provider, type, leaked: body.includes(secret) }).toEqual({ provider, type, leaked: false });
            const task = JSON.parse(body).task;
            if (task) expect({ provider, type, proxy: task.proxy ?? null }).toEqual({ provider, type, proxy: null });
          }
          if (type === 'cloudflare_challenge') {
            expect(res).toMatchObject({ status: 'failed', code: 'needs_own_exit' });
            expect(mock.creates).toBe(before.creates);
          } else {
            expect({ type, status: res.status }).toEqual({ type, status: 'solved' });
            expect(mock.creates).toBe(before.creates + 1);
          }
        }
        // Five solved and billed; the refused one: no row, no billing event, a failed event.
        expect(await billed(fx.sandboxId)).toHaveLength(5);
        expect((await rows(fx.browserId)).map((r) => r.type).sort()).toEqual(['aws_waf', 'geetest', 'recaptcha_v2', 'recaptcha_v3', 'turnstile']);
        expect(events.find((e) => e.event === 'browser.captcha_failed' && e.payload.browser_id === fx.browserId)?.payload).toMatchObject({ code: 'needs_own_exit', type: 'cloudflare_challenge' });
        for (const k of Object.keys(env)) delete process.env[k];
      }
    } finally {
      for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
      Object.assign(process.env, saved);
    }
  });

  dbTest('the per-browser attempt cap counts failed solves too: past it the solver is not asked', async () => {
    await setConfig(K.CAPTCHA_MAX_ATTEMPTS_PER_BROWSER, 2, ACTOR); await loadConfig();
    try {
      const fx = await fixture();
      mock.resultReply = () => ({ errorId: 1, errorCode: 'ERROR_CAPTCHA_UNSOLVABLE' });
      for (let i = 0; i < 2; i++) {
        expect(await (await api(fx)('POST', '/solves', { challenge: { ...TURNSTILE, sitekey: `0x4AAAAAAAattempt${i}000000` } })).json()).toMatchObject({ status: 'failed', code: 'captcha_unsolvable' });
      }
      const third = await (await api(fx)('POST', '/solves', { challenge: TURNSTILE })).json() as any;
      expect(third).toMatchObject({ status: 'failed', code: 'captcha_limit_reached' });
      expect(mock.creates).toBe(2);
      expect(events.find((e) => e.event === 'browser.captcha_limit_reached')?.payload).toMatchObject({ scope: 'browser', limit: 'attempts', value: 2 });
      expect(await billed(fx.sandboxId)).toHaveLength(0);
    } finally {
      await pg`DELETE FROM app_config WHERE key = ${K.CAPTCHA_MAX_ATTEMPTS_PER_BROWSER} AND updated_by = ${ACTOR}`; await loadConfig();
    }
  });
});
