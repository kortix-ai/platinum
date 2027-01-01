// The default background lane routes only what sends a statement (db/lane.ts): a tagged query, unsafe, begin,
// reserve and file go to the background client from outside any request; end, listen and every other property stay
// on the request pool's own client, so a shutdown run outside a request still ends the request pool.
import { expect, test } from 'bun:test';
import { laneRouted, onRequestPool, runInLane, setBackgroundLane } from './lane';

const fake = (name: string) => Object.assign((..._a: unknown[]) => name, {
  unsafe: () => name, begin: () => name, reserve: () => name, file: () => name, end: () => name, listen: () => name, options: { name },
});

test('outside a request, statements go to the background client and lifecycle stays on the base', async () => {
  const base = fake('base'), bg = fake('bg'), lane = fake('lane');
  const sql: any = laneRouted(base);
  let inRequest = false;
  setBackgroundLane(bg, () => inRequest);
  try {
    expect(sql`SELECT 1`).toBe('bg');
    for (const m of ['unsafe', 'begin', 'reserve', 'file']) expect(sql[m]()).toBe('bg');
    expect(sql.end()).toBe('base');
    expect(sql.listen()).toBe('base');
    expect(sql.options.name).toBe('base');
    inRequest = true;
    expect(sql`SELECT 1`).toBe('base');
    expect(sql.unsafe()).toBe('base');
    expect(sql.begin()).toBe('base');
    inRequest = false;
    // An explicit lane wins, for everything it holds (as before).
    await runInLane(lane, async () => {
      expect(sql`SELECT 1`).toBe('lane');
      expect(sql.end()).toBe('lane');
    });
  } finally {
    setBackgroundLane(null, () => true);
  }
  // Cleared: everything on the base again.
  expect(sql`SELECT 1`).toBe('base');
  expect(sql.unsafe()).toBe('base');
});

// The status page's liveness probe measures the request pool (status.ts computeComponents). It runs in a leader
// loop, so without onRequestPool the default background lane took it (prod 2026-12-10 and -14: three samples, two
// yellow days, from leader-loop statements no user waited behind).
test('onRequestPool keeps statements on the request pool outside a request, in a lane, and in work it does not await', async () => {
  const base = fake('base'), bg = fake('bg'), lane = fake('lane');
  const sql: any = laneRouted(base);
  setBackgroundLane(bg, () => false);
  try {
    expect(sql`SELECT 1`).toBe('bg');
    expect(await onRequestPool(async () => {
      await Bun.sleep(1);
      return [sql`SELECT 1`, sql.unsafe(), sql.begin(), sql.reserve()];
    })).toEqual(['base', 'base', 'base', 'base']);
    let later: Promise<string> | null = null;
    await onRequestPool(async () => { later = Bun.sleep(5).then(() => sql.unsafe()); });
    expect(await later!).toBe('base');
    // A lazy query (drizzle's db.execute) picks its pool only when awaited: returned unawaited, it is still sent
    // from inside onRequestPool.
    const lazy = { then: (ok: (v: string) => unknown) => ok(sql.unsafe()) };
    expect(await onRequestPool(() => lazy as PromiseLike<string>)).toBe('base');
    await runInLane(lane, async () => {
      expect(await onRequestPool(async () => sql`SELECT 1`)).toBe('base');
      // Back out of onRequestPool: the lane holds again.
      expect(sql`SELECT 1`).toBe('lane');
    });
    // Outside it, the background lane takes statements again.
    expect(sql`SELECT 1`).toBe('bg');
  } finally {
    setBackgroundLane(null, () => true);
  }
});
