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
  withExitMoveSlot, exitMoveCounters, exitMoveCap,
} from './policyApplyGate';
import { publishRequestPoolMax, requestPoolMax } from './db/poolSize';

const never = () => new Promise<void>(() => {});   // holds its slot for ever
const ORG_A = 'org_a', ORG_B = 'org_b', ORG_C = 'org_c';
// A short wait, so a request the full cap sheds is shed within the test.
const WAIT = 50;

beforeEach(() => __resetPolicyGateForTest({ waitMs: WAIT }));

/** An apply that holds its slot until release() is called. */
function held(): { run: () => Promise<void>; release: () => void } {
  let release!: () => void;
  const done = new Promise<void>((r) => { release = r; });
  return { run: () => done, release };
}

describe('policy-apply concurrency cap', () => {
  test('the cap is strictly BELOW the request pool', () => {
    // The whole defence is that a second checkout always has somewhere to come
    // from. A cap at or above PT_DB_POOL_MAX (8 on prod) restores the deadlock.
    expect(policyApplyCounters().max).toBeLessThan(8);
    expect(policyApplyCounters().max).toBeGreaterThan(0);
  });

  test('past the cap it waits a bounded time, then SHEDS', async () => {
    // A stalled host holds its slots for the full 15s: a request behind it must
    // get an honest 409 after the bounded wait, not hang with it.
    void withPolicyApplySlot(ORG_A, never);
    void withPolicyApplySlot(ORG_B, never);
    const t0 = Date.now();
    await expect(withPolicyApplySlot(ORG_C, async () => 'third')).rejects.toBeInstanceOf(PolicyApplyBusyError);
    expect(Date.now() - t0).toBeGreaterThanOrEqual(WAIT - 5);
    expect(policyApplyCounters()).toMatchObject({ inFlight: 2, waiting: 0 });
  });

  test('the production wait is short: well under a client timeout, under the 15s host wait', () => {
    __resetPolicyGateForTest();
    expect(policyApplyCounters().waitMs).toBeGreaterThan(0);
    expect(policyApplyCounters().waitMs).toBeLessThan(15_000);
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

  test('shedding is counted, so the cap being hit is visible', async () => {
    void withPolicyApplySlot(ORG_A, never);
    void withPolicyApplySlot(ORG_B, never);
    await expect(withPolicyApplySlot(ORG_C, async () => 1)).rejects.toBeInstanceOf(PolicyApplyBusyError);
    expect(policyApplyCounters().shed).toBeGreaterThan(0);
  });
});

describe('a third concurrent apply waits for a slot instead of a 409', () => {
  // The release gate's network.daytona_network_settings got 409 policy_apply_busy
  // because two other checks' POST /network were in flight, each finishing a
  // few hundred ms later. Fails when the gate sheds the moment the cap is full.
  test('the third apply runs as soon as one of the two finishes', async () => {
    __resetPolicyGateForTest();   // the production wait
    const a = held(), b = held();
    const pa = withPolicyApplySlot(ORG_A, a.run);
    const pb = withPolicyApplySlot(ORG_A, b.run);
    const third = withPolicyApplySlot(ORG_A, async () => 'third ran');
    expect(policyApplyCounters()).toMatchObject({ inFlight: 2, waiting: 1 });
    setTimeout(a.release, 30);
    await expect(third).resolves.toBe('third ran');
    b.release();
    await Promise.all([pa, pb]);
    expect(policyApplyCounters()).toMatchObject({ inFlight: 0, waiting: 0, orgs: 0, shed: 0 });
  });

  test('waiters are admitted in arrival order, and a newcomer does not overtake them', async () => {
    __resetPolicyGateForTest();
    const a = held(), b = held();
    void withPolicyApplySlot(ORG_A, a.run);
    void withPolicyApplySlot(ORG_B, b.run);
    const order: string[] = [];
    const w1 = withPolicyApplySlot(ORG_C, async () => { order.push('first'); });
    const w2 = withPolicyApplySlot(ORG_C, async () => { order.push('second'); });
    a.release();
    // Arrives while 'first' has been handed the freed slot: it must queue behind 'second'.
    const w3 = withPolicyApplySlot(ORG_A, async () => { order.push('third'); });
    await Promise.all([w1, w2, w3]);
    b.release();
    expect(order).toEqual(['first', 'second', 'third']);
  });

  test('the queue is bounded: past it a request is shed at once', async () => {
    __resetPolicyGateForTest({ waitMs: 60_000 });
    void withPolicyApplySlot(ORG_A, never);
    void withPolicyApplySlot(ORG_B, never);
    const queued: Promise<unknown>[] = [];
    let first: unknown;
    for (let i = 0; i < 100 && first === undefined; i++) {
      const p = withPolicyApplySlot(ORG_C, async () => i);
      // A shed rejects synchronously-soon; a queued one stays pending.
      const r = await Promise.race([p.then(() => 'ran', (e) => e), new Promise((res) => setTimeout(() => res('pending'), 1))]);
      if (r instanceof PolicyApplyBusyError) first = i; else queued.push(p);
    }
    expect(first).toBe(policyApplyCounters().waiting);
    expect(policyApplyCounters().waiting).toBeGreaterThan(0);
    __resetPolicyGateForTest({ waitMs: WAIT });   // drop the parked waiters
  });
});

describe('an org may use both slots', () => {
  // A per-org share of one (2026-11-15) shed the second of two concurrent applies in one org: on the lane three
  // concurrent secret binds in one org got 503 policy_apply_failed. Fails with MAX_PER_ORG = 1.
  test('two concurrent applies of one org both run; a third waits on the shared cap, then is shed', async () => {
    expect(policyApplyCounters().maxPerOrg).toBe(2);
    void withPolicyApplySlot(ORG_A, never);
    void withPolicyApplySlot(ORG_A, never);
    expect(policyApplyCounters()).toMatchObject({ inFlight: 2, orgs: 1 });
    await expect(withPolicyApplySlot(ORG_A, async () => 'third of A')).rejects.toBeInstanceOf(PolicyApplyBusyError);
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
});


// A managed browser's exit move (browsers/exitSession.ts) is a pushEffectivePolicy too. On the
// policy-apply slots, a profile's fan-out or one slow host shed every other org's /network and
// secret pushes, so moves have slots of their own.
describe('exit moves have their own slots', () => {
  test('moves in flight never shed a policy apply, and a full policy-apply gate never sheds a move', async () => {
    void withExitMoveSlot(ORG_A, never);
    void withExitMoveSlot(ORG_B, never);
    await expect(withPolicyApplySlot(ORG_A, async () => '/network of A')).resolves.toBe('/network of A');
    __resetPolicyGateForTest();
    void withPolicyApplySlot(ORG_A, never);
    void withPolicyApplySlot(ORG_B, never);
    await expect(withExitMoveSlot(ORG_C, async () => 'move of C')).resolves.toBe('move of C');
    expect(policyApplyCounters().inFlight).toBe(2);
  });

  test('one move per org, two per process, shed past them; the slot comes back on a throw', async () => {
    void withExitMoveSlot(ORG_A, never);
    await expect(withExitMoveSlot(ORG_A, async () => 'second of A')).rejects.toBeInstanceOf(PolicyApplyBusyError);
    void withExitMoveSlot(ORG_B, never);
    await expect(withExitMoveSlot(ORG_C, async () => 'C')).rejects.toBeInstanceOf(PolicyApplyBusyError);
    expect(exitMoveCounters()).toMatchObject({ inFlight: 2, shed: 2, max: 2, maxPerOrg: 1 });
    __resetPolicyGateForTest();
    await expect(withExitMoveSlot(ORG_A, async () => { throw new Error('boom'); })).rejects.toThrow('boom');
    await expect(withExitMoveSlot(ORG_A, async () => 'again')).resolves.toBe('again');
    expect(exitMoveCounters().inFlight).toBe(0);
  });

  test('both gates together stay below the CLAMPED request pool, whatever it is', async () => {
    // db/client.ts can clamp the pool to as little as 2 against a small server. Moves add no slot
    // where the policy-apply slots alone reach the pool, and stay below it everywhere they do not.
    for (let pool = 2; pool <= 12; pool++) {
      const policy = policyApplyCounters().max;
      if (policy >= pool) expect(exitMoveCap(pool)).toBe(0);
      else expect(policy + exitMoveCap(pool)).toBeLessThan(pool);
    }
    expect([2, 3, 4, 5, 8].map((p) => exitMoveCap(p))).toEqual([0, 0, 1, 2, 2]);
    // Read per call from the pool db/client.ts published: on a pool of 3, every move is shed.
    const was = requestPoolMax();
    try {
      publishRequestPoolMax(3);
      expect(exitMoveCounters().max).toBe(0);
      await expect(withExitMoveSlot(ORG_A, async () => 'move')).rejects.toBeInstanceOf(PolicyApplyBusyError);
      publishRequestPoolMax(4);
      void withExitMoveSlot(ORG_A, never);
      await expect(withExitMoveSlot(ORG_B, async () => 'second move')).rejects.toBeInstanceOf(PolicyApplyBusyError);
    } finally { publishRequestPoolMax(was); }
  });

  test('the move pushes on its own slots', async () => {
    const src = await Bun.file('src/browsers/exitSession.ts').text();
    expect(src).toMatch(/pushEffectivePolicy\(id, waitMs, out, \{ slot: withExitMoveSlot \}\)/);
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
