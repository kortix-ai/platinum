import { expect, test } from 'bun:test';
import { OVERLAP_MS, SEEN_MAX, LiveZ, type Arrival, type Live, begin, fromNow, next, sealLive } from './live';

type Line = Parameters<typeof next>[1][number];
const line = (i: number, arrived_ms: number, at_ms = arrived_ms - 1000): Line => ({ id: String((BigInt(i) << 40n) | BigInt(i)), at_ms, arrived_ms, vm: `sbx_${i % 3}`, vm_boot: 'b', place: String(i), event: '' });
const place = (l: Line): Arrival => [l.arrived_ms, l.at_ms, l.vm, l.vm_boot, l.place, l.event];
const order = (a: Arrival, b: Arrival): number => {
  for (let i = 0; i < 6; i++) {
    const [x, y] = i === 4 ? [BigInt(a[4]), BigInt(b[4])] : [a[i]!, b[i]!];
    if (x !== y) return x < y ? -1 : 1;
  }
  return 0;
};
/** What the store answers: the first `limit` readable lines after the view's place that it has not seen. */
const ask = (all: Line[], v: Live, limit: number): Line[] =>
  all.filter((l) => order(place(l), v.from) > 0 && !v.seen.some(([, hash]) => hash === Number(BigInt(l.id) & 0xffffffffn))).sort((a, b) => order(place(a), place(b))).slice(0, limit);
const reopened = (v: Live): Live => LiveZ.parse(sealLive(v));

test('every line comes once, however late it can be read within the overlap, and however small the answers', () => {
  for (let seed = 1; seed <= 40; seed++) {
    let x = seed * 7919;
    const rnd = (n: number) => { x = (Math.imul(x, 1103515245) + 12345) & 0x7fffffff; return x % n; };
    const T = 1_700_000_000_000, lines: Array<Line & { readable: number }> = [];
    for (let i = 1; i <= 300; i++) { const at = T + rnd(60) * 1000 + rnd(3); lines.push({ ...line(i, at, at - rnd(20_000)), readable: at + rnd(OVERLAP_MS - 100) }); }
    let v = fromNow(T);
    const got: string[] = [], limit = 1 + rnd(40);
    for (let now = T; now < T + 90_000; now += 1 + rnd(9_000)) {
      for (let more = true; more;) {
        const some = ask(lines.filter((l) => l.readable <= now), v, limit);
        more = some.length === limit;
        got.push(...some.map((l) => l.id));
        v = reopened(next(v, some, more, now));
      }
    }
    expect([seed, got.length, new Set(got).size]).toEqual([seed, 300, 300]);
  }
});

test('thousands of lines that arrived at one moment come once each, and the cursor stays small', () => {
  const T = 1_700_000_000_000, lines = Array.from({ length: 3_000 }, (_, i) => line(i + 1, T + (i < 2_500 ? 0 : 1 + (i % 7))));
  let v = fromNow(T);
  const got: string[] = [];
  for (let more = true; more;) {
    const some = ask(lines, v, 200);
    more = some.length === 200;
    got.push(...some.map((l) => l.id));
    v = reopened(next(v, some, more, T + 500));
    expect(v.seen.length).toBeLessThanOrEqual(SEEN_MAX);
    expect(sealLive(v).length).toBeLessThan(6_000);
  }
  expect([got.length, new Set(got).size]).toEqual([3_000, 3_000]);
});

test('after a search: what it showed does not come again, nor what it left out as older; what comes late does', () => {
  const T = 1_700_000_000_000, shown = [line(1, T - 100), line(2, T - 200), line(3, T - 20_000)], late = line(4, T - 5_000);
  expect(ask([...shown, late], begin(shown, false, T), 10).map((l) => l.id)).toEqual([late.id]);
  // It showed the newest two of many.
  expect(ask([...shown, late], begin(shown.slice(0, 2), true, T), 10)).toEqual([]);
  expect(begin([], false, T)).toEqual(fromNow(T));
});

test('a cursor this API did not make is refused', () => {
  const ok = sealLive(fromNow(1_700_000_000_000)), head = ok.split('.')[0]!;
  expect(LiveZ.safeParse(ok).success).toBe(true);
  for (const s of ['', 'x', '.', `${head}.AAAA`, `${head}.${'A'.repeat(4_008)}`, Buffer.from('[1,2,"a","b","-1",""]').toString('base64url'), Buffer.from('{}').toString('base64url')]) expect([s.slice(0, 60), LiveZ.safeParse(s).success]).toEqual([s.slice(0, 60), false]);
});
