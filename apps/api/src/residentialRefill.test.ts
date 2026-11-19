// residentialRefill.ts against a fake IPRoyal on a real port.
import { afterAll, beforeAll, beforeEach, expect, test } from 'bun:test';
import { refillResidentialTraffic } from './residentialRefill';

const NOW = new Date('2026-10-30T12:00:00Z');
let state: {
  subUser: { hash: string; username: string; traffic_available: number };
  pool: number;
  orders: Array<{ quantity: number; status: string; created_at: string }>;
  status?: number;
};
const calls: Array<{ method: string; path: string; auth: string | null; body: any }> = [];

const fake = Bun.serve({
  port: 0,
  async fetch(req) {
    const url = new URL(req.url);
    const body: any = req.method === 'POST' ? await req.json() : null;
    calls.push({ method: req.method, path: url.pathname + url.search, auth: req.headers.get('authorization'), body });
    if (state.status) return new Response('{}', { status: state.status });
    if (url.pathname === '/v1/me') return Response.json({ available_traffic: state.pool, subusers_count: 2 });
    if (url.pathname === '/v1/residential-subusers') {
      const other = { hash: 'OTHER', username: `${state.subUser.username}-x`, traffic_available: 50 };
      return Response.json({ data: [other, state.subUser], meta: { last_page: 1 } });
    }
    if (url.pathname === `/v1/residential-subusers/${state.subUser.hash}/give-traffic`) {
      state.pool -= body.amount;
      state.subUser.traffic_available += body.amount;
      return Response.json(state.subUser);
    }
    if (url.pathname === '/v1/residential/orders') {
      return Response.json({ data: state.orders, meta: { current_page: 1, last_page: 1 } });
    }
    return new Response('not found', { status: 404 });
  },
});

const ENV = ['IPROYAL_API_URL', 'IPROYAL_API_TOKEN', 'IPROYAL_PROXY_USERNAME', 'RESIDENTIAL_PROXY_PROVIDER'] as const;
const saved = Object.fromEntries(ENV.map((k) => [k, process.env[k]]));
beforeAll(() => {
  process.env.IPROYAL_API_URL = `http://127.0.0.1:${fake.port}/v1`;
  process.env.IPROYAL_API_TOKEN = 'test-token';
  process.env.IPROYAL_PROXY_USERNAME = 'platinumtest';
  delete process.env.RESIDENTIAL_PROXY_PROVIDER;
});
afterAll(() => {
  fake.stop(true);
  for (const k of ENV) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
});
beforeEach(() => {
  calls.length = 0;
  state = {
    subUser: { hash: 'H1', username: 'platinumtest', traffic_available: 0.5 },
    pool: 10,
    orders: [{ quantity: 10, status: 'confirmed', created_at: '2026-10-02 08:00:00' }],
  };
});
const gave = () => calls.filter((c) => c.path.endsWith('/give-traffic'));

test('tops the sub-user up to keep_gb from the pool, on that sub-user only, with the bearer token', async () => {
  expect(await refillResidentialTraffic(2, 100, NOW)).toEqual({ outcome: 'moved', gb: 1.5 });
  expect(gave()).toEqual([{ method: 'POST', path: '/v1/residential-subusers/H1/give-traffic', auth: 'Bearer test-token', body: { amount: 1.5 } }]);
  expect(state.subUser.traffic_available).toBe(2);
  expect(state.pool).toBe(8.5);
});

test('a sub-user at keep_gb moves nothing and reads neither orders nor the pool', async () => {
  state.subUser.traffic_available = 2;
  expect(await refillResidentialTraffic(2, 100, NOW)).toEqual({ outcome: 'full' });
  expect(calls.map((c) => c.path.split('?')[0])).toEqual(['/v1/residential-subusers']);
});

test('a pool smaller than the shortfall moves what the pool holds', async () => {
  state.pool = 0.4;
  expect(await refillResidentialTraffic(2, 100, NOW)).toEqual({ outcome: 'moved', gb: 0.4 });
});

test('an empty pool moves nothing and reports pool_empty with what the sub-user holds', async () => {
  state.pool = 0;
  expect(await refillResidentialTraffic(2, 100, NOW)).toEqual({ outcome: 'pool_empty', subUserGb: 0.5 });
  expect(gave()).toEqual([]);
});

test('the monthly cap counts this UTC month only, skips failed orders, and stops the refill at the cap', async () => {
  state.orders = [
    { quantity: 10, status: 'confirmed', created_at: '2026-10-02 08:00:00' },
    { quantity: 10, status: 'confirmed', created_at: '2026-10-29 20:50:54' },
    { quantity: 50, status: 'failed', created_at: '2026-10-29 21:00:00' },
    { quantity: 99, status: 'confirmed', created_at: '2026-09-30 23:59:59' },
  ];
  expect(await refillResidentialTraffic(2, 20, NOW)).toEqual({ outcome: 'capped', boughtGb: 20 });
  expect(gave()).toEqual([]);
  expect(await refillResidentialTraffic(2, 21, NOW)).toEqual({ outcome: 'moved', gb: 1.5 });
});

test('cap 0 never reads the orders', async () => {
  await refillResidentialTraffic(2, 0, NOW);
  expect(calls.some((c) => c.path.startsWith('/v1/residential/orders'))).toBe(false);
});

test('off without a token, without a sub-user name, at keep_gb 0, or for another provider: no request at all', async () => {
  expect(await refillResidentialTraffic(0, 100, NOW)).toEqual({ outcome: 'off' });
  process.env.RESIDENTIAL_PROXY_PROVIDER = 'other';
  expect(await refillResidentialTraffic(2, 100, NOW)).toEqual({ outcome: 'off' });
  delete process.env.RESIDENTIAL_PROXY_PROVIDER;
  const token = process.env.IPROYAL_API_TOKEN;
  delete process.env.IPROYAL_API_TOKEN;
  expect(await refillResidentialTraffic(2, 100, NOW)).toEqual({ outcome: 'off' });
  process.env.IPROYAL_API_TOKEN = token;
  expect(calls).toEqual([]);
});

test('a missing sub-user and an API error throw, and the error carries no token', async () => {
  state.subUser.username = 'someone-else';
  await expect(refillResidentialTraffic(2, 100, NOW)).rejects.toThrow('IPRoyal has no sub-user named platinumtest');
  state.status = 401;
  const err = await refillResidentialTraffic(2, 100, NOW).catch((e: Error) => e.message);
  expect(err).toBe('IPRoyal GET /residential-subusers: HTTP 401');
});
