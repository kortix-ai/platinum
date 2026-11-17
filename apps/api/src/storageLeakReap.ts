// THE STORAGE-LEAK REAPERS: five classes of S3 object that nothing deleted.
//
// Measured on prod 2026-11-05, bucket platinum-production, prefix prod:
//
//   1. backups/ + archives/ of soft-deleted rows whose tombstone is NOT
//      recoverable (isRecoverableTombstone false: no error_message). The
//      product cannot restore them, yet they sat until the 30-day purge.
//      6,727 backups, 12.4 TB (10.09 TB of internal orgs deleted by hand).
//   2. backups/ of ARCHIVED rows that also hold an archive tarball. The
//      tarball is written at archive time from the stopped box, so it is newer,
//      it carries RAM, and it is what sandbox.unarchive restores from (refs,
//      else the tarball; hosts main.go). 1,224 legacy-ref rows, 2.69 TB.
//   3. vms/<sbx>/generations/<gen>/ that are not the row's current snap_refs:
//      every stop writes a new immutable generation and nothing removed the
//      old one. 1.25 M objects, 0.69 TB, ~130k sandbox dirs (61k of them for
//      deleted rows).
//   4. build-contexts/ at the bucket root, written by
//      POST /v1/templates/from-build/presign. 13,396 objects, 1.0 TB.
//   5. templates/<tpl>/ of hard-deleted templates. 8,132 dirs, 7.4 GB.
//
// SHIPPED OFF. Each reaper has its own mode knob (config.ts, storage.*_reap):
// off (default) lists nothing; dry_run logs exactly what it would delete
// (counts, bytes, sample keys) and deletes nothing; apply deletes, at most
// storage.leak_reap_max_objects_per_pass objects per reaper per pass. The
// bucket has no versioning: every delete here is permanent, so every gate is
// fail-closed and anything this file cannot parse is kept.
//
// How they run: the hourly storage-reclaim loop (storageReclaim.ts) on the
// region leader, off the request path, each reaper inside a time budget, on the
// control pool. None of them reads the sandboxes heap to find its rows: 1, 2
// and the foreign-key guard each read a small partial index
// (migrations/2026-11-05-sandboxes-storage-reap-indexes.sql); 3-5 list the
// bucket and look rows up by primary key, a page at a time, and 3 walks the
// whole vms/ prefix at most once a day.
import { sql } from 'drizzle-orm';
import { createHash } from 'node:crypto';
// NAMESPACE imports for the database and config modules, on purpose (db/global.ts
// makes the same choice): route suites mock './db/client' and './config' with
// partial stubs, and a named import of something a stub lacks fails at module
// load, taking down every suite that reaches this file through storageReclaim.ts.
import * as dbClient from './db/client';
import * as dbGlobalMod from './db/global';
import * as config from './config';
import { s3Cfg, makeClient, type S3Cfg } from './s3';
import { regionScope } from './regionSql';

/** The control pool: background work waits there, behind no request. */
const db = { execute: (q: any) => (((dbClient as any).dbControl ?? dbClient.db) as typeof dbClient.db).execute(q) };
const cfgNumber = (key: string): number => config.cfgNumber(key);

/** The knobs (config.ts REGISTRY; storageLeakReap.test.ts pins these to config.K). */
export const KEYS = {
  UNRESTORABLE_BACKUP_REAP: 'storage.unrestorable_backup_reap',
  UNRESTORABLE_BACKUP_GRACE_H: 'storage.unrestorable_backup_grace_h',
  BACKUP_BEHIND_TARBALL_REAP: 'storage.archived_backup_behind_tarball_reap',
  SNAPSHOT_GENERATION_REAP: 'storage.snapshot_generation_reap',
  SNAPSHOT_GENERATION_MIN_AGE_H: 'storage.snapshot_generation_min_age_h',
  BUILD_CONTEXT_REAP: 'storage.build_context_reap',
  BUILD_CONTEXT_MAX_AGE_DAYS: 'storage.build_context_max_age_days',
  ORPHAN_TEMPLATE_DIR_REAP: 'storage.orphan_template_dir_reap',
  ORPHAN_TEMPLATE_DIR_MIN_AGE_DAYS: 'storage.orphan_template_dir_min_age_days',
  LEAK_REAP_MAX_OBJECTS_PER_PASS: 'storage.leak_reap_max_objects_per_pass',
} as const;
const K = KEYS;

// ── modes, results ───────────────────────────────────────────────────────────

export type ReapMode = 'off' | 'dry_run' | 'apply';
export type RunMode = Exclude<ReapMode, 'off'>;
export type LeakReaper = 'unrestorable_tombstones' | 'backups_behind_tarball' | 'snapshot_generations'
  | 'build_contexts' | 'orphan_template_dirs';
export type ReapGate = { ok: true } | { ok: false; reason: string };

/** A mode knob's value. Anything unreadable or unknown is OFF: fail closed. */
export function reapMode(key: string): ReapMode {
  let v: string;
  try { v = config.cfgString(key); } catch { return 'off'; }
  return v === 'apply' || v === 'dry_run' ? v : 'off';
}

export const MODE_KEY: Record<LeakReaper, string> = {
  unrestorable_tombstones: K.UNRESTORABLE_BACKUP_REAP,
  backups_behind_tarball: K.BACKUP_BEHIND_TARBALL_REAP,
  snapshot_generations: K.SNAPSHOT_GENERATION_REAP,
  build_contexts: K.BUILD_CONTEXT_REAP,
  orphan_template_dirs: K.ORPHAN_TEMPLATE_DIR_REAP,
};

export type LeakReapResult = {
  reaper: LeakReaper;
  mode: RunMode;
  gate: ReapGate;
  /** Objects every predicate admitted (reaped + capped + failed). */
  candidates: number;
  /** Objects deleted (apply), or that would be (dry_run). */
  reaped: number;
  bytes: number;
  /** A row pointed at an object S3 no longer has; its column was cleared (apply). */
  alreadyGone: number;
  failed: number;
  /** Why the rest were kept, by reason. */
  kept: Record<string, number>;
  /** The per-pass object cap stopped this reaper. */
  capped: boolean;
  /** The listing reapers: the walk reached the end of the prefix this pass. */
  sweepDone?: boolean;
  pages?: number;
  samples: string[];
};

const SAMPLE_KEYS = 20;

export function newResult(reaper: LeakReaper, mode: RunMode): LeakReapResult {
  return { reaper, mode, gate: { ok: true }, candidates: 0, reaped: 0, bytes: 0, alreadyGone: 0, failed: 0,
    kept: {}, capped: false, samples: [] };
}
const keep = (r: LeakReapResult, why: string, n = 1) => { r.kept[why] = (r.kept[why] ?? 0) + n; };
const sample = (r: LeakReapResult, key: string) => { if (r.samples.length < SAMPLE_KEYS) r.samples.push(key); };

export function formatResult(r: LeakReapResult): string {
  const tag = r.mode === 'dry_run' ? 'DRY-RUN (deleted nothing)' : 'APPLY';
  if (!r.gate.ok) return `[leak-reap] ${r.reaper} ${tag}: refused — ${r.gate.reason}`;
  const kept = Object.entries(r.kept).map(([k, v]) => `${k}=${v}`).join(' ') || '-';
  return `[leak-reap] ${r.reaper} ${tag}: ${r.candidates} candidate(s), `
    + `${r.reaped} ${r.mode === 'dry_run' ? 'would be reaped' : 'reaped'} (${(r.bytes / 1024 ** 3).toFixed(2)} GiB), `
    + `${r.alreadyGone} already gone, ${r.failed} failed, kept {${kept}}`
    + (r.capped ? ', per-pass cap reached' : '')
    + (r.pages !== undefined ? `, ${r.pages} page(s)${r.sweepDone ? ', sweep complete' : ''}` : '')
    + (r.samples.length ? `; sample: ${r.samples.join(' ')}` : '');
}

// ── S3, with a seam ──────────────────────────────────────────────────────────

export type BatchDelete = (keys: string[]) => Promise<{ errors: string[] }>;
export type S3Env = { cfg: S3Cfg; client: any; batchDelete: BatchDelete };
let s3Override: S3Env | null = null;
/** Test seam: a fake bucket. */
export function __setLeakReapS3ForTest(env: S3Env | null): void { s3Override = env; }

