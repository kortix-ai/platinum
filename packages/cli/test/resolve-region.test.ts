// A name must not resolve from a list that lacks a region: the sandbox meant may be the one that is missing.
import { expect, test } from 'bun:test';
import { resolveSandboxId } from '../src/resolve';

const SBX = 'sbx_01JQXY7Z8Q0000000000000001';
function ctx(...pages: unknown[]) {
  let calls = 0;
  return { calls: () => calls, client: { get: async () => pages[calls++] } } as any;
}
const row = (name: string, id = SBX) => ({ id, name });
const regions = (...missing: string[]) => ({ asked: ['us-east'], unavailable: missing.map((region) => ({ region, error: '503' })) });

test('a name is refused while a region does not answer, found or not, on any page', async () => {
  for (const rows of [[row('web')], []]) {
    await expect(resolveSandboxId(ctx({ rows, regions: regions('us-east') }), 'web')).rejects.toThrow('no answer from us-east');
  }
  const full = Array.from({ length: 200 }, (_, i) => (i ? row(`other-${i}`, `sbx_${i}`) : row('web')));
  await expect(resolveSandboxId(ctx({ rows: full, regions: regions() }, { rows: [], regions: regions('us-east') }), 'web')).rejects.toThrow('no answer from us-east');
});

test('a name resolves when every region answered, and an id is never looked up', async () => {
  expect(await resolveSandboxId(ctx({ rows: [row('web')], regions: regions() }), 'web')).toBe(SBX);
  expect(await resolveSandboxId(ctx({ rows: [row('web')] }), 'web')).toBe(SBX);
  const c = ctx();
  expect([await resolveSandboxId(c, SBX), c.calls()]).toEqual([SBX, 0]);
});

test('a name is refused when the search stops before the last sandbox, whatever it found', async () => {
  // 5,001 sandboxes, two of them named web: the first and the last.
  const all = Array.from({ length: 5001 }, (_, i) => ({ id: `sbx_${i}`, name: i % 5000 ? `other-${i}` : 'web' }));
  const pages = (n: number, more: boolean) => Array.from({ length: 25 }, (_, p) => ({ rows: all.slice(p * 200, p * 200 + 200), has_more: more || p < n - 1 }));
  for (const name of ['web', 'nobody']) {
    await expect(resolveSandboxId(ctx(...pages(25, true)), name)).rejects.toThrow('only the first 5000 sandboxes were searched');
  }
  const exact = ctx(...pages(25, false));   // 5,000 sandboxes, all of them read
  expect([await resolveSandboxId(exact, 'web'), exact.calls()]).toEqual(['sbx_0', 25]);
});

test('has_more says where the list ends, and a bare array ends at its first short page', async () => {
  const full = Array.from({ length: 200 }, (_, i) => (i ? row(`other-${i}`, `sbx_${i}`) : row('web')));
  const last = ctx({ rows: full, has_more: false });
  expect([await resolveSandboxId(last, 'web'), last.calls()]).toEqual([SBX, 1]);
  const short = ctx({ rows: [row('other', 'sbx_other')], has_more: true }, { rows: [row('web')], has_more: false });
  expect([await resolveSandboxId(short, 'web'), short.calls()]).toEqual([SBX, 2]);
  const old = ctx(full, [row('other', 'sbx_other')]);
  expect([await resolveSandboxId(old, 'web'), old.calls()]).toEqual([SBX, 2]);
});

/** An API that honours limit and offset over `list(call)`, and returns `size(offset)` rows at most. */
function api(list: (call: number) => any[], size = (_offset: number) => 200) {
  const offsets: number[] = [];
  return { offsets, client: { get: async (_path: string, q: any) => {
    const all = list(offsets.length), offset = Number(q.offset);
    offsets.push(offset);
    const rows = all.slice(offset, offset + Math.min(Number(q.limit), size(offset)));
    return { rows, total: all.length, offset, limit: 200, has_more: offset + rows.length < all.length };
  } } } as any;
}
const listOf = (n: number, ...webs: number[]) => Array.from({ length: n }, (_, i) => ({ id: `sbx_${i}`, name: webs.includes(i) ? 'web' : `other-${i}` }));

