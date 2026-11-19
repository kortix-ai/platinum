// GET /v1/inference/models answers from a per-process cache of the GPU box's
// model list: one upstream fetch however many callers ask at once, a stale list
// kept while the box fails, and dropped once it is too old.
import { afterAll, afterEach, beforeAll, beforeEach, expect, setSystemTime, test } from 'bun:test';
import { Hono } from 'hono';
import { __resetBoxModelsForTest, inferenceRoute, refreshBoxModels } from './inference';

let hits = 0;
let mode: 'ok' | 'fail' = 'ok';
let box: ReturnType<typeof Bun.serve>;

const app = new Hono<{ Variables: { auth: any } }>()
  .use('*', async (c, next) => { c.set('auth', { orgId: 'org_test', userId: 'u1', role: 'admin' }); await next(); })
  .route('/v1/inference', inferenceRoute);

const boxIds = async (): Promise<string[]> => {
  const j = await (await app.request('/v1/inference/models')).json() as any;
  return j.data.filter((m: any) => m.owned_by === 'box').map((m: any) => m.id);
};
// Let a background refresh started by the last request finish.
const settle = () => refreshBoxModels();

beforeAll(() => {
  box = Bun.serve({ port: 0, async fetch() {
    hits++;
    await Bun.sleep(20);
    if (mode === 'fail') return new Response('down', { status: 502 });
    return Response.json({ object: 'list', data: [{ id: 'box-model', object: 'model', owned_by: 'box' }] });
  } });
  process.env.PT_INFERENCE_UPSTREAM_URL = `http://127.0.0.1:${box.port}`;
});
afterAll(() => { delete process.env.PT_INFERENCE_UPSTREAM_URL; box.stop(true); });
beforeEach(() => { hits = 0; mode = 'ok'; __resetBoxModelsForTest(); });
afterEach(() => { setSystemTime(); });

test('N concurrent requests make one upstream call', async () => {
  const lists = await Promise.all(Array.from({ length: 50 }, () => boxIds()));
  await settle();
  expect(hits).toBe(1);
  // A cold cache answers with the named models only; the box's list follows.
  expect(lists.every((l) => l.length === 0)).toBe(true);
  expect(await boxIds()).toEqual(['box-model']);
  await Promise.all(Array.from({ length: 50 }, () => boxIds()));
  expect(hits).toBe(1);
});

test('a stale list is served while the refresh fails, with backoff, then dropped when too old', async () => {
  const t0 = Date.now();
  setSystemTime(new Date(t0));
  await boxIds(); await settle();
  expect(await boxIds()).toEqual(['box-model']);
  expect(hits).toBe(1);

  // Past the fresh window with the box failing: the old list stays.
  mode = 'fail';
  setSystemTime(new Date(t0 + 61_000));
  expect(await boxIds()).toEqual(['box-model']);
  await settle();
  expect(hits).toBe(2);
  // Inside the retry backoff no new upstream call is made.
  setSystemTime(new Date(t0 + 70_000));
  expect(await boxIds()).toEqual(['box-model']);
  expect(hits).toBe(2);
  // After the backoff it tries again, and still serves the stale list.
  setSystemTime(new Date(t0 + 77_000));
  expect(await boxIds()).toEqual(['box-model']);
  await settle();
  expect(hits).toBe(3);

  // Past the stale bound the box's models drop out.
  setSystemTime(new Date(t0 + 11 * 60_000));
  expect(await boxIds()).toEqual([]);
  await settle();

  // The box recovers: the next refresh brings the list back.
  mode = 'ok';
  setSystemTime(new Date(t0 + 12 * 60_000));
  await boxIds(); await settle();
  expect(await boxIds()).toEqual(['box-model']);
});

test('a refreshed list replaces the old one after the fresh window', async () => {
  const t0 = Date.now();
  setSystemTime(new Date(t0));
  await boxIds(); await settle();
  setSystemTime(new Date(t0 + 30_000));
  await boxIds();
  expect(hits).toBe(1);
  setSystemTime(new Date(t0 + 61_000));
  await boxIds(); await settle();
  expect(hits).toBe(2);
});
