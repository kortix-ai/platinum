// Counting an app's saved lines, through the real route, a real Postgres and a real store that the test fills itself.
// Run: PT_INT_TELEMETRY_URL=… bun test src/api/observe/logSummary.int.test.ts
import { afterAll, beforeAll, expect, setDefaultTimeout, test } from 'bun:test';
import { encrypt } from '../../secrets';
import { haveStore } from '../../telemetry/testStore';
import type { LogRow } from '../../telemetry/rows';
import { DB_READY, intPg } from '../../test/integration';
import { Observed } from './fixture';
import { BUCKETS_MAX, bucketsOf, type LogSummary } from './logSummary';

setDefaultTimeout(60_000);
const READY = DB_READY && haveStore;
const storeTest = test.skipIf(!READY);
const pg = intPg(4);
const on = new Observed(pg);
beforeAll(async () => { if (READY) await on.up(); });
afterAll(async () => { if (READY) await on.down(); await pg.end(); });

const MIN = 60_000, HOUR = 60 * MIN, DAY = 24 * HOUR;
const VM = ['sbx_01A', 'sbx_01B'];
const row = (app: string, ms: number, pos: number, x: Partial<LogRow> = {}): LogRow => ({
  org_id: on.orgs[0]!, app_id: app, ts: new Date(ms).toISOString(), sandbox_id: VM[0], boot: 'b1', pos, release: 1, source: 'app', level: 'info', line: `line ${pos}`, ...x,
});
const put = (rows: LogRow[]) => on.store.insert('logs', rows);
const summary = async (app: string, params: Record<string, string | number> = {}): Promise<LogSummary> => {
  const r = await on.get(`${app}/logs/summary`, params);
  if (r.status !== 200) throw new Error(`${r.status} ${JSON.stringify(r.body)}`);
  return r.body;
};
const sums = (s: LogSummary) => (['info', 'warn', 'error'] as const).map((l) => s.buckets.reduce((n, b) => n + b[l], 0));

test('a time has as many buckets as fit, whole ones, from its start to its end', () => {
  const now = 1_700_000_123_456;
  for (const span of [MIN, 5 * MIN, HOUR, 6 * HOUR, DAY, 7 * DAY, 31 * DAY]) {
    const { step, starts } = bucketsOf(now - span, now);
    expect([span, starts.length <= BUCKETS_MAX, starts.length >= (span === MIN ? 4 : 15)]).toEqual([span, true, true]);
    expect(starts[0]! * 1000).toBeLessThanOrEqual(now - span);
    expect((starts.at(-1)! + step) * 1000).toBeGreaterThan(now);
    expect(starts.every((s) => s % step === 0)).toBe(true);
  }
});

storeTest('each line counts once, at its level and in its time, however often it was stored', async () => {
  const app = await on.app(), at = Date.now() - 40 * MIN, rows = [
    ...Array.from({ length: 500 }, (_, i) => row(app, at, i, { level: (['unknown', 'debug', 'info', 'warn', 'error'] as const)[i % 5] })),
    ...Array.from({ length: 30 }, (_, i) => row(app, at + 10 * MIN, 1000 + i, { level: 'error', sandbox_id: VM[1], release: 2 })),
  ];
  await put(rows);
  await put(rows.slice(100));
  // Another app of the same organization: neither its lines nor its VM.
  await put([row(await on.app(), at, 0, { sandbox_id: 'sbx_01C' })]);
  const r = await summary(app);
  expect([sums(r), r.total]).toEqual([[300, 100, 130], 530]);
  const full = r.buckets.filter((b) => b.info + b.warn + b.error);
  expect(full.map((b) => [b.info, b.warn, b.error])).toEqual([[300, 100, 100], [0, 0, 30]]);
  expect(new Date(full[0]!.t).getTime()).toBe(Math.floor(at / (r.step_s * 1000)) * r.step_s * 1000);
  expect(r.vms).toEqual([{ id: VM[1]!, release: 2, last_at: new Date(at + 10 * MIN).toISOString() }, { id: VM[0]!, release: 1, last_at: new Date(at).toISOString() }]);
});

