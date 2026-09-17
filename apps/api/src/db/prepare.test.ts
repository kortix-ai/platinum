// The prepared-statement decision: direct endpoints on, PgBouncer off, env wins.
import { test, expect } from 'bun:test';
import { dbPrepareFor } from './prepare';

test('a direct endpoint (5432) prepares', () => {
  expect(dbPrepareFor('postgresql://u:p@eu-central-1.pg.psdb.cloud:5432/postgres', undefined)).toBe(true);
  expect(dbPrepareFor('postgres://u:p@127.0.0.1:5432/platinum', undefined)).toBe(true);
});

test('an implicit port (no :port) prepares', () => {
  expect(dbPrepareFor('postgres://u:p@db.internal/platinum', undefined)).toBe(true);
});

test('PgBouncer (6432) does not prepare — a transaction pooler cannot serve prepared statements', () => {
  expect(dbPrepareFor('postgresql://u:p@eu-central-1.pg.psdb.cloud:6432/postgres', undefined)).toBe(false);
});

test('PT_DB_PREPARE overrides the port rule in both directions', () => {
  expect(dbPrepareFor('postgresql://u:p@h:6432/db', '1')).toBe(true);
  expect(dbPrepareFor('postgresql://u:p@h:5432/db', '0')).toBe(false);
});

test('an unparseable URL prepares (the driver will reject the URL itself)', () => {
  expect(dbPrepareFor('not a url', undefined)).toBe(true);
});
