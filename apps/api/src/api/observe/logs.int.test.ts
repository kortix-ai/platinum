// The search over an app's saved logs, through the real route, a real Postgres
// and a real store that the test fills itself.
// Run: PT_INT_TELEMETRY_URL=… bun test src/api/observe/logs.int.test.ts
import { afterAll, beforeAll, expect, setDefaultTimeout, test } from 'bun:test';
import { encrypt } from '../../secrets';
import { haveStore } from '../../telemetry/testStore';
import type { LogRow } from '../../telemetry/rows';
import { DB_READY, intPg } from '../../test/integration';
import { Observed } from './fixture';
import { ANSWER_MAX, LOOK_MS, holdsSecret, redactLines, type LogLine, type LogSearch } from './logs';

setDefaultTimeout(60_000);
const READY = DB_READY && haveStore;
const storeTest = test.skipIf(!READY);
const pg = intPg(4);
const on = new Observed(pg);
beforeAll(async () => { if (READY) await on.up(); });
afterAll(async () => { if (READY) await on.down(); await pg.end(); });

const MIN = 60_000, HOUR = 60 * MIN, DAY = 24 * HOUR;
const VM = ['sbx_01A', 'sbx_01B'];
const row = (app: string, ms: number, pos: number, line: string, x: Partial<LogRow> = {}): LogRow => ({
  org_id: on.orgs[0]!, app_id: app, ts: new Date(ms).toISOString(), sandbox_id: VM[0], boot: 'b1', pos, release: 1, source: 'app', level: 'info', line, ...x,
});
const put = (rows: LogRow[]) => on.store.insert('logs', rows);
const search = async (app: string, params: Record<string, string | number> = {}, org?: string): Promise<LogSearch> => {
  const r = await on.get(`${app}/logs/search`, params, org);
  if (r.status !== 200) throw new Error(`${r.status} ${JSON.stringify(r.body)}`);
  return r.body;
};
/** Every page of a search, newest line first. */
async function all(app: string, params: Record<string, string | number> = {}): Promise<{ lines: LogLine[]; pages: number }> {
  const lines: LogLine[] = [];
  for (let pages = 1, cursor = ''; ; pages++) {
    const r = await search(app, { ...params, ...(cursor ? { cursor } : {}) });
    lines.push(...r.lines);
    if (!r.older) return { lines, pages };
    if (pages > 200) throw new Error('it never ends');
    cursor = r.older;
  }
}
const texts = (lines: LogLine[]) => lines.map((l) => l.text);

storeTest('newest first, over all VMs, with what each line is; lines of one millisecond in the order they were printed', async () => {
  const app = await on.app(), t = Date.now() - 5 * MIN;
  await put([
    row(app, t, 10, 'second'), row(app, t, 0, 'first'),
    row(app, t + 1, 0, 'from another VM', { sandbox_id: VM[1], release: 2, level: 'error', trace_id: 'ab'.repeat(16), cut_bytes: 7 }),
    row(app, t + 2, 0, 'deployed', { sandbox_id: '', boot: '', event_key: 'live:2', source: 'platform', release: 0, level: 'unknown' }),
  ]);
  const r = await search(app);
  expect(texts(r.lines)).toEqual(['deployed', 'from another VM', 'second', 'first']);
  expect(r.lines[1]).toEqual({ id: expect.stringMatching(/^\d+$/), t: new Date(t + 1).toISOString(), level: 'error', source: 'app', text: 'from another VM', vm: VM[1]!, release: 2, trace: 'ab'.repeat(16), cut: 7 });
  expect(r.lines[0]).toMatchObject({ source: 'platform', vm: null, release: null, level: 'info', trace: null, cut: 0 });
  expect([r.older, r.capped]).toEqual([null, []]);
  expect(new Date(r.kept_since).getTime()).toBe(Math.floor(Date.now() / DAY) * DAY - 7 * DAY);
});