function s3Env(): S3Env | null {
  if (s3Override) return s3Override;
  const cfg = s3Cfg();
  if (!cfg) return null;
  return { cfg, client: makeClient(cfg), batchDelete: (keys) => deleteObjectsBatch(cfg, keys) };
}

const xmlEscape = (k: string) => k.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
  .replace(/"/g, '&quot;').replace(/'/g, '&apos;');

/**
 * DeleteObjects, up to 1,000 keys in one request: casGC.ts's trash purge does
 * the same against the same bucket (that copy is not exported, and casGC.ts is
 * not touched here). Quiet mode: the response names only the keys that FAILED,
 * and those are the ones this returns; a non-2xx throws, so the caller counts
 * the whole batch as failed and clears no pointer.
 */
async function deleteObjectsBatch(cfg: S3Cfg, keys: string[]): Promise<{ errors: string[] }> {
  if (!keys.length) return { errors: [] };
  if (keys.length > 1000) throw new Error(`DeleteObjects takes at most 1000 keys, got ${keys.length}`);
  const { AwsClient } = await import('aws4fetch');
  const aws = new AwsClient({ accessKeyId: cfg.access, secretAccessKey: cfg.secret, region: cfg.region, service: 's3' });
  const xml = `<?xml version="1.0" encoding="UTF-8"?><Delete><Quiet>true</Quiet>`
    + keys.map((k) => `<Object><Key>${xmlEscape(k)}</Key></Object>`).join('') + `</Delete>`;
  const md5 = createHash('md5').update(xml).digest('base64');
  const res = await aws.fetch(`${cfg.endpoint}/${cfg.bucket}?delete`, {
    method: 'POST', headers: { 'content-md5': md5, 'content-type': 'application/xml' }, body: xml,
  });
  const body = await res.text();
  if (!res.ok) throw new Error(`DeleteObjects HTTP ${res.status}: ${body.slice(0, 200)}`);
  const unxml = (s: string) => s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'").replace(/&amp;/g, '&');
  const errors = [...body.matchAll(/<Error>[\s\S]*?<Key>([\s\S]*?)<\/Key>[\s\S]*?<\/Error>/g)].map((m) => unxml(m[1]));
  return { errors };
}

/** ETags arrive quoted, and XML-escaped from a body. */
export function normEtag(raw: unknown): string | null {
  if (raw === null || raw === undefined) return null;
  const s = String(raw).replace(/&#34;|&quot;/g, '"').trim().replace(/^"+|"+$/g, '');
  return s || null;
}

export type Head = { state: 'present'; size: number; etag: string | null; lastModifiedMs: number } | { state: 'missing' } | { state: 'error'; error: string };

/** Three answers: present, missing (S3 said 404), or error (we do not know). */
async function headObject(client: any, key: string): Promise<Head> {
  try {
    // exists() is false only for a 404 and throws for anything else, so a
    // missing answer is S3's, never a failed request read as absence.
    if (!(await client.exists(key))) return { state: 'missing' };
    const st: any = await client.file(key).stat();
    const lm = st?.lastModified ? new Date(st.lastModified).getTime() : NaN;
    return { state: 'present', size: Number(st?.size ?? 0), etag: normEtag(st?.etag), lastModifiedMs: lm };
  } catch (e: any) {
    return { state: 'error', error: String(e?.message ?? e) };
  }
}

// ── shared small parts ───────────────────────────────────────────────────────

const CROCKFORD = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
/** The millisecond timestamp a ULID encodes, or NaN for anything else. */
export function ulidTimeMs(id: string): number {
  if (!/^[0-9A-HJKMNP-TV-Z]{26}$/.test(id)) return NaN;
  let t = 0;
  for (const ch of id.slice(0, 10)) t = t * 32 + CROCKFORD.indexOf(ch);
  return t;
}

/** A Postgres text[] literal, bound as ONE parameter (drizzle binds a JS array as a scalar). */
export function pgTextArray(xs: string[]): string {
  return `{${xs.map((x) => `"${x.replace(/["\\]/g, '\\$&')}"`).join(',')}}`;
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** Is `key` the object the host writes for THIS sandbox: `<prefix>/<ns>/<id>.tar.zst`? */
export function keyOwnedBy(key: string | null | undefined, id: string, ns: 'backups' | 'archives'): boolean {
  if (!key || !id) return false;
  return key === `${ns}/${id}.tar.zst` || key.endsWith(`/${ns}/${id}.tar.zst`);
}

// ── the rows that name ANOTHER sandbox's object ──────────────────────────────
//
// The host writes <prefix>/backups/<id>.tar.zst and <prefix>/archives/<id>.tar.zst
// under the sandbox's own id. orphanBackups.ts measured the exception: 2 rows on
// prod whose backup key named another sandbox (restore/fork lineage). Deleting
// the object of row A while row B still names it would destroy B's copy, and
// nothing about A says B exists. So both object reapers below refuse any key a
// row whose key does not end in its own id points at. Those rows are exactly
// the rows in sandboxes_foreign_object_key_idx, whose predicate is this string
// verbatim (storageLeakReap.test.ts pins the two together): the read is a scan
// of a near-empty index, never of the table.
export const FOREIGN_OBJECT_KEY = "(backup_s3_key IS NOT NULL AND right(backup_s3_key, length(id) + 9) <> '/' || id || '.tar.zst') OR (archive_s3_key IS NOT NULL AND right(archive_s3_key, length(id) + 9) <> '/' || id || '.tar.zst')";
/** More than this many foreign rows means something is writing keys we do not understand: refuse. */
export const FOREIGN_KEYS_MAX = 10_000;

export async function readForeignObjectKeys(): Promise<Set<string> | null> {
  const rows = await db.execute(sql`
    SELECT backup_s3_key, archive_s3_key FROM sandboxes
     WHERE ${sql.raw(FOREIGN_OBJECT_KEY)}
     LIMIT ${FOREIGN_KEYS_MAX + 1}`) as any[];
  if (rows.length > FOREIGN_KEYS_MAX) return null;
  const out = new Set<string>();
  for (const r of rows) {
    if (r.backup_s3_key) out.add(String(r.backup_s3_key));
    if (r.archive_s3_key) out.add(String(r.archive_s3_key));
  }
  return out;
}

export type ReapOpts = { mode: RunMode; maxObjects: number; budgetMs: number; now?: () => number };

// ═════════════════════════════════════════════════════════════════════════════
// 1. BACKUPS AND ARCHIVES OF UNRECOVERABLE TOMBSTONES
// ═════════════════════════════════════════════════════════════════════════════
//
// isRecoverableTombstone (api/sandboxes.ts) is the ONE door back for a deleted
// row: POST /:id/restore-from-backup reaches a tombstone only when it holds a
// backup AND carries a non-empty error_message (the platform destroyed it, the
// user did not). Every other tombstone answers 404 there, and nothing else
// un-deletes a sandbox. So the backup and the archive tarball of such a row
// are unreachable bytes from the moment of the delete, kept only because the
// 30-day purge was the first thing to look at them.
//
// This deletes them storage.unrestorable_backup_grace_h (24 h) after the
// delete. Unrecoverable means BOTH: no error_message on the row today, and no
// ledger row (sandbox_deletions, trigger-written at the delete) that recorded
// one. A recoverable tombstone keeps everything for the purge's full window
// (30 days, 90 when system-destroyed); it never enters this set.

export type TombstoneRow = {
  id: string; deletedAtMs: number; hasError: boolean; ledgerHadError: boolean;
  backupKey: string | null; backupBucket: string | null; backupEtag: string | null; backupSize: number;
  archiveKey: string | null; archiveBucket: string | null; archiveEtag: string | null; archiveSize: number;
};
export type TombstoneObject = { kind: 'backup' | 'archive'; key: string; etag: string | null; size: number };

/**
 * Pure: which of a tombstone's objects may go, and why the others stay. The SQL
 * already applied the grace and both error rules; they are checked again here
 * because this function, not the query, is what decides.
 */
