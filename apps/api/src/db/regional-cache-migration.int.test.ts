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
      volumeNameHasDefault: boolean;
      volumeNameNotNull: boolean;
      snapshotRunFencing: boolean;
      attachmentCommandFencing: boolean;
      localVolumeQuotaTables: number;
      localVolumeHostTelemetry: number;
      localSnapshotHostBinding: boolean;
      localVolumeReservationUnique: boolean;
      sharedVolumeWriteGatewayVersion: boolean;
      sharedVolumeWriteGatewayFingerprint: boolean;
      sharedVolumeWriteGatewayConstraint: boolean;
      sharedVolumeGatewayLedgerTables: number;
      sharedVolumeGatewayReservationColumns: number;
      sharedVolumeOneLiveRwIndex: boolean;
      sharedVolumeGatewayDeleteFence: boolean;
      sharedVolumeGatewayRateAction: boolean;
      sharedVolumeGatewayHashKeyVersion: boolean;
      hostStateOwner: boolean;
      hostStateOwnerConstraint: boolean;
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
                  and column_name = 'lifecycle_claimed_at') as "lifecycleClaimedAt",
        exists(
          select 1
            from pg_attribute a
            join pg_attrdef d on d.adrelid = a.attrelid and d.adnum = a.attnum
           where a.attrelid = 'volumes'::regclass
             and a.attname = 'name'
             and pg_get_expr(d.adbin, d.adrelid) like '%__legacy_volume_name__%'
        ) as "volumeNameHasDefault",
        (select attnotnull
           from pg_attribute
          where attrelid = 'volumes'::regclass and attname = 'name') as "volumeNameNotNull",
        exists(select 1 from information_schema.columns
                where table_schema = 'public' and table_name = 'volumes'
                  and column_name = 'snapshot_operation_run_id') as "snapshotRunFencing",
        exists(select 1 from information_schema.columns
                where table_schema = 'public' and table_name = 'volume_attachments'
                  and column_name = 'operation_command_id') as "attachmentCommandFencing",
        -- 0063 (Local Volume abuse limits): the admission tables, the host
        -- data-disk telemetry admission sizes against, and the snapshot host
        -- binding that lets a Local snapshot be counted and released.
        (select count(*)::int from pg_class
          where relname in ('local_volume_quota_reservations', 'local_volume_rate_events')
            and relkind = 'r') as "localVolumeQuotaTables",
        (select count(*)::int from information_schema.columns
          where table_schema = 'public' and table_name = 'hosts'
            and column_name in ('data_disk_free_gb', 'data_disk_total_gb',
                                'data_disk_reported_at', 'local_volume_allocated_gb')) as "localVolumeHostTelemetry",
        exists(select 1 from information_schema.columns
                where table_schema = 'public' and table_name = 'volume_snapshots'
                  and column_name = 'host_id') as "localSnapshotHostBinding",
        -- One live reservation per volume, or a retry stacks a second claim on
        -- the same host capacity.
        exists(select 1 from pg_indexes
                where schemaname = 'public'
                  and indexname = 'local_volume_quota_reservations_volume_uq') as "localVolumeReservationUnique",
        -- 0064 (Shared Volume write gateway capability): legacy hosts must
        -- remain explicitly v0/null until a future, fully implemented gateway
        -- can advertise a validated capability fingerprint.
        exists(select 1 from information_schema.columns
                where table_schema = 'public' and table_name = 'hosts'
                  and column_name = 'shared_volume_write_gateway_v'
                  and data_type = 'integer' and is_nullable = 'NO'
                  and column_default = '0') as "sharedVolumeWriteGatewayVersion",
        exists(select 1 from information_schema.columns
                where table_schema = 'public' and table_name = 'hosts'
                  and column_name = 'shared_volume_write_gateway_fingerprint'
                  and data_type = 'text' and is_nullable = 'YES') as "sharedVolumeWriteGatewayFingerprint",
        exists(select 1 from pg_constraint
                where conname = 'hosts_shared_volume_write_gateway_fingerprint_ck'
                  and conrelid = 'hosts'::regclass and contype = 'c'
                  and pg_get_constraintdef(oid) like '%shared_volume_write_gateway_v%'
                  and pg_get_constraintdef(oid) like '%shared_volume_write_gateway_fingerprint%'
                  and pg_get_constraintdef(oid) like '%[0-9a-f]{64}%') as "sharedVolumeWriteGatewayConstraint",
        -- 0065: durable capability/operation/target/multipart state, durable
        -- reservation binding, and the database-enforced one-writer ceiling.
        (select count(*)::int from pg_class
          where relname in ('shared_volume_rw_capabilities', 'shared_volume_rw_operations',
                            'shared_volume_rw_targets', 'shared_volume_rw_multipart_uploads',
                            'shared_volume_rw_multipart_parts') and relkind = 'r') as "sharedVolumeGatewayLedgerTables",
        (select count(*)::int from information_schema.columns
          where table_schema = 'public' and table_name = 'shared_volume_quota_reservations'
            and column_name in ('durable', 'attachment_id', 'capability_generation',
                                'operation_key', 'state')) as "sharedVolumeGatewayReservationColumns",
        exists(select 1 from pg_indexes
          where schemaname = 'public' and indexname = 'volume_attachments_one_live_rw_per_volume_uq') as "sharedVolumeOneLiveRwIndex",
        exists(select 1 from pg_trigger
          where tgname = 'shared_volume_gateway_reservation_delete_fence' and not tgisinternal) as "sharedVolumeGatewayDeleteFence",
        exists(select 1 from pg_constraint
          where conname = 'shared_volume_rate_events_action_ck'
            and pg_get_constraintdef(oid) like '%gateway_mutation%') as "sharedVolumeGatewayRateAction",
        exists(select 1 from information_schema.columns
          where table_schema = 'public' and table_name = 'shared_volume_rw_capabilities'
            and column_name = 'object_hash_key_version' and is_nullable = 'NO') as "sharedVolumeGatewayHashKeyVersion",
        -- 0066: scheduling state provenance distinguishes a sticky operator
        -- cordon from an automatically recoverable agent quarantine.
        exists(select 1 from information_schema.columns
          where table_schema = 'public' and table_name = 'hosts'
            and column_name = 'state_owner' and data_type = 'text'
            and is_nullable = 'NO' and column_default = '''system''::text') as "hostStateOwner",
        exists(select 1 from pg_constraint
          where conname = 'hosts_state_owner_ck' and conrelid = 'hosts'::regclass
            and contype = 'c' and pg_get_constraintdef(oid) like '%operator%'
            and pg_get_constraintdef(oid) like '%agent%'
            and pg_get_constraintdef(oid) like '%system%') as "hostStateOwnerConstraint"`;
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
      volumeNameHasDefault: false,
      volumeNameNotNull: true,
      snapshotRunFencing: true,
      localVolumeQuotaTables: 2,
      localVolumeHostTelemetry: 4,
      localSnapshotHostBinding: true,
      localVolumeReservationUnique: true,
      attachmentCommandFencing: true,
      sharedVolumeWriteGatewayVersion: true,
      sharedVolumeWriteGatewayFingerprint: true,
      sharedVolumeWriteGatewayConstraint: true,
      sharedVolumeGatewayLedgerTables: 5,
      sharedVolumeGatewayReservationColumns: 5,
      sharedVolumeOneLiveRwIndex: true,
      sharedVolumeGatewayDeleteFence: true,
      sharedVolumeGatewayRateAction: true,
      sharedVolumeGatewayHashKeyVersion: true,
      hostStateOwner: true,
      hostStateOwnerConstraint: true,
    });

    // Simulate the old control plane during a rolling deploy or rollback: it
    // inserts no name at all. The 0052 trigger must mint a deterministic label
    // before 0053 makes the column non-null, otherwise every old create 500s.
    await sql`INSERT INTO bauth_organization (id, name, slug)
              VALUES ('org_legacy_volume_migration', 'legacy volume migration', 'legacy-volume-migration')`;
    const [legacy] = await sql<{ name: string }[]>`
      INSERT INTO volumes (id, org_id, size_gb, state)
      VALUES ('vol_legacy_volume_migration', 'org_legacy_volume_migration', 1, 'available')
      RETURNING name
    `;
    expect(legacy?.name).toBe('local-vol_legacy_volume_migration');

    const [sentinel] = await sql<{ name: string }[]>`
      INSERT INTO volumes (id, org_id, name, size_gb, state)
      VALUES ('vol_user_named_sentinel', 'org_legacy_volume_migration', '__legacy_volume_name__', 1, 'available')
      RETURNING name
    `;
    expect(sentinel?.name).toBe('__legacy_volume_name__');
  } finally {
    await sql.end();
  }
}

test.skipIf(!DB_READY)('the complete migration chain installs fresh and upgrades the pre-regional-cache schema', async () => {
  // Tripwire: this pins to the CURRENT final migration on purpose. A new
  // migration landing on top must update this number — the point is to force
  // a conscious look at assertFinalSchema() below rather than let coverage
  // silently drift as more migrations stack up.
  expect(finalMigration.folderMillis).toBe(1788089634000);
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
    await main`INSERT INTO hosts (id, region, zone, public_ip, state, cpu_total, ram_total_mb,
                                  disk_total_gb, last_heartbeat)
               VALUES ('state_owner_ready_legacy', 'test', 'test', '203.0.113.71', 'ready', 8, 16384, 500, now()),
                      ('state_owner_drain_legacy', 'test', 'test', '203.0.113.72', 'draining', 8, 16384, 500, now()),
                      ('state_owner_quarantine_legacy', 'test', 'test', '203.0.113.73', 'quarantined', 8, 16384, 500, now())`;
    await main.end();
    await runMigrator(databaseUrl(names[1]));
    await assertFinalSchema(databaseUrl(names[1]));
    const upgraded = postgres(databaseUrl(names[1]), { max: 1, prepare: false });
    const ownership = await upgraded<{ id: string; state_owner: string }[]>`
      SELECT id, state_owner FROM hosts WHERE id LIKE 'state_owner_%_legacy' ORDER BY id`;
    expect(Array.from(ownership, (row) => ({ id: row.id, state_owner: row.state_owner }))).toEqual([
      { id: 'state_owner_drain_legacy', state_owner: 'operator' },
      { id: 'state_owner_quarantine_legacy', state_owner: 'operator' },
      { id: 'state_owner_ready_legacy', state_owner: 'system' },
    ]);
    await upgraded.end();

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