storeTest('paging gives every line once, whatever the page and however many share a millisecond', async () => {
  const app = await on.app(), t = Date.now() - 50 * MIN, rows: LogRow[] = [];
  // 700 lines in 14 milliseconds, far apart, of two VMs.
  for (let i = 0; i < 700; i++) rows.push(row(app, t + Math.floor(i / 50) * 3 * MIN, i * 10, `line ${i}`, { sandbox_id: VM[i % 2] }));
  await put(rows);
  const want = new Set(rows.map((r) => r.line));
  for (const limit of [7, 50, 299, 1000]) {
    const { lines } = await all(app, { limit });
    expect([limit, lines.length, new Set(texts(lines)).size, new Set(lines.map((l) => l.id)).size]).toEqual([limit, 700, 700, 700]);
    expect(new Set(texts(lines))).toEqual(want);
    const at = lines.map((l) => l.t);
    expect(at).toEqual([...at].sort().reverse());
  }
}, 120_000);

storeTest('a line that was stored again, later too, is one line, at the time it was first read', async () => {
  const app = await on.app(), t = Date.now() - 40 * MIN, rows = Array.from({ length: 30 }, (_, i) => row(app, t + i, i * 10, `n${i}`));
  await put(rows);
  await put(rows.slice(5)); // sent twice
  await put(rows.slice(10).map((r) => ({ ...r, ts: new Date(t + 20 * MIN).toISOString() }))); // read again by another reader
  for (const limit of [4, 200]) expect(texts((await all(app, { limit })).lines)).toEqual(rows.map((r) => r.line).reverse());
  // First read before the range asked for: it is not of that range, though it was read again in it.
  expect((await search(app, { since: new Date(t + 10 * MIN).toISOString() })).lines).toEqual([]);
});

storeTest('a line read again within a day is one line, whatever the page it is on; after that it is one more', async () => {
  const app = await on.app(), hour = Math.floor(Date.now() / HOUR) * HOUR - 5 * DAY, at = (h: number, ms = 0) => hour + h * HOUR + ms;
  // Of a line in this hour, a copy from the start of the hour 24 hours before makes it the same line.
  await put([row(app, at(0, 5), 0, 'a'), row(app, at(24, 9 * MIN), 0, 'a'), row(app, at(0, 5), 10, 'b'), row(app, at(25), 10, 'b'),
    // Each of these within a day of the one before: one line, however long that goes on.
    ...[0, 20, 40, 60].map((h) => row(app, at(h, 7), 20, 'c')),
    ...Array.from({ length: 30 }, (_, i) => row(app, at(12 + i, 1), 100 + i, 'other'))]);
  const shown = [['b', at(25)], ['c', at(0, 7)], ['b', at(0, 5)], ['a', at(0, 5)]];
  for (const limit of [1, 7, 200]) {
    const { lines } = await all(app, { since: new Date(hour - HOUR).toISOString(), limit });
    expect([limit, lines.filter((l) => l.text !== 'other').map((l) => [l.text, Date.parse(l.t)])]).toEqual([limit, shown]);
    expect(new Set(lines.filter((l) => l.text === 'b').map((l) => l.id)).size).toBe(1);
  }
});

storeTest('it looks as far back as was asked, and says so; "last hour" does not slide while someone pages', async () => {
  const app = await on.app(), now = Date.now();
  await put([row(app, now - 5 * DAY, 0, 'days ago'), row(app, now - 59 * MIN, 10, 'an hour ago'), row(app, now - MIN, 20, 'now')]);
  const first = await search(app, { limit: 1 });
  expect(texts(first.lines)).toEqual(['now']);
  await put([row(app, Date.now(), 30, 'after the first page')]);
  const next = await search(app, { limit: 5, cursor: first.older! });
  expect([texts(next.lines), next.older]).toEqual([['an hour ago'], null]);
  expect(Math.abs(new Date(next.searched_to).getTime() - (now - HOUR))).toBeLessThan(5_000);
  expect(texts((await search(app, { since: new Date(now - 6 * DAY).toISOString() })).lines)).toContain('days ago');
});