storeTest('a line read again later counts once, when it was first read, as the search shows it', async () => {
  const app = await on.app(), now = Date.now(), at = now - 50 * MIN, levels = ['info', 'warn', 'error'] as const;
  const rows = Array.from({ length: 300 }, (_, i) => row(app, at + Math.floor(i / 100) * 10 * MIN, i * 80, { level: levels[i % 3] }));
  // What the platform says has no place in a file: each is told by its key.
  const said = Array.from({ length: 4 }, (_, i) => row(app, at, 0, { event_key: `e${i}`, source: 'platform', sandbox_id: '' }));
  await put([...rows, ...said]);
  // Another reader takes over: once from the start, 25 minutes later, and once more from the middle.
  await put([...rows, ...said].map((r, i) => ({ ...r, ts: new Date(at + 25 * MIN + i).toISOString() })));
  await put(rows.slice(150).map((r, i) => ({ ...r, ts: new Date(at + 45 * MIN + i).toISOString() })));
  // First read before the time asked for, and again in it: it is not of that time.
  await put([-20 * HOUR, 5 * MIN].map((ms) => row(app, at + ms, 90_000)));
  const lines = [], since = new Date(at - MIN).toISOString();
  for (let p: Record<string, string | number> = { since, limit: 1000 }; ;) { const r = (await on.get(`${app}/logs/search`, p)).body; lines.push(...r.lines); if (!r.older) break; p = { limit: 1000, cursor: r.older }; }
  expect(lines).toHaveLength(304);
  const r = await summary(app, { since });
  expect([r.total, sums(r)]).toEqual([304, [104, 100, 100]]);
  for (const [i, b] of r.buckets.entries()) {
    const to = r.buckets[i + 1]?.t ?? '9', shown = lines.filter((l: any) => l.t >= b.t && l.t < to);
    expect([b.t, b.info, b.warn, b.error]).toEqual([b.t, ...levels.map((v) => shown.filter((l: any) => l.level === v).length)]);
  }
  for (const f of [{ level: 'error' }, { vm: VM[0]! }, { q: 'line 80' }] as Record<string, string>[]) {
    const n = await summary(app, { since, ...f });
    expect([f, n.total]).toEqual([f, (await on.get(`${app}/logs/search`, { since, limit: 1000, ...f })).body.lines.length]);
  }
});

storeTest('lines read again after minutes or after days are counted as the search shows them, in every bucket', async () => {
  const app = await on.app(), until = Date.now() - MIN, levels = ['info', 'warn', 'error'] as const;
  let seed = 7;
  const any = (n: number) => (seed = (seed * 48_271) % 2_147_483_647) % n;
  const rows = Array.from({ length: 600 }, (_, pos) => {
    const copies = [until - any(6 * DAY)];
    for (let n = any(4); n > 0; n--) copies.push(copies.at(-1)! + any([10 * MIN, 5 * HOUR, 3 * DAY][any(3)]!));
    return copies.filter((ms) => ms <= until).map((ms) => row(app, ms, pos, { level: levels[pos % 3], sandbox_id: VM[pos % 2] }));
  }).flat();
  await put(rows);
  const iso = (ms: number) => new Date(ms).toISOString(), totals = [];
  for (const span of [5 * HOUR, 30 * HOUR, 3 * DAY + 7 * MIN, 6 * DAY + HOUR]) {
    const range = { since: iso(until - span), until: iso(until) }, lines: any[] = [];
    for (let p: Record<string, string | number> = { ...range, limit: 1000 }; ;) { const r = (await on.get(`${app}/logs/search`, p)).body; lines.push(...r.lines); if (!r.older) break; p = { limit: 1000, cursor: r.older }; }
    const r = await summary(app, range), shown = r.buckets.map((b, i) => { const to = r.buckets[i + 1]?.t ?? '9', of = lines.filter((l: any) => l.t >= b.t && l.t < to); return { t: b.t, ...Object.fromEntries(levels.map((v) => [v, of.filter((l: any) => l.level === v).length])) }; });
    expect([span, r.total, r.buckets]).toEqual([span, lines.length, shown as any]);
    totals.push(r.total);
  }
  // Some came again more than a day later, which is one more line; most that came again did not.
  expect(totals[3]! > 600 && totals[3]! < rows.length - 200).toBe(true);
});