export function tombstoneObjectsToReap(
  row: TombstoneRow,
  ctx: { bucket: string; foreign: Set<string>; nowMs: number; graceH: number },
): { reap: TombstoneObject[]; keep: Array<{ kind: 'backup' | 'archive'; why: string }> } {
  const reap: TombstoneObject[] = [];
  const kept: Array<{ kind: 'backup' | 'archive'; why: string }> = [];
  const objects = [
    { kind: 'backup' as const, key: row.backupKey, bucket: row.backupBucket, etag: row.backupEtag, size: row.backupSize, ns: 'backups' as const },
    { kind: 'archive' as const, key: row.archiveKey, bucket: row.archiveBucket, etag: row.archiveEtag, size: row.archiveSize, ns: 'archives' as const },
  ];
  for (const o of objects) {
    if (!o.key) continue;
    let why: string | null = null;
    if (!Number.isFinite(row.deletedAtMs)) why = 'not-deleted';
    else if (ctx.nowMs - row.deletedAtMs < ctx.graceH * 3_600_000) why = 'in-grace';
    else if (row.hasError || row.ledgerHadError) why = 'recoverable-tombstone';
    else if (!keyOwnedBy(o.key, row.id, o.ns)) why = 'key-not-owned';
    else if (o.bucket && o.bucket !== ctx.bucket) why = 'bucket-mismatch';
    else if (ctx.foreign.has(o.key)) why = 'key-shared';
    if (why) kept.push({ kind: o.kind, why });
    else reap.push({ kind: o.kind, key: o.key, etag: o.etag, size: Number(o.size ?? 0) });
  }
  return { reap, keep: kept };
}

const TOMBSTONE_BATCH = 200;

/**
 * One page of tombstones that still hold an object, past the grace, with no
 * recorded cause. sandboxes_deleted_objects_idx: (deleted_at, id) WHERE
 * deleted_at IS NOT NULL AND (backup OR archive key). The range ends at the
 * grace cutoff, the keyset walks it once per pass, and a refused row costs one
 * index entry, not a place at the head of every batch. `after.at` is the
 * timestamp as Postgres printed it: a JS Date would drop the microseconds and
 * hand the same row back for ever.
 */
export function tombstoneCandidatesSql(after: { at: string; id: string }, graceH: number, limit: number) {
  return sql`
      SELECT s.id, s.deleted_at::text AS deleted_at_text,
             (extract(epoch FROM s.deleted_at) * 1000)::float8 AS deleted_at_ms,
             s.backup_s3_key, s.backup_s3_bucket, s.backup_s3_etag, s.backup_size_bytes,
             s.archive_s3_key, s.archive_s3_bucket, s.archive_s3_etag, s.archived_size_bytes,
             COALESCE(btrim(s.error_message), '') <> '' AS has_error
        FROM sandboxes s
       WHERE s.deleted_at IS NOT NULL
         AND (s.backup_s3_key IS NOT NULL OR s.archive_s3_key IS NOT NULL)
         AND s.deleted_at < now() - make_interval(hours => ${graceH})
         AND (s.deleted_at, s.id) > (${after.at}::timestamptz, ${after.id})
         AND COALESCE(btrim(s.error_message), '') = ''
         -- The ledger froze error_message at the delete. Any recorded cause
         -- keeps the row out, even one cleared since. OFFSET 0 keeps it a
         -- per-row probe of sbx_del_sandbox_idx (reconciler SYSTEM_DESTROYED).
         AND NOT EXISTS (SELECT 1 FROM sandbox_deletions d
                          WHERE d.sandbox_id = s.id AND COALESCE(btrim(d.error_message), '') <> ''
                         OFFSET 0)
         AND (s.host_id IS NULL OR EXISTS (
               SELECT 1 FROM hosts rh WHERE rh.id = s.host_id AND ${regionScope(sql`rh.region`)}))
       ORDER BY s.deleted_at, s.id
       LIMIT ${limit}`;
}

export async function reapUnrestorableTombstones(o: ReapOpts): Promise<LeakReapResult> {
  const r = newResult('unrestorable_tombstones', o.mode);
  const now = o.now ?? Date.now;
  const t0 = now();
  const env = s3Env();
  if (!env) { r.gate = { ok: false, reason: 'S3 is not configured' }; return r; }
  const foreign = await readForeignObjectKeys();
  if (!foreign) { r.gate = { ok: false, reason: `more than ${FOREIGN_KEYS_MAX} rows name another sandbox's object` }; return r; }
  const graceH = cfgNumber(K.UNRESTORABLE_BACKUP_GRACE_H);
  let after = { at: '-infinity', id: '' };

  outer: for (;;) {
    if (now() - t0 >= o.budgetMs) break;
    const rows = await db.execute(tombstoneCandidatesSql(after, graceH, TOMBSTONE_BATCH)) as any[];

    for (const row of rows) {
      after = { at: String(row.deleted_at_text), id: String(row.id) };
      const t: TombstoneRow = {
        id: row.id, deletedAtMs: Number(row.deleted_at_ms), hasError: !!row.has_error, ledgerHadError: false,
        backupKey: row.backup_s3_key, backupBucket: row.backup_s3_bucket, backupEtag: row.backup_s3_etag,
        backupSize: Number(row.backup_size_bytes ?? 0),
        archiveKey: row.archive_s3_key, archiveBucket: row.archive_s3_bucket, archiveEtag: row.archive_s3_etag,
        archiveSize: Number(row.archived_size_bytes ?? 0),
      };
      const plan = tombstoneObjectsToReap(t, { bucket: env.cfg.bucket, foreign, nowMs: now(), graceH });
      for (const k of plan.keep) keep(r, `${k.kind}:${k.why}`);
      if (!plan.reap.length) continue;

      // Re-read immediately before any delete, pinned to the exact keys we
      // planned on: still a tombstone, still past grace, still without a cause,
      // and no host command in flight for it.
      const [live] = await db.execute(sql`
        SELECT 1 FROM sandboxes s
         WHERE s.id = ${t.id} AND s.deleted_at IS NOT NULL
           AND s.deleted_at < now() - make_interval(hours => ${graceH})
           AND COALESCE(btrim(s.error_message), '') = ''
           AND s.backup_s3_key IS NOT DISTINCT FROM ${t.backupKey}
           AND s.archive_s3_key IS NOT DISTINCT FROM ${t.archiveKey}
           AND NOT EXISTS (SELECT 1 FROM host_commands hc
                            WHERE hc.sandbox_id = s.id AND hc.status IN ('pending', 'in_progress'))
         LIMIT 1`) as any[];
      if (!live) { keep(r, 'row-moved', plan.reap.length); continue; }

      for (const obj of plan.reap) {
        if (o.mode === 'apply' && r.reaped >= o.maxObjects) { r.capped = true; break outer; }
        const head = await headObject(env.client, obj.key);
        if (head.state === 'error') {
          r.failed++;
          console.warn(`[leak-reap] unrestorable_tombstones ${t.id}: HEAD ${obj.key} failed (${head.error}) — kept`);
          continue;
        }
        if (head.state === 'missing') {
          r.alreadyGone++;
          if (o.mode === 'apply') await clearTombstoneObject(t.id, obj);
          continue;
        }
        // The row recorded which object it pointed at. A different one under
        // the same key is not the object this row describes: keep it.
        if (obj.etag && head.etag && normEtag(obj.etag) !== head.etag) { keep(r, `${obj.kind}:etag-mismatch`); continue; }
        r.candidates++;
        sample(r, obj.key);
        if (o.mode === 'dry_run') { r.reaped++; r.bytes += head.size; continue; }
        try {
          await env.client.delete(obj.key);
          // The pointer goes only after the object, and only while it still
          // names the object we deleted.
          await clearTombstoneObject(t.id, obj);
          r.reaped++; r.bytes += head.size;
        } catch (e: any) {
          r.failed++;
          console.warn(`[leak-reap] unrestorable_tombstones ${t.id}: delete ${obj.key} failed: ${e?.message ?? e}`);
        }
      }
    }
    if (rows.length < TOMBSTONE_BATCH) break;
  }
  return r;
}

