// Prove the current migration tail on the three databases this branch can
// encounter: empty, previous-main, and a developer DB where the newest schema
// was applied without its canonical ledger row.

import { expect, test } from 'bun:test';
import { drizzle } from 'drizzle-orm/postgres-js';
import { migrate } from 'drizzle-orm/postgres-js/migrator';
import { readMigrationFiles } from 'drizzle-orm/migrator';
import postgres from 'postgres';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { url as baseUrl } from './client';
import { DB_READY } from '../test/integration';

const migrationsFolder = join(dirname(fileURLToPath(import.meta.url)), '../../drizzle/migrations');
const migrations = readMigrationFiles({ migrationsFolder });
const finalMigration = migrations.at(-1)!;

function databaseUrl(name: string): string {
  const u = new URL(baseUrl);
  u.pathname = `/${name}`;
  return u.toString();
}

async function applyPrefix(sql: ReturnType<typeof postgres>, count: number): Promise<void> {
  await sql.unsafe('create schema drizzle');
  await sql.unsafe(
    'create table drizzle.__drizzle_migrations (id serial primary key, hash text not null, created_at bigint)',
  );
  await sql.begin(async (tx) => {
    for (const migration of migrations.slice(0, count)) {
      for (const statement of migration.sql) await tx.unsafe(statement);
      await tx`insert into drizzle.__drizzle_migrations (hash, created_at)
               values (${migration.hash}, ${migration.folderMillis})`;
    }
  });
}

async function applyUntrackedFinalSchema(sql: ReturnType<typeof postgres>): Promise<void> {
  await sql.begin(async (tx) => {
    for (const statement of finalMigration.sql) await tx.unsafe(statement);
  });
}

async function runMigrator(dbUrl: string): Promise<void> {
  const sql = postgres(dbUrl, { max: 1, prepare: false, onnotice: () => {} });
  try {
    await migrate(drizzle(sql), { migrationsFolder });
  } finally {
    await sql.end();
  }
}

async function assertFinalSchema(dbUrl: string): Promise<void> {
  const sql = postgres(dbUrl, { max: 1, prepare: false });
  try {
    const [state] = await sql<{
      ledgerCount: number;
      watermark: string;
      cacheNodes: boolean;
      bootstrapTokens: boolean;
      cacheBinding: boolean;
      descriptor: boolean;
      bindingConstraints: number;
      githubInstallStates: boolean;
      gitInstallUniq: boolean;
      oauthResource: boolean;
      oauthClientResource: boolean;
      oauthClientAssertion: boolean;
      oauthClientDiscoveryId: boolean;
      oauthAccessResources: boolean;
      oauthJwksAlgorithm: boolean;
    }[]>`
      select
        (select count(*)::int from drizzle.__drizzle_migrations) as "ledgerCount",
        (select max(created_at)::text from drizzle.__drizzle_migrations) as watermark,
        to_regclass('public.cache_nodes') is not null as "cacheNodes",
        to_regclass('public.cache_node_bootstrap_tokens') is not null as "bootstrapTokens",
        exists(select 1 from information_schema.columns
                where table_schema = 'public' and table_name = 'api_keys'
                  and column_name = 'cache_node_id') as "cacheBinding",
        exists(select 1 from information_schema.columns
                where table_schema = 'public' and table_name = 'sandboxes'
                  and column_name = 'snap_refs_descriptor_key') as descriptor,
        (select count(*)::int from pg_constraint
          where conname = 'api_keys_one_machine_binding_ck'
            and conrelid = 'api_keys'::regclass) as "bindingConstraints",
        to_regclass('public.github_install_states') is not null as "githubInstallStates",
        to_regclass('public.git_connections_live_installation_uniq') is not null as "gitInstallUniq",
        to_regclass('public.bauth_oauth_resource') is not null as "oauthResource",
        to_regclass('public.bauth_oauth_client_resource') is not null as "oauthClientResource",
        to_regclass('public.bauth_oauth_client_assertion') is not null as "oauthClientAssertion",
        exists(select 1 from information_schema.columns
                where table_schema = 'public' and table_name = 'bauth_oauth_client'
                  and column_name = 'client_discovery_id') as "oauthClientDiscoveryId",
        exists(select 1 from information_schema.columns
                where table_schema = 'public' and table_name = 'bauth_oauth_access_token'
                  and column_name = 'resources') as "oauthAccessResources",
        exists(select 1 from information_schema.columns
                where table_schema = 'public' and table_name = 'bauth_jwks'
                  and column_name = 'alg') as "oauthJwksAlgorithm"`;
    expect(state).toEqual({
      ledgerCount: migrations.length,
      watermark: String(finalMigration.folderMillis),
      cacheNodes: true,
      bootstrapTokens: true,
      cacheBinding: true,
      descriptor: true,
      bindingConstraints: 1,
      githubInstallStates: true,
      gitInstallUniq: true,
      oauthResource: true,
      oauthClientResource: true,
      oauthClientAssertion: true,
      oauthClientDiscoveryId: true,
      oauthAccessResources: true,
      oauthJwksAlgorithm: true,
    });
  } finally {
    await sql.end();
  }
}

test.skipIf(!DB_READY)('the migration tail installs fresh, upgrades previous main, and adopts an untracked schema', async () => {
  expect(finalMigration.folderMillis).toBe(1786790000000);
  const suffix = `${process.pid}_${Date.now()}`;
  const names = [
    `pt_pr650_fresh_${suffix}`,
    `pt_pr650_main_${suffix}`,
    `pt_pr650_dirty_${suffix}`,
  ];
  const admin = postgres(baseUrl, { max: 1, prepare: false });
  try {
    for (const name of names) {
      if (!/^pt_pr650_[a-z]+_[0-9]+_[0-9]+$/.test(name)) throw new Error('unsafe scratch database name');
      await admin.unsafe(`create database "${name}"`);
    }

    await runMigrator(databaseUrl(names[0]));
    await assertFinalSchema(databaseUrl(names[0]));

    const main = postgres(databaseUrl(names[1]), { max: 1, prepare: false, onnotice: () => {} });
    await applyPrefix(main, migrations.length - 1);
    await main.end();
    await runMigrator(databaseUrl(names[1]));
    await assertFinalSchema(databaseUrl(names[1]));

    const dirty = postgres(databaseUrl(names[2]), { max: 1, prepare: false, onnotice: () => {} });
    await applyPrefix(dirty, migrations.length - 1);
    await applyUntrackedFinalSchema(dirty);
    await dirty.end();
    await runMigrator(databaseUrl(names[2]));
    await assertFinalSchema(databaseUrl(names[2]));
  } finally {
    for (const name of names) {
      await admin.unsafe(`drop database if exists "${name}" with (force)`).catch(() => {});
    }
    await admin.end();
  }
}, 120_000);
