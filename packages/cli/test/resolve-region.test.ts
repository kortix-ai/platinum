// A name must not resolve from a list that lacks a region: the sandbox meant may be the one that is missing.
import { expect, test } from 'bun:test';
import { ApiError } from '../src/client';
import { resolveSandboxId } from '../src/resolve';

const SBX = 'sbx_01JQXY7Z8Q0000000000000001';
/** What the filtered request gets in the tests of the search: an answer that proves nothing, so the search runs. */
const UNPROVEN = { rows: [], total: 1, has_more: true };
function ctx(...pages: unknown[]) {
  let calls = 0;
  return { calls: () => calls, client: { get: async (_path: string, q: any) => (q.name ? UNPROVEN : pages[calls++]) } } as any;
}
const row = (name: string, id = SBX) => ({ id, name });
const regions = (...missing: string[]) => ({ asked: ['us-east'], unavailable: missing.map((region) => ({ region, error: '503' })) });

test('a name is refused while a region does not answer, found or not, on any page', async () => {
  for (const rows of [[row('web')], []]) {
    await expect(resolveSandboxId(ctx({ rows, has_more: false, regions: regions('us-east') }), 'web')).rejects.toThrow('no answer from us-east');
  }
  const full = Array.from({ length: 200 }, (_, i) => (i ? row(`other-${i}`, `sbx_${i}`) : row('web')));
  await expect(resolveSandboxId(ctx({ rows: full, has_more: true, regions: regions() }, { rows: [], has_more: false, regions: regions('us-east') }), 'web')).rejects.toThrow('no answer from us-east');
});

test('a name resolves when every region answered, and an id is never looked up', async () => {
  expect(await resolveSandboxId(ctx({ rows: [row('web')], has_more: false, regions: regions() }), 'web')).toBe(SBX);
  expect(await resolveSandboxId(ctx({ rows: [row('web')], has_more: false }), 'web')).toBe(SBX);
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
  // A wrapped answer that does not say is not a bare array: its short page proves nothing.
  for (const rows of [[row('web')], []]) {
    await expect(resolveSandboxId(ctx({ rows, total: rows.length }), 'web')).rejects.toThrow('did not say whether its list of sandboxes is complete');
  }
});

