// The topup_attempts transition table: the properties every writer relies on.
// Run: bun test src/topupAttemptState.test.ts

import { test, expect } from 'bun:test';
import { PgDialect } from 'drizzle-orm/pg-core';
import { sql } from 'drizzle-orm';
import { ALLOWED_FROM, TOPUP_ATTEMPT_STATES, IN_FLIGHT_STATES, canMoveAttempt, moveAttempt } from './topupAttemptState';

test('succeeded is terminal: nothing moves out of it', () => {
  for (const to of TOPUP_ATTEMPT_STATES) expect(canMoveAttempt('succeeded', to)).toBe(false);
});

test('failed and canceled leave only for succeeded (Stripe proving the money moved)', () => {
  for (const from of ['failed', 'canceled'] as const) {
    for (const to of TOPUP_ATTEMPT_STATES) expect(canMoveAttempt(from, to)).toBe(to === 'succeeded');
  }
});

test('nothing outside the in-flight states can re-enter them', () => {
  for (const to of IN_FLIGHT_STATES) {
    for (const from of ALLOWED_FROM[to]) expect(IN_FLIGHT_STATES).toContain(from);
  }
  expect(ALLOWED_FROM.pending).toEqual([]);
});

test('moveAttempt guards in SQL and renders states as literals', async () => {
  const seen: string[] = [];
  const x = { execute: async (q: any) => { seen.push(new PgDialect().sqlToQuery(q).sql); return []; } };
  const r = await moveAttempt(x, 'tua_1', 'processing', sql`failure_code = 'x',`);
  expect(r.moved).toBe(false);
  expect(seen[0]).toContain("SET state = 'processing'");
  expect(seen[0]).toContain("prev.state IN ('pending', 'processing')");
});

test('a caller narrowing from cannot widen past the table', async () => {
  const seen: string[] = [];
  const x = { execute: async (q: any) => { seen.push(new PgDialect().sqlToQuery(q).sql); return []; } };
  await moveAttempt(x, 'tua_1', 'failed', sql``, { from: ['processing', 'succeeded'] });
  expect(seen[0]).toContain("prev.state IN ('processing')");
  // from-sets with no legal member never reach the database
  const r = await moveAttempt(x, 'tua_1', 'processing', sql``, { from: ['succeeded'] });
  expect(r.moved).toBe(false);
  expect(seen).toHaveLength(1);
});
