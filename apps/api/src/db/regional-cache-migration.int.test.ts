// Prove the reconciled 0049 migration (and 0050, managed cache-node
// onboarding, stacked on top) on the three databases this draft can
// encounter: empty, current main through 0048, and a developer DB where the
// old draft schema was applied without the canonical 0049 ledger row.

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
// The "adopts the old draft schema" scenario below tests a property specific
// to 0049 itself (it was written to be safely re-appliable against a DB that
// already has its objects from an out-of-band draft apply) — NOT a property
// every future migration carries. 0050 and friends are ordinary one-shot
// ALTER TABLEs, tracked only by the ledger, and are NOT safe to double-apply.
// So the untracked-apply step below is pinned to 0049 specifically, however
// many migrations land on top of it.
const RECONCILED_MIGRATION_MILLIS = 1786787662395; // 0049_regional_l2_cache
const reconciledIndex = migrations.findIndex((m) => m.folderMillis === RECONCILED_MIGRATION_MILLIS);
const reconciledMigration = migrations[reconciledIndex]!;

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

async function applyUntrackedReconciledSchema(sql: ReturnType<typeof postgres>): Promise<void> {
  await sql.begin(async (tx) => {
    for (const statement of reconciledMigration.sql) await tx.unsafe(statement);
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
      enrollmentPlan: boolean;
      regionalCacheEnabled: boolean;
      lifecycleClaimedAt: boolean;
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
        -- 0050 (managed cache-node onboarding): discovery-mode plan-approval
        -- column and the hosts canary bit — proves the NEW final migration
        -- landed too, not just 0049's.
        exists(select 1 from information_schema.columns
                where table_schema = 'public' and table_name = 'cache_node_bootstrap_tokens'
                  and column_name = 'plan') as "enrollmentPlan",
        exists(select 1 from information_schema.columns
                where table_schema = 'public' and table_name = 'hosts'
                  and column_name = 'regional_cache_enabled') as "regionalCacheEnabled",
        exists(select 1 from information_schema.columns
                where table_schema = 'public' and table_name = 'sandboxes'
                  and column_name = 'lifecycle_claimed_at') as "lifecycleClaimedAt"`;
    expect(state).toEqual({
      ledgerCount: migrations.length,
      watermark: String(finalMigration.folderMillis),
      cacheNodes: true,
      bootstrapTokens: true,
      cacheBinding: true,
      descriptor: true,
      bindingConstraints: 1,
      enrollmentPlan: true,
      regionalCacheEnabled: true,
      lifecycleClaimedAt: true,
    });
  } finally {
    await sql.end();
  }
}

test.skipIf(!DB_READY)('0049 installs fresh, upgrades 0048, and adopts the old draft schema', async () => {
  // Tripwire: this pins to the CURRENT final migration on purpose. A new
  // migration landing on top must update this number — the point is to force
  // a conscious look at assertFinalSchema() below rather than let coverage
  // silently drift as more migrations stack up.
  expect(finalMigration.folderMillis).toBe(1787270227301);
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

    // Simulates a DB where 0049's schema was applied by hand (no ledger row)
    // before this test suite's migrator ever ran: ledger tracked through the
    // migration BEFORE 0049, then 0049's SQL lands untracked. The real
    // migrator (below) must reconcile that — adopt 0049 without erroring —
    // and then apply everything after it (0050+) normally.
    const dirty = postgres(databaseUrl(names[2]), { max: 1, prepare: false, onnotice: () => {} });
    await applyPrefix(dirty, reconciledIndex);
    await applyUntrackedReconciledSchema(dirty);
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
