// FAILING OPEN ON A SPEND LIMIT IS A MONEY DECISION.
//
// Both gates cache a per-org (and per-member) verdict, discard it after
// GATE_MAX_AGE_MS, and then answer "not over limit". That was a reasonable
// default while the evaluator was cheap. It stopped being cheap: the per-org
// month-to-date read measured 4 ms at a thousand rows and 436 ms at five hundred
// thousand, so a sweep that fits the 60-second cycle early in the month does not
// fit it late in the month. When it stops completing, every verdict ages out
// together and the platform silently stops enforcing limits — for the orgs
// furthest over them, at the end of the month.
//
// Three things were missing, and all three are checked here: the posture was not
// a choice, nothing an operator reads ever mentioned it, and from the DATABASE a
// fleet that had stopped enforcing looked exactly like one with no org over its
// limit.
import { expect, beforeAll, afterAll } from 'bun:test';
import type postgres from 'postgres';
import { dbTest, intPg, DB_READY } from './test/integration';
import { makeOrg, makeTemplate, makeSandbox, makeCreditAccount, cleanupOrg } from './test/factories';
import { evaluateSpendLimits, isOverLimit, setUsageLimits, __resetSpendGate, GATE_MAX_AGE_MS } from './spendLimits';
// Resolved dynamically with no-op fallbacks so this file still LOADS against a
// build that predates the knob: a regression test must fail on the old
// BEHAVIOUR, not on a missing export.
const policyMod: any = await import('./spendGatePolicy');
const setStaleGatePolicy: (p: unknown) => void = policyMod.setStaleGatePolicy ?? (() => {});
const __resetStaleGateWarnings: () => void = policyMod.__resetStaleGateWarnings ?? (() => {});
import { gather, readConfig, evaluate } from '../scripts/alert-cron';

const HEARTBEAT_KEY = 'billing.spend_gate_evaluated_at';

let pg: ReturnType<typeof postgres> | null = null;
let ORG = '', TPL = '', SBX = '';

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg();
  ORG = await makeOrg(pg);
  TPL = await makeTemplate(pg);
  await makeCreditAccount(pg, ORG, 0);
  SBX = await makeSandbox(pg, { orgId: ORG, templateId: TPL }, { state: 'running' });
  // Usage the org has already accrued this period, well past the cap set below.
  await pg`INSERT INTO billing_events (id, org_id, sandbox_id, event_type, size_class, quantity, unit_price_micros, ts)
           VALUES (${'bill_sgs_' + SBX}, ${ORG}, ${SBX}, 'sandbox.uptime', 'cpu', 100000, 9, now())`;
});

afterAll(async () => {
  if (!pg) return;
  __resetSpendGate();
  setStaleGatePolicy('open');
  await pg`DELETE FROM billing_events WHERE sandbox_id = ${SBX}`;
  await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id = ${SBX}`;
  await pg`DELETE FROM sandboxes WHERE id = ${SBX}`;
  await pg`DELETE FROM templates WHERE id = ${TPL}`;
  await cleanupOrg(pg, ORG);
  await pg`DELETE FROM app_config WHERE key = ${HEARTBEAT_KEY}`;
  await pg.end();
});

// ── 1. the posture is a choice, and 'last_known' never invents a block ─────

dbTest('an expired OVER-LIMIT verdict can be kept instead of forgotten', async () => {
  __resetSpendGate();
  __resetStaleGateWarnings();
  await setUsageLimits(ORG, 1_000, null);        // 100,000 cpu-seconds x 9 µ$ is well over
  await evaluateSpendLimits([ORG], { notify: false });

  const now = Date.now();
  expect(isOverLimit(ORG, now)).toBe(true);

  // Eleven minutes later the evaluator has not run again.
  const expired = now + GATE_MAX_AGE_MS + 60_000;

  setStaleGatePolicy('open');
  expect(isOverLimit(ORG, expired)).toBe(false);     // the shipped default, unchanged

  setStaleGatePolicy('last_known');
  expect(isOverLimit(ORG, expired)).toBe(true);      // refuses to forget the block
  setStaleGatePolicy('open');
});

dbTest("'last_known' cannot invent a block for an org that was never over", async () => {
  __resetSpendGate();
  __resetStaleGateWarnings();
  // A cap far above the org's spend: the evaluator computes `over: false`.
  await setUsageLimits(ORG, 5_000_000_000, null);
  await evaluateSpendLimits([ORG], { notify: false });

  const expired = Date.now() + GATE_MAX_AGE_MS + 60_000;
  setStaleGatePolicy('last_known');
  // Not "fail closed": an org the evaluator never found over its limit is never
  // blocked, however old the verdict is. A dead evaluator can only refuse to
  // forget a block it already made.
  expect(isOverLimit(ORG, expired)).toBe(false);
  setStaleGatePolicy('open');
  await setUsageLimits(ORG, null, null);
});

// ── 2. it says so ─────────────────────────────────────────────────────────

dbTest('an expired verdict is named in the log, once a minute, not silently dropped', async () => {
  __resetSpendGate();
  __resetStaleGateWarnings();
  await setUsageLimits(ORG, 1_000, null);
  await evaluateSpendLimits([ORG], { notify: false });

  const original = console.warn;
  const lines: string[] = [];
  console.warn = (...a: unknown[]) => { lines.push(a.map(String).join(' ')); };
  try {
    const expired = Date.now() + GATE_MAX_AGE_MS + 60_000;
    // Three reads inside the same minute: the condition is per-request and a
    // line per request would be a log flood, so it is rate-limited per org.
    isOverLimit(ORG, expired);
    isOverLimit(ORG, expired + 10);
    isOverLimit(ORG, expired + 20);
  } finally { console.warn = original; }

  const mine = lines.filter((l) => l.includes(ORG) && l.includes('[spend-limits]'));
  expect(mine).toHaveLength(1);
  expect(mine[0]).toContain('no longer being enforced');
  await setUsageLimits(ORG, null, null);
});

// ── 3. and it is visible from outside the process ─────────────────────────

dbTest('the evaluator heartbeats, and alert-cron pages when it stops', async () => {
  await setUsageLimits(ORG, 1_000, null);
  await evaluateSpendLimits(undefined, { notify: true });

  const fresh = await gather(pg!, readConfig({}));
  expect(fresh.failed).toEqual([]);
  // A sweep that just completed: the heartbeat is seconds old and nothing fires.
  expect(fresh.metrics.spendGateStaleSec).toBeLessThan(60);
  expect(evaluate(fresh.metrics, readConfig({})).map((a) => a.key)).not.toContain('spend_gate_stale');

  // Now the evaluator stops. This is the state no other check can see: every
  // host is healthy, every command succeeds, and hard usage limits are simply
  // not enforced any more.
  await pg!`UPDATE app_config SET value = to_jsonb((now() - interval '2 hours')::text)
             WHERE key = ${HEARTBEAT_KEY}`;
  const stale = await gather(pg!, readConfig({}));
  expect(stale.metrics.spendGateStaleSec).toBeGreaterThan(7000);
  const fired = evaluate(stale.metrics, readConfig({})).filter((a) => a.key === 'spend_gate_stale');
  expect(fired).toHaveLength(1);
  expect(fired[0].severity).toBe('critical');
  await setUsageLimits(ORG, null, null);
});
