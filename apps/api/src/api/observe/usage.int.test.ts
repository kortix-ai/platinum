// What is kept of an app and what was left out, through the real route, a real
// Postgres and a real store that the test fills itself.
// Run: PT_INT_TELEMETRY_URL=… bun test src/api/observe/usage.int.test.ts
import { afterAll, beforeAll, expect, setDefaultTimeout, test } from 'bun:test';
import { DAY } from '../../telemetry/limits';
import type { UsageRow } from '../../telemetry/rows';
import { haveStore } from '../../telemetry/testStore';
import { DB_READY, intPg } from '../../test/integration';
import { Observed } from './fixture';
import type { AppTelemetry } from './usage';

setDefaultTimeout(60_000);
const READY = DB_READY && haveStore;
const storeTest = test.skipIf(!READY);
const pg = intPg(4);
const on = new Observed(pg);
beforeAll(async () => { if (READY) await on.up(); });
afterAll(async () => { if (READY) await on.down(); await pg.end(); });

const DAY_MS = 86_400_000, midnight = () => Math.floor(Date.now() / DAY_MS) * DAY_MS, iso = (ms: number) => new Date(ms).toISOString();
let flush = 0;
const row = (app: string, ms: number, x: Partial<UsageRow>, org = on.orgs[0]!) => ({ org_id: org, app_id: app, minute: iso(ms), signal: 'logs' as const, reason: 'stored', rows: 0, bytes: 0, writer: 'w', flush: ++flush, row: 0, ...x });
const read = async (app: string, org?: string) => {
  const r = await on.get(`${app}/telemetry`, {}, org);
  if (r.status !== 200) throw new Error(`${r.status} ${JSON.stringify(r.body)}`);
  const { day, signals } = r.body as AppTelemetry;
  return { day, of: Object.fromEntries(signals.map((s) => [s.signal, s])) };
};

storeTest('what an app and its organization stored today, a row stored twice once, and nothing of yesterday', async () => {
  const app = await on.app(), other = await on.app(), t = midnight();
  const twice = row(app, t, { rows: 10, bytes: 1000 });
  await on.store.insert('usage', [twice, row(app, t + 60_000, { rows: 5, bytes: 500 }), row(other, t, { rows: 1, bytes: 7 }), row(app, t - 60_000, { rows: 99, bytes: 99 }), row(app, t, { signal: 'requests', rows: 3, bytes: 30 })]);
  await on.store.insert('usage', [twice]);
  const { day, of } = await read(app);
  expect(day).toEqual({ since: iso(t), until: iso(t + DAY_MS) });
  expect(of.logs).toEqual({ signal: 'logs', kept_days: 7, kept_since: iso(t - 7 * DAY_MS), stored: { app: { rows: 15, bytes: 1500 }, org: { rows: 16, bytes: 1507 } }, limit: DAY.logs, left_out: [], resumes_at: null });
  expect(of.requests).toMatchObject({ kept_days: 31, stored: { app: { rows: 3, bytes: 30 } } });
  expect(of.samples).toMatchObject({ stored: { app: { rows: 0, bytes: 0 }, org: { rows: 0, bytes: 0 } }, left_out: [], resumes_at: null });
});

storeTest('a key that is bound to the app is told of that app, and not what the organization stored', async () => {
  const app = await on.app(), other = await on.app(), t = midnight();
  await on.store.insert('usage', [row(app, t, { rows: 2, bytes: 20 }), row(other, t, { rows: 5, bytes: 50 })]);
  const stored = async (scopes?: string[]) => { on.scopes = scopes; try { return (await read(app)).of.logs!.stored; } finally { on.scopes = undefined; } };
  for (const scopes of [[`app:${app}`], [`app:${app}:read`]]) expect(await stored(scopes)).toEqual({ app: { rows: 2, bytes: 20 } });
  for (const scopes of [undefined, ['*'], ['apps:read']]) expect(Object.keys(await stored(scopes))).toEqual(['app', 'org']);
});

storeTest('what was left out says since when, why and how much; only a limit of the day says when it ends', async () => {
  const app = await on.app(), t = midnight();
  await on.store.insert('usage', [
    row(app, t + 60_000, { reason: 'app_day', bytes: 700 }), row(app, t + 180_000, { reason: 'app_day', bytes: 300 }), row(app, t, { reason: 'spool_full', rows: 2, bytes: 5_000 }),
    row(app, t, { signal: 'requests', reason: 'series', rows: 4, bytes: 40 }), row(app, t - 60_000, { reason: 'org_day', bytes: 1 }),
  ]);
  const { of } = await read(app);
  expect(of.logs!.left_out).toEqual([{ reason: 'spool_full', since: iso(t), until: iso(t + 60_000), rows: 2, bytes: 5_000 }, { reason: 'app_day', since: iso(t + 60_000), until: iso(t + 240_000), rows: 0, bytes: 1_000 }]);
  expect([of.logs!.resumes_at, of.requests!.resumes_at, of.requests!.left_out.length]).toEqual([iso(t + DAY_MS), null, 1]);
});

storeTest('another organization sees nothing of it, and another app of the same one is not told what this one lost', async () => {
  const app = await on.app(), other = await on.app(), theirs = on.orgs[1]!, foreign = await on.app(theirs), t = midnight();
  await on.store.insert('usage', [row(app, t, { reason: 'app_day', bytes: 700 }), row(foreign, t, { rows: 9, bytes: 9 })]); // the last under our organization, with their app's id
  expect((await on.get(`${app}/telemetry`, {}, theirs)).status).toBe(404);
  expect((await read(foreign, theirs)).of.logs).toMatchObject({ stored: { app: { rows: 0, bytes: 0 }, org: { rows: 0, bytes: 0 } }, left_out: [] });
  expect((await read(other)).of.logs).toMatchObject({ left_out: [], resumes_at: null });
});

storeTest('no store, one that is away, and a parameter it does not know', async () => {
  const app = await on.app(), was = process.env.PT_TELEMETRY_READ_URL;
  const ask = async (p = {}) => { const r = await on.get(`${app}/telemetry`, p); return [r.status, r.body.code]; };
  expect(await ask({ range: '1h' })).toEqual([400, 'bad_request']);
  try {
    process.env.PT_TELEMETRY_READ_URL = 'http://r:r@127.0.0.1:1/telemetry';
    expect(await ask()).toEqual([503, 'telemetry_unavailable']);
    delete process.env.PT_TELEMETRY_READ_URL;
    expect(await ask()).toEqual([404, 'telemetry_off']);
  } finally { process.env.PT_TELEMETRY_READ_URL = was; }
});
