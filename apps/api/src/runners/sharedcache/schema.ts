// Runners shared cache (runners/sharedcache): actions/cache entry metadata in
// Postgres, for a runner cache of several nodes over one S3 bucket. Same shape
// and rules as the SQLite store a single host keeps (apps/runner-cache
// src/store.ts): one row per (org, repo, scope, key, version), pending under a
// lease or committed and immutable, first finalize wins. Tenancy is
// (org_id, repo_id), GitHub's repository id, as on the host: two orgs that
// run one GitHub repository never share an entry.
//
// The cache nodes write runner_cache_entries, runner_cache_repo_stats and
// runner_cache_sweeps and read runner_cache_policies; the control plane only
// reads entries and writes policies, always for one org. Times are epoch
// milliseconds.
//
// Re-exported from db/schema.ts so drizzle-kit and the migrator see it.

import { pgTable, text, bigint, bigserial, integer, index, uniqueIndex, primaryKey, check } from 'drizzle-orm/pg-core';
import { sql } from 'drizzle-orm';
import { bauthOrganization } from '../../auth/schema';

const big = (name: string) => bigint(name, { mode: 'number' });

export const runnerCacheEntries = pgTable('runner_cache_entries', {
  id: bigserial('id', { mode: 'number' }).primaryKey(),
  orgId: text('org_id').notNull().references(() => bauthOrganization.id, { onDelete: 'cascade' }),
  repoId: big('repo_id').notNull(),
  ownerId: big('owner_id').notNull(),
  scope: text('scope').notNull(),
  key: text('key').notNull(),
  version: text('version').notNull(),
  state: text('state').notNull(),
  uploadId: text('upload_id').unique(),
  blobId: text('blob_id').notNull().unique(),
  leaseOwner: text('lease_owner'),
  leaseExp: big('lease_exp'),
  size: big('size'),
  trusted: integer('trusted').notNull().default(0),
  createdAt: big('created_at').notNull(),
  committedAt: big('committed_at'),
  lastAccessAt: big('last_access_at'),
  runId: text('run_id'),
  jobId: text('job_id'),
  event: text('event'),
  sha: text('sha'),
  headRepoId: big('head_repo_id'),
  // The node that took the upload: its staging dir and, until s3_at is set,
  // the only copy of the blob.
  node: text('node'),
  // What a lease takeover replaced (so the new owner can clean up locally).
  prevUploadId: text('prev_upload_id'),
  prevNode: text('prev_node'),
  // Durable once s3_at is set; sha256 of the bytes uploaded, checked on every
  // fill from S3.
  sha256: text('sha256'),
  s3At: big('s3_at'),
  s3Attempts: integer('s3_attempts').notNull().default(0),
  s3NextAt: big('s3_next_at'),
  s3Error: text('s3_error'),
}, (t) => ({
  stateCheck: check('runner_cache_entries_state_check', sql`${t.state} IN ('pending', 'committed')`),
  identity: uniqueIndex('runner_cache_entries_identity_uniq').on(t.orgId, t.repoId, t.scope, t.key, t.version),
  org: index('runner_cache_entries_org_idx').on(t.orgId, t.repoId, t.committedAt.desc()),
  lookup: index('runner_cache_entries_lookup_idx').on(t.orgId, t.repoId, t.scope, t.version, t.state, t.committedAt.desc()),
  lease: index('runner_cache_entries_lease_idx').on(t.state, t.leaseExp),
  lru: index('runner_cache_entries_lru_idx').on(t.orgId, t.repoId, t.trusted, t.lastAccessAt),
  // Each node's upload queue: committed, not yet in S3.
  s3Queue: index('runner_cache_entries_s3_queue_idx').on(t.node, t.s3NextAt).where(sql`s3_at IS NULL AND state = 'committed'`),
}));

/** Hit and save counters per repository. */
export const runnerCacheRepoStats = pgTable('runner_cache_repo_stats', {
  orgId: text('org_id').notNull().references(() => bauthOrganization.id, { onDelete: 'cascade' }),
  repoId: big('repo_id').notNull(),
  hits: big('hits').notNull().default(0),
  misses: big('misses').notNull().default(0),
  saves: big('saves').notNull().default(0),
  writeDenied: big('write_denied').notNull().default(0),
  bytesSaved: big('bytes_saved').notNull().default(0),
  bytesRestored: big('bytes_restored').notNull().default(0),
  updatedAt: big('updated_at').notNull(),
}, (t) => ({
  pk: primaryKey({ columns: [t.orgId, t.repoId] }),
}));

/**
 * Per-org retention: an entry not restored for this many days is deleted
 * everywhere (S3 included). Set by an operator (setCachePolicy); no row means
 * the cache's own default.
 */
export const runnerCachePolicies = pgTable('runner_cache_policies', {
  orgId: text('org_id').primaryKey().references(() => bauthOrganization.id, { onDelete: 'cascade' }),
  retentionDays: integer('retention_days').notNull(),
  plan: text('plan'),
  updatedAt: big('updated_at').notNull(),
}, (t) => ({
  positive: check('runner_cache_policies_retention_check', sql`${t.retentionDays} > 0`),
}));

/**
 * Cluster-wide sweeps (global eviction, retention, S3 orphans) leased to one
 * node at a time. System rows, not tenant data.
 */
export const runnerCacheSweeps = pgTable('runner_cache_sweeps', {
  name: text('name').primaryKey(),
  node: text('node').notNull(),
  until: big('until').notNull(),
});