storeTest('events of one moment, said of the app and not of a VM, are each a line', async () => {
  const app = await on.app(), t = Date.now() - MIN;
  await put(['a', 'b', 'c'].map((k) => row(app, t, 0, k, { sandbox_id: '', boot: '', event_key: k, source: 'platform' })));
  expect(texts((await all(app, { limit: 1 })).lines)).toEqual(['c', 'b', 'a']);
});

storeTest('nothing older than what is kept, though the store has not dropped it yet', async () => {
  const app = await on.app(), kept = Math.floor(Date.now() / DAY) * DAY - 7 * DAY;
  await on.store.owner(`SYSTEM STOP TTL MERGES ${on.store.database}.app_logs`);
  await put([row(app, kept - 1000, 0, 'too old'), row(app, kept + 1000, 10, 'kept')]);
  expect(texts((await all(app, { since: new Date(Date.now() - 20 * DAY).toISOString() })).lines)).toEqual(['kept']);
});

storeTest('the filters: text in any case and as it is written, level, VM, release and trace', async () => {
  const app = await on.app(), t = Date.now() - MIN, trace = '0123456789abcdef'.repeat(2);
  await put([
    row(app, t, 0, 'Payment FAILED for 100%_x', { level: 'error' }), row(app, t, 1, 'slow', { level: 'warn', release: 3 }),
    row(app, t, 2, 'plain', { level: 'unknown' }), row(app, t, 3, 'chatty', { level: 'debug', sandbox_id: VM[1] }),
    row(app, t, 4, 'Größe\tcouldn\'t \\n', { trace_id: trace }),
  ]);
  const found = async (p: Record<string, string | number>) => texts((await search(app, p)).lines).sort();
  expect(await found({ q: 'payment failed' })).toEqual(['Payment FAILED for 100%_x']);
  expect(await found({ q: '0%_X' })).toEqual(['Payment FAILED for 100%_x']);
  expect(await found({ q: 'GRÖSSE' })).toEqual([]);
  expect(await found({ q: "GRÖßE\tcouldn't \\n" })).toEqual(['Größe\tcouldn\'t \\n']);
  expect(await found({ q: trace.toUpperCase() })).toEqual(['Größe\tcouldn\'t \\n']);
  expect(await found({ q: VM[1]! })).toEqual(['chatty']);
  expect(await found({ level: 'error' })).toEqual(['Payment FAILED for 100%_x']);
  expect(await found({ level: 'warn,error' })).toEqual(['Payment FAILED for 100%_x', 'slow']);
  // Every line has one of the three levels.
  expect(await found({ level: 'info' })).toEqual(['Größe\tcouldn\'t \\n', 'chatty', 'plain']);
  expect(await found({ release: 3 })).toEqual(['slow']);
  expect(await found({ vm: VM[1]! })).toEqual(['chatty']);
  expect(await found({ trace })).toEqual(['Größe\tcouldn\'t \\n']);
});

storeTest('another organization sees nothing of it: not by the app, a cursor, or the same id in its own', async () => {
  const [mine, theirs] = on.orgs as [string, string], app = await on.app(), other = await on.app(theirs);
  await put([...Array(5).keys()].map((i) => row(app, Date.now() - MIN + i, i, `private ${i}`)));
  expect((await on.get(`${app}/logs/search`, {}, theirs)).status).toBe(404);
  const { older } = await search(app, { limit: 1 });
  expect((await search(other, { cursor: older! }, theirs)).lines).toEqual([]);
  // A row that names this organization's app under another one is not this one's.
  await put([{ ...row(app, Date.now() - MIN, 99, 'forged'), org_id: theirs }]);
  expect(texts((await search(app)).lines)).not.toContain('forged');
  expect((await on.get(`${app}/logs/search`, {}, mine)).status).toBe(200);
});

