// The default background lane routes only what sends a statement (db/lane.ts): a tagged query, unsafe, begin,
// reserve and file go to the background client from outside any request; end, listen and every other property stay
// on the request pool's own client, so a shutdown run outside a request still ends the request pool.
import { expect, test } from 'bun:test';
import { laneRouted, runInLane, setBackgroundLane } from './lane';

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
