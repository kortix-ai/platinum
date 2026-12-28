import { expect, test } from 'bun:test';
import { getTableColumns, getTableName, is } from 'drizzle-orm';
import { PgTable } from 'drizzle-orm/pg-core';
import * as agents from '../agents/schema';
import * as apps from '../apps/schema';
import * as browsers from '../browsers/schema';
import * as schema from '../db/schema';
import { GLOBAL_TABLES } from '../db/ownership';
import { SEALED, kinds } from './rekey';

/** Sealed with the keyring of organizations' secrets and not with PT_SECRETS_KEY: scripts/rewrap-secrets.ts. */
const KEYRING = ['org_secret_versions.value_enc', 'volume_sources.keys_enc', 'chatgpt_logins.device_enc', 'chatgpt_logins.refresh_enc'];

test('every column with something sealed is known, so that none is forgotten when the key is replaced', () => {
  const tables = [schema, agents, apps, browsers].flatMap((s) => Object.values(s).filter((t) => is(t, PgTable)) as PgTable[]);
  const sealed = new Set(tables.flatMap((t) => Object.values(getTableColumns(t)).filter((c) => c.name.endsWith('_enc')).map((c) => `${getTableName(t)}.${c.name}`)));
  expect(sealed.size).toBeGreaterThan(15);
  expect([...sealed].filter((c) => !(c in SEALED) && !KEYRING.includes(c))).toEqual([]);
});

test('each kind names places that are there and nobody else does, and writes where its table is owned', async () => {
  const all = await kinds(), places = all.flatMap((k) => k.places);
  expect(all.map((k) => k.name)).toContain('app-access');
  expect([new Set(all.map((k) => k.name)).size, new Set(places).size]).toEqual([all.length, places.length]);
  for (const k of all) {
    const table = getTableName(k.table);
    expect(k.sealed.map((c) => `${table}.${k.columns[c]!.name}`).sort()).toEqual([...k.places].sort());
    expect(k.places.filter((p) => SEALED[p] !== null)).toEqual([]);
    expect([k.name, k.scope]).toEqual([k.name, GLOBAL_TABLES.has(table) ? 'global' : 'regional']);
  }
});