/** An API that honours limit and offset over `list(call)`, and returns `size(offset)` rows at most. */
function api(list: (call: number) => any[], size = (_offset: number) => 200) {
  const offsets: number[] = [];
  return { offsets, client: { get: async (_path: string, q: any) => {
    if (q.name) return UNPROVEN;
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
  await expect(resolveSandboxId(stuck, 'web')).rejects.toThrow('the API listed 200 sandboxes and says there are more');
  expect(stuck.offsets).toEqual([0, 200, 0, 200]);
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

/**
 * Two regions as the API merges them (regionalSandboxPages and mergeRows in apps/api/src/regionFanout.ts, which load the
 * API's database and are not importable here): the other region is read in pages of 200, totals are added up, the newest
 * comes first, an id that comes twice is kept once. `later` is the other region's list from its second page on.
 */
type Row = { id: string; name: string; at: number };
function regional(lists: (call: number) => [Row[], Row[], later?: Row[]]) {
  const offsets: number[] = [];
  return { offsets, client: { get: async (_path: string, q: any) => {
    if (q.name) return UNPROVEN;
    const offset = Number(q.offset), end = offset + Number(q.limit), [here, there, later = there] = lists(offsets.length);
    offsets.push(offset);
    const newest = (rows: Row[]) => [...rows].sort((a, b) => b.at - a.at);
    const peer = newest(there).slice(0, Math.min(200, end));
    const now = end > 200 && there.length > 200 ? later : there;
    while (peer.length < Math.min(end, now.length)) peer.push(...newest(now).slice(peer.length, Math.min(end, peer.length + 200)));
    const merged = newest([...new Map([...newest(here).slice(0, end), ...peer].reverse().map((r) => [r.id, r])).values()]);
    const rows = merged.slice(offset, end), total = here.length + now.length;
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

test('a page without rows is not the end while the API says there is more', async () => {
  // Before the last page a sandbox goes away here, and one is made there between two reads: the second read repeats a row.
  const us = Array.from({ length: 201 }, (_, i) => ({ id: `sbx_us${i}`, name: i < 200 ? `us-${i}` : 'web', at: 500 - i }));
  const less = eu.filter((r) => r.id !== 'sbx_eu9'), more = [{ id: 'sbx_new', name: 'new', at: 2000 }, ...us];
  const moved = regional((call) => (call < 2 ? [eu, us] : call === 2 ? [less, us, more] : [less, more]));
  await expect(resolveSandboxId(moved, 'web')).rejects.toThrow('2 sandboxes are named "web"');
  expect(moved.offsets).toEqual([0, 200, 400, 0, 200, 400]);
});

test('a name is refused when two regions list the same sandbox', async () => {
  const twice = regional(() => [eu, [eu[7]!]]);
  await expect(resolveSandboxId(twice, 'web')).rejects.toThrow('the API listed 200 sandboxes and says there are more');
  expect(twice.offsets).toEqual([0, 200, 0, 200]);
  // With another age it is on two pages.
  const more = euRows(300);
  await expect(resolveSandboxId(regional(() => [more, [{ ...more[250]!, at: 3000 }]]), 'web')).rejects.toThrow('or two regions list the same one');
});

type Region = { list: any[]; filters: boolean; down?: boolean; revoked?: boolean };
/**
 * GET /v1/sandboxes over one or two regions. A region from before the filter (`filters: false`) does not read `name`: as
 * the first one, which answers the request, it lists every sandbox; as the other one it is left out as unavailable. One
 * whose grant was revoked is left out without a word, unless the request says regions=all.
 */
function served(...all: Region[]) {
  const asked: any[] = [];
  return { asked, client: { get: async (_path: string, q: any) => {
    asked.push(q);
    const out: { region: string; error: string }[] = [], lists: any[][] = [];
    all.forEach((g, i) => {
      if (g.revoked && q.regions !== 'all') return;
      const rows = g.list.filter((s) => !g.filters || !q.name || s.name === q.name);
      if (g.down) out.push({ region: 'us-east', error: '503' });
      else if (i && all[0]!.filters && q.name && rows.some((s) => s.name !== q.name)) out.push({ region: 'us-east', error: 'this region does not filter by name yet' });
      else lists.push(rows);
    });
    const list = lists.flat(), offset = Number(q.offset ?? 0), rows = list.slice(offset, offset + Number(q.limit));
    return { rows, total: list.length, has_more: offset + rows.length < list.length, ...(all.length > 1 ? { regions: { asked: ['us-east'], unavailable: out } } : {}) };
  } } } as any;
}
const boxes = (prefix: string, n: number, web = -1) => Array.from({ length: n }, (_, i) => ({ id: `sbx_${prefix}${i}`, name: i === web ? 'web' : `${prefix}-${i}` }));
const FILTERED = { paginated: 'true', limit: '200', name: 'web' };
/** What each request asked: the filter, or the offset of the search, and `all` for every region. */
const steps = (c: any) => c.asked.map((q: any) => (q.name ? 'name' : q.offset) + (q.regions ? ` ${q.regions}` : ''));

test('an API with the name filter answers in one request, however many sandboxes there are', async () => {
  const one = served({ list: boxes('eu', 6000, 5999), filters: true });
  expect([await resolveSandboxId(one, 'web'), one.asked]).toEqual(['sbx_eu5999', [FILTERED]]);
  const two = served({ list: boxes('eu', 300, 299), filters: true }, { list: boxes('us', 300, 299), filters: true });
  await expect(resolveSandboxId(two, 'web')).rejects.toThrow('2 sandboxes are named "web"');
  expect(steps(two)).toEqual(['name']);
});

test('an API from before the filter lists every sandbox, and the search finds the one', async () => {
  for (const n of [2, 300]) {
    const old = served({ list: boxes('eu', n, n - 1), filters: false });
    expect(await resolveSandboxId(old, 'web')).toBe(`sbx_eu${n - 1}`);
    expect(steps(old)).toEqual(['name', '0', ...(n > 200 ? ['200'] : [])]);
  }
  await expect(resolveSandboxId(served({ list: boxes('eu', 300), filters: false }), 'web')).rejects.toThrow('no sandbox named "web"');
  // The match is on its first page and a second one of the name is not: the page is not taken for the filter's answer.
  const twice = [{ id: 'sbx_a', name: 'web' }, ...boxes('eu', 250), { id: 'sbx_b', name: 'web' }];
  await expect(resolveSandboxId(served({ list: twice, filters: false }), 'web')).rejects.toThrow('2 sandboxes are named "web"');
  // Bare arrays, from before has_more: a full one may go on.
  const bare = { client: { get: async (_path: string, q: any) => boxes('eu', 201, 200).slice(Number(q.offset ?? 0)).slice(0, 200) } } as any;
  expect(await resolveSandboxId(bare, 'web')).toBe('sbx_eu200');
});

test('no rows and no more is an empty list even from an API that ignored the filter: no sandbox has the name', async () => {
  // Such an API lists every sandbox, so it answers no rows only when there are none. With one of any name it answers a row.
  const empty = served({ list: [], filters: false });
  await expect(resolveSandboxId(empty, 'web')).rejects.toThrow('no sandbox named "web"');
  expect(steps(empty)).toEqual(['name', 'name all']);
  const other = served({ list: boxes('eu', 1), filters: false });
  await expect(resolveSandboxId(other, 'web')).rejects.toThrow('no sandbox named "web"');
  expect(steps(other)).toEqual(['name', '0', 'name all', '0 all']);
  // No rows with more to come, with a total that counts some, or without saying, is not that.
  for (const unproven of [UNPROVEN, { rows: [], total: 1, has_more: false }, { rows: [], total: 0 }]) {
    const gap = { client: { get: async (_path: string, q: any) => (q.name ? unproven : { rows: [row('web')], total: 1, has_more: false }) } } as any;
    expect(await resolveSandboxId(gap, 'web')).toBe(SBX);
  }
});

test('one region with the filter and one without: the search runs, and finds the name in either', async () => {
  for (const [here, there] of [[true, false], [false, true]] as const) {
    for (const [webHere, webThere] of [[5, -1], [-1, 205]] as const) {
      const mixed = served({ list: boxes('eu', 210, webHere), filters: here }, { list: boxes('us', 210, webThere), filters: there });
      expect(await resolveSandboxId(mixed, 'web')).toBe(webHere < 0 ? 'sbx_us205' : 'sbx_eu5');
      expect(steps(mixed)).toEqual(['name', '0', '200', '400']);
    }
    const both = served({ list: boxes('eu', 210, 5), filters: here }, { list: boxes('us', 210, 205), filters: there });
    await expect(resolveSandboxId(both, 'web')).rejects.toThrow('2 sandboxes are named "web"');
  }
});

test('a region that is really down is down for the search too, and refuses the name', async () => {
  for (const web of [0, -1]) {
    const down = served({ list: boxes('eu', 3, web), filters: true }, { list: boxes('us', 3, 0), filters: true, down: true });
    await expect(resolveSandboxId(down, 'web')).rejects.toThrow('cannot tell which sandbox is "web": no answer from us-east');
    expect(steps(down)).toEqual(['name', '0']);
  }
});

test('a name found nowhere is looked for once more in every region, one whose grant was revoked too', async () => {
  for (const filters of [true, false]) {
    const left = served({ list: boxes('eu', 3), filters }, { list: boxes('us', 3, 1), filters, revoked: true });
    expect(await resolveSandboxId(left, 'web')).toBe('sbx_us1');
    expect(steps(left)).toEqual(filters ? ['name', 'name all'] : ['name', '0', 'name all', '0 all']);
  }
  const none = served({ list: boxes('eu', 3), filters: true }, { list: boxes('us', 3), filters: true, revoked: true });
  await expect(resolveSandboxId(none, 'web')).rejects.toThrow('no sandbox named "web"');
});

test('a region outside the normal list that is down stops only a name that was not found, and is named', async () => {
  const away = (web: number) => served({ list: boxes('eu', 3, web), filters: true }, { list: boxes('us', 3, 1), filters: true, revoked: true, down: true });
  const found = away(2);
  expect([await resolveSandboxId(found, 'web'), steps(found)]).toEqual(['sbx_eu2', ['name']]);
  await expect(resolveSandboxId(away(-1), 'web')).rejects.toThrow('no sandbox named "web" was found, but the search was incomplete: no answer from us-east');
});

test('a name the filter refuses is searched for: a long one without asking, another after its 400', async () => {
  const long = 'x'.repeat(64), list = [...boxes('eu', 2), { id: SBX, name: long }];
  const c = served({ list, filters: true });
  expect([await resolveSandboxId(c, long), steps(c)]).toEqual([SBX, ['0']]);
  const refusing = (status: number) => {
    const api = served({ list: boxes('eu', 2, 1), filters: true }), get = api.client.get;
    api.client.get = async (path: string, q: any) => { const r = await get(path, q); if (q.name) throw new ApiError(status, 'refused'); return r; };
    return api;
  };
  const bad = refusing(400);
  expect([await resolveSandboxId(bad, 'web'), steps(bad)]).toEqual(['sbx_eu1', ['name', '0']]);
  await expect(resolveSandboxId(refusing(403), 'web')).rejects.toThrow('refused');
});
