// getAdminOrgId() resolution order, against a REAL Postgres.
//
// The bug: the resolver selected the first bauth_organization row named 'admin'
// with no ORDER BY and no metadata predicate, so the winner was heap order and a
// user-created org could take the admin identity (the host-agent's api key,
// ADMIN_TOKEN-created resources, the admin-token audit trail).
//
// These have to run against real SQL: the whole fix is an ORDER BY plus a jsonb
// predicate, and a mocked query builder would happily "pass" without either.
// Isolation: the suite owns a throwaway schema with its own bauth_organization,
// reached by pinning search_path on a single-connection client, so it never
// reads or writes the ambient dev database.

import { expect, mock, afterAll, beforeEach, describe } from 'bun:test';
import postgres from 'postgres';
import { drizzle } from 'drizzle-orm/postgres-js';
import { url } from './db/client';
import { DB_READY, dbTest } from './test/integration';

const SCHEMA = `pt_test_adminorg_${Math.random().toString(36).slice(2, 8)}`;

// Admin connection (public search_path) for the DDL that creates the sandbox schema.
const root = postgres(url, { max: 1, prepare: false });
// The connection the code under test sees. search_path is a startup parameter,
// and max:1 guarantees every query lands on that same pinned connection.
const pg = postgres(url, { max: 1, prepare: false, connection: { search_path: `${SCHEMA},public` } });

if (DB_READY) {
  await root`CREATE SCHEMA IF NOT EXISTS ${root(SCHEMA)}`;
  await root.unsafe(`
    CREATE TABLE IF NOT EXISTS ${SCHEMA}.bauth_organization (
      id         text PRIMARY KEY,
      name       text NOT NULL,
      slug       text NOT NULL UNIQUE,
      logo       text,
      metadata   jsonb,
      created_at timestamptz NOT NULL DEFAULT now()
    )`);
}

mock.module('./db/client', () => ({ db: drizzle(pg), sql: pg, url }));

const { getAdminOrgId, __resetAdminOrgCacheForTests } = await import('./auth');

/** Insert an org directly. `tagged` writes a real jsonb object, as the migration does. */
async function org(id: string, opts: { name?: string; ageMinutes?: number; tagged?: boolean } = {}) {
  await pg`INSERT INTO bauth_organization (id, name, slug, metadata, created_at)
           VALUES (${id}, ${opts.name ?? 'some org'}, ${id},
                   ${opts.tagged ? JSON.stringify({ system: 'admin' }) : null}::jsonb,
                   now() - ${`${opts.ageMinutes ?? 0} minutes`}::interval)`;
  return id;
}

beforeEach(async () => {
  if (!DB_READY) return;
  delete process.env.PT_ADMIN_ORG_ID;
  __resetAdminOrgCacheForTests();
  await pg`DELETE FROM bauth_organization`;
});

afterAll(async () => {
  if (DB_READY) await root.unsafe(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`);
  await pg.end();
  await root.end();
});

describe('getAdminOrgId', () => {
  dbTest('two untagged orgs named admin: the OLDER row wins, deterministically', async () => {
    await org('org_new_admin', { name: 'admin', ageMinutes: 0 });
    await org('org_old_admin', { name: 'admin', ageMinutes: 60 });
    expect(await getAdminOrgId()).toBe('org_old_admin');
    expect(await getAdminOrgId()).toBe('org_old_admin'); // memoised, same answer
  });

  dbTest('a tagged org beats an OLDER untagged org named admin', async () => {
    await org('org_squatter', { name: 'admin', ageMinutes: 120 });
    await org('org_real', { name: 'platform', ageMinutes: 0, tagged: true });
    expect(await getAdminOrgId()).toBe('org_real');
  });

  dbTest('two tagged orgs: the older created_at wins', async () => {
    await org('org_tag_new', { ageMinutes: 0, tagged: true });
    await org('org_tag_old', { ageMinutes: 30, tagged: true });
    expect(await getAdminOrgId()).toBe('org_tag_old');
  });

  dbTest('PT_ADMIN_ORG_ID overrides both the tag and the name', async () => {
    await org('org_admin_named', { name: 'admin', ageMinutes: 120 });
    await org('org_tagged', { ageMinutes: 60, tagged: true });
    await org('org_pinned', { name: 'ops', ageMinutes: 0 });
    process.env.PT_ADMIN_ORG_ID = 'org_pinned';
    expect(await getAdminOrgId()).toBe('org_pinned');
  });

  dbTest('PT_ADMIN_ORG_ID naming no row throws, loudly and by name', async () => {
    await org('org_admin_named', { name: 'admin' });
    process.env.PT_ADMIN_ORG_ID = 'org_does_not_exist';
    let msg = '';
    try { await getAdminOrgId(); } catch (e: any) { msg = String(e?.message ?? e); }
    expect(msg).toContain('PT_ADMIN_ORG_ID');
    // Never cached on error: fixing the env var must not need a restart mid-test.
    delete process.env.PT_ADMIN_ORG_ID;
    expect(await getAdminOrgId()).toBe('org_admin_named');
  });

  dbTest('empty table: creates an org tagged with a real jsonb OBJECT', async () => {
    const id = await getAdminOrgId();
    const [row] = await pg`SELECT name, jsonb_typeof(metadata) AS kind, metadata->>'system' AS system
                             FROM bauth_organization WHERE id = ${id}`;
    expect(row.name).toBe('admin');
    expect(row.kind).toBe('object');       // not a double-encoded JSON scalar
    expect(row.system).toBe('admin');
  });

  dbTest('the partial unique index refuses a second tagged org', async () => {
    await pg.unsafe(`CREATE UNIQUE INDEX bauth_organization_system_admin_uniq
                       ON ${SCHEMA}.bauth_organization ((metadata->>'system'))
                    WHERE metadata->>'system' = 'admin'`);
    try {
      await org('org_tag_1', { tagged: true });
      let err = '';
      try { await org('org_tag_2', { tagged: true }); } catch (e: any) { err = String(e?.message ?? e); }
      expect(err).toContain('bauth_organization_system_admin_uniq');
    } finally {
      await pg.unsafe(`DROP INDEX ${SCHEMA}.bauth_organization_system_admin_uniq`);
    }
  });
});
