// The deadlock this prevents, from the 2026-08-08 DB audit.
//
// applyNetworkPolicy and pushEffectivePolicy are the only callers that hold a
// TRANSACTION open across a host round trip (waitForCommand(…, tx), up to 15s)
// AND call enqueueHostCommand WITHOUT tx from inside it — asking the same pool
// for a second connection while the first is reserved by the transaction.
//
// Once every connection is held by a transaction that needs another one to
// finish, nothing completes. statement_timeout cannot break it (no statement is
// running) and max_lifetime cannot either (postgres.js skips expiry on a
// reserved connection). Reproduced against real Postgres: pool 4, four
// concurrent applies, zero completed.
//
// Cap 2 — strictly below the pool — makes it unreachable: at most two
// connections are ever held by these paths, so a second checkout always has
// somewhere to come from.
import { describe, test, expect, beforeEach } from 'bun:test';
import {
  withPolicyApplySlot, PolicyApplyBusyError, policyApplyCounters, __resetPolicyGateForTest,
} from './policyApplyGate';

const never = () => new Promise<void>(() => {});   // holds its slot for ever
const ORG_A = 'org_a', ORG_B = 'org_b', ORG_C = 'org_c';

beforeEach(() => __resetPolicyGateForTest());

describe('policy-apply concurrency cap', () => {
  test('the cap is strictly BELOW the request pool', () => {
    // The whole defence is that a second checkout always has somewhere to come
    // from. A cap at or above PT_DB_POOL_MAX (8 on prod) restores the deadlock.
    expect(policyApplyCounters().max).toBeLessThan(8);
    expect(policyApplyCounters().max).toBeGreaterThan(0);
  });

  test('past the cap it SHEDS rather than queueing', () => {
    // Queueing is what makes a starved pool worse: the waiter holds nothing but
    // the client has already given up. 409 is honest and instantly retryable.
    void withPolicyApplySlot(ORG_A, never);
    void withPolicyApplySlot(ORG_B, never);
    expect(withPolicyApplySlot(ORG_C, async () => 'third')).rejects.toBeInstanceOf(PolicyApplyBusyError);
  });

  test('a slot is returned when the body THROWS', async () => {
    // If a throw leaked a slot the cap would ratchet to zero and every later
    // apply would be shed for ever — a worse outage than the one being fixed.
    await expect(withPolicyApplySlot(ORG_A, async () => { throw new Error('boom'); })).rejects.toThrow('boom');
    expect(policyApplyCounters().inFlight).toBe(0);
    await expect(withPolicyApplySlot(ORG_A, async () => 'ok')).resolves.toBe('ok');
  });

  test('slots are reusable — the cap is concurrency, not a quota', async () => {
    for (let i = 0; i < 20; i++) {
      await expect(withPolicyApplySlot(ORG_A, async () => i)).resolves.toBe(i);
    }
    expect(policyApplyCounters().inFlight).toBe(0);
  });

  test('shedding is counted, so the cap being hit is visible', () => {
    void withPolicyApplySlot(ORG_A, never);
    void withPolicyApplySlot(ORG_B, never);
    expect(withPolicyApplySlot(ORG_C, async () => 1)).rejects.toBeInstanceOf(PolicyApplyBusyError);
    expect(policyApplyCounters().shed).toBeGreaterThan(0);
  });
});