test('the search goes on after the rows it got, and is refused when a page brings none', async () => {
  const short = api(() => listOf(201, 0, 199), (offset) => (offset ? 200 : 199));
  await expect(resolveSandboxId(short, 'web')).rejects.toThrow('2 sandboxes are named "web"');
  expect(short.offsets).toEqual([0, 199]);
  const stuck = api(() => listOf(300, 0), (offset) => (offset ? 0 : 200));
  await expect(resolveSandboxId(stuck, 'web')).rejects.toThrow('only the first 200 sandboxes were searched');
  expect(stuck.offsets).toEqual([0, 200]);
});

test('a list that changed during the search is read once more, and a name in one that changes again is refused', async () => {
  // The first row is deleted between two pages: the second web moves onto the page already read.
  const before = listOf(300, 5, 200), after = before.slice(1);
  const once = api((call) => (call ? after : before));
  await expect(resolveSandboxId(once, 'web')).rejects.toThrow('2 sandboxes are named "web"');
  expect(once.offsets).toEqual([0, 200, 0, 200]);
  const always = api((call) => before.slice(call));
  await expect(resolveSandboxId(always, 'web')).rejects.toThrow('changed during the search');
  expect(always.offsets).toEqual([0, 200, 0, 200]);
});

/** Two regions as the API merges them: totals added up, the newest first, a sandbox that both list once. */
type Row = { id: string; name: string; at: number };
function regional(lists: (call: number) => [Row[], Row[]]) {
  const offsets: number[] = [];
  return { offsets, client: { get: async (_path: string, q: any) => {
    const offset = Number(q.offset), end = offset + Number(q.limit), both = lists(offsets.length);
    offsets.push(offset);
    const newest = (rows: Row[]) => [...rows].sort((a, b) => b.at - a.at);
    const merged = newest([...new Map(both.flatMap((l) => newest(l).slice(0, end)).reverse().map((r) => [r.id, r])).values()]);
    const rows = merged.slice(offset, end), total = both[0].length + both[1].length;
    return { rows, total, has_more: offset + rows.length < total, regions: { asked: ['us-east'], unavailable: [] } };
  } } } as any;
}
const euRows = (n: number): Row[] => Array.from({ length: n }, (_, i) => ({ id: `sbx_eu${i}`, name: i ? `other-${i}` : 'web', at: 1000 - i }));
const eu = euRows(200);

test('a sandbox replaced during the search leaves the total as it was, and its row is not missed', async () => {
  const old = { id: 'sbx_us1', name: 'web', at: 1 }, again = { id: 'sbx_us2', name: 'web', at: 2000 };
  const once = regional((call) => [eu, [call ? again : old]]);
  await expect(resolveSandboxId(once, 'web')).rejects.toThrow('2 sandboxes are named "web"');
  expect(once.offsets).toEqual([0, 200, 0, 200]);
  const always = regional((call) => [eu, [call % 2 ? { ...again, at: 2000 + call } : old]]);
  await expect(resolveSandboxId(always, 'web')).rejects.toThrow('changed during the search');
});

test('a sandbox that two regions list does not stop the search', async () => {
  const twice = regional(() => [eu, [eu[7]!]]);
  expect([await resolveSandboxId(twice, 'web'), twice.offsets]).toEqual(['sbx_eu0', [0, 200]]);
  // Unless they disagree on its age: then it is on two pages, and the list cannot be read to its end.
  const more = euRows(300);
  await expect(resolveSandboxId(regional(() => [more, [{ ...more[250]!, at: 3000 }]]), 'web')).rejects.toThrow('or two regions list the same one');
});