async function clearTombstoneObject(id: string, obj: TombstoneObject): Promise<void> {
  if (obj.kind === 'backup') {
    await db.execute(sql`
      UPDATE sandboxes SET backup_s3_key = NULL, backup_s3_etag = NULL, backup_size_bytes = 0, backup_state = 'none'
       WHERE id = ${id} AND deleted_at IS NOT NULL AND backup_s3_key = ${obj.key}`);
  } else {
    await db.execute(sql`
      UPDATE sandboxes SET archive_s3_key = NULL, archive_s3_etag = NULL, archived_size_bytes = 0
       WHERE id = ${id} AND deleted_at IS NOT NULL AND archive_s3_key = ${obj.key}`);
  }
}

// ═════════════════════════════════════════════════════════════════════════════
// 2. THE BACKUP OF AN ARCHIVED BOX THAT ALSO HOLDS ITS TARBALL
// ═════════════════════════════════════════════════════════════════════════════
//
// storageReclaim.ts's reapArchivedBackups deletes the backup of an archived box
// whose refs restore. A box archived before immutable refs (legacy keys, not
// under /generations/) never passes that proof, yet holds a better copy than
// the backup: the archive tarball, written from the STOPPED box at archive time
// (so after the last backup, which only runs while it runs), carrying its RAM,
// and read by sandbox.unarchive (refs first, else the tarball; never the
// backup). The backup is a stale second copy.
//
// The proof is the tarball itself, asked of S3 right before the delete: it is
// there, it is not empty, its ETag is the one archive_s3_etag recorded (when
// one was), and its LastModified is after last_backup_at. That last test is
// what catches a stale archive_s3_key left by an older archive: such a tarball
// predates the backups that followed it, and then the backup is kept.
//
// THE TARBALL IS NEVER TOUCHED. Its pointer and the row's state are pinned in
// the re-read and in the UPDATE that clears the backup columns.
//
// What the backup was still holding up: RESTORABLE (destruction.ts) is
// "backup, or complete refs", and a legacy-ref box has no refs. Without its
// backup the two destroying sites keyed on RESTORABLE alone would see it as
// unrecoverable even though its tarball restores it, so both now also spare a
// row with archive_s3_key (sweepFailed.ts, reconciler.ts reconcileStuckArchive).

export type BehindTarballRow = {
  id: string; backupKey: string; backupBucket: string | null; backupSize: number;
  archiveKey: string; archiveBucket: string | null; archiveEtag: string | null; lastBackupAtMs: number;
};

/** Pure: may this archived row's backup go, given what S3 said about its tarball? */
export function backupBehindTarballDecision(
  row: BehindTarballRow,
  tarball: Head,
  ctx: { bucket: string; foreign: Set<string> },
): { reap: true } | { reap: false; why: string } {
  if (!keyOwnedBy(row.backupKey, row.id, 'backups')) return { reap: false, why: 'backup-key-not-owned' };
  if (!keyOwnedBy(row.archiveKey, row.id, 'archives')) return { reap: false, why: 'archive-key-not-owned' };
  if ((row.backupBucket && row.backupBucket !== ctx.bucket) || (row.archiveBucket && row.archiveBucket !== ctx.bucket)) {
    return { reap: false, why: 'bucket-mismatch' };
  }
  if (ctx.foreign.has(row.backupKey)) return { reap: false, why: 'backup-key-shared' };
  if (!Number.isFinite(row.lastBackupAtMs)) return { reap: false, why: 'no-backup-time' };
  if (tarball.state === 'missing') return { reap: false, why: 'tarball-missing' };
  if (tarball.state === 'error') return { reap: false, why: 'tarball-unverifiable' };
  if (!(tarball.size > 0)) return { reap: false, why: 'tarball-empty' };
  if (row.archiveEtag && normEtag(row.archiveEtag) !== tarball.etag) return { reap: false, why: 'tarball-etag-mismatch' };
  if (!Number.isFinite(tarball.lastModifiedMs)) return { reap: false, why: 'tarball-age-unknown' };
  if (tarball.lastModifiedMs <= row.lastBackupAtMs) return { reap: false, why: 'tarball-older-than-backup' };
  return { reap: true };
}

const BEHIND_TARBALL_BATCH = 200;

/** One page of archived, live rows holding both a backup and a tarball:
 *  sandboxes_archived_backup_tarball_idx, walked by (created_at, id). */
export function behindTarballCandidatesSql(after: { at: string; id: string }, limit: number) {
  return sql`
      SELECT s.id, s.created_at::text AS created_at_text,
             s.backup_s3_key, s.backup_s3_bucket, s.backup_size_bytes,
             s.archive_s3_key, s.archive_s3_bucket, s.archive_s3_etag,
             s.last_backup_at::text AS last_backup_at_text,
             (extract(epoch FROM s.last_backup_at) * 1000)::float8 AS last_backup_at_ms
        FROM sandboxes s
       WHERE s.state = 'archived'
         AND s.deleted_at IS NULL
         AND s.backup_s3_key IS NOT NULL
         AND s.archive_s3_key IS NOT NULL
         AND (s.created_at, s.id) > (${after.at}::timestamptz, ${after.id})
         AND (s.host_id IS NULL OR EXISTS (
               SELECT 1 FROM hosts rh WHERE rh.id = s.host_id AND ${regionScope(sql`rh.region`)}))
       ORDER BY s.created_at, s.id
       LIMIT ${limit}`;
}

export async function reapArchivedBackupsBehindTarball(o: ReapOpts): Promise<LeakReapResult> {
  const r = newResult('backups_behind_tarball', o.mode);
  const now = o.now ?? Date.now;
  const t0 = now();
  const env = s3Env();
  if (!env) { r.gate = { ok: false, reason: 'S3 is not configured' }; return r; }
  const foreign = await readForeignObjectKeys();
  if (!foreign) { r.gate = { ok: false, reason: `more than ${FOREIGN_KEYS_MAX} rows name another sandbox's object` }; return r; }
  let after = { at: '-infinity', id: '' };

  outer: for (;;) {
    if (now() - t0 >= o.budgetMs) break;
    const rows = await db.execute(behindTarballCandidatesSql(after, BEHIND_TARBALL_BATCH)) as any[];

    for (const row of rows) {
      after = { at: String(row.created_at_text), id: String(row.id) };
      if (o.mode === 'apply' && r.reaped >= o.maxObjects) { r.capped = true; break outer; }
      const b: BehindTarballRow = {
        id: row.id, backupKey: row.backup_s3_key, backupBucket: row.backup_s3_bucket,
        backupSize: Number(row.backup_size_bytes ?? 0),
        archiveKey: row.archive_s3_key, archiveBucket: row.archive_s3_bucket, archiveEtag: row.archive_s3_etag,
        lastBackupAtMs: row.last_backup_at_ms === null || row.last_backup_at_ms === undefined ? NaN : Number(row.last_backup_at_ms),
      };
      // Re-read and pin first (reapArchivedBackups' guard): still archived and
      // live, the same backup, the same tarball and tarball ETag, nothing in
      // flight. Then ask S3 about the tarball.
      const [live] = await db.execute(sql`
        SELECT 1 FROM sandboxes s
         WHERE s.id = ${b.id} AND s.state = 'archived' AND s.deleted_at IS NULL
           AND s.backup_s3_key = ${b.backupKey}
           AND s.archive_s3_key = ${b.archiveKey}
           AND s.archive_s3_etag IS NOT DISTINCT FROM ${b.archiveEtag}
           AND s.last_backup_at IS NOT DISTINCT FROM ${row.last_backup_at_text}::timestamptz
           AND NOT EXISTS (SELECT 1 FROM host_commands hc
                            WHERE hc.sandbox_id = s.id AND hc.status IN ('pending', 'in_progress'))
         LIMIT 1`) as any[];
      if (!live) { keep(r, 'row-moved'); continue; }
      const tarball = await headObject(env.client, b.archiveKey);
      const d = backupBehindTarballDecision(b, tarball, { bucket: env.cfg.bucket, foreign });
      if (!d.reap) {
        keep(r, d.why);
        if (d.why === 'tarball-unverifiable') {
          console.warn(`[leak-reap] backups_behind_tarball ${b.id}: HEAD ${b.archiveKey} failed — backup kept`);
        }
        continue;
      }
      const backup = await headObject(env.client, b.backupKey);
      if (backup.state === 'error') { r.failed++; continue; }
      if (backup.state === 'missing') {
        r.alreadyGone++;
        if (o.mode === 'apply') await clearArchivedBackup(b);
        continue;
      }
      r.candidates++;
      sample(r, b.backupKey);
      if (o.mode === 'dry_run') { r.reaped++; r.bytes += backup.size; continue; }
      try {
        await env.client.delete(b.backupKey);
        await clearArchivedBackup(b);
        r.reaped++; r.bytes += backup.size;
      } catch (e: any) {
        r.failed++;
        console.warn(`[leak-reap] backups_behind_tarball ${b.id}: delete ${b.backupKey} failed: ${e?.message ?? e}`);
      }
    }
    if (rows.length < BEHIND_TARBALL_BATCH) break;
  }
  return r;
}

