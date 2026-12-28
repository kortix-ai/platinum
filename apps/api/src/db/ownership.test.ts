// Every table has exactly one owner, and the schema cannot grow past the list.
import { test, expect } from 'bun:test';
import { getTableName, is } from 'drizzle-orm';
import { PgTable } from 'drizzle-orm/pg-core';
import * as schema from './schema';
import * as apps from '../apps/schema';
import { GLOBAL_TABLES, REGIONAL_TABLES, ownerOf } from './ownership';

// Those of apps too, as git_connections was made by hand and is not one that ./schema tells the migrator of.
const schemaTables: string[] = [...new Set([schema, apps].flatMap((s) => (Object.values(s).filter((v) => is(v, PgTable)) as PgTable[]).map((t) => getTableName(t) as string)))];

test('the schema has tables to classify', () => { expect(schemaTables.length).toBeGreaterThan(50); });

test('every drizzle table is classified exactly once', () => {
  const unclassified = schemaTables.filter((t) => !GLOBAL_TABLES.has(t) && !REGIONAL_TABLES.has(t));
  expect(unclassified).toEqual([]);
  const both = [...GLOBAL_TABLES].filter((t) => REGIONAL_TABLES.has(t));
  expect(both).toEqual([]);
});

test('no classified name is a typo (every non-bauth entry exists in the schema)', () => {
  const known = new Set<string>(schemaTables);
  const stale = [...GLOBAL_TABLES, ...REGIONAL_TABLES].filter((t) => !t.startsWith('bauth_') && !known.has(t));
  expect(stale).toEqual([]);
});

test('the better-auth tables the code reads are global', () => {
  for (const t of ['bauth_user', 'bauth_session', 'bauth_organization', 'bauth_member', 'bauth_invitation', 'bauth_account']) {
    expect(ownerOf(t)).toBe('global');
  }
});

test('the hot lifecycle tables are regional, the account tables global', () => {
  for (const t of ['hosts', 'host_commands', 'sandboxes', 'volumes', 'sandbox_billing_watermark', 'billing_events']) expect(ownerOf(t)).toBe('regional');
  for (const t of ['api_keys', 'app_config', 'templates', 'credit_ledger', 'audit_events', 'webhooks']) expect(ownerOf(t)).toBe('global');
  expect(() => ownerOf('no_such_table')).toThrow(/not classified/);
});