storeTest('a time in which lines were left out is named, so that its empty buckets are not read as quiet', async () => {
  const app = await on.app(), other = await on.app(), minute = Math.floor((Date.now() - 50 * MIN) / MIN) * MIN, iso = (ms: number) => new Date(ms).toISOString();
  const lost = (of: string, ms: number, row: number, x: object = {}) => ({ org_id: on.orgs[0]!, app_id: of, minute: iso(ms), signal: 'logs' as const, reason: 'behind', rows: 3, bytes: 90, writer: 'w', flush: 1, row, ...x });
  expect((await summary(app)).missing).toEqual([]);
  await on.store.insert('usage', [
    lost(app, minute, 0), lost(app, minute + MIN, 1, { reason: 'app_day', rows: 0 }), lost(app, minute + 2 * MIN, 2), lost(app, minute + 20 * MIN, 3),
    // Not these: stored, of requests, of another app, from before.
    lost(app, minute + 30 * MIN, 4, { reason: 'stored' }), lost(app, minute + 31 * MIN, 5, { signal: 'requests' }), lost(other, minute + 32 * MIN, 6), lost(app, minute - HOUR, 7),
  ]);
  const r = await summary(app);
  expect(r.missing).toEqual([{ since: iso(minute), until: iso(minute + 3 * MIN) }, { since: iso(minute + 20 * MIN), until: iso(minute + 21 * MIN) }]);
  expect([r.total, sums(r)]).toEqual([0, [0, 0, 0]]);
  expect((await summary(app, { since: iso(minute + 30_000), until: iso(minute + 90_000) })).missing).toEqual([{ since: iso(minute + 30_000), until: iso(minute + 90_000) }]);
  // Hours apart within one bucket are two times, not all of the hours between them.
  const day = Math.floor(Date.now() / DAY) * DAY - 5 * DAY, far = await on.app();
  await on.store.insert('usage', [lost(far, day + HOUR, 8), lost(far, day + 3 * HOUR, 9)]);
  const days = await summary(far, { since: iso(day - DAY) });
  expect([days.step_s, days.missing]).toEqual([4 * 3600, [day + HOUR, day + 3 * HOUR].map((ms) => ({ since: iso(ms), until: iso(ms + MIN) }))]);
});

storeTest('an answer names at most 100 such times: past that the closest are one', async () => {
  const app = await on.app(), start = Math.floor(Date.now() / MIN) * MIN - 12 * HOUR, iso = (ms: number) => new Date(ms).toISOString();
  // 130 single minutes: the first 41 two minutes apart, the others five.
  const at = Array.from({ length: 130 }, (_, i) => start + (2 * Math.min(i, 40) + 5 * Math.max(0, i - 40)) * MIN);
  await on.store.insert('usage', at.map((ms, row) => ({ org_id: on.orgs[0]!, app_id: app, minute: iso(ms), signal: 'logs' as const, reason: 'behind', rows: 1, bytes: 9, writer: 'w', flush: 1, row })));
  const { missing } = await summary(app, { since: iso(start - HOUR) });
  // One is kept for what is not stored yet.
  expect(missing).toEqual([...at.slice(0, 9).map((ms) => [ms, ms]), [at[9]!, at[40]!], ...at.slice(41).map((ms) => [ms, ms])].map(([a, b]) => ({ since: iso(a!), until: iso(b! + MIN) })));
  expect(missing).toHaveLength(99);
});

