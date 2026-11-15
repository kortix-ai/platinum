// A body-budget refusal that no route maps itself (a guest reply over 1 MiB on
// a read route, invmAgent.ts) is a 503 with a retry hint, not a 500.
import { test, expect } from 'bun:test';
import { Hono } from 'hono';
import { apiOnError } from './apiOnError';
import { BodyBudgetExhausted } from './bodyBudget';

test('BodyBudgetExhausted → 503 overloaded with retry-after', async () => {
  const a = new Hono();
  a.onError(apiOnError);
  a.get('/x', () => { throw new BodyBudgetExhausted(4 << 20, 15_000, 'timeout'); });
  const r = await a.request('/x');
  expect(r.status).toBe(503);
  expect(r.headers.get('retry-after')).toBe('1');
  expect(await r.json()).toEqual({ error: 'control plane is at its in-memory body budget, retry shortly', code: 'overloaded', retry_after_s: 1 });
});
