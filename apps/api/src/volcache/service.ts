// Volume caches: a saved directory tree that a later sandbox starts from
// instead of rebuilding it (dependencies and their store, a checkout, Docker's
// data root). Routes: api/caches.ts. Table: volcache/schema.ts.
//
// An entry is (org, namespace, key) -> a hidden block volume (kind 'cache')
// whose head is a fork of the commit that was saved. A fork copies the
// commit's metadata and shares its content-addressed blocks, so a save
// uploads nothing and stores nothing twice: what the org's object store holds
// is only the blocks no other commit of the org already had. A restore forks
// the entry's volume again into an ordinary volume the caller owns, mounts it
// like any other, and writes only its own changes. The entry's own volume is
// never mounted and is invisible to the volume API (vol/service.ts
// resolveVolume), so nothing a sandbox does to its restored copy can reach
// the next restore.
//
// No trash:
//   - only an explicit save makes an entry; keys are the client's (a lockfile
//     hash, an image-list hash) and immutable: a second save of a key is 409;
//   - each namespace keeps its `max_entries` most recently used entries;
//   - the org's entries together hold at most its budget (config.ts
//     volumeCacheMaxBytes, counted at each entry's file bytes when saved):
//     a save past it evicts the least recently used entries first, the newest
//     of each namespace last;
//   - an entry not restored for its ttl_seconds expires (sweepVolumeCaches).
// Evicting an entry deletes its volume; blocks a restored copy still uses
// stay, by the block sweep's reachability rule (vol/sweep.ts).

import { and, desc, eq, inArray, isNotNull, isNull, sql } from 'drizzle-orm';
import { ulid } from 'ulid';
import { db } from '../db/client';
import { volumes } from '../db/schema';
import { volumeCacheEntries } from './schema';
import { volumeCacheMaxBytes } from '../config';
import { VolConflict, type CommitRecord, type VolumeRecord } from '../vol/commits';
import {
  CACHE_VOLUME_KIND, createVolume, deleteVolume, forkVolume, resolveRef, resolveVolume, restorableCommit,
  type Author, type SyncMode,
} from '../vol/service';
import { fsTypeOf } from '../vol/sharedfs';

type Tx = any;
export type CacheEntry = typeof volumeCacheEntries.$inferSelect;
export type Hit = 'exact' | 'prefix' | 'miss';

const GIB = 1024 ** 3;
/** Idle lifetime of an entry when the save names none, and its bounds. */
export const DEFAULT_TTL_S = 7 * 86_400;
export const MIN_TTL_S = 60;
export const MAX_TTL_S = 30 * 86_400;
/** Entries one namespace keeps when the save names no max_entries, and its bounds. */
export const DEFAULT_MAX_ENTRIES = 3;
export const MAX_MAX_ENTRIES = 20;
/** Live entries one org may hold, whatever its budget. */
export const ORG_MAX_ENTRIES = 100;
/** The largest single entry, whatever the org's budget. */
export const ENTRY_MAX_BYTES = 100 * GIB;
/** restore_keys one restore may try. */
export const MAX_RESTORE_KEYS = 8;
/** A save whose fork never finished leaves its reserved row: cleared after this. */
const ABANDONED_SAVE_MS = 60 * 60_000;
/** Rows the sweep handles per pass. */
const SWEEP_BATCH = 100;

const NAMESPACE_RE = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/;
const KEY_RE = /^[A-Za-z0-9][A-Za-z0-9._:+=-]{0,255}$/;
export const NAMESPACE_RULE = 'namespace is 1-128 letters, numbers, dots, dashes, underscores, colons or slashes, starting with a letter or number';
export const KEY_RULE = 'key is 1-256 letters, numbers, dots, dashes, underscores, colons, plus or equals signs, starting with a letter or number';

export const newEntryId = () => `vce_${ulid()}`;
/** The name of an entry's own volume: derived from the entry id, so the sweep finds one a crashed save left behind. */
export const entryVolumeName = (entryId: string) => `vcache-${entryId.replace(/^vce_/, '').toLowerCase()}`;

const bad = (message: string) => new VolConflict(400, 'bad_request', message);