storeTest('a secret added since a line was stored is not shown, and cannot be searched for', async () => {
  const app = await on.app(undefined, { KEY: { secret: encrypt('hunter2-hunter2') }, PIN: { secret: encrypt('xyzw') } });
  await put([row(app, Date.now() - MIN, 0, 'key is hunter2-hunter2 ok'), row(app, Date.now() - MIN, 1, 'pin xyzw'), row(app, Date.now() - MIN, 2, 'fine')]);
  expect(texts((await search(app)).lines)).toEqual(['fine', 'pin [REDACTED]', 'key is [REDACTED] ok']);
  for (const q of ['hunter2-hunter2', 'hunter2-h', 'nter2-hu', 'xyzw', 'xyz']) {
    const r = await search(app, { q });
    expect([q, r.lines, r.older]).toEqual([q, [], null]);
  }
  expect(texts((await search(app, { q: 'key is' })).lines)).toEqual(['key is [REDACTED] ok']);
});

storeTest('of a line that is not shown an answer tells nothing: every page is as if it had not been stored', async () => {
  const env = { KEY: { secret: encrypt('hunter-found-it-SEKRET') } }, app = await on.app(undefined, env), without = await on.app(undefined, env);
  const until = Date.now() - MIN, t = until - 5 * MIN, long = 'x'.repeat(16_000);
  const some = (of: string) => [
    ...Array.from({ length: 45 }, (_, i) => row(of, t + i * 1_000, i, `${i} is found ${i < 40 ? long : ''}`)),
    row(of, t - 2 * HOUR, 90, 'is found too'), row(of, t - 2 * HOUR, 91, 'something else'),
  ];
  // Around them, at the same moments, more than one question returns, and more text than one answer holds.
  const hidden = Array.from({ length: 700 }, (_, i) => row(app, t + (i % 90) * 500, 1000 + i, `${i < 60 ? long : ''} with hunter-found-it-SEKRET`));
  await put([...some(app), ...some(without), ...hidden, row(app, t - 3 * HOUR, 5000, 'hunter-found-it-SEKRET')]);
  const range = { since: new Date(until - DAY).toISOString(), until: new Date(until).toISOString() };
  const pages = async (of: string, params: Record<string, string | number>) => {
    const all = [];
    for (let p = params; ;) { const r = await search(of, p); all.push({ ...r, lines: r.lines.map((l) => [l.id, l.text.length]) }); if (!r.older) return all; p = { ...params, cursor: r.older }; delete (p as any).since; delete (p as any).until; }
  };
  for (const p of [{ q: 'found', limit: 1000 }, { q: 'found', limit: 45 }, { q: 'found', limit: 7 }, { q: 'found', limit: 45, level: 'info' }, { q: 'found-it', limit: 1 }, { q: 'found-it-S' }, { q: 'too', limit: 1 }] as Record<string, string | number>[]) {
    const as = await pages(without, { ...range, ...p });
    expect([p, await pages(app, { ...range, ...p })]).toEqual([p, as]);
    if (p.q === 'found') expect(as.flatMap((r) => r.lines)).toHaveLength(46);
  }
});

storeTest('a line is not found by the words that stand for what was taken out of it', async () => {
  const app = await on.app(undefined, { KEY: { secret: encrypt('impact-of-secrets') } }), unread = await on.app(undefined, { KEY: { secret: 'no key opens this' } });
  await put([row(app, Date.now() - MIN, 0, 'key impact-of-secrets'), row(app, Date.now() - MIN, 1, 'was [REDACTED] before'), row(unread, Date.now() - MIN, 2, 'the credential of this app')]);
  expect(texts((await search(app, { q: 'act' })).lines)).toEqual(['was [REDACTED] before']);
  expect((await search(unread)).lines).toHaveLength(1);
  expect((await search(unread, { q: 'credential' })).lines).toEqual([]);
});

