import { expect, test } from 'bun:test';
import { DAY, RATE_ALL, RATE_ORG, READS_ALL, READS_ORG, READ_MAX, READ_MIN, TRICKLE_APP, TRICKLE_MS } from './limits';
import { type Left, LogBudget } from './logBudget';

const DAY_MS = 86_400_000, T0 = 20_000 * DAY_MS, PLENTY: Left = { bytes: DAY.logs.app.bytes, by: 'app_day' };

test('apps that print all day are stored up to the allowance and never past it, and to the last minutes of the day', () => {
  let b = new LogBudget(T0), over = 0;
  const stored = new Map<string, number>(), windows = new Map<number, number>();
  let all = 0;
  // As books.ts says it.
  const left = (app: string): Left => { const a = DAY.logs.app.bytes - (stored.get(app) ?? 0), o = DAY.logs.org.bytes - all; return o < a ? { bytes: o, by: 'org_day' } : { bytes: a, by: 'app_day' }; };
  // Five apps of one org that always have more to read, and a process that restarts at noon.
  for (let now = T0; now < T0 + DAY_MS; now += 1000) {
    if (now === T0 + DAY_MS / 2) b = new LogBudget(now);
    for (const app of ['a', 'b', 'c', 'd', 'e']) {
      const g = b.ask({ org: 'o', app }, READ_MAX, now, left(app));
      if (!g) continue;
      if (g.over) over++;
      g.done(g.bytes, g.bytes, now + 100);
      stored.set(app, (stored.get(app) ?? 0) + g.bytes); all += g.bytes;
      const w = Math.floor(now / TRICKLE_MS);
      windows.set(w, (windows.get(w) ?? 0) + g.bytes);
    }
  }
  for (const n of stored.values()) expect(n).toBeLessThanOrEqual(DAY.logs.app.bytes);
  expect(all).toBeLessThanOrEqual(DAY.logs.org.bytes);
  expect(all).toBeGreaterThan(DAY.logs.org.bytes * 0.95);
  expect(over).toBeGreaterThan(0);
  for (let w = T0 / TRICKLE_MS; w < (T0 + DAY_MS) / TRICKLE_MS; w++) expect([w, (windows.get(w) ?? 0) >= TRICKLE_APP]).toEqual([w, true]);
});

test('in a trickle an app gets its part of ten minutes once, all of it at a time, and nothing once nothing is left', () => {
  const b = new LogBudget(T0), v = { org: 'o', app: 'a' }, low: Left = { bytes: 100 * TRICKLE_APP, by: 'app_day' };
  // Wants little, as a quiet VM does: there is no second chance in these ten minutes.
  const g = b.ask(v, READ_MIN, T0, low)!;
  expect(g).toMatchObject({ bytes: TRICKLE_APP, over: 'app_day' });
  g.done(TRICKLE_APP, TRICKLE_APP, T0);
  expect(b.ask(v, READ_MIN, T0 + TRICKLE_MS - 1, low)).toBeNull();
  // Two VMs of the app share it.
  expect(b.ask(v, READ_MIN, T0 + TRICKLE_MS, low, 0.5)).toMatchObject({ bytes: TRICKLE_APP / 2 });
  expect(b.ask({ org: 'o', app: 'gone' }, READ_MAX, T0 + TRICKLE_MS, { bytes: READ_MIN - 1, by: 'org_day' })).toBeNull();
  expect(b.again(T0 + DAY_MS - 1000)).toBe(T0 + DAY_MS + 1000);
});

test('an org has its own rate and its own few reads at a time, and the last to have had something goes last', () => {
  const b = new LogBudget(T0);
  const grants = Array.from({ length: 6 }, (_, i) => b.ask({ org: 'loud', app: `a${i}` }, READ_MIN, T0, PLENTY));
  expect(grants.filter(Boolean)).toHaveLength(READS_ORG);
  expect(b.ask({ org: 'calm', app: 'c' }, READ_MIN, T0, PLENTY)).not.toBeNull();
  for (const g of grants) g?.done(READ_MIN, READ_MIN, T0);
  expect(b.rank('loud', T0)).toBeGreaterThan(b.rank('calm', T0));
  expect(b.rank('nobody', T0)).toBe(0);

  // Lines count when they are more than the bytes they came in.
  for (const [read, cost] of [[1, 1], [0.1, 1]] as const) {
    let had = 0;
    const c = new LogBudget(T0);
    for (let now = T0; now < T0 + 60_000; now += 100) { const g = c.ask({ org: 'loud', app: 'a' }, READ_MAX, now, PLENTY); if (g) { had += g.bytes; g.done(g.bytes * read, g.bytes * cost, now); } }
    expect(had).toBeLessThanOrEqual(62 * RATE_ORG);
    expect(had).toBeGreaterThan(55 * RATE_ORG);
  }
});

test('all orgs together stay within what one box takes', () => {
  const b = new LogBudget(T0);
  const held = Array.from({ length: 100 }, (_, i) => b.ask({ org: `o${i}`, app: `a${i}` }, READ_MIN, T0, PLENTY)).filter(Boolean);
  expect(held).toHaveLength(READS_ALL);
  for (const g of held) g!.done(0, 0, T0);
  let read = 0;
  for (let now = T0; now < T0 + 30_000; now += 100) for (let i = 0; i < 20; i++) { const g = b.ask({ org: `o${i}`, app: `a${i}` }, READ_MAX, now, PLENTY); if (g) { read += g.bytes; g.done(g.bytes, g.bytes, now); } }
  expect(read).toBeLessThanOrEqual(31 * RATE_ALL);
  expect(read).toBeGreaterThan(28 * RATE_ALL);
});

test('a guest that answers slowly costs its org its turn', () => {
  const b = new LogBudget(T0);
  b.ask({ org: 'slow', app: 's' }, READ_MIN, T0, PLENTY)!.done(0, 0, T0 + 5000);
  b.ask({ org: 'busy', app: 'b' }, READ_MAX, T0 + 5000, PLENTY)!.done(READ_MAX, 0, T0 + 5000);
  expect(b.rank('slow', T0 + 5000)).toBeGreaterThan(b.rank('busy', T0 + 5000));
});