export function parseNamespace(v: unknown): string {
  if (typeof v !== 'string' || !NAMESPACE_RE.test(v)) throw bad(NAMESPACE_RULE);
  return v;
}
export function parseKey(v: unknown, field = 'key'): string {
  if (typeof v !== 'string' || !KEY_RE.test(v)) throw bad(field === 'key' ? KEY_RULE : `${field}: ${KEY_RULE.replace(/^key/, 'each entry')}`);
  return v;
}
function intIn(v: unknown, field: string, dflt: number, min: number, max: number): number {
  if (v === undefined || v === null) return dflt;
  if (typeof v !== 'number' || !Number.isInteger(v) || v < min || v > max) throw bad(`${field} must be an integer from ${min} to ${max}`);
  return v;
}
export const parseTtl = (v: unknown) => intIn(v, 'ttl_seconds', DEFAULT_TTL_S, MIN_TTL_S, MAX_TTL_S);
export const parseMaxEntries = (v: unknown) => intIn(v, 'max_entries', DEFAULT_MAX_ENTRIES, 1, MAX_MAX_ENTRIES);
/** A per-save namespace cap; null, like the other optional limits, means omitted. */
export function parseMaxBytes(v: unknown): number | undefined {
  if (v === undefined || v === null) return undefined;
  return intIn(v, 'max_bytes', 1, 1, Number.MAX_SAFE_INTEGER);
}
export function parseRestoreKeys(v: unknown): string[] {
  if (v === undefined || v === null) return [];
  if (!Array.isArray(v) || v.length > MAX_RESTORE_KEYS) throw bad(`restore_keys must be an array of at most ${MAX_RESTORE_KEYS} key prefixes`);
  return v.map((k) => parseKey(k, 'restore_keys'));
}

/** A LIKE pattern matching every key that starts with `prefix`. */
const likePrefix = (prefix: string) => `${prefix.replace(/[\\%_]/g, (m) => `\\${m}`)}%`;

const live = and(isNull(volumeCacheEntries.evictedAt), isNotNull(volumeCacheEntries.volumeId));

const iso = (d: Date | string | null | undefined) => (d ? new Date(d).toISOString() : null);

export function serializeEntry(e: CacheEntry, storedBytes: number | null = null) {
  const lastUse = new Date(e.lastHitAt ?? e.createdAt).getTime();
  return {
    id: e.id, namespace: e.namespace, key: e.key,
    size_bytes: Number(e.sizeBytes), file_count: Number(e.fileCount),
    // What the entry's own volume holds that nothing older of the org holds,
    // as the daily block sweep last measured it (billed as volume storage).
    stored_bytes: storedBytes,
    hits: Number(e.hits), last_hit_at: iso(e.lastHitAt), created_at: iso(e.createdAt),
    ttl_seconds: e.ttlSeconds, expires_at: new Date(lastUse + e.ttlSeconds * 1000).toISOString(),
    source_volume_id: e.sourceVolumeId, source_commit_id: e.sourceCommitId,
  };
}