storeTest('it counts what the search finds with the same filters, and names the other VMs too', async () => {
  const app = await on.app(), t = Date.now() - 5 * MIN;
  await put(Array.from({ length: 90 }, (_, i) => row(app, t + i, i, { line: i % 3 ? 'plain' : 'Payment failed', level: i % 2 ? 'warn' : 'info', sandbox_id: VM[i % 2], release: 1 + (i % 2) })));
  for (const f of [{}, { q: 'payment' }, { level: 'warn' }, { level: 'warn,error', q: 'PLAIN' }, { vm: VM[1]! }, { release: 2 }, { q: 'nowhere' }] as Record<string, string | number>[]) {
    const found = await on.get(`${app}/logs/search`, { ...f, limit: 1000 });
    expect([f, (await summary(app, f)).total]).toEqual([f, found.body.lines.length]);
  }
  expect((await summary(app, { vm: VM[1]! })).vms.map((v) => v.id).sort()).toEqual(VM);
});

storeTest('of an app that has a secret a search by text is not counted, and that tells nothing of the text', async () => {
  const PIN = { secret: encrypt('hunterSEKRET42xyz') }, until = new Date().toISOString();
  const [app, short, unread, plain] = [await on.app(undefined, { PIN }), await on.app(undefined, { PIN: { secret: encrypt('7q') } }), await on.app(undefined, { PIN: { secret: 'no key opens this' } }), await on.app(undefined, { MODE: 'hunterSEKRET42xyz' })];
  await put([app, short, unread, plain].flatMap((of) => [row(of, Date.now() - MIN, 0, { line: 'connecting with hunterSEKRET42xyz 7q' }), row(of, Date.now() - 30_000, 1, { level: 'error', sandbox_id: VM[1] })]));
  for (const of of [app, short, unread]) {
    const said: LogSummary[] = [];
    for (const q of ['hunterSE', 'hunterSQ', 'hunterSEKRET42xyz', '7q', 'line']) said.push(await summary(of, { q, until }));
    expect(said[0]).toMatchObject({ not_counted: expect.stringContaining('secrets'), total: null, buckets: [], vms: [{ id: VM[1]! }, { id: VM[0]! }] });
    for (const s of said) expect(s).toEqual(said[0]!);
    const all = await summary(of, { until }), errors = await summary(of, { level: 'error', until });
    expect([all.not_counted, all.total, errors.not_counted, errors.total, errors.vms.map((v) => v.id)]).toEqual([null, 2, null, 1, [VM[1]!]]);
  }
  const told = await summary(plain, { q: 'hunterSE', until });
  expect([told.not_counted, told.total]).toEqual([null, 1]);
});

storeTest('nothing of another organization, from before what is kept, or what it cannot read it refuses', async () => {
  const [, theirs] = on.orgs as [string, string], app = await on.app(), kept = Math.floor(Date.now() / DAY) * DAY - 7 * DAY;
  await on.store.owner(`SYSTEM STOP TTL MERGES ${on.store.database}.app_logs`);
  await put([row(app, kept - 1000, 0), row(app, kept + 1000, 1), row(app, Date.now() - MIN, 2), { ...row(app, Date.now() - MIN, 3), org_id: theirs }]);
  const month = { since: new Date(Date.now() - 30 * DAY).toISOString() };
  expect((await summary(app, month)).total).toBe(2);
  expect((await on.get(`${app}/logs/summary`, {}, theirs)).status).toBe(404);
  for (const p of [{ limit: 5 }, { levl: 'error' }, { cursor: 'x' }, { since: 'x' }] as Record<string, string | number>[]) expect([p, (await on.get(`${app}/logs/summary`, p)).status]).toEqual([p, 400]);
});

storeTest('no store and a store that is down', async () => {
  const app = await on.app(), was = process.env.PT_TELEMETRY_READ_URL;
  try {
    process.env.PT_TELEMETRY_READ_URL = 'http://r:r@127.0.0.1:1/telemetry';
    expect((await on.get(`${app}/logs/summary`)).body.code).toBe('telemetry_unavailable');
    delete process.env.PT_TELEMETRY_READ_URL;
    expect((await on.get(`${app}/logs/summary`)).body.code).toBe('telemetry_off');
  } finally { process.env.PT_TELEMETRY_READ_URL = was; }
});
