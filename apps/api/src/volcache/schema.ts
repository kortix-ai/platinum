// Volume caches (/v1/caches, volcache/service.ts): named, immutable copies of
// a prepared directory tree that a later sandbox starts from instead of
// rebuilding it (node_modules and a package store, a checkout, Docker's data
// root).
//
// One row per entry, keyed (org, namespace, key). The data is a hidden block
// volume of the org (volumes.kind = 'cache'): a fork of the commit that was
// saved, so it shares that commit's content-addressed blocks and nothing is
// uploaded or stored twice. A restore forks the entry again into an ordinary
// volume the caller owns. No sandbox ever mounts the entry's own volume, so a
// restore can never change what the next restore starts from.
//
// Regional, like volumes: an entry lives where its volume does.
//
// Re-exported from db/schema.ts so drizzle-kit and the migrator see it.

import { pgTable, text, bigint, integer, timestamp, index, uniqueIndex } from 'drizzle-orm/pg-core';
import { sql } from 'drizzle-orm';
import { bauthOrganization } from '../auth/schema';

const big = (name: string) => bigint(name, { mode: 'number' });
const ts = (name: string) => timestamp(name, { withTimezone: true });

export const volumeCacheEntries = pgTable('volume_cache_entries', {
  id: text('id').primaryKey(),                                   // vce_<ulid>
  orgId: text('org_id').notNull().references(() => bauthOrganization.id, { onDelete: 'cascade' }),
  namespace: text('namespace').notNull(),
  key: text('key').notNull(),
  // The hidden volume (kind 'cache') that holds the entry; its head is the
  // saved commit. Null while the save is still forking it (the row reserves
  // the key and the budget first): no restore reads such a row, and one left
  // behind by a crash is cleared by the sweep (volcache/service.ts).
  volumeId: text('volume_id'),
  // Where the saved commit came from, for the record.
  sourceVolumeId: text('source_volume_id'),
  sourceCommitId: text('source_commit_id'),
  region: text('region'),
  // The saved commit's file bytes: what the org's cache budget counts.
  sizeBytes: big('size_bytes').notNull(),
  fileCount: big('file_count').notNull().default(0),
  // Idle lifetime: the entry goes this long after its last restore (or its save).
  ttlSeconds: integer('ttl_seconds').notNull(),
  hits: big('hits').notNull().default(0),
  lastHitAt: ts('last_hit_at'),
  createdAt: ts('created_at').defaultNow().notNull(),
  createdBy: text('created_by'),
  // Set when the entry is evicted, expired or deleted: no restore finds it from
  // then on, and the sweep deletes its volume, then the row.
  evictedAt: ts('evicted_at'),
  evictReason: text('evict_reason'),
}, (t) => ({
  // One live entry per key. An evicted row keeps its key until the sweep
  // removes it, so the index covers live rows only.
  keyUq: uniqueIndex('volume_cache_entries_key_uq').on(t.orgId, t.namespace, t.key).where(sql`evicted_at IS NULL`),
  // Prefix lookups and LRU order within a namespace.
  nsIdx: index('volume_cache_entries_ns_idx').on(t.orgId, t.namespace, t.createdAt),
  // The sweep's work list.
  evictedIdx: index('volume_cache_entries_evicted_idx').on(t.evictedAt).where(sql`evicted_at IS NOT NULL`),
}));