/** Serializes saves and evictions of one org: its budget is one number. */
async function lockOrg(tx: Tx, orgId: string): Promise<void> {
  await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`volcache:${orgId}`}))`);
}

/** An entry's own volume: of this org, kind 'cache', not deleted. Never reachable through resolveVolume. */
async function entryVolume(orgId: string, by: { id?: string | null; name?: string }): Promise<VolumeRecord | null> {
  if (!by.id && !by.name) return null;
  const [row] = await db.select().from(volumes).where(and(
    eq(volumes.orgId, orgId), eq(volumes.kind, CACHE_VOLUME_KIND), isNull(volumes.deletedAt),
    by.id ? eq(volumes.id, by.id) : sql`lower(${volumes.name}) = lower(${by.name!})`,
  )).limit(1);
  return (row as VolumeRecord | undefined) ?? null;
}

// ── save ──────────────────────────────────────────────────────────────────

export type SaveInput = {
  namespace: string; key: string; volume: string; ref?: string;
  ttlSeconds: number; maxEntries: number; maxBytes?: number;
};

/**
 * Save `ref` (default head) of the org's volume `volume` as entry
 * (namespace, key). Reserves the key and checks the size first, forks, then
 * evicts what the namespace and the budget no longer hold.
 */
export async function saveEntry(orgId: string, author: Author, input: SaveInput): Promise<{ entry: CacheEntry; evicted: string[] }> {
  const maxBytes = volumeCacheMaxBytes(orgId);
  if (!maxBytes) throw new VolConflict(404, 'not_found', 'no such route');
  let vol = await resolveVolume(orgId, input.volume);
  if (!vol) throw new VolConflict(404, 'volume_not_found', 'volume not found');
  if (fsTypeOf(vol) === 'sharedfs') {
    throw new VolConflict(422, 'cache_unsupported_volume', `volume ${vol.name} is a shared volume; a cache entry is saved from a block volume`);
  }
  if (!input.ref || input.ref.toLowerCase() === 'head') {
    // A just-stopped sandbox's last save lands first, as a fork of head waits for it.
    await (await import('../vol/rootVolume')).awaitSingleWriterSettled(vol.id);
    vol = (await resolveVolume(orgId, vol.id)) ?? vol;
  }
  const found = await resolveRef(vol, input.ref);
  if (!found) throw new VolConflict(404, 'commit_not_found', `volume ${vol.name} has no commit or tag ${JSON.stringify(input.ref ?? 'head')}`, { ref: input.ref ?? 'head' });
  const at: CommitRecord = await restorableCommit(vol, found);
  if (at.expiredAt) {
    throw new VolConflict(409, 'commit_expired', `commit ${at.id} is past its retention; save a newer commit`, { commit_id: at.id });
  }
  const size = Number(at.logicalBytes);
  const cap = Math.min(maxBytes, ENTRY_MAX_BYTES, input.maxBytes ?? Infinity);
  if (size > cap) {
    throw new VolConflict(413, 'cache_too_large', `commit ${at.id} holds ${size} bytes of files; a cache entry of this organization holds at most ${cap}`, { size_bytes: size, max_bytes: cap });
  }

  const id = newEntryId();
  try {
    await db.transaction(async (tx: Tx) => {
      await lockOrg(tx, orgId);
      await tx.insert(volumeCacheEntries).values({
        id, orgId, namespace: input.namespace, key: input.key, volumeId: null,
        sourceVolumeId: vol!.id, sourceCommitId: at.id, region: vol!.region ?? null,
        sizeBytes: size, fileCount: Number(at.fileCount ?? 0), ttlSeconds: input.ttlSeconds,
        createdBy: author.userId ?? null,
      });
    });
  } catch (e: any) {
    if (e?.code === '23505' || e?.cause?.code === '23505') {
      throw new VolConflict(409, 'cache_key_exists', `namespace ${input.namespace} already has an entry with key ${input.key}; keys are immutable, save under a new key`, { namespace: input.namespace, key: input.key });
    }
    throw e;
  }

  let fork: VolumeRecord;
  try {
    fork = await forkVolume(vol, at, entryVolumeName(id), author, { cache: true });
  } catch (e) {
    await db.delete(volumeCacheEntries).where(eq(volumeCacheEntries.id, id)).catch(() => {});
    throw e;
  }

  let evicted: string[];
  try {
    evicted = await db.transaction(async (tx: Tx) => {
      await lockOrg(tx, orgId);
      await tx.update(volumeCacheEntries).set({ volumeId: fork.id }).where(eq(volumeCacheEntries.id, id));
      return evictForBudget(tx, orgId, { keep: id, namespace: input.namespace, maxEntries: input.maxEntries, maxBytes, namespaceMaxBytes: input.maxBytes });
    });
  } catch (e) {
    // Finalization rolled back before marking any victims. Remove only this save.
    await db.update(volumeCacheEntries).set({ volumeId: fork.id, evictedAt: new Date(), evictReason: 'save_failed' })
      .where(eq(volumeCacheEntries.id, id));
    await dropEntries(orgId, [id]).catch((cleanupError) => console.warn(`[cache] drop failed save: ${cleanupError?.message ?? cleanupError}`));
    throw e;
  }
  if (evicted.length) void dropEntries(orgId, evicted).catch((e) => console.warn(`[cache] drop after save: ${e?.message ?? e}`));
  const [entry] = await db.select().from(volumeCacheEntries).where(eq(volumeCacheEntries.id, id)).limit(1);
  return { entry: entry as CacheEntry, evicted };
}

type BudgetRow = { id: string; namespace: string; sizeBytes: number; createdAt: Date; lastHitAt: Date | null; volumeId: string | null };

/**
 * Which entries a save evicts (pure). `keep` is the entry just saved: never
 * evicted. Each namespace's own cap first, then the org's bytes and count,
 * least recently used first, the newest entry of each namespace last. A
 * reserved row (a save still forking, volumeId null) counts toward the budget
 * and is never evicted.
 */
export function planEviction(rows: BudgetRow[], opts: { keep: string; namespace: string; maxEntries: number; maxBytes: number; namespaceMaxBytes?: number; orgMaxEntries?: number }): Map<string, string> {
  const recency = (r: BudgetRow) => new Date(r.lastHitAt ?? r.createdAt).getTime();
  const out = new Map<string, string>();
  const ready = rows.filter((r) => r.volumeId && r.id !== opts.keep);
  ready.filter((r) => r.namespace === opts.namespace)
    .sort((a, b) => recency(b) - recency(a))
    .slice(Math.max(0, opts.maxEntries - 1))
    .forEach((r) => out.set(r.id, 'max_entries'));
  // Reservations count too, but cannot be evicted while their fork is in flight.
  // Each finishing save enforces its own requested cap under the org lock.
  if (opts.namespaceMaxBytes !== undefined) {
    let used = rows.filter((r) => r.namespace === opts.namespace && !out.has(r.id))
      .reduce((s, r) => s + Number(r.sizeBytes), 0);
    for (const r of ready.filter((r) => r.namespace === opts.namespace && !out.has(r.id))
      .sort((a, b) => recency(a) - recency(b))) {
      if (used <= opts.namespaceMaxBytes) break;
      out.set(r.id, 'max_bytes');
      used -= Number(r.sizeBytes);
    }
  }
  const newest = new Map<string, BudgetRow>();
  for (const r of rows) {
    if (!r.volumeId && r.id !== opts.keep) continue;
    const cur = newest.get(r.namespace);
    if (!cur || new Date(r.createdAt).getTime() > new Date(cur.createdAt).getTime()) newest.set(r.namespace, r);
  }
  const protectedIds = new Set([...newest.values()].map((r) => r.id));
  let used = rows.filter((r) => !out.has(r.id)).reduce((s, r) => s + Number(r.sizeBytes), 0);
  let n = rows.filter((r) => !out.has(r.id)).length;
  const orgMax = opts.orgMaxEntries ?? ORG_MAX_ENTRIES;
  const byAge = ready.filter((r) => !out.has(r.id)).sort((a, b) => recency(a) - recency(b));
  for (const pass of [false, true]) {
    for (const r of byAge) {
      if (used <= opts.maxBytes && n <= orgMax) return out;
      if (out.has(r.id) || protectedIds.has(r.id) !== pass) continue;
      out.set(r.id, 'budget');
      used -= Number(r.sizeBytes);
      n -= 1;
    }
  }
  return out;
}

async function evictForBudget(tx: Tx, orgId: string, opts: { keep: string; namespace: string; maxEntries: number; maxBytes: number; namespaceMaxBytes?: number }): Promise<string[]> {
  const rows = await tx.select({
    id: volumeCacheEntries.id, namespace: volumeCacheEntries.namespace, sizeBytes: volumeCacheEntries.sizeBytes,
    createdAt: volumeCacheEntries.createdAt, lastHitAt: volumeCacheEntries.lastHitAt, volumeId: volumeCacheEntries.volumeId,
  }).from(volumeCacheEntries).where(and(eq(volumeCacheEntries.orgId, orgId), isNull(volumeCacheEntries.evictedAt)));
  const plan = planEviction(rows as BudgetRow[], opts);
  if (opts.namespaceMaxBytes !== undefined && rows.filter((r: BudgetRow) => r.namespace === opts.namespace && !plan.has(r.id))
    .reduce((sum: number, r: BudgetRow) => sum + Number(r.sizeBytes), 0) > opts.namespaceMaxBytes) {
    throw new VolConflict(409, 'cache_save_in_progress', 'another save in this namespace is in progress; retry after it finishes');
  }
  const now = new Date();
  for (const reason of new Set(plan.values())) {
    const ids = [...plan].filter(([, r]) => r === reason).map(([id]) => id);
    await tx.update(volumeCacheEntries).set({ evictedAt: now, evictReason: reason })
      .where(and(eq(volumeCacheEntries.orgId, orgId), inArray(volumeCacheEntries.id, ids), isNull(volumeCacheEntries.evictedAt)));
  }
  return [...plan.keys()];
}

/**
 * Delete evicted entries' volumes, then their rows. An entry whose volume is
 * still held (never expected: nothing mounts one) keeps its row for the next
 * sweep. Returns the rows removed.
 */
export async function dropEntries(orgId: string, ids: string[]): Promise<number> {
  if (!ids.length) return 0;
  const rows = await db.select().from(volumeCacheEntries).where(and(
    eq(volumeCacheEntries.orgId, orgId), inArray(volumeCacheEntries.id, ids), isNotNull(volumeCacheEntries.evictedAt),
  ));
  let dropped = 0;
  for (const e of rows as CacheEntry[]) {
    const vol = await entryVolume(orgId, e.volumeId ? { id: e.volumeId } : { name: entryVolumeName(e.id) });
    if (vol) {
      const r = await deleteVolume(vol);
      if (!('ok' in r)) continue;
    }
    await db.delete(volumeCacheEntries).where(eq(volumeCacheEntries.id, e.id));
    dropped += 1;
  }
  return dropped;
}

// ── restore ───────────────────────────────────────────────────────────────

export type RestoreInput = { namespace: string; key: string | null; restoreKeys: string[]; name: string; syncMode?: SyncMode };

/** The entry a restore starts from: the exact key, else the newest entry whose key starts with the first matching prefix. */
export async function lookupEntry(orgId: string, namespace: string, key: string | null, restoreKeys: string[]): Promise<{ entry: CacheEntry; hit: Exclude<Hit, 'miss'> } | null> {
  const scope = and(eq(volumeCacheEntries.orgId, orgId), eq(volumeCacheEntries.namespace, namespace), live);
  if (key) {
    const [e] = await db.select().from(volumeCacheEntries).where(and(scope, eq(volumeCacheEntries.key, key))).limit(1);
    if (e) return { entry: e as CacheEntry, hit: 'exact' };
  }
  for (const prefix of restoreKeys) {
    const [e] = await db.select().from(volumeCacheEntries)
      .where(and(scope, sql`${volumeCacheEntries.key} LIKE ${likePrefix(prefix)}`))
      .orderBy(desc(volumeCacheEntries.createdAt)).limit(1);
    if (e) return { entry: e as CacheEntry, hit: 'prefix' };
  }
  return null;
}

/**
 * A new volume named `name` for the caller: a fork of the matching entry, or
 * an empty block volume when nothing matches, so a client runs the same
 * steps either way and finds them done on a hit. A hit's volume keeps the
 * saved volume's sync mode; a miss is made in `syncMode`.
 */
export async function restoreEntry(orgId: string, author: Author, input: RestoreInput): Promise<{ hit: Hit; entry: CacheEntry | null; volume: VolumeRecord }> {
  if (!volumeCacheMaxBytes(orgId)) throw new VolConflict(404, 'not_found', 'no such route');
  const found = await lookupEntry(orgId, input.namespace, input.key, input.restoreKeys);
  if (found) {
    const src = await entryVolume(orgId, { id: found.entry.volumeId });
    const head = src ? await resolveRef(src, 'head') : null;
    if (src && head) {
      const volume = await forkVolume(src, head, input.name, author);
      const now = new Date();
      await db.update(volumeCacheEntries).set({ hits: sql`${volumeCacheEntries.hits} + 1`, lastHitAt: now })
        .where(eq(volumeCacheEntries.id, found.entry.id));
      return { hit: found.hit, entry: { ...found.entry, hits: Number(found.entry.hits) + 1, lastHitAt: now }, volume };
    }
    // Its volume is gone (never expected): the entry is dropped, the restore is a miss.
    await db.update(volumeCacheEntries).set({ evictedAt: new Date(), evictReason: 'volume_missing' })
      .where(and(eq(volumeCacheEntries.id, found.entry.id), isNull(volumeCacheEntries.evictedAt)));
  }
  const volume = await createVolume(orgId, { name: input.name, author, syncMode: input.syncMode, fsType: 'block' });
  return { hit: 'miss', entry: null, volume };
}

// ── list / delete ─────────────────────────────────────────────────────────

export async function listEntries(orgId: string, namespace: string | null) {
  const rows = await db.select({ e: volumeCacheEntries, stored: volumes.uniqueBytes })
    .from(volumeCacheEntries)
    .leftJoin(volumes, eq(volumes.id, volumeCacheEntries.volumeId))
    .where(and(eq(volumeCacheEntries.orgId, orgId), live, namespace ? eq(volumeCacheEntries.namespace, namespace) : sql`true`))
    .orderBy(volumeCacheEntries.namespace, desc(volumeCacheEntries.createdAt));
  const [{ used, n }] = await db.execute(sql`
    SELECT COALESCE(sum(size_bytes), 0)::bigint AS used, count(*)::int AS n
      FROM volume_cache_entries WHERE org_id = ${orgId} AND evicted_at IS NULL`) as any[];
  return {
    entries: rows.map((r: any) => serializeEntry(r.e, r.stored === null || r.stored === undefined ? null : Number(r.stored))),
    used_bytes: Number(used), max_bytes: volumeCacheMaxBytes(orgId),
    entry_count: Number(n), max_entry_count: ORG_MAX_ENTRIES,
  };
}

/** Delete one entry (by id). Restored volumes are the caller's and stay. */
export async function deleteEntry(orgId: string, id: string): Promise<boolean> {
  const rows = await db.update(volumeCacheEntries).set({ evictedAt: new Date(), evictReason: 'deleted' })
    .where(and(eq(volumeCacheEntries.orgId, orgId), eq(volumeCacheEntries.id, id), isNull(volumeCacheEntries.evictedAt)))
    .returning({ id: volumeCacheEntries.id });
  if (!rows.length) return false;
  await dropEntries(orgId, [id]).catch((e) => console.warn(`[cache] drop ${id}: ${e?.message ?? e}`));
  return true;
}

// ── sweep (region leader, vol/gc.ts startVolumeLoops) ─────────────────────

/**
 * Expire entries past their idle lifetime, clear saves that never finished,
 * and delete what is evicted. Every query is on volume_cache_entries alone,
 * so with no entries it reads an empty table.
 */
export async function sweepVolumeCaches(now = new Date()): Promise<{ expired: number; abandoned: number; dropped: number }> {
  // Raw SQL takes a time as text: the driver does not serialize a Date here.
  const at = now.toISOString();
  const abandonBefore = new Date(now.getTime() - ABANDONED_SAVE_MS).toISOString();
  const expired = await db.execute(sql`
    UPDATE volume_cache_entries SET evicted_at = ${at}::timestamptz, evict_reason = 'expired'
     WHERE id IN (SELECT id FROM volume_cache_entries
                   WHERE evicted_at IS NULL AND volume_id IS NOT NULL
                     AND COALESCE(last_hit_at, created_at) + make_interval(secs => ttl_seconds) < ${at}::timestamptz
                   LIMIT ${SWEEP_BATCH})
    RETURNING id`) as any[];
  const abandoned = await db.execute(sql`
    UPDATE volume_cache_entries SET evicted_at = ${at}::timestamptz, evict_reason = 'save_abandoned'
     WHERE id IN (SELECT id FROM volume_cache_entries
                   WHERE evicted_at IS NULL AND volume_id IS NULL AND created_at < ${abandonBefore}::timestamptz
                   LIMIT ${SWEEP_BATCH})
    RETURNING id`) as any[];
  const todo = await db.select({ id: volumeCacheEntries.id, orgId: volumeCacheEntries.orgId }).from(volumeCacheEntries)
    .where(isNotNull(volumeCacheEntries.evictedAt)).limit(SWEEP_BATCH);
  const byOrg = new Map<string, string[]>();
  for (const r of todo) byOrg.set(r.orgId, [...(byOrg.get(r.orgId) ?? []), r.id]);
  let dropped = 0;
  for (const [orgId, ids] of byOrg) {
    try { dropped += await dropEntries(orgId, ids); }
    catch (e: any) { console.warn(`[cache] sweep drop org=${orgId}: ${e?.message ?? e}`); }
  }
  return { expired: expired.length, abandoned: abandoned.length, dropped };
}
