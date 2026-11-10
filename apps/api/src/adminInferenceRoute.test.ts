import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { hostname } from 'node:os';
import { inferenceLiveState } from './api/adminInference';

// inference.json: the rollup aggregates answer from the analytics cache, stale
// while one refresh runs behind them; the breaker and capacity state is read per
// request. Prod 2026-11-09: a 10 s TTL under the panel's 15 s poll recomputed the
// aggregates on every poll (2.1 s on a first load).

const src = readFileSync(join(import.meta.dir, 'api/adminInference.ts'), 'utf8');
const route = src.slice(src.indexOf(".get('/inference.json'"));

test('the aggregates are served stale while they refresh', () => {
  expect(route).toContain('{ staleMs: INFERENCE_STALE_MS }');
  expect(src).toContain('const INFERENCE_STALE_MS = 10 * 60_000;');
});

test('the live breaker and capacity state is spread AFTER the cached value, so it always wins', () => {
  expect(route).toContain('return c.json({ ...metrics, ...inferenceLiveState() });');
});

test('the live state is this node, read without a database', () => {
  const live = inferenceLiveState();
  expect(live.capacity.node).toBe(hostname());
  expect(live.breakers.node).toBe(hostname());
  expect(Array.isArray(live.capacity.configured)).toBe(true);
});