async function clearArchivedBackup(b: BehindTarballRow): Promise<void> {
  await db.execute(sql`
    UPDATE sandboxes SET backup_s3_key = NULL, backup_s3_etag = NULL, backup_size_bytes = 0, backup_state = 'none'
     WHERE id = ${b.id} AND state = 'archived' AND deleted_at IS NULL
       AND backup_s3_key = ${b.backupKey} AND archive_s3_key = ${b.archiveKey}`);
}

// ═════════════════════════════════════════════════════════════════════════════
// LISTING SWEEPS (3, 4, 5): walk a prefix in key order, a page at a time
// ═════════════════════════════════════════════════════════════════════════════
//
// The objects below have no row that names them, so the bucket is the
// inventory. A walk resumes where the last pass stopped (a cursor object in
// <prefix>/gc-state/, casGC's convention: a missing or unreadable cursor means
// "start at the top", which is always safe), one cursor per mode so a dry run
// never consumes the walk an apply needs. Keys are taken in GROUPS (a
// generation, a template dir) and a group is never split across two decisions:
// the trailing group of a page waits for the next page.

export type Listed = { key: string; size: number; lastModifiedMs: number };
type SweepState = { startAfter: string | null; lastCompletedAt: number | null };
/** Where a walk keeps its place: the bucket (apply), this process (dry_run, so a
 *  dry run writes nothing at all), or nowhere (an operator's one-off plan). */
export type CursorStore = 'bucket' | 'memory' | 'none';

function gcStateKey(cfg: S3Cfg, name: string): string {
  return cfg.prefix ? `${cfg.prefix}/gc-state/${name}.json` : `gc-state/${name}.json`;
}

const memoryCursors = new Map<string, SweepState>();
/** Test seam: forget the in-process cursors. */
export function __resetMemoryCursorsForTest(): void { memoryCursors.clear(); }

async function readSweepState(env: S3Env, name: string, store: CursorStore): Promise<SweepState> {
  const fresh: SweepState = { startAfter: null, lastCompletedAt: null };
  if (store === 'none') return fresh;
  if (store === 'memory') return memoryCursors.get(name) ?? fresh;
  try {
    const j = JSON.parse(await env.client.file(gcStateKey(env.cfg, name)).text());
    return {
      startAfter: typeof j?.startAfter === 'string' && j.startAfter ? j.startAfter : null,
      lastCompletedAt: Number.isFinite(Number(j?.lastCompletedAt)) && j?.lastCompletedAt ? Number(j.lastCompletedAt) : null,
    };
  } catch {
    return fresh; // absent, unreadable or corrupt: start at the top
  }
}

async function writeSweepState(env: S3Env, name: string, store: CursorStore, st: SweepState): Promise<void> {
  if (store === 'none') return;
  if (store === 'memory') { memoryCursors.set(name, st); return; }
  try {
    await env.client.write(gcStateKey(env.cfg, name), JSON.stringify({ ...st, at: new Date().toISOString() }));
  } catch (e: any) {
    console.warn(`[leak-reap] ${name}: could not persist the sweep cursor (the next pass re-lists from the last saved point): ${e?.message ?? e}`);
  }
}

export type GroupPlan = { del: Listed[]; after?: () => Promise<void> };
export type SweepSpec = {
  name: string;
  listPrefix: string;
  /** Rest this long after a completed walk before starting the next one. */
  restMs: number;
  groupOf: (key: string) => string;
  /** Decide a page's groups. Must keep, never throw, on anything unparseable. */
  decide: (groups: Array<{ id: string; objects: Listed[] }>, r: LeakReapResult) => Promise<Map<string, GroupPlan>>;
};

const PAGE_PACE_MS = 100;
const PAGE_KEYS = 1000;

/** Test seam: no pause between pages. */
let pagePaceMs = PAGE_PACE_MS;
export function __setPagePaceForTest(ms: number | null): void { pagePaceMs = ms ?? PAGE_PACE_MS; }

function groupConsecutive(objs: Listed[], groupOf: (k: string) => string): Array<{ id: string; objects: Listed[] }> {
  const out: Array<{ id: string; objects: Listed[] }> = [];
  for (const o of objs) {
    const id = groupOf(o.key);
    const last = out[out.length - 1];
    if (last && last.id === id) last.objects.push(o);
    else out.push({ id, objects: [o] });
  }
  return out;
}

export type SweepOpts = ReapOpts & { cursor?: CursorStore };
const defaultCursor = (mode: RunMode): CursorStore => (mode === 'apply' ? 'bucket' : 'memory');

export async function runListingSweep(env: S3Env, spec: SweepSpec, o: SweepOpts, r: LeakReapResult): Promise<void> {
  const now = o.now ?? Date.now;
  const t0 = now();
  const store = o.cursor ?? defaultCursor(o.mode);
  const stateName = `leak-reap-${spec.name}-${o.mode}`;
  const st = await readSweepState(env, stateName, store);
  if (st.startAfter === null && st.lastCompletedAt !== null && now() - st.lastCompletedAt < spec.restMs) {
    r.pages = 0;
    r.sweepDone = true;
    return;
  }
  let listAfter: string | null = st.startAfter;   // where the next LIST starts
  let doneAfter: string | null = st.startAfter;   // everything up to here is decided
  let carry: Listed[] = [];
  // A group larger than a page cannot be decided whole: it is kept, on this
  // page and on every following page that continues it.
  let oversized: string | null = null;
  let pages = 0;
  let completed = false;

  try {
    while (now() - t0 < o.budgetMs) {
      const page: any = await env.client.list({ prefix: spec.listPrefix, maxKeys: PAGE_KEYS, ...(listAfter ? { startAfter: listAfter } : {}) });
      pages++;
      const contents: any[] = page?.contents ?? [];
      const listed: Listed[] = contents.map((c) => ({
        key: String(c.key), size: Number(c.size ?? 0),
        lastModifiedMs: c.lastModified ? new Date(c.lastModified).getTime() : NaN,
      }));
      if (contents.length) listAfter = String(contents[contents.length - 1].key);
      const truncated = !!page?.isTruncated && contents.length > 0;
      const groups = groupConsecutive([...carry, ...listed], spec.groupOf);
      carry = [];
      // One group filling a whole truncated page continues past it: it is
      // larger than a page and cannot be decided whole.
      const onlyGroupContinues = truncated && groups.length === 1;
      // Otherwise the trailing group may continue on the next page: decide it there.
      if (truncated && groups.length > 1) carry = groups.pop()!.objects;
      const big = new Set<string>();
      if (oversized !== null && groups[0]?.id === oversized) big.add(oversized);   // its tail
      if (onlyGroupContinues) big.add(groups[0].id);                              // its head or middle
      oversized = onlyGroupContinues ? groups[0].id : null;
      const decidable = groups.filter((g) => {
        if (big.has(g.id)) { keep(r, 'oversized-group', g.objects.length); return false; }
        return true;
      });

      const plans = decidable.length ? await spec.decide(decidable, r) : new Map<string, GroupPlan>();
      // Apply the per-pass cap at a group boundary, before anything is deleted.
      const take: Array<{ id: string; objects: Listed[] }> = [];
      let planned = 0;
      for (const g of groups) {
        const n = plans.get(g.id)?.del.length ?? 0;
        if (o.mode === 'apply' && n > 0 && r.reaped + planned + n > o.maxObjects) { r.capped = true; break; }
        planned += n;
        take.push(g);
      }
      const dels = take.flatMap((g) => plans.get(g.id)?.del ?? []);
      for (const d of dels) { r.candidates++; sample(r, d.key); }
      if (o.mode === 'dry_run') {
        for (const d of dels) { r.reaped++; r.bytes += d.size; }
      } else if (dels.length) {
        const failedKeys = new Set<string>();
        for (let i = 0; i < dels.length; i += 1000) {
          const chunk = dels.slice(i, i + 1000).map((d) => d.key);
          try {
            const res = await env.batchDelete(chunk);
            for (const k of res.errors) failedKeys.add(k);
          } catch (e: any) {
            for (const k of chunk) failedKeys.add(k);
            console.warn(`[leak-reap] ${spec.name}: DeleteObjects failed for ${chunk.length} key(s): ${e?.message ?? e}`);
          }
        }
        for (const d of dels) {
          if (failedKeys.has(d.key)) r.failed++;
          else { r.reaped++; r.bytes += d.size; }
        }
        // A group's follow-up (clearing a row's pointer) runs only when every
        // object of that group is gone.
        for (const g of take) {
          const p = plans.get(g.id);
          if (p?.after && p.del.length && p.del.every((d) => !failedKeys.has(d.key))) await p.after();
        }
      }
      const lastTaken = take[take.length - 1];
      if (lastTaken) doneAfter = lastTaken.objects[lastTaken.objects.length - 1].key;
      if (r.capped) break;
      // The last page carries nothing over (carry is set only when truncated).
      if (!truncated) { completed = true; break; }
      if (pages % 20 === 0) await writeSweepState(env, stateName, store, { startAfter: doneAfter, lastCompletedAt: st.lastCompletedAt });
      if (pagePaceMs > 0) await sleep(pagePaceMs);
    }
  } finally {
    r.pages = pages;
    r.sweepDone = completed;
    await writeSweepState(env, stateName, store, completed
      ? { startAfter: null, lastCompletedAt: now() }
      : { startAfter: doneAfter, lastCompletedAt: st.lastCompletedAt });
  }
}

