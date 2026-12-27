import { expect, test } from 'bun:test';
import { OVERLAP_MS, SEEN_MAX, LiveZ, type Arrival, type Live, type Place, LIVE_CHARS, begin, fromNow, next, sealLive } from './live';

type Line = Parameters<typeof next>[1][number];
const line = (i: number, arrived_ms: number, at_ms = arrived_ms - 1000): Line => ({ id: String((BigInt(i) << 40n) | BigInt(i)), at_ms, arrived_ms, vm: `sbx_${i % 3}`, vm_boot: 'b', place: String(i), event: '' });
const place = (l: Line): Arrival => [l.arrived_ms, l.at_ms, l.vm, l.vm_boot, l.place, l.event];
const inLog = (l: Line): Place => [l.at_ms, l.vm, l.vm_boot, l.place, l.event], since = (ms: number): Place => [ms, '', '', '0', ''];
const order = (a: Arrival | Place, b: Arrival | Place): number => {
  for (let i = 0; i < a.length; i++) {
    const [x, y] = i === a.length - 2 ? [BigInt(a[i]!), BigInt(b[i]!)] : [a[i]!, b[i]!];
    if (x !== y) return x < y ? -1 : 1;
  }
  return 0;
};
/** What the store answers: the first `limit` readable lines after the view's place that it has not seen. */
const ask = (all: Line[], v: Live, limit: number): Line[] =>
  all.filter((l) => order(place(l), v.from) > 0 && !v.seen.some(([, id]) => id === BigInt(l.id)) && (!v.older || l.arrived_ms > v.older.at || order(inLog(l), v.older.p) >= 0)).sort((a, b) => order(place(a), place(b))).slice(0, limit);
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
    expect(sealLive(v).length).toBeLessThan(7_000);
  }
  expect([got.length, new Set(got).size]).toEqual([3_000, 3_000]);
});

test('after a search: what it showed does not come again; what comes late does, at the same moment too', () => {
  const T = 1_700_000_000_000, shown = [line(1, T - 100), line(2, T - 200), line(3, T - 20_000)], late = [line(4, T - 5_000), line(5, T - 200, T - 1_100)];
  expect(ask([...shown, ...late], reopened(begin(shown, since(T - 60_000), T)), 10).map((l) => l.id)).toEqual(late.map((l) => l.id));
  expect(begin([], since(T - 60_000), T)).toEqual({ ...fromNow(T), older: { at: T, p: since(T - 60_000) } });
});

test('after a search that stopped: what is older is left to it, and what comes late is not', () => {
  const T = 1_700_000_000_000, shown = [line(1, T - 100, T - 300), line(2, T - 200, T - 1_000)], 
    // One of them of the same millisecond as the oldest line shown, and before it.
    older = [line(3, T - 200, T - 1_500), line(4, T - 9_000), line(1, T - 200, T - 1_000)];
  // After the oldest line shown, of its millisecond too, or stored since the search.
  const late = [line(5, T - 200, T - 1_000), line(8, T - 200, T - 900), line(6, T + 500, T - 60_000)];
  let v = reopened(begin(shown, inLog(shown[1]!), T));
  const some = ask([...shown, ...older, ...late], v, 10);
  expect(some.map((l) => l.id)).toEqual(late.map((l) => l.id));
  v = reopened(next(v, some, false, T + 2_000));
  expect(ask([...shown, ...older, ...late], v, 10)).toEqual([]);
  expect(next(v, [], false, T + 60_000).older).toBeNull();
});

test('a full cursor fits an address, with the longest names a line can have', () => {
  const T = 1_700_000_000_000, long = 'x'.repeat(256);
  const v: Live = { from: [T, T, long, long, '18446744073709551615', long], seen: Array.from({ length: SEEN_MAX }, (_, i) => [T + i, (1n << 63n) + BigInt(i)]), older: { at: T, p: [T, long, long, '18446744073709551615', long] } };
  expect(sealLive(v).length).toBeLessThanOrEqual(LIVE_CHARS);
  expect(reopened(v)).toEqual(v);
});

test('a cursor this API did not make is refused', () => {
  const ok = sealLive(fromNow(1_700_000_000_000)), head = ok.split('.')[0]!;
  expect(LiveZ.safeParse(ok).success).toBe(true);
  for (const s of ['', 'x', '.', `${head}.AAAA`, `${head}.${'A'.repeat(6_680)}`, Buffer.from('[[1,2,"a","b","-1",""],null]').toString('base64url'), Buffer.from('{}').toString('base64url'),
    // As it was before it held a place: refused, and not read as another one.
    Buffer.from('[[1,2,"a","b","1",""],{"at":1,"ms":1}]').toString('base64url')]) expect([s.slice(0, 60), LiveZ.safeParse(s).success]).toEqual([s.slice(0, 60), false]);
});

test('a cursor of a time still to come is refused, but for what clocks may differ', () => {
  const now = Date.now(), of = (at: number, older: Live['older'] = null) => LiveZ.safeParse(sealLive({ ...fromNow(at), older })).success;
  expect([of(now), of(now + 30_000), of(now, { at: now + 30_000, p: since(now) })]).toEqual([true, true, true]);
  const read = (at: number) => { const v = fromNow(now); v.from[1] = at; return LiveZ.safeParse(sealLive(v)).success; };
  expect([read(now + 30_000), read(now + 120_000), read(Date.UTC(2100, 0, 1))]).toEqual([true, false, false]);
  expect([of(now + 120_000), of(Date.UTC(2100, 0, 1)), of(now, { at: now + 120_000, p: since(now) }), of(now, { at: now, p: since(now + 120_000) })]).toEqual([false, false, false, false]);
});