storeTest('an answer stays under 512 KiB, and the next page goes on from there', async () => {
  const app = await on.app(), t = Date.now() - MIN;
  await put(Array.from({ length: 300 }, (_, i) => row(app, t + i, i, `${i} ${'x'.repeat(16_000)}`)));
  const r = await on.get(`${app}/logs/search`, { limit: 1000 });
  const size = JSON.stringify(r.body).length;
  expect(size).toBeLessThan(ANSWER_MAX + 2_000);
  expect(size).toBeGreaterThan(ANSWER_MAX - 20_000);
  const { lines, pages } = await all(app, { limit: 1000 });
  expect([lines.length, new Set(lines.map((l) => l.id)).size, pages]).toEqual([300, 300, 10]);
});

storeTest('a line whose first copy is from before what is kept is shown by its later one', async () => {
  const app = await on.app(), kept = Math.floor(Date.now() / DAY) * DAY - 7 * DAY;
  await on.store.owner(`SYSTEM STOP TTL MERGES ${on.store.database}.app_logs`);
  await put([row(app, kept - HOUR, 0, 'read twice'), row(app, kept + HOUR, 0, 'read twice'), row(app, kept - HOUR, 9, 'only before')]);
  const r = await all(app, { since: new Date(kept - DAY).toISOString() });
  expect(r.lines.map((l) => [l.text, l.t])).toEqual([['read twice', new Date(kept + HOUR).toISOString()]]);
});

storeTest('a store that is slow all along is one that is not there, within the time of one answer', async () => {
  const app = await on.app();
  await search(app);
  // Each answer alone is quick enough.
  await on.through(() => Bun.sleep(2_500), async () => {
    const t = Date.now(), r = await on.get(`${app}/logs/search`);
    expect([r.status, r.body.code]).toEqual([503, 'telemetry_unavailable']);
    expect(Date.now() - t).toBeLessThan(LOOK_MS.max + 1_000);
  });
});

storeTest('lines that JSON makes six times as long still fit the answers of the store', async () => {
  const app = await on.app(), t = Date.now() - MIN;
  await put(Array.from({ length: 40 }, (_, i) => row(app, t + i, i, `${i}${'\u0001'.repeat(16_000)}`)));
  const { lines } = await all(app, { limit: 1000 });
  expect([lines.length, new Set(lines.map((l) => l.id)).size]).toEqual([40, 40]);
});

storeTest('out of time after some lines, it answers those and where to go on', async () => {
  const app = await on.app(), now = Date.now(), since = new Date(now - 6 * HOUR).toISOString();
  await put([row(app, now - 3 * HOUR, 0, 'three hours ago'), row(app, now - MIN, 9, 'now')]);
  let older = '';
  // What was left out, the newest lines, and whether they were there before.
  await on.through((_, n) => n < 3 ? undefined : Bun.sleep(10_000), async () => {
    const t = Date.now(), r = await search(app, { since });
    expect(Date.now() - t).toBeLessThan(LOOK_MS.max + 1_000);
    expect(texts(r.lines)).toEqual(['now']);
    expect(Date.parse(r.searched_to)).toBeWithin(now - 16 * MIN, now - 14 * MIN);
    older = r.older!;
  });
  expect(texts((await search(app, { cursor: older })).lines)).toEqual(['three hours ago']);
});