// ═════════════════════════════════════════════════════════════════════════════
// 3. SNAPSHOT GENERATIONS
// ═════════════════════════════════════════════════════════════════════════════
//
// The host writes one immutable generation per stop (snapshot_s3.go
// uploadVMDirToS3):
//
//   <prefix>/vms/<sbx>/generations/<unixMilli>-<32 hex>/{rootfs.manifest,
//     memory.manifest, sidecar.tar, resume-v2.json}
//
// and publishes it as the row's snap_refs_* (POST .../snap-refs, api/hosts.ts),
// which every reader goes through: resume, migrate and unarchive hand the
// CURRENT refs to the host (snapRefsPayloadFor), and the S3 chunk sweep's live
// set is the current refs of live rows (casGC.ts readLiveSet), so the chunks
// under an older generation's manifests are already unprotected. Refs only
// ever move to a freshly uploaded generation, so a generation OLDER than the
// current one can never become current again.
//
// Deleted, per generation, when every object in it is at least
// storage.snapshot_generation_min_age_h old (by the generation's own timestamp
// AND each LastModified), it holds only the four known files, no unfinished
// host command names it, and:
//   - live row: it is strictly older than the row's current, parseable
//     generation, in this bucket. No current generation (cleared refs, legacy
//     refs) keeps everything.
//   - soft-deleted row: unrecoverable (as in 1) and past the grace: every
//     generation, current included; the row's snap_refs are then nulled.
//   - no row: only with a deletion-ledger row proving this database deleted it.
//     A dir with neither belongs to something this database does not know.
// Anything else under vms/ (legacy flat keys, unknown names) is kept.

export const GENERATION_FILES = new Set(['rootfs.manifest', 'memory.manifest', 'sidecar.tar', 'resume-v2.json']);
const GEN_RE = /^(\d{10,16})-[0-9a-f]{32}$/;
const SBX_RE = /^sbx_[A-Za-z0-9_]{1,80}$/;

export type ParsedVmsKey = { sbx: string; gen: string; genMs: number; file: string };

/** `<prefix>/vms/<sbx>/generations/<gen>/<file>` → its parts, or null for anything else. */
export function parseVmsKey(key: string, listPrefix: string): ParsedVmsKey | null {
  if (!key.startsWith(listPrefix)) return null;
  const parts = key.slice(listPrefix.length).split('/');
  if (parts.length !== 4 || parts[1] !== 'generations') return null;
  const [sbx, , gen, file] = parts;
  if (!SBX_RE.test(sbx)) return null;
  const m = GEN_RE.exec(gen);
  if (!m || !file) return null;
  return { sbx, gen, genMs: Number(m[1]), file };
}

/** `<sbx>/generations/<gen>` for ANY key under a generation directory (known
 *  file or not), so one unknown object keeps its whole generation. */
export function generationDirOf(key: string, listPrefix: string): string | null {
  if (!key.startsWith(listPrefix)) return null;
  const parts = key.slice(listPrefix.length).split('/');
  if (parts.length < 4 || parts[1] !== 'generations' || !parts[0] || !parts[2]) return null;
  return `${parts[0]}/generations/${parts[2]}`;
}

export type GenRow = {
  id: string; deletedAtMs: number | null; hasError: boolean;
  snapGeneration: string | null; snapBucket: string | null; refKeys: string[];
};
export type GenLedger = { exists: boolean; hadError: boolean };
export type GenDecision = { reap: true; why: 'superseded' | 'deleted' | 'hard-deleted' } | { reap: false; why: string };

/** Pure: may this generation of this sandbox go? */
export function generationReapDecision(
  g: { sbx: string; gen: string },
  row: GenRow | undefined,
  ledger: GenLedger | undefined,
  ctx: { bucket: string; inflight: Set<string>; nowMs: number; graceH: number },
): GenDecision {
  if (ctx.inflight.has(`${g.sbx}/${g.gen}`)) return { reap: false, why: 'in-flight' };
  const m = GEN_RE.exec(g.gen);
  if (!m) return { reap: false, why: 'unparseable' };
  if (!row) return ledger?.exists ? { reap: true, why: 'hard-deleted' } : { reap: false, why: 'no-row-no-ledger' };
  if (row.snapBucket && row.snapBucket !== ctx.bucket) return { reap: false, why: 'bucket-mismatch' };
  if (row.deletedAtMs !== null) {
    if (!Number.isFinite(row.deletedAtMs) || ctx.nowMs - row.deletedAtMs < ctx.graceH * 3_600_000) {
      return { reap: false, why: 'tombstone-in-grace' };
    }
    if (row.hasError || ledger?.hadError) return { reap: false, why: 'recoverable-tombstone' };
    return { reap: true, why: 'deleted' };
  }
  const cur = row.snapGeneration ? GEN_RE.exec(row.snapGeneration) : null;
  if (!cur) return { reap: false, why: 'no-current-generation' };
  if (g.gen === row.snapGeneration) return { reap: false, why: 'current' };
  if (row.refKeys.some((k) => k.includes(`/generations/${g.gen}/`))) return { reap: false, why: 'current' };
  if (!(Number(m[1]) < Number(cur[1]))) return { reap: false, why: 'newer-than-current' };
  return { reap: true, why: 'superseded' };
}

/** Every generation an unfinished host command names, as `<sbx>/<gen>`. Over-inclusive on purpose. */
async function inflightGenerations(): Promise<Set<string>> {
  // host_commands_unfinished_op_idx holds exactly the unfinished rows; a
  // re-queued command keeps finished_at NULL (hostCommandReaper.ts), so this is
  // a superset of pending + in_progress, and of every payload a host may still
  // read refs from (start, resume, fetch_snap, archive, unarchive, fork, ...).
  const rows = await db.execute(sql`
    SELECT DISTINCT m[1] AS sbx, m[2] AS gen
      FROM host_commands hc,
           -- No anchor before vms/: with an empty bucket prefix the key starts
           -- there. Matching a longer name too is over-inclusive, the safe way.
           LATERAL regexp_matches(hc.payload::text, 'vms/(sbx_[A-Za-z0-9_]+)/generations/([0-9]{10,16}-[0-9a-f]{32})/', 'g') AS m
     WHERE hc.finished_at IS NULL`) as any[];
  return new Set(rows.map((x) => `${x.sbx}/${x.gen}`));
}

