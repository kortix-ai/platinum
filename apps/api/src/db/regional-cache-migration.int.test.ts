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
      sharedVolumeLegacyOneLiveRwIndex: boolean;
      sharedVolumeGatewayDeleteFence: boolean;
      sharedVolumeGatewayRateAction: boolean;
      sharedVolumeGatewayHashKeyVersion: boolean;
      juicefsGitProjects: boolean;
      juicefsGitProjectDeleteKind: boolean;
      juicefsIdentityBindingFences: number;
      juicefsStorageIdentityAuditColumns: number;
      juicefsRecoveryEpochWithoutBootstrap: number;
      finalMigrationApplied: boolean;
      juicefsRecoveryHandoffImmutable: boolean;
      juicefsTransportClosureSupersedeState: boolean;
      juicefsRecoveryAuthorityTables: number;
      juicefsRecoveryEvidenceTables: number;
      juicefsRecoveryEvidenceDeferredFences: number;
      requestWatermarks: boolean;
      requestWatermarkColumns: number;
      requestWatermarkIndex: boolean;
      requestWatermarkChecks: number;
      segmentCompactColumns: number;
      segmentOpenPerResource: boolean;
      segmentLegacyOpenIndexGone: boolean;
      segmentInvariantChecks: number;
      segmentFillfactor: boolean;
      watermarkSegWriterStamp: boolean;
      writerFenceTable: boolean;
      writerFenceIndexes: number;
      writerFenceCondition: boolean;
      writerFenceEnableAlways: boolean;
      writerFenceStorageColumns: number;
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
          where schemaname = 'public' and indexname = 'volume_attachments_one_live_rw_per_legacy_volume_uq') as "sharedVolumeLegacyOneLiveRwIndex",
        exists(select 1 from pg_trigger
          where tgname = 'shared_volume_gateway_reservation_delete_fence' and not tgisinternal) as "sharedVolumeGatewayDeleteFence",
        exists(select 1 from pg_constraint
          where conname = 'shared_volume_rate_events_action_ck'
            and pg_get_constraintdef(oid) like '%gateway_mutation%') as "sharedVolumeGatewayRateAction",
        exists(select 1 from information_schema.columns
                where table_schema = 'public' and table_name = 'shared_volume_rw_capabilities'
                  and column_name = 'object_hash_key_version' and is_nullable = 'NO') as "sharedVolumeGatewayHashKeyVersion",
        -- Canonical 0066: a fresh graph carries opaque Git project metadata and
        -- the final project-purge operation is admitted by the DB constraint.
        to_regclass('public.juicefs_git_projects') is not null as "juicefsGitProjects",
        exists(select 1 from pg_constraint
                where conname = 'juicefs_volume_operations_kind_ck'
                  and conrelid = 'juicefs_volume_operations'::regclass
                  and pg_get_constraintdef(oid) like '%git_project_delete%') as "juicefsGitProjectDeleteKind",
        -- Canonical 0066: every durable JuiceFS graph edge is write-once after the
        -- documented initial bind, rather than merely tenant-scoped.
        (select count(*)::int from pg_trigger
          where tgname in (
            'juicefs_volume_attachment_identity_immutable_fence',
            'juicefs_snapshot_identity_immutable_fence',
            'juicefs_git_project_identity_immutable_fence',
            'juicefs_git_workspace_identity_immutable_fence',
            'juicefs_git_checkpoint_identity_immutable_fence',
            'juicefs_git_merge_identity_immutable_fence',
            'juicefs_operation_identity_binding_immutable_fence'
          ) and not tgisinternal) as "juicefsIdentityBindingFences",
        -- Canonical 0066: the control plane records only a redacted storage identity
        -- hash, never host-only storage coordinates or credentials.
        (select count(*)::int from information_schema.columns
          where table_schema = 'public'
            and (table_name, column_name) in (
              ('hosts', 'juicefs_storage_identity_hash'),
              ('juicefs_filesystem_bootstraps', 'storage_identity_hash')
            )) as "juicefsStorageIdentityAuditColumns",
        -- Canonical 0067: a recovery epoch is a fence ON a filesystem, so one
        -- must not survive the chain for a namespace with no ready bootstrap.
        -- Such a row fences the very bootstrap that would create the filesystem
        -- and is unrecoverable from any surface that exists today.
        (select count(*)::int from juicefs_filesystem_recovery_epochs e
          where e.state = 'manual_required'
            and not exists (select 1 from juicefs_filesystem_bootstraps b
                             where b.namespace = e.namespace
                               and b.state = 'ready')) as "juicefsRecoveryEpochWithoutBootstrap",
        -- 0086–0096 are the append-only JuiceFS recovery authority chain.
        -- 0097 is its no-op snapshot resync, so pin the actual tables and
        -- fences as well as the final ledger entry.
        exists(select 1 from drizzle.__drizzle_migrations
               where hash = ${finalMigration.hash}
                 and created_at = ${finalMigration.folderMillis}) as "finalMigrationApplied",
        exists(select 1 from pg_trigger
                where tgname = 'juicefs_recovery_handoff_immutable'
                  and not tgisinternal) as "juicefsRecoveryHandoffImmutable",
        exists(select 1 from pg_constraint
                where conname = 'juicefs_transport_closures_state_ck'
                  and pg_get_constraintdef(oid) like '%superseding%'
                  and pg_get_constraintdef(oid) like '%reproving%') as "juicefsTransportClosureSupersedeState",
        (select count(*)::int from pg_class
          where relkind = 'r' and relname in (
            'juicefs_recovery_handoffs',
            'juicefs_transport_closures',
            'juicefs_filesystem_recovery_participants',
            'juicefs_filesystem_recovery_resource_obligations',
            'juicefs_filesystem_recovery_rounds',
            'juicefs_filesystem_recovery_round_observations',
            'juicefs_filesystem_recovery_maintenance_members'
          )) as "juicefsRecoveryAuthorityTables",
        (select count(*)::int from pg_class
          where relkind = 'r' and relname in (
            'juicefs_filesystem_recovery_evidence_attempts',
            'juicefs_filesystem_recovery_evidence_submissions'
          )) as "juicefsRecoveryEvidenceTables",
        (select count(*)::int from pg_trigger
          where tgname in (
            'juicefs_recovery_evidence_attempt_first_submission_trg',
            'juicefs_recovery_evidence_submission_first_attempt_trg'
          ) and tgdeferrable and tginitdeferred) as "juicefsRecoveryEvidenceDeferredFences",
        -- The cumulative request receipt and frozen policy must be present
        -- with its complete shape on both fresh and upgraded databases.
        to_regclass('public.billing_request_watermarks') is not null as "requestWatermarks",
        (select count(*)::int from information_schema.columns
          where table_schema = 'public'
            and table_name = 'billing_request_watermarks'
            and (
              (column_name in ('id', 'org_id', 'sandbox_id') and data_type = 'text' and is_nullable = 'NO')
              or (column_name = 'user_id' and data_type = 'text' and is_nullable = 'YES')
              or (column_name = 'ts' and data_type = 'timestamp with time zone' and is_nullable = 'NO')
              or (column_name = 'unit_price_micros' and data_type = 'bigint' and is_nullable = 'NO')
              or (column_name = 'rows_enabled' and data_type = 'boolean' and is_nullable = 'NO')
              or (column_name in ('accumulators_enabled', 'enforced') and data_type = 'boolean' and is_nullable = 'YES')
              or (column_name = 'quantity' and data_type = 'bigint' and is_nullable = 'NO')
            )) as "requestWatermarkColumns",
        exists(select 1 from pg_indexes
          where schemaname = 'public'
            and tablename = 'billing_request_watermarks'
            and indexname = 'billing_request_watermarks_org_ts') as "requestWatermarkIndex",
        (select count(*)::int from pg_constraint
          where conrelid = 'billing_request_watermarks'::regclass
            and conname in (
              'billing_request_watermarks_unit_price_micros_check',
              'billing_request_watermarks_quantity_check'
            )) as "requestWatermarkChecks",
        -- 0074: the compact usage representation. Columns, the per-resource open
        -- key, and BOTH new CHECKs -- the two writer invariants the windowed
        -- readers rest on (a segment ends where it last billed; billed_secs never
        -- exceeds its span). Asserted on fresh AND upgraded databases because an
        -- upgraded one is where an ADD COLUMN ... NOT NULL would fail if the
        -- table were ever non-empty.
        (select count(*)::int from information_schema.columns
          where table_schema = 'public'
            and table_name = 'billing_usage_segments'
            and (
              (column_name in ('period_start', 'settled_through')
                 and data_type = 'timestamp with time zone' and is_nullable = 'NO')
              or (column_name = 'settle_count' and data_type = 'bigint' and is_nullable = 'NO')
            )) as "segmentCompactColumns",
        exists(select 1 from pg_indexes
          where schemaname = 'public'
            and tablename = 'billing_usage_segments'
            and indexname = 'billing_usage_segments_open_res_uniq') as "segmentOpenPerResource",
        -- The single-open-row-per-sandbox index this replaced permits only ONE
        -- open segment, which the two-resources-per-sandbox shape violates.
        not exists(select 1 from pg_indexes
          where schemaname = 'public'
            and tablename = 'billing_usage_segments'
            and indexname = 'billing_usage_segments_open_uniq') as "segmentLegacyOpenIndexGone",
        (select count(*)::int from pg_constraint
          where conrelid = 'billing_usage_segments'::regclass
            and conname in (
              'billing_usage_segments_close_aligned_chk',
              'billing_usage_segments_billed_span_chk'
            )) as "segmentInvariantChecks",
        -- fillfactor is not expressible in schema.ts and is therefore invisible
        -- to the db:gen drift check. Without it every settlement update goes
        -- off-page and the table regains the time-driven growth it exists to
        -- remove, silently. This is the only thing that would catch its loss.
        (select coalesce(reloptions, '{}') @> '{fillfactor=50}'
           from pg_class where oid = 'billing_usage_segments'::regclass) as "segmentFillfactor",
        -- The fleet-readiness stamp. Without it the cutover cannot tell that
        -- every process settling writes segments -- only that some writer does --
        -- and an older control plane would keep writing raw rows that nobody
        -- counts once the boundary is set.
        exists(select 1 from information_schema.columns
          where table_schema = 'public'
            and table_name = 'sandbox_billing_watermark'
            and column_name = 'seg_writer_at') as "watermarkSegWriterStamp",
        -- 0082's evidence table and its two read paths (the readiness window,
        -- and "which sandbox is this process settling"). Born with the table, so
        -- the hot-table index lint does not apply.
        exists(select 1 from pg_class
          where relname = 'billing_writer_fence_hits' and relkind = 'r') as "writerFenceTable",
        (select count(*)::int from pg_indexes
          where schemaname = 'public' and tablename = 'billing_writer_fence_hits'
            and indexname in ('bill_wfence_refused_idx', 'bill_wfence_sandbox_idx')) as "writerFenceIndexes",
        -- THE FENCE ITSELF, and its exact condition. Neither is expressible in
        -- schema.ts, so db:gen is blind to both: this is the only thing that
        -- would catch the trigger being dropped, or -- far worse, because it
        -- fails silently and in the safe-looking direction -- its WHEN clause
        -- being widened. Each clause is load-bearing and is pinned separately:
        -- drop the billed_through comparison and the cutover's own open_ver bump
        -- gets fenced; drop the finalized_at test and an undelete leaves a live
        -- sandbox with a closed watermark, i.e. running free; drop the
        -- seg_writer_at test and every settlement in the fleet stops.
        (select pg_get_triggerdef(t.oid) ~ 'BEFORE UPDATE ON public\.sandbox_billing_watermark'
            and pg_get_triggerdef(t.oid) ~ 'new\.billed_through > old\.billed_through'
            -- The storage arm, pinned separately. Compute and storage advance
            -- INDEPENDENT watermarks, and a stopped box billing storage never
            -- touches billed_through -- most of a real fleet. A fence that lost
            -- this clause would still read as though it covered every writer.
            -- COALESCEd on BOTH sides since 0085, and the pin moved with it
            -- rather than being relaxed. The column is nullable, and a bare
            -- a bare new-greater-than-old with old NULL evaluates to NULL rather
            -- than false, so the whole predicate goes NULL and the trigger does
            -- not fire at all: an unstamped build advanced the arm from NULL and
            -- debited the GiB-hours with no evidence. Pinning the coalesced form
            -- is what stops a later, tidier-looking edit reintroducing it.
            -- Backslashes DOUBLED. This is a template literal, so a single
            -- backslash is eaten by JS before Postgres ever sees it: the
            -- neighbouring pins above degrade from an escaped dot to "any
            -- character" and still happen to match, but an eaten backslash in
            -- front of a parenthesis leaves the regex unbalanced and Postgres
            -- rejects it outright.
            and pg_get_triggerdef(t.oid) ~ 'COALESCE\\(new\\.storage_billed_through, ''-infinity'
            and pg_get_triggerdef(t.oid) ~ 'COALESCE\\(old\\.storage_billed_through, ''-infinity'
            and pg_get_triggerdef(t.oid) ~ 'old\.finalized_at IS NULL'
            and pg_get_triggerdef(t.oid) ~ 'new\.seg_writer_at IS DISTINCT FROM old\.seg_writer_at'
           from pg_trigger t
           join pg_class c on c.oid = t.tgrelid
          where c.relname = 'sandbox_billing_watermark'
            and t.tgname = 'trg_billing_refuse_unstamped_settlement'
            and not t.tgisinternal) as "writerFenceCondition",
        -- 0083, re-applied by 0085 because CREATE TRIGGER resets it. 'O'
        -- (ORIGIN) does not fire under session_replication_role='replica' --
        -- what pg_restore --disable-triggers sets and a logical replication
        -- apply worker runs under, i.e. the paths that replay old writes. The
        -- readiness gate asserts on this flag, so a fence that silently
        -- reverted to 'O' would pass a presence check while sitting inert.
        (select t.tgenabled = 'A'
           from pg_trigger t
           join pg_class c on c.oid = t.tgrelid
          where c.relname = 'sandbox_billing_watermark'
            and t.tgname = 'trg_billing_refuse_unstamped_settlement'
            and not t.tgisinternal) as "writerFenceEnableAlways",
        -- 0084. Without these a storage-only refusal is recorded against two
        -- EQUAL compute watermarks and reads as a no-op.
        (select count(*)::int from information_schema.columns
          where table_name = 'billing_writer_fence_hits'
            and column_name in ('old_storage_billed_through',
                                'new_storage_billed_through')) as "writerFenceStorageColumns"`;
    expect(state).toEqual({
      ledgerCount: migrations.length,
      watermark: String(finalMigration.folderMillis),
      finalMigrationApplied: true,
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
      sharedVolumeLegacyOneLiveRwIndex: true,
      sharedVolumeGatewayDeleteFence: true,
      sharedVolumeGatewayRateAction: true,
      sharedVolumeGatewayHashKeyVersion: true,
      juicefsGitProjects: true,
      juicefsGitProjectDeleteKind: true,
      juicefsIdentityBindingFences: 7,
      juicefsStorageIdentityAuditColumns: 2,
      juicefsRecoveryEpochWithoutBootstrap: 0,
      juicefsRecoveryHandoffImmutable: true,
      juicefsTransportClosureSupersedeState: true,
      juicefsRecoveryAuthorityTables: 7,
      juicefsRecoveryEvidenceTables: 2,
      juicefsRecoveryEvidenceDeferredFences: 2,
      requestWatermarks: true,
      requestWatermarkColumns: 10,
      requestWatermarkIndex: true,
      requestWatermarkChecks: 2,
      segmentCompactColumns: 3,
      segmentOpenPerResource: true,
      segmentLegacyOpenIndexGone: true,
      segmentInvariantChecks: 2,
      segmentFillfactor: true,
      watermarkSegWriterStamp: true,
      writerFenceTable: true,
      writerFenceIndexes: 2,
      writerFenceCondition: true,
      writerFenceEnableAlways: true,
      writerFenceStorageColumns: 2,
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

test.skipIf(!DB_READY)('the complete migration chain installs fresh and upgrades current main and the old draft schema', async () => {
  // 0099 is the generated no-op snapshot after the append-only recovery
  // migrations. The schema assertions above pin both the main billing chain
  // and the recovery authority objects; this timestamp prevents either side
  // from being silently omitted from a future chain update.
  //
  // It moved with the renumber from 0086-0097 to 0088-0099, and again for 0100
  // (the JuiceFS usage-batch capability column). The value is what matters, not
  // the number in it: it has to sit ABOVE the entries the other branch numbered
  // from the same base, or drizzle skips this whole chain on any database that
  // took that branch first. 1789467736487 > 1789224051632, so that holds.
  // Moved again for 0101 (sandboxes.snap_refs_capture_token): 1789584138742.
  // Moved again for 0102 (sandboxes.billable_since + its state trigger):
  // 1789663200589.
  // Moved for 0103 (storage_nodes, storage_node_bootstrap_tokens, and the
  // api_keys machine binding widened to three columns): 1789749600589.
  //
  // Moved again for 0104 (volumes.kind, the customer-facing product word):
  // 1789772291873. 0103 and 0104 were authored on separate branches from the
  // same base; the numbers are cosmetic, but the one that lands SECOND must
  // carry the higher `when`, or drizzle reads it as below the watermark and
  // skips it in silence.
  //
  // Moved for 0105 (volume_barriers, the durability barrier receipt):
  // 1789787193267, which sits above 0104's.
  //
  // Moved for 0106 (cache_generation on storage_nodes, and the same column on
  // cache_nodes, which schema.ts has declared since the regional cache landed
  // and no migration ever created): 1789800007221.
  //
  // Moved for 0107 (host_cas_tier_hourly + host_cas_tier_cursor, the per-host
  // CAS chunk-source rollup): 1789812743498.
  //
  // Moved for 0108 (volume_billing_intervals / _config_epochs / _usage, the
  // Volume meter): 1789825084011. Its first draft was
  // hand-numbered 0101, which now sits far below this watermark and would have
  // been skipped with exit 0 — the exact silence this pin exists to catch.
  //
  // Moved for 0109 (JuiceFS deployment namespace constraints): 1789843756955.
  //
  // Moved for 0111-0114 (volumes: commits, mounts, merge jobs, hardening, and
  // inline commit metadata): 1790266436494.
  //
  // Moved for 0115 (hosts.unarchive_refs_v, the unarchive-reader capability the
  // archive-tarball reaper is gated on): 1790374027394.
  //
  // Moved for 0116 (volumes.sync_mode, drive or git sync): 1790510255247.
  //
  // Moved for 0117 (sandboxes.auto_resume, whether an inbound preview request
  // may wake a stopped sandbox): 1790692505663.
  //
  // Moved for 0118 (billing_notifications.delivered_at / delivery_attempted_at,
  // the delivery state of auto top-up pause notices): 1790786640455.
  //
  // Moved for 0119 (volume_drive_log, the drive change log): 1791040095700.
  //
  // Moved for 0120 (volume_mounts.pinned_commit_id, read-only mounts at a tag
  // or commit): 1791101955123.
  //
  // Moved for 0121 (sandboxes.region backfill for fork and clone rows):
  // 1791124606387.
  //
  // Moved for 0122 (volume_drive_log inline_meta and inline_data, small files
  // carried in the drive change log): 1791324348746.
  //
  // Moved for 0123 (snapshot-only: the volumes (org_id, id) index is built
  // CONCURRENTLY from migrations/2026-10-08-volumes-org-live-id-index.sql):
  // 1791415652894.
  //
  // Moved for 0124 (volume_org_usage, the trigger-kept per-org sum of
  // unique_bytes the stored-bytes budget reads): 1791416526844.
  //
  // Moved for 0125 (cache_node_insight, what each L2 cache node holds):
  // 1791417000000. Numbered after 0123-0124 (volumes), which land first.
  //
  // Moved for 0126 (host_cas_tier_hourly/_cursor per chunk class, fetch cause
  // and snapshot age): 1791418000000.
  //
  // Moved for 0127 (volumes.swept_bytes / swept_at, the last sweep's
  // measurement and its clock): 1791467603349.
  //
  // Moved for 0128 (data only: archived sandboxes' billable_since floored at
  // the migration, so archived storage billing starts there): 1791499542697.
  //
  // Moved for 0129 (billing_usage_period_org.volume_accrued_micros, volume
  // storage metered in any region, shipped by the settlement outbox):
  // 1791572774824.
  //
  // Moved for 0130 (volumes.created_by and billing_usage_period_user
  // .volume_accrued_micros, volume spend attributed to the member who created
  // the volume): 1791660828115.
  //
  // Moved for 0131 (trigger only: a tombstoned archived box keeps
  // billable_since, so its close-out can floor the archived tail):
  // 1791661000000.
  //
  // Moved for 0132 (billing_request_journal, the crash journal of the
  // in-memory request meter): 1791661300000.
  //
  // Moved for 0133 (egress cursor + hourly tables, snapshots.kind/billed_through
  // and templates.created_by for the egress, snapshot and build meters):
  // 1791668371281.
  //
  // Moved for 0134 (billing_settlement_outbox.next_attempt_at, per-row retry
  // scheduling for the settlement shipper): 1791692053258.
  //
  // Moved for 0135 (host pools: hosts.pool, host_bootstrap_tokens.pool,
  // sandboxes.pool/pool_fallback/placed_pool and the placed_pool trigger):
  // 1791925760793.
  //
  // Moved for 0136 (guest kernel placement: hosts.guest_kernel,
  // templates.guest_kernel): 1791996566372.
  //
  // Moved for 0137 (sandboxes.env_var_keys/env_version and the
  // sandboxes_env_derived trigger, env_vars off the hot path): 1792152651662.
  //
  // Moved for 0138/0139 (volume_drive_log.commit_sub_path,
  // volume_mounts.sub_current_commit_id): 1792200407774.
  //
  // Moved for 0140 (volume_node_replicas and volume_mounts.share_requested/
  // share_effective/replica_id/share_fallback_reason, the node-share model):
  // 1792268614953.
  //
  // Moved for 0141 (volume_directory, the global record of where each volume
  // lives): 1792305149570.
  //
  // Moved for 0142 (sandbox_spawn_admissions + sandbox_spawn_admit(), the
  // in-flight create gate for a create that skips the spawn lock):
  // 1792320124440.
  //
  // Moved for 0143 (volume_drive_log.stream_vid, the sequencer stream's link
  // of a commit row to its writer's stream row): 1792331108952.
  //
  // Moved for 0144 (volume_chunks, the format-2 chunk catalog): 1792340481875.
  //
  // Moved for 0145 (inference_requests, one row per named-model inference
  // request): 1792618408825.
  //
  // Moved for 0146 (inference_requests.phases, the hot-path timings of each
  // named-model request): 1792622314707.
  //
  // Moved for 0147 (auth_invalidations, credential-cache evictions every
  // control-plane process polls): 1792705703200.
  //
  // Moved for 0148 (bauth_invitation.created_at, the field better-auth's
  // organization plugin writes on every invitation): 1792719097621.
  //
  // Updating this pin is the deliberate act the guard exists to force: a chain
  // update that did not mean to move the tail will fail here first.
  expect(finalMigration.folderMillis).toBe(1792719097621);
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
    // Exercise the actual published main boundary, not the final no-op
    // snapshot: every appended JuiceFS recovery migration must run here.
    const mainBoundary = migrations.findIndex((migration) => migration.folderMillis === 1788998717538); // 0085
    expect(mainBoundary).toBeGreaterThanOrEqual(0);
    await applyPrefix(main, mainBoundary + 1);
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


test.skipIf(!DB_READY)('canonical JuiceFS migration keeps fork edges per-operation while allowing one checkpoint to produce multiple targets', async () => {
  const name = `pt_juicefs_identity_${process.pid}_${Date.now()}`;
  if (!/^pt_juicefs_identity_[0-9]+_[0-9]+$/.test(name)) throw new Error('unsafe scratch database name');
  const admin = postgres(baseUrl, { max: 1, prepare: false });
  try {
    await admin.unsafe(`create database "${name}"`);
    const scratchUrl = databaseUrl(name);
    await runMigrator(scratchUrl);
    const scratch = postgres(scratchUrl, { max: 1, prepare: false, onnotice: () => {} });
    try {
      const org = 'org_juicefs_identity';
      const source = 'vol_juicefs_identity_source';
      const targetOne = 'vol_juicefs_identity_target_one';
      const targetTwo = 'vol_juicefs_identity_target_two';
      const snapshot = 'snap_juicefs_identity';
      const operation = 'jfop_juicefs_identity_one';
      const operationTwo = 'jfop_juicefs_identity_two';
      await scratch`INSERT INTO bauth_organization (id, name, slug)
                    VALUES (${org}, 'identity', 'juicefs-identity')`;
      for (const [id, volumeName] of [[source, 'source'], [targetOne, 'target-one'], [targetTwo, 'target-two']] as const) {
        await scratch`INSERT INTO volumes
          (id, org_id, name, type, driver, size_gb, inode_quota, state, backing_type)
          VALUES (${id}, ${org}, ${volumeName}, 'shared', 'juicefs', 1, 1000, 'available', 'juicefs')`;
      }
      await scratch`INSERT INTO volume_snapshots
        (id, volume_id, org_id, type, driver, state, source_generation)
        VALUES (${snapshot}, ${source}, ${org}, 'shared', 'juicefs', 'ready', 1)`;

      // The user-visible scalar is a latest-restore projection. A second
      // distinct fork may advance it without retargeting either restore op.
      await scratch`UPDATE volume_snapshots SET restore_volume_id = ${targetOne} WHERE id = ${snapshot}`;
      await scratch`UPDATE volume_snapshots SET restore_volume_id = ${targetTwo} WHERE id = ${snapshot}`;
      const [projection] = await scratch<{ restoreVolumeId: string }[]>`
        SELECT restore_volume_id AS "restoreVolumeId" FROM volume_snapshots WHERE id = ${snapshot}`;
      expect(projection?.restoreVolumeId).toBe(targetTwo);

      // The restore route inserts the complete immutable graph in one write.
      // This executes against the migrated 0087 trigger rather than merely
      // source-matching the route: a later target/snapshot/expected UPDATE
      // would be rejected after a host create may already have run.
      await scratch`INSERT INTO juicefs_volume_operations
        (id, org_id, volume_id, target_volume_id, snapshot_id, kind, idempotency_key, request_hash, expected)
        VALUES (
          ${operation}, ${org}, ${source}, ${targetOne}, ${snapshot}, 'restore',
          'restore-identity-key-one', ${'a'.repeat(64)},
          ${JSON.stringify({ sourceVolumeId: source, targetVolumeId: targetOne, snapshotId: snapshot, sourceGeneration: 1, targetGeneration: 1, volumeGeneration: 1 })}
        )`;
      // A second caller key is a distinct immutable fork edge, not a mutation
      // of the first operation or the checkpoint's source identity.
      await scratch`INSERT INTO juicefs_volume_operations
        (id, org_id, volume_id, target_volume_id, snapshot_id, kind, idempotency_key, request_hash, expected)
        VALUES (
          ${operationTwo}, ${org}, ${source}, ${targetTwo}, ${snapshot}, 'restore',
          'restore-identity-key-two', ${'b'.repeat(64)},
          ${JSON.stringify({ sourceVolumeId: source, targetVolumeId: targetTwo, snapshotId: snapshot, sourceGeneration: 1, targetGeneration: 1, volumeGeneration: 1 })}
        )`;
      const [restoreEdges] = await scratch<{ count: number }[]>`
        SELECT count(*)::int AS count FROM juicefs_volume_operations
        WHERE id IN (${operation}, ${operationTwo})
          AND volume_id = ${source} AND snapshot_id = ${snapshot}`;
      expect(restoreEdges?.count).toBe(2);
      let retargetError: unknown;
      try {
        await scratch`UPDATE juicefs_volume_operations
          SET target_volume_id = ${targetTwo} WHERE id = ${operation}`;
      } catch (error) {
        retargetError = error;
      }
      expect(String(retargetError)).toContain('juicefs operation restore target binding is immutable');
      let sourceError: unknown;
      try {
        await scratch`UPDATE volume_snapshots
          SET volume_id = ${targetOne} WHERE id = ${snapshot}`;
      } catch (error) {
        sourceError = error;
      }
      expect(String(sourceError)).toContain('juicefs snapshot source identity is immutable');

      // Attribution IDs are immutable application data except for the FK's
      // deliberate ON DELETE SET NULL anonymization path. This must not turn a
      // normal user/account cleanup into a history-retention outage.
      const actor = 'usr_juicefs_identity';
      const project = 'jfgp_juicefs_identity';
      const merge = 'jfgm_juicefs_identity';
      await scratch`INSERT INTO bauth_user (id, email)
        VALUES (${actor}, 'juicefs-identity@example.invalid')`;
      await scratch`INSERT INTO juicefs_git_projects
        (id, org_id, project_key, quota_bytes, inode_quota, state)
        VALUES (${project}, ${org}, 'identity-project', 1073741824, 100000, 'ready')`;
      await scratch`INSERT INTO juicefs_git_merges
        (id, org_id, project_id, operation_id, source_branch, target_branch, actor_user_id, actor_type)
        VALUES (${merge}, ${org}, ${project}, 'jfop_git_identity', 'feature', 'main', ${actor}, 'user')`;
      await scratch`DELETE FROM bauth_user WHERE id = ${actor}`;
      const [anonymized] = await scratch<{ actorUserId: string | null }[]>`
        SELECT actor_user_id AS "actorUserId" FROM juicefs_git_merges WHERE id = ${merge}`;
      expect(anonymized?.actorUserId).toBeNull();
    } finally {
      await scratch.end();
    }
  } finally {
    await admin.unsafe(`drop database if exists "${name}" with (force)`).catch(() => {});
    await admin.end();
  }
}, 120_000);