storeTest('too much for one question is asked for in smaller ones', async () => {
  const app = await on.app(), t = Date.now() - 14 * MIN;
  await put(Array.from({ length: 150 }, (_, i) => row(app, t + i * 5_000, i, `n${i}`)));
  const asked: string[] = [];
  await on.through((p) => {
    if (!p.has('param_limit')) return;
    const seconds = Number(p.get('param_at')) - Number(p.get('param_from'));
    asked.push(`${p.get('param_limit')} in ${Math.round(seconds)} s`);
    return seconds > 300 ? Observed.tooBroad('reads') : Number(p.get('param_limit')) > 40 ? Observed.tooBroad('answers') : undefined;
  }, async () => {
    const r = await all(app);
    expect([asked.slice(0, 4), r.lines.length, new Set(texts(r.lines)).size]).toEqual([['120 in 900 s', '120 in 225 s', '60 in 225 s', '30 in 225 s'], 150, 150]);
  });
  // And one that is too much however little it asks for says so.
  await on.through((p) => p.has('param_limit') ? Observed.tooBroad('reads') : undefined, async () => {
    const r = await on.get(`${app}/logs/search`);
    expect([r.status, r.body.code]).toEqual([400, 'too_broad']);
  });
});

storeTest('over its day, it says since when and how much was left out of the time asked for, each count once', async () => {
  const app = await on.app(), today = Math.floor(Date.now() / DAY) * DAY, minute = Math.floor((Date.now() - 2 * MIN) / MIN) * MIN;
  const usage = { org_id: on.orgs[0], app_id: app, minute: new Date(minute).toISOString(), signal: 'logs' as const, writer: 'w', flush: 1 };
  const rows = [{ ...usage, app_id: await on.app(), reason: 'app_day', rows: 0, bytes: 9999, row: 3 }, { ...usage, reason: 'app_day', rows: 0, bytes: 1000, row: 0 }, { ...usage, reason: 'stored', rows: 5, bytes: 9, row: 1 }, { ...usage, reason: 'org_day', rows: 0, bytes: 50, row: 2 }];
  await on.store.insert('usage', rows);
  await on.store.insert('usage', rows);
  const iso = (t: number) => new Date(t).toISOString(), ends = Math.floor(minute / DAY) * DAY + DAY;
  expect((await search(app)).capped).toEqual([{ since: iso(minute), until: iso(ends), bytes: 1050 }]);
  expect((await search(app, { since: iso(minute - HOUR), until: iso(minute - 1) })).capped).toEqual([]);
  // One day over its limit does not make another one short.
  const then = today - 2 * DAY + 5 * HOUR;
  await on.store.insert('usage', [{ ...usage, minute: iso(then), reason: 'app_day', rows: 0, bytes: 7, flush: 2, row: 0 }]);
  expect((await search(app, { since: iso(then - HOUR), until: iso(then + HOUR) })).capped).toEqual([{ since: iso(then), until: iso(today - DAY), bytes: 7 }]);
  // Two days of a week, and the day between them had all its lines; two days that follow each other are one time.
  expect((await search(app, { since: iso(then - DAY) })).capped).toEqual([{ since: iso(then), until: iso(today - DAY), bytes: 7 }, { since: iso(minute), until: iso(ends), bytes: 1050 }]);
  await on.store.insert('usage', [{ ...usage, minute: iso(today - DAY), reason: 'app_day', rows: 0, bytes: 1, flush: 3, row: 0 }]);
  expect((await search(app, { since: iso(then - DAY), until: iso(today - 1) })).capped).toEqual([{ since: iso(then), until: iso(today), bytes: 8 }]);
});

storeTest('what it cannot read it refuses: a wrong or unknown parameter, a cursor it did not make', async () => {
  const app = await on.app(), iso = (ago: number) => new Date(Date.now() - ago).toISOString();
  const forged = (v: unknown) => Buffer.from(JSON.stringify(v)).toString('base64url');
  for (const p of [
    { levels: 'error' }, { level: 'fatal' }, { level: '' }, { limit: 0 }, { limit: 1001 }, { q: 'x'.repeat(257) }, { vm: "x' OR 1" }, { release: '#4' }, { trace: 'abc' },
    { since: 'yesterday' }, { since: iso(HOUR), until: iso(2 * HOUR) }, { since: iso(32 * DAY) }, { cursor: 'x' }, { cursor: forged({ s: 0, u: 1, p: [1, 'a', 'b', '-1', ''] }) }, { cursor: forged({ s: 0, u: 1, p: [1, 'a', 'b', '1', ''], org: 'x' }) },
  ]) expect([p, (await on.get(`${app}/logs/search`, p as any)).status]).toEqual([p, 400]);
});