export const GENERATION_SWEEP_REST_MS = 24 * 3_600_000;

export async function reapSnapshotGenerations(o: SweepOpts): Promise<LeakReapResult> {
  const r = newResult('snapshot_generations', o.mode);
  const env = s3Env();
  if (!env) { r.gate = { ok: false, reason: 'S3 is not configured' }; return r; }
  const listPrefix = env.cfg.prefix ? `${env.cfg.prefix}/vms/` : 'vms/';
  const minAgeMs = cfgNumber(K.SNAPSHOT_GENERATION_MIN_AGE_H) * 3_600_000;
  const graceH = cfgNumber(K.UNRESTORABLE_BACKUP_GRACE_H);
  const now = o.now ?? Date.now;

  await runListingSweep(env, {
    name: 'snapshot-generations',
    listPrefix,
    restMs: GENERATION_SWEEP_REST_MS,
    groupOf: (key) => generationDirOf(key, listPrefix) ?? `?${key}`,
    decide: async (groups, res) => {
      const plans = new Map<string, GroupPlan>();
      const cutoff = now() - minAgeMs;
      const eligible: Array<{ id: string; sbx: string; gen: string; objects: Listed[] }> = [];
      for (const g of groups) {
        if (g.id.startsWith('?')) { keep(res, 'unrecognized-key', g.objects.length); continue; }
        const parsed = g.objects.map((x) => parseVmsKey(x.key, listPrefix));
        if (parsed.some((p) => !p || !GENERATION_FILES.has(p.file))) { keep(res, 'unknown-file', g.objects.length); continue; }
        const first = parsed[0]!;
        if (!(first.genMs < cutoff) || g.objects.some((x) => !(x.lastModifiedMs < cutoff))) {
          keep(res, 'young', g.objects.length); continue;
        }
        eligible.push({ id: g.id, sbx: first.sbx, gen: first.gen, objects: g.objects });
      }
      if (!eligible.length) return plans;
      const ids = [...new Set(eligible.map((e) => e.sbx))];
      const arr = pgTextArray(ids);
      // Primary-key lookups for this page's sandboxes, the columns used only.
      const rows = await db.execute(sql`
        SELECT id, (extract(epoch FROM deleted_at) * 1000)::float8 AS deleted_at_ms,
               COALESCE(btrim(error_message), '') <> '' AS has_error,
               snap_refs_generation, snap_refs_bucket,
               snap_refs_rootfs_key, snap_refs_mem_key, snap_refs_sidecar_key, snap_refs_descriptor_key
          FROM sandboxes WHERE id = ANY(${arr}::text[])`) as any[];
      const ledger = await db.execute(sql`
        SELECT sandbox_id, bool_or(COALESCE(btrim(error_message), '') <> '') AS had_error
          FROM sandbox_deletions WHERE sandbox_id = ANY(${arr}::text[])
         GROUP BY sandbox_id`) as any[];
      const inflight = await inflightGenerations();
      const byId = new Map<string, GenRow>(rows.map((x) => [String(x.id), {
        id: String(x.id),
        deletedAtMs: x.deleted_at_ms === null || x.deleted_at_ms === undefined ? null : Number(x.deleted_at_ms),
        hasError: !!x.has_error,
        snapGeneration: x.snap_refs_generation ?? null,
        snapBucket: x.snap_refs_bucket ?? null,
        refKeys: [x.snap_refs_rootfs_key, x.snap_refs_mem_key, x.snap_refs_sidecar_key, x.snap_refs_descriptor_key]
          .filter((k: unknown): k is string => typeof k === 'string' && k.length > 0),
      }]));
      const led = new Map<string, GenLedger>(ledger.map((x) => [String(x.sandbox_id), { exists: true, hadError: !!x.had_error }]));
      const nowMs = now();
      for (const e of eligible) {
        const row = byId.get(e.sbx);
        const d = generationReapDecision(e, row, led.get(e.sbx), { bucket: env.cfg.bucket, inflight, nowMs, graceH });
        if (!d.reap) { keep(res, d.why, e.objects.length); continue; }
        // resume-v2.json is the generation's commit record: listed first in
        // the batch, so a delete that fails halfway leaves a generation that
        // no longer looks published.
        const del = [...e.objects].sort((a, b) => Number(b.key.endsWith('/resume-v2.json')) - Number(a.key.endsWith('/resume-v2.json')));
        const plan: GroupPlan = { del };
        if (d.why === 'deleted' && row && row.snapGeneration === e.gen) {
          plan.after = () => clearDeletedRowSnapRefs(e.sbx, e.gen);
        }
        plans.set(e.id, plan);
      }
      return plans;
    },
  }, o, r);
  return r;
}

async function clearDeletedRowSnapRefs(id: string, gen: string): Promise<void> {
  await db.execute(sql`
    UPDATE sandboxes
       SET snap_refs_bucket = NULL, snap_refs_rootfs_key = NULL, snap_refs_rootfs_size = NULL,
           snap_refs_mem_key = NULL, snap_refs_mem_size = NULL, snap_refs_sidecar_key = NULL,
           snap_refs_sidecar_size = NULL, snap_refs_descriptor_key = NULL, snap_refs_descriptor_etag = NULL,
           snap_refs_generation = NULL, snap_refs_uploaded_at = NULL
     WHERE id = ${id} AND deleted_at IS NOT NULL AND snap_refs_generation = ${gen}`);
}

// ═════════════════════════════════════════════════════════════════════════════
// 4. BUILD CONTEXTS
// ═════════════════════════════════════════════════════════════════════════════
//
// POST /v1/templates/from-build/presign hands out build-contexts/<ulid>-<tag>.tar.gz
// (buildContextKey.ts; build-contexts/<ulid>.tar.gz before the org tag) at the
// bucket ROOT (no prefix), for one /from-build or /from-patch. The build
// reads it once, minutes later; a retry re-reads it within minutes. Nothing
// ever deleted one. Kept when it is younger than
// storage.build_context_max_age_days (by ULID AND LastModified), or when any
// unfinished host command, any live app's source, or any deployment of a live
// app names it (an app redeploy rebuilds from its source).

const CONTEXT_RE = /^build-contexts\/([0-9A-HJKMNP-TV-Z]{26})(?:-[0-9a-f]{16})?\.tar\.gz$/;
/** What the reference scan pulls out of a host command's payload text: every key either form spells. */
export const CONTEXT_REF_PATTERN = '(build-contexts/[A-Za-z0-9._-]+)';

/** Pure: may this build context go? */
export function buildContextDecision(
  obj: Listed, refs: Set<string>, ctx: { nowMs: number; maxAgeDays: number },
): { reap: true } | { reap: false; why: string } {
  const m = CONTEXT_RE.exec(obj.key);
  if (!m) return { reap: false, why: 'unparseable' };
  const cutoff = ctx.nowMs - ctx.maxAgeDays * 86_400_000;
  const born = ulidTimeMs(m[1]);
  if (!(born < cutoff) || !(obj.lastModifiedMs < cutoff)) return { reap: false, why: 'young' };
  if (refs.has(obj.key)) return { reap: false, why: 'referenced' };
  return { reap: true };
}

async function referencedBuildContexts(): Promise<Set<string>> {
  const rows = await db.execute(sql`
    SELECT DISTINCT m[1] AS key
      FROM host_commands hc,
           LATERAL regexp_matches(hc.payload::text, ${CONTEXT_REF_PATTERN}, 'g') AS m
     WHERE hc.finished_at IS NULL
    UNION
    SELECT a.source->>'context_s3_key' FROM apps a
     WHERE a.deleted_at IS NULL AND a.source->>'kind' = 'source'
    UNION
    SELECT d.source->>'context_s3_key' FROM app_deployments d JOIN apps a ON a.id = d.app_id
     WHERE a.deleted_at IS NULL AND d.source->>'kind' = 'source'`) as any[];
  return new Set(rows.map((x) => String(x.key ?? '')).filter(Boolean));
}

