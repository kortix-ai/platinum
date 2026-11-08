// /profitability.json runs one aggregate per request on the admin client, however
// many tabs and polls ask at once. Prod 2026-11-07 12:04-12:08: one open panel, 7
// overlapping loads of 53-128 s on the request pool, 4 of them 503 at the timeout.
import { afterAll, beforeEach, expect, spyOn } from 'bun:test';
import { Hono } from 'hono';
import { DB_READY, dbTest, intPg } from '../test/integration';
import { db } from '../db/client';
import { adminReadDb } from '../adminReadDb';
import { _resetAnalyticsCache } from '../analyticsCache';
import { adminRoute } from './admin';
import { adminInferenceRoute } from './adminInference';

const pg = intPg();
const app = new Hono<{ Variables: { auth: any } }>();
app.use('*', async (c, next) => { c.set('auth', { role: 'admin', orgId: 'org_admin', scopes: undefined }); await next(); });
app.route('/a', adminRoute);
app.route('/a', adminInferenceRoute);
const load = async (hours = 24) => app.request(`/a/profitability.json?hours=${hours}`);

beforeEach(() => _resetAnalyticsCache());
afterAll(async () => { _resetAnalyticsCache(); await pg.end(); });

dbTest('overlapping loads share one aggregate, on the admin client and never on the request pool', async () => {
  const admin = spyOn(adminReadDb(), 'execute');
  const request = spyOn(db, 'execute');
  try {
    const answers = await Promise.all([load(), load(), load()]);
    expect(answers.map((r) => r.status)).toEqual([200, 200, 200]);
    const stamps = new Set(await Promise.all(answers.map(async (r) => (await r.json() as any).generated_at)));
    expect(stamps.size).toBe(1);
    expect(request.mock.calls).toHaveLength(0);
    const once = admin.mock.calls.length;
    expect(once).toBeGreaterThan(0);

    expect((await load()).status).toBe(200);
    expect(admin.mock.calls).toHaveLength(once);
  } finally { admin.mockRestore(); request.mockRestore(); }
});

dbTest('inference.json reads on the admin client and joins overlapping polls', async () => {
  const admin = spyOn(adminReadDb(), 'execute');
  const request = spyOn(db, 'execute');
  try {
    const answers = await Promise.all([1, 2].map(() => app.request('/a/inference.json?hours=24')));
    expect(answers.map((r) => r.status)).toEqual([200, 200]);
    expect(request.mock.calls).toHaveLength(0);
    const once = admin.mock.calls.length;
    expect(once).toBeGreaterThan(0);
    expect((await app.request('/a/inference.json?hours=24')).status).toBe(200);
    expect(admin.mock.calls).toHaveLength(once);
  } finally { admin.mockRestore(); request.mockRestore(); }
});

dbTest('each window has its own answer', async () => {
  const [day, week] = await Promise.all([load(24), load(168)]);
  expect((await day.json() as any).window_hours).toBe(24);
  expect((await week.json() as any).window_hours).toBe(168);
});

dbTest('a failed aggregate is not remembered: the next load runs it again', async () => {
  const admin = spyOn(adminReadDb(), 'execute');
  admin.mockImplementationOnce(() => Promise.reject(new Error('aggregate failed')) as any);
  try {
    await Promise.resolve(load()).catch(() => {});
    expect((await load()).status).toBe(200);
  } finally { admin.mockRestore(); }
});