storeTest('a cursor of a time no search has is refused before the store is asked', async () => {
  const app = await on.app(), now = Date.now(), at = (s: number, u: number, ms: number) => Buffer.from(JSON.stringify({ s, u, p: [ms, '', '', '0', ''] })).toString('base64url');
  await put([row(app, now - 5 * MIN, 0, 'here')]);
  let asked = 0;
  await on.through(() => { asked++; }, async () => {
    const far = Date.UTC(2100, 0, 1);
    for (const cursor of [
      at(0, far, far), at(now - HOUR, far, now), at(now - HOUR, now, far), at(now - HOUR, now + 2 * MIN, now), at(now - HOUR, now, now + 2),
      at(now, now - HOUR, now), at(now - HOUR, now, now - 2 * HOUR), at(now - 32 * DAY, now, now),
    ]) expect([cursor, (await on.get(`${app}/logs/search`, { cursor })).status]).toEqual([cursor, 400]);
    expect(asked).toBe(0);
    // Those it makes, also on a server whose clock is a little ahead, and one that was left open for long.
    expect(texts((await search(app, { cursor: at(now - HOUR, now + 30_000, now + 30_001) })).lines)).toEqual(['here']);
    expect((await search(app, { cursor: at(now - 60 * DAY, now - 40 * DAY, now - 50 * DAY) })).older).toBeNull();
  });
});

storeTest('an app id that no row can have is not found', async () => {
  for (const id of ['%00', 'app_%00', '%ff', "app_'%20OR%201"]) expect([id, (await on.get(`${id}/logs/search`)).status]).toEqual([id, 404]);
  expect((await on.get('%00')).status).toBe(404);
});

storeTest('a store that is down, slow or not there answers so, and says when to ask again', async () => {
  const app = await on.app(), was = process.env.PT_TELEMETRY_READ_URL;
  const ask = async () => { const r = await on.get(`${app}/logs/search`); return [r.status, r.body.code, r.headers.get('retry-after')]; };
  try {
    process.env.PT_TELEMETRY_READ_URL = 'http://r:r@127.0.0.1:1/telemetry';
    expect(await ask()).toEqual([503, 'telemetry_unavailable', '5']);
    const slow = Bun.serve({ port: 0, hostname: '127.0.0.1', idleTimeout: 60, fetch: () => new Promise<Response>(() => {}) });
    process.env.PT_TELEMETRY_READ_URL = `http://r:r@127.0.0.1:${slow.port}/telemetry`;
    const t0 = Date.now();
    expect(await ask()).toEqual([503, 'telemetry_unavailable', '5']);
    expect(Date.now() - t0).toBeLessThan(8_000);
    await slow.stop(true);
    delete process.env.PT_TELEMETRY_READ_URL;
    expect(await ask()).toEqual([404, 'telemetry_off', null]);
  } finally { process.env.PT_TELEMETRY_READ_URL = was; }
});

test('lines are cleaned in one pass, and stay as many as they were', () => {
  const key = '-----BEGIN KEY-----\nabcdefghijkl\n}\n-----END KEY-----';
  expect(redactLines(['a abcdefghijkl b', '}', '', '-----BEGIN KEY-----'], [key])).toEqual(['a [REDACTED] b', '}', '', '[REDACTED]']);
  expect(redactLines(['x ab y', 'cab'], ['ab'])).toEqual(['x [REDACTED] y', 'cab']);
  expect(holdsSecret('order 12', ['tok-123456'])).toBe(false);
  expect(holdsSecret('is tok-123456 it', ['tok-123456\n'])).toBe(true);
  expect(holdsSecret('tok-12', ['tok-123456'])).toBe(false);
});
