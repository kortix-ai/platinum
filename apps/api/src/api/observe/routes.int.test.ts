// What holds for every route over an app's telemetry, through the real routes, a real Postgres and a real store.
// Run: PT_INT_TELEMETRY_URL=… bun test src/api/observe/routes.int.test.ts
import { afterAll, beforeAll, expect, setDefaultTimeout, test } from 'bun:test';
import { haveStore } from '../../telemetry/testStore';
import { DB_READY, intPg } from '../../test/integration';
import { Observed } from './fixture';
import { fromNow, sealLive } from './live';

/** Each of these routes, with what it needs to answer. */
const ROUTES: [path: string, params?: Record<string, string>][] = [
  ['traces'],
  ['logs/search'],
  ['logs/search', { tail: sealLive(fromNow(Date.now())) }],
  ['logs/summary'],
  ['requests'],
  ['metrics', { range: '6h' }],
  ['telemetry'],
];

setDefaultTimeout(60_000);
const READY = DB_READY && haveStore;
const pg = intPg(4);
const on = new Observed(pg);
beforeAll(async () => { if (READY) await on.up(); });
afterAll(async () => { if (READY) await on.down(); await pg.end(); });

test.skipIf(!READY)('an app that was deleted is not found, though its rows are still there', async () => {
  const app = await on.app();
  await on.store.insert('logs', [{ org_id: on.orgs[0]!, app_id: app, ts: new Date().toISOString(), sandbox_id: 'sbx_01A', boot: 'b', pos: 0, release: 1, source: 'app', level: 'info', line: 'still here' }]);
  const asked = async () => {
    const all = [];
    for (const [path, params] of ROUTES) { const r = await on.get(`${app}/${path}`, params); all.push([path, r.status, r.body.error]); }
    return all;
  };
  expect(await asked()).toEqual(ROUTES.map(([path]) => [path, 200, undefined]));
  await pg`UPDATE apps SET deleted_at = now() WHERE id = ${app}`;
  expect(await asked()).toEqual(ROUTES.map(([path]) => [path, 404, 'app not found']));
});
