// /v1/runners/readyz is public and unauthenticated: its database check must
// not be a query per hit. One probe at a time, reused for READY_DB_TTL_MS
// (status.ts readiness), without a database: the client is a counter.
import { expect, mock, test } from 'bun:test';

let selects = 0;
const sql = async (strings: TemplateStringsArray) => {
  if (strings.join('?').includes('SELECT 1')) selects++;
  await new Promise(r => setTimeout(r, 5));
  return [{ '?column?': 1 }];
};
mock.module('../../db/client', () => ({ sql, db: {} }));
const { readiness } = await import('./status');

test('a flood of readyz is one database probe, not one per hit', async () => {
  const all = await Promise.all(Array.from({ length: 50 }, () => readiness()));
  for (let i = 0; i < 50; i++) await readiness();
  expect(selects).toBe(1);
  expect(all.every(r => r.checks.database.ok)).toBe(true);
});