export const SMALL_SWEEP_REST_MS = 6 * 3_600_000;

export async function reapBuildContexts(o: SweepOpts): Promise<LeakReapResult> {
  const r = newResult('build_contexts', o.mode);
  const env = s3Env();
  if (!env) { r.gate = { ok: false, reason: 'S3 is not configured' }; return r; }
  const maxAgeDays = cfgNumber(K.BUILD_CONTEXT_MAX_AGE_DAYS);
  const now = o.now ?? Date.now;
  await runListingSweep(env, {
    name: 'build-contexts',
    listPrefix: 'build-contexts/',
    restMs: SMALL_SWEEP_REST_MS,
    groupOf: (key) => key,
    decide: async (groups, res) => {
      const plans = new Map<string, GroupPlan>();
      const refs = await referencedBuildContexts();
      const nowMs = now();
      for (const g of groups) {
        for (const obj of g.objects) {
          const d = buildContextDecision(obj, refs, { nowMs, maxAgeDays });
          if (!d.reap) keep(res, d.why);
          else plans.set(g.id, { del: [obj] });
        }
      }
      return plans;
    },
  }, o, r);
  return r;
}

// ═════════════════════════════════════════════════════════════════════════════
// 5. TEMPLATE DIRECTORIES WITH NO TEMPLATE
// ═════════════════════════════════════════════════════════════════════════════
//
// A template's manifest (and its sidecars) lives at <prefix>/templates/<id>/.
// The deprecated-template purge and the inline rebuild path hard-delete the
// row and leave the directory. sandboxes.template_id is a foreign key, so a
// missing row means no sandbox can name the template, and template_regions
// cascades with it. Kept: a dir whose name is not a template id, one any
// template row's manifest_s3_key points into, and one with any object younger
// than storage.orphan_template_dir_min_age_days.
//
// HOME REGION ONLY. The template catalogue is global; elsewhere it is a
// replicated copy, and a copy that lags or breaks would read as "no row".

const TPL_RE = /^tpl_[A-Za-z0-9_]{1,80}$/;

/** Pure: may this row-less template directory go? */
export function templateDirDecision(
  dir: string, objects: Listed[], known: { rows: Set<string>; referencedDirs: Set<string> }, ctx: { nowMs: number; minAgeDays: number },
): { reap: true } | { reap: false; why: string } {
  if (!TPL_RE.test(dir)) return { reap: false, why: 'unparseable' };
  if (known.rows.has(dir)) return { reap: false, why: 'template-exists' };
  if (known.referencedDirs.has(dir)) return { reap: false, why: 'referenced' };
  const cutoff = ctx.nowMs - ctx.minAgeDays * 86_400_000;
  const born = ulidTimeMs(dir.slice(4));
  if (Number.isFinite(born) && !(born < cutoff)) return { reap: false, why: 'young' };
  if (objects.some((x) => !(x.lastModifiedMs < cutoff))) return { reap: false, why: 'young' };
  return { reap: true };
}

export async function reapOrphanTemplateDirs(o: SweepOpts): Promise<LeakReapResult> {
  const r = newResult('orphan_template_dirs', o.mode);
  // Only when it is KNOWN to be the home region: an unreadable flag refuses.
  if ((dbGlobalMod as any).GLOBAL_DB_IS_SEPARATE !== false) {
    r.gate = { ok: false, reason: 'not provably the home region (outside it the template catalogue is a replica)' };
    return r;
  }
  const env = s3Env();
  if (!env) { r.gate = { ok: false, reason: 'S3 is not configured' }; return r; }
  const listPrefix = env.cfg.prefix ? `${env.cfg.prefix}/templates/` : 'templates/';
  const minAgeDays = cfgNumber(K.ORPHAN_TEMPLATE_DIR_MIN_AGE_DAYS);
  const now = o.now ?? Date.now;
  // Every directory any template's manifest points into (a row's own dir is
  // also caught by the id lookup below). Read once per pass, and only when the
  // walk lists something: the key column of templates' heap, never its TOASTed
  // build_logs.
  let referencedDirs: Set<string> | null = null;
  const loadReferenced = async () => {
    const refRows = await db.execute(sql`
      SELECT DISTINCT substring(manifest_s3_key from '(?:^|/)templates/([^/]+)/') AS dir
        FROM templates
       WHERE manifest_s3_key IS NOT NULL`) as any[];
    return new Set(refRows.map((x) => String(x.dir ?? '')).filter(Boolean));
  };
  // A key with no object under a directory name is not a template dir: its
  // group name cannot match TPL_RE, so it is kept as unparseable.
  const dirOf = (key: string) => {
    const rest = key.slice(listPrefix.length);
    const i = rest.indexOf('/');
    return i > 0 && i < rest.length - 1 ? rest.slice(0, i) : `?${key}`;
  };

  await runListingSweep(env, {
    name: 'orphan-template-dirs',
    listPrefix,
    restMs: SMALL_SWEEP_REST_MS,
    groupOf: dirOf,
    decide: async (groups, res) => {
      const plans = new Map<string, GroupPlan>();
      const ids = groups.map((g) => g.id).filter((d) => TPL_RE.test(d));
      const rows = ids.length
        ? await db.execute(sql`SELECT id FROM templates WHERE id = ANY(${pgTextArray(ids)}::text[])`) as any[]
        : [];
      referencedDirs ??= await loadReferenced();
      const known = { rows: new Set(rows.map((x) => String(x.id))), referencedDirs };
      const nowMs = now();
      for (const g of groups) {
        const d = templateDirDecision(g.id, g.objects, known, { nowMs, minAgeDays });
        if (!d.reap) { keep(res, d.why, g.objects.length); continue; }
        plans.set(g.id, { del: g.objects });
      }
      return plans;
    },
  }, o, r);
  return r;
}

// ═════════════════════════════════════════════════════════════════════════════
// THE PASS
// ═════════════════════════════════════════════════════════════════════════════

export const LEAK_PASS_BUDGET_MS = 20 * 60_000;

type Reaper = (o: ReapOpts) => Promise<LeakReapResult>;
export const REAPERS: Record<LeakReaper, Reaper> = {
  unrestorable_tombstones: reapUnrestorableTombstones,
  backups_behind_tarball: reapArchivedBackupsBehindTarball,
  build_contexts: reapBuildContexts,
  orphan_template_dirs: reapOrphanTemplateDirs,
  // Last: the long walk gets whatever budget the others leave.
  snapshot_generations: reapSnapshotGenerations,
};

/**
 * One pass of every reaper whose mode is not off, in order, inside one time
 * budget. A reaper that throws is logged and the next one still runs: each
 * fails closed on its own (a DB or S3 error before a delete deletes nothing).
 */
export async function storageLeakReapPass(
  o: { budgetMs?: number; now?: () => number; reapers?: Partial<Record<LeakReaper, Reaper>> } = {},
): Promise<LeakReapResult[]> {
  const now = o.now ?? Date.now;
  const budget = o.budgetMs ?? LEAK_PASS_BUDGET_MS;
  const t0 = now();
  const maxObjects = Math.max(1, Math.floor(cfgNumber(K.LEAK_REAP_MAX_OBJECTS_PER_PASS)));
  const out: LeakReapResult[] = [];
  for (const name of Object.keys(REAPERS) as LeakReaper[]) {
    const mode = reapMode(MODE_KEY[name]);
    if (mode === 'off') continue;
    const left = budget - (now() - t0);
    if (left <= 0) break;
    const fn = o.reapers?.[name] ?? REAPERS[name];
    try {
      const res = await fn({ mode, maxObjects, budgetMs: left, now });
      console.log(formatResult(res));
      out.push(res);
    } catch (e: any) {
      console.warn(`[leak-reap] ${name} ${mode} failed (nothing after the error was deleted): ${e?.message ?? e}`);
    }
  }
  return out;
}

/** Any reaper on? The loop's cheap check. */
export function anyLeakReaperOn(): boolean {
  return (Object.keys(MODE_KEY) as LeakReaper[]).some((n) => reapMode(MODE_KEY[n]) !== 'off');
}