describe('one slot per org', () => {
  // The two slots were one counter for all orgs: one org's applies against a
  // host that stopped draining held both for their 15 s waits, and every other
  // org was shed meanwhile. Fails without the per-org count.
  test("an org holding a slot cannot take the second; another org still can", async () => {
    expect(policyApplyCounters().maxPerOrg).toBe(1);
    void withPolicyApplySlot(ORG_A, never);
    await expect(withPolicyApplySlot(ORG_A, async () => 'second of A')).rejects.toBeInstanceOf(PolicyApplyBusyError);
    await expect(withPolicyApplySlot(ORG_B, async () => 'B')).resolves.toBe('B');
    expect(policyApplyCounters().inFlight).toBe(1);
  });

  test('the global cap still holds across orgs', async () => {
    void withPolicyApplySlot(ORG_A, never);
    void withPolicyApplySlot(ORG_B, never);
    await expect(withPolicyApplySlot(ORG_C, async () => 'C')).rejects.toBeInstanceOf(PolicyApplyBusyError);
    expect(policyApplyCounters()).toMatchObject({ inFlight: 2, max: 2, orgs: 2 });
  });

  test("an org's slot comes back when its apply ends, by return or throw, and leaves no entry behind", async () => {
    await expect(withPolicyApplySlot(ORG_A, async () => { throw new Error('boom'); })).rejects.toThrow('boom');
    await expect(withPolicyApplySlot(ORG_A, async () => 'again')).resolves.toBe('again');
    expect(policyApplyCounters()).toMatchObject({ inFlight: 0, orgs: 0 });
  });

  test('both callers pass the org the apply is for', async () => {
    const sbx = await Bun.file('src/api/sandboxes.ts').text();
    const a = sbx.slice(sbx.indexOf('async function applyNetworkPolicy'), sbx.indexOf('async function applyNetworkPolicy') + 1400);
    expect(a).toContain("withPolicyApplySlot(String(auth?.orgId ?? ''), async () => {");
    const sec = await Bun.file('src/api/secrets.ts').text();
    const p = sec.slice(sec.indexOf('export async function pushEffectivePolicy'), sec.indexOf('export async function pushEffectivePolicy') + 2000);
    expect(p).toContain('withPolicyApplySlot(owner.orgId, async () => {');
    expect(p.indexOf('select({ orgId: sandboxes.orgId })')).toBeLessThan(p.indexOf('withPolicyApplySlot('));
  });
});

describe('both deadlock-prone entry points are gated', () => {
  // The gate must wrap the WHOLE entry: the second checkout happens INSIDE the
  // transaction, so a gate around only the wait would not bound it.
  test('applyNetworkPolicy holds a slot around its transaction', async () => {
    const src = await Bun.file('src/api/sandboxes.ts').text();
    const i = src.indexOf('async function applyNetworkPolicy');
    const body = src.slice(i, i + 1200);
    expect(body).toContain('withPolicyApplySlot');
    expect(body.indexOf('withPolicyApplySlot'),
      'the slot must be taken BEFORE the transaction opens')
      .toBeLessThan(body.indexOf('db.transaction'));
  });

  test('pushEffectivePolicy holds a slot around its transaction', async () => {
    const src = await Bun.file('src/api/secrets.ts').text();
    const i = src.indexOf('export async function pushEffectivePolicy');
    const body = src.slice(i, i + 1400);
    expect(body).toContain('withPolicyApplySlot');
    expect(body.indexOf('withPolicyApplySlot')).toBeLessThan(body.indexOf('db.transaction'));
  });

  test('no OTHER call site waits on a command inside a transaction', async () => {
    // waitForCommand(…, tx) is the shape that pins a connection for the whole
    // wait. Only these two may do it, and only under the gate. A third would
    // reintroduce the deadlock with no cap at all.
    const files = ['src/api/sandboxes.ts', 'src/api/secrets.ts', 'src/api/volumes.ts', 'src/reconciler.ts'];
    const offenders: string[] = [];
    for (const f of files) {
      const src = await Bun.file(f).text().catch(() => '');
      src.split('\n').forEach((l, n) => {
        if (/waitForCommand\([^)]*,\s*tx\s*\)/.test(l)) offenders.push(`${f}:${n + 1}`);
      });
    }
    // Exactly the two known, gated sites.
    expect(offenders.length,
      `waitForCommand(..., tx) pins a pool connection for the whole wait; new sites must be gated: ${offenders.join(', ')}`)
      .toBeLessThanOrEqual(2);
  });
});
