// Backup objects in S3 that have NO sandboxes row at all — enumerate, recover,
// and (only ever by hand) reap.
//
// WHAT I MEASURED ON PROD, 2026-08-13, read-only:
//   - prod/backups/  : 2321 objects, 4958.5 GB. 99 of them have no sandboxes
//                      row and are pointed at by no row's backup_s3_key:
//                      247.26 GB decimal = 230.28 GiB. That id set is identical
//                      to Kortix's evidence list — 0 in mine not theirs, 0 in
//                      theirs not mine. 32 of the 99 are the rows hard-deleted
//                      this week; 99 - 32 = 67 = their "predate this week".
//   - prod/archives/ : 3 further orphans, 8.32 GiB (not in their bundle).
//   - the bucket platinum-production has NO lifecycle configuration
//     (NoSuchLifecycleConfiguration), versioning Status is empty (never
//     enabled) and no object lock. So S3 expires nothing on its own, and a
//     DELETE is immediate and unrecoverable.
//   - reapS3Keys (reconciler.ts) is the only S3 deleter in the CP that can
//     touch this prefix, and it is fed exclusively from the columns of rows
//     the 30 d soft-delete purge is DELETEing. cas-gc sweeps <prefix>/chunks/
//     only. So an orphan is unreachable by every guard AND by every reaper:
//     it leaks forever, 247 GB of it, paid for monthly.
//
// So the risk is NOT that the system silently destroys them. It is that
// infra/scripts/cleanup-orphans.sh --apply destroys them: it lists this exact
// prefix and deletes every key whose basename is absent from
// `SELECT id FROM sandboxes`, with no age guard, no record of what it removed,
// and — measured — a DB lookup (`sudo -u postgres psql -d platinum`) that on
// today's CP fails with "sudo: unknown user postgres", yielding an EMPTY live
// set. That script is fixed alongside this file.
//
// The clock problem, which is what forces a manifest table:
//   trg_record_sandbox_deletion is AFTER UPDATE OF deleted_at, so a hard DELETE
//   writes no ledger row (measured: only 2 of 956 ledger rows have no surviving
//   sandbox, and both were soft-deleted first). Nothing anywhere records WHEN a
//   backup became an orphan. The object's LastModified is when the backup was
//   taken, not when it was orphaned, so a reaper aged off it would delete a
//   June backup that was orphaned this morning. orphan_backups.first_seen_at is
//   the only honest clock, and it can only start once we have seen the orphan.
import { db } from './db/client';
import { orphanBackups } from './db/schema';
import { sql } from 'drizzle-orm';
import { s3Cfg, makeClient } from './s3';
import { CPU_MAX_WITHOUT_GPU, RAM_MAX_MB_WITHOUT_GPU } from './gpu';

type BackupObject = { key: string; sizeBytes: number; modifiedAt: Date | null };

/** `prod/backups/sbx_01ABC.tar.zst` → `sbx_01ABC`. Null for anything else. */
export function sandboxIdFromBackupKey(key: string): string | null {
  const m = /(?:^|\/)(sbx_[A-Za-z0-9]+)\.tar\.zst$/.exec(key);
  return m ? m[1] : null;
}

type Classified = {
  orphans: (BackupObject & { sandboxId: string })[];
  /** objects a live row claims, by id or by explicit backup_s3_key. */
  claimed: number;
  /** keys that don't name a sandbox — never candidates, never deleted. */
  unrecognized: number;
};

/**
 * Split a listing into "some row owns this" and "nothing does".
 *
 * TWO independent claims protect an object, and both are needed:
 *   - liveIds: the row exists under that id. Includes soft-deleted rows, whose
 *     objects the 30 d purge owns and which are none of our business.
 *   - liveKeys: some row's backup_s3_key names this exact key. Measured on
 *     prod: 2 objects under prod/backups/ are referenced by a row whose id is
 *     NOT the key's basename (restore/fork lineage). Keying on the basename
 *     alone would have classified those 2 live backups as orphans.
 *
 * FAILS CLOSED ON AN EMPTY liveIds. A caller that hands us no rows has not
 * proved "these objects are unowned", it has proved "the database did not
 * answer" — and treating those as identical is exactly how
 * cleanup-orphans.sh's broken psql would have deleted all 2321 backups and
 * 2333 archives, ~10.4 TB, from a bucket with no versioning.
 */
export function classifyBackupObjects(
  objects: BackupObject[], liveIds: Set<string>, liveKeys: Set<string>,
): Classified {
  const out: Classified = { orphans: [], claimed: 0, unrecognized: 0 };
  if (liveIds.size === 0) {
    out.claimed = objects.length;
    return out;
  }
  for (const o of objects) {
    const sandboxId = sandboxIdFromBackupKey(o.key);
    if (!sandboxId) { out.unrecognized++; continue; }
    if (liveIds.has(sandboxId) || liveKeys.has(o.key)) { out.claimed++; continue; }
    out.orphans.push({ ...o, sandboxId });
  }
  return out;
}

/**
 * How long an orphan is held before the manual reaper will touch it.
 *
 * 30 days because that is what a row already buys its object: the soft-delete
 * purge in reconciler.ts reaps at `deleted_at < NOW() - INTERVAL '30 days'`. An
 * object whose row was destroyed must not be more disposable than one whose
 * row was merely tombstoned. Not an env knob — a retention that an operator can
 * shorten under pressure is not a retention.
 */
export const ORPHAN_RETENTION_DAYS = 30;

type ManifestRow = {
  s3Key: string; sandboxId: string; sizeBytes: number; orgId: string | null;
  firstSeenAt: Date; adoptedAt: Date | null; reapedAt: Date | null;
};

/**
 * Which manifest rows the reaper is allowed to delete. Held OUT: anything
 * adopted (a row exists again), anything already reaped, and anything first
 * seen less than ORPHAN_RETENTION_DAYS ago. On today's prod this returns 0 of
 * the 99 — the manifest is empty until the first scan, so the whole incident
 * set gets a fresh 30-day hold. That is the intended answer, not a bug.
 */
export function selectReapable(rows: ManifestRow[], nowMs: number): ManifestRow[] {
  const cutoff = nowMs - ORPHAN_RETENTION_DAYS * 86_400_000;
  return rows.filter(r => !r.adoptedAt && !r.reapedAt && r.firstSeenAt.getTime() <= cutoff);
}

/**
 * cpu/ram/disk from the surviving billing rows. billing_events.size_class is
 * written as `${cpu}vcpu_${ramMb}mb_${diskGb}gb` (billing.ts:227) and the table
 * has no FK to sandboxes, so it outlives the hard delete: measured, all 99
 * orphans have a parseable size_class. Newer per-resource rows ('cpu',
 * 'ram_gib', 'storage') appear alongside and are ignored here.
 */
export function specFromSizeClasses(classes: (string | null)[]): { cpu: number; ramMb: number; diskGb: number } | null {
  for (const c of classes) {
    const m = /^(\d+)vcpu_(\d+)mb_(\d+)gb$/.exec(c ?? '');
    if (m) return { cpu: +m[1], ramMb: +m[2], diskGb: +m[3] };
  }
  return null;
}

async function listPrefix(client: any, prefix: string): Promise<BackupObject[]> {
  const out: BackupObject[] = [];
  let token: string | undefined;
  do {
    const page: any = await client.list({ prefix, maxKeys: 1000, continuationToken: token });
    for (const c of (page?.contents ?? [])) {
      const t = c.lastModified ? new Date(c.lastModified) : null;
      out.push({ key: c.key, sizeBytes: Number(c.size ?? 0), modifiedAt: t && !isNaN(+t) ? t : null });
    }
    token = page?.isTruncated ? page?.nextContinuationToken : undefined;
  } while (token);
  return out;
}

function backupPrefix(cfg: { prefix: string }): string {
  return cfg.prefix ? `${cfg.prefix}/backups/` : 'backups/';
}

/**
 * Every prefix backups may live under: the control plane's own, plus whatever
 * prefix the hosts have actually been writing — read off the keys they
 * reported. The two are meant to agree (PT_S3_PREFIX on both), and on dev they
 * did not: the CP scanned dev/backups/ (0 objects) while its hosts had written
 * 196 backups, 117 GB, under prod/backups/ on the same bucket — never reaped,
 * never shown (measured 2026-09-05). A scan that only looks where it would
 * have written cannot see that; one that also looks where hosts DID write can.
 */
export function backupPrefixesFor(cfg: { prefix: string }, reportedKeys: Iterable<string | null | undefined>): string[] {
  const out = new Set<string>([backupPrefix(cfg)]);
  for (const k of reportedKeys) {
    const m = typeof k === 'string' ? /^((?:[^/]+\/)*backups\/)[^/]+$/.exec(k) : null;
    if (m) out.add(m[1]);
  }
  return [...out];
}

/** One text[] bind parameter, every element quoted and escaped: the encoding of scheduler.ts pgTextArray, kept
 *  local so this module does not import the scheduler. A JS array spliced straight into drizzle's sql`` becomes
 *  one parameter per element in parentheses, `($1, $2)`: with two or more ids a row ("cannot cast type record to
 *  text[]"), with one a bare string ("malformed array literal"). Every scan that found an orphan failed. */
const textArrayLiteral = (xs: string[]) => `{${xs.map((x) => `"${x.replace(/["\\]/g, '\\$&')}"`).join(',')}}`;

/** The one org each sandbox id was billed to, or null when it was billed to several (never guessed). Ids with
 *  no billing row are absent from the map. */
export async function billedOrgOf(ids: string[]): Promise<Map<string, string | null>> {
  const orgOf = new Map<string, string | null>();
  if (!ids.length) return orgOf;
  const owners = await db.execute(sql`
    SELECT sandbox_id, array_agg(DISTINCT org_id) AS orgs
      FROM billing_events WHERE sandbox_id = ANY(${textArrayLiteral(ids)}::text[]) GROUP BY sandbox_id`) as any[];
  for (const r of owners) {
    const orgs = (r.orgs ?? []) as string[];
    orgOf.set(r.sandbox_id as string, orgs.length === 1 ? orgs[0] : null);
  }
  return orgOf;
}

/** Record one orphaned backup object, or move its last_seen_at. True when this call is the first sighting.
 *  The object's LastModified is bound as an ISO string: drizzle's postgres-js driver replaces the client's
 *  timestamp serializers with a pass-through (drizzle-orm postgres-js/driver.js), so a JS Date reaches the wire
 *  unencoded and postgres.js refuses it ("The \"string\" argument must be of type string ... Received an instance
 *  of Date"), with or without a ::timestamptz cast. That failed every scan that found an orphan (Dev, 2026-12-11). */
export async function recordOrphanBackup(
  o: { key: string; sandboxId: string; sizeBytes: number; modifiedAt: Date | null },
  bucket: string | null, orgId: string | null,
): Promise<boolean> {
  const res = await db.execute(sql`
    INSERT INTO ${orphanBackups} (s3_key, sandbox_id, bucket, size_bytes, org_id, object_modified_at)
    VALUES (${o.key}, ${o.sandboxId}, ${bucket}, ${o.sizeBytes},
            ${orgId}, ${o.modifiedAt ? o.modifiedAt.toISOString() : null}::timestamptz)
    ON CONFLICT (s3_key) DO UPDATE
       SET last_seen_at = NOW(), size_bytes = EXCLUDED.size_bytes,
           org_id = COALESCE(${orphanBackups}.org_id, EXCLUDED.org_id)
    RETURNING (xmax = 0) AS inserted`) as any[];
  return !!res[0]?.inserted;
}

/**
 * List the bucket, diff against the DB, and record what has no row. Idempotent:
 * re-seeing an orphan only moves last_seen_at, so the retention clock is set by
 * the FIRST observation and cannot be reset by re-running the scan.
 */
export async function scanOrphanBackups(): Promise<{ scanned: number; orphans: number; bytes: number; firstSeen: number; prefixes: string[] }> {
  const cfg = s3Cfg();
  if (!cfg) throw new Error('S3 is not configured (PT_S3_BUCKET/ENDPOINT/ACCESS_KEY/SECRET_KEY)');
  const rows = await db.execute(sql`SELECT id, backup_s3_key FROM sandboxes`) as any[];
  const prefixes = backupPrefixesFor(cfg, rows.map(r => r.backup_s3_key as string | null));
  if (prefixes.length > 1) console.warn(`[orphan-backups] hosts write backups under ${prefixes.filter(p => p !== backupPrefix(cfg)).join(', ')} while this control plane's prefix is ${backupPrefix(cfg)} — PT_S3_PREFIX differs between hosts and CP; scanning all`);
  const client = makeClient(cfg);
  const objects = (await Promise.all(prefixes.map(p => listPrefix(client, p)))).flat();
  const liveIds = new Set<string>(rows.map(r => r.id as string));
  const liveKeys = new Set<string>(rows.filter(r => r.backup_s3_key).map(r => r.backup_s3_key as string));
  const { orphans } = classifyBackupObjects(objects, liveIds, liveKeys);
  if (!orphans.length) return { scanned: objects.length, orphans: 0, bytes: 0, firstSeen: 0, prefixes };

  // Ownership is PROVED, never supplied: billing_events.org_id is NOT NULL and
  // the table has no FK to sandboxes, so it is the one durable answer to "whose
  // data is this". Measured: it covers 99/99 of the orphans, it agrees with the
  // deletion ledger on both ids where both exist, and no sandbox_id anywhere in
  // the table is billed to more than one org. An id that IS ambiguous stays
  // NULL here and is refused by adopt rather than guessed.
  const orgOf = await billedOrgOf(orphans.map(o => o.sandboxId));

  let firstSeen = 0;
  for (const o of orphans) {
    if (await recordOrphanBackup(o, cfg.bucket, orgOf.get(o.sandboxId) ?? null)) firstSeen++;
  }
  const bytes = orphans.reduce((a, o) => a + o.sizeBytes, 0);
  console.log(`[orphan-backups] scan: ${objects.length} objects, ${orphans.length} with no sandboxes row (${bytes} bytes), ${firstSeen} newly recorded`);
  return { scanned: objects.length, orphans: orphans.length, bytes, firstSeen, prefixes };
}

/** The manifest, newest-first, with the reaper's verdict attached. */
export async function listOrphanBackups(): Promise<any[]> {
  const rows = await db.execute(sql`
    SELECT s3_key, sandbox_id, bucket, size_bytes, org_id, object_modified_at,
           first_seen_at, last_seen_at, adopted_at, reaped_at
      FROM ${orphanBackups} ORDER BY first_seen_at DESC, s3_key`) as any[];
  const reapable = new Set(selectReapable(rows.map(r => ({
    s3Key: r.s3_key, sandboxId: r.sandbox_id, sizeBytes: Number(r.size_bytes),
    orgId: r.org_id, firstSeenAt: new Date(r.first_seen_at),
    adoptedAt: r.adopted_at ? new Date(r.adopted_at) : null,
    reapedAt: r.reaped_at ? new Date(r.reaped_at) : null,
  })), Date.now()).map(r => r.s3Key));
  return rows.map(r => ({ ...r, size_bytes: Number(r.size_bytes), reapable: reapable.has(r.s3_key) }));
}


/** orphaned -> reaped, only while nothing owns the object. True when this call moved it. */
async function claimForReap(tx: { execute: (q: any) => Promise<any> }, s3Key: string, sandboxId: string): Promise<boolean> {
  const rows = await tx.execute(sql`
    UPDATE ${orphanBackups} SET reaped_at = NOW()
     WHERE s3_key = ${s3Key} AND reaped_at IS NULL AND adopted_at IS NULL
       AND NOT EXISTS (SELECT 1 FROM sandboxes WHERE id = ${sandboxId} OR backup_s3_key = ${s3Key})
     RETURNING s3_key`) as any[];
  return rows.length > 0;
}

/** orphaned -> adopted. True when this call moved it. */
async function claimForAdopt(tx: { execute: (q: any) => Promise<any> }, s3Key: string): Promise<boolean> {
  const rows = await tx.execute(sql`
    UPDATE ${orphanBackups} SET adopted_at = NOW()
     WHERE s3_key = ${s3Key} AND reaped_at IS NULL AND adopted_at IS NULL
     RETURNING s3_key`) as any[];
  return rows.length > 0;
}

/**
 * Delete orphan objects. dryRun defaults TRUE at every caller.
 *
 * NOT wired into the reconciler, and deliberately so: "the system cannot
 * silently destroy them" is the requirement, and a background loop deleting
 * customer backups is the definition of silent. An operator invokes this, sees
 * the plan, and runs it again with dryRun:false. The one schedule is the
 * operator's own decision: storage.org_erasure = on runs the scan and this reap
 * daily (orgErasure.ts orphanBackupSweep, audited as system.orphan_backups_swept),
 * because a backup no row owns has no other expiry and the DPA promises one.
 *
 * Each key is re-checked against the DB in the same breath as its delete. The
 * manifest can be minutes stale, and in that window an adopt (or a restore that
 * re-created the row) may have given the object an owner.
 */
export async function reapOrphanBackups(opts: { dryRun: boolean; limit?: number }, deps: {
  /** Test seam: the object store. Defaults to the configured S3 bucket. */
  client?: { delete(key: string): Promise<unknown> };
} = {}): Promise<{
  deleted: number; bytes: number; skipped: number; failed: number; candidates: number;
}> {
  const cfg = s3Cfg();
  if (!cfg && !deps.client) throw new Error('S3 is not configured (PT_S3_BUCKET/ENDPOINT/ACCESS_KEY/SECRET_KEY)');
  const limit = Math.max(1, Math.min(1000, opts.limit ?? 100));
  const rows = await db.execute(sql`
    SELECT s3_key, sandbox_id, size_bytes, first_seen_at, adopted_at, reaped_at
      FROM ${orphanBackups} WHERE reaped_at IS NULL AND adopted_at IS NULL
     ORDER BY first_seen_at LIMIT ${limit}`) as any[];
  const candidates = selectReapable(rows.map(r => ({
    s3Key: r.s3_key, sandboxId: r.sandbox_id, sizeBytes: Number(r.size_bytes), orgId: null,
    firstSeenAt: new Date(r.first_seen_at), adoptedAt: null, reapedAt: null,
  })), Date.now());

  const client = deps.client ?? makeClient(cfg!);
  let deleted = 0, bytes = 0, skipped = 0, failed = 0;
  for (const cand of candidates) {
    if (opts.dryRun) {
      const claim = await db.execute(sql`
        SELECT 1 FROM sandboxes WHERE id = ${cand.sandboxId} OR backup_s3_key = ${cand.s3Key} LIMIT 1`) as any[];
      if (claim.length) { skipped++; continue; }
      deleted++; bytes += cand.sizeBytes; continue;
    }
    // Claim BEFORE the delete: the claim re-checks ownership (a row naming the
    // object, or an adopt) in the same statement that takes the row, so an
    // adopt cannot slip in between the check and the delete.
    if (!await claimForReap(db, cand.s3Key, cand.sandboxId)) { skipped++; continue; }
    try {
      await client.delete(cand.s3Key);
      deleted++; bytes += cand.sizeBytes;
    } catch (e: any) {
      failed++;
      console.warn(`[orphan-backups] reap ${cand.s3Key}: ${e?.message ?? e}`);
      // The object is still there: give the row back so it can be adopted or
      // reaped again. Failing that, the row reads reaped over a live object,
      // which leaks bytes but never loses them.
      await db.execute(sql`UPDATE ${orphanBackups} SET reaped_at = NULL
                            WHERE s3_key = ${cand.s3Key} AND adopted_at IS NULL`).catch(() => {});
    }
  }
  console.log(`[orphan-backups] reap${opts.dryRun ? ' DRY-RUN' : ''}: ${candidates.length} past ${ORPHAN_RETENTION_DAYS}d retention, ` +
    `${deleted} deleted (${bytes} bytes), ${skipped} re-claimed by a row, ${failed} failed`);
  return { deleted, bytes, skipped, failed, candidates: candidates.length };
}

/**
 * How many GPUs the billing records prove a sandbox had, or null when it had
 * some and they do not say how many. A compute segment holds the count. A
 * minute row holds only GPU-seconds, and a size no sandbox without a GPU can
 * have (gpu.ts) says no more than that there was one.
 */
async function provenGpus(sandboxId: string, sizeClasses: (string | null)[]): Promise<number | null> {
  const [r] = await db.execute(sql`
    SELECT (SELECT array_agg(DISTINCT gpus) FROM billing_usage_segments WHERE sandbox_id = ${sandboxId} AND gpus > 0) AS counts,
           EXISTS (SELECT 1 FROM billing_events WHERE sandbox_id = ${sandboxId} AND gpu_secs > 0) AS used`) as any[];
  const counts = (r?.counts ?? []) as number[];
  if (counts.length === 1) return Number(counts[0]);
  const big = sizeClasses.some((c) => {
    const s = specFromSizeClasses([c]);
    return !!s && (s.cpu > CPU_MAX_WITHOUT_GPU || s.ramMb > RAM_MAX_MB_WITHOUT_GPU);
  });
  return counts.length || r?.used || big ? null : 0;
}

type AdoptResult =
  | { ok: true; sandboxId: string; orgId: string; cpu: number; ramMb: number; diskGb: number; gpus: number; s3Key: string }
  | { ok: false; status: number; code: string; error: string };

/**
 * Rebuild the minimum row that POST /:id/restore-from-backup can act on, so a
 * rowless backup has a recovery path at all. Kortix shipped a hand-built TSV of
 * 32 rows because this did not exist.
 *
 * The row it writes is a TOMBSTONE (deleted_at set, error_message set,
 * backup_state 'completed'), which is exactly what isRecoverableTombstone()
 * accepts — so recovery reuses the audited, credit-gated, org-scoped restore
 * path rather than inventing a second resurrection. state is 'stopped', NOT
 * 'failed-start': a failed-start row is hard-deleted again 24 h later by the
 * very purge that orphaned this object.
 *
 * CROSS-ORG SAFETY. org_id is proved from billing_events and is never read from
 * the request. The only operator input is templateId, and it must belong to the
 * proved org (or be a global template), so an admin cannot bind one org's
 * backup to another org's template and cannot steer the row into a different
 * tenant. templateId is required because nothing survives the hard delete that
 * names the template: measured, 0 audit_events rows for these 99 sandboxes
 * carry one, and audit retention has already dropped 86 of the 99 entirely.
 */
export async function adoptOrphanBackup(args: {
  sandboxId: string;
  templateId: string;
  verify: (bucket: string | null, key: string) => Promise<'present' | 'missing' | 'unverifiable'>;
}): Promise<AdoptResult> {
  const { sandboxId, templateId } = args;
  const [existing] = await db.execute(sql`SELECT id FROM sandboxes WHERE id = ${sandboxId} LIMIT 1`) as any[];
  if (existing) {
    return { ok: false, status: 409, code: 'sandbox_exists', error: `${sandboxId} already has a sandboxes row — use /restore-from-backup` };
  }
  const [row] = await db.execute(sql`
    SELECT s3_key, bucket, size_bytes, adopted_at, reaped_at FROM ${orphanBackups}
     WHERE sandbox_id = ${sandboxId} AND reaped_at IS NULL LIMIT 1`) as any[];
  if (!row) {
    return { ok: false, status: 404, code: 'orphan_not_found', error: `no un-reaped orphan backup recorded for ${sandboxId} — run a scan first` };
  }

  const [owner] = await db.execute(sql`
    SELECT array_agg(DISTINCT org_id) AS orgs FROM billing_events WHERE sandbox_id = ${sandboxId}`) as any[];
  const orgs = (owner?.orgs ?? []) as string[];
  if (orgs.length !== 1) {
    return { ok: false, status: 409, code: 'org_unprovable',
      error: `billing_events proves ${orgs.length} owning org(s) for ${sandboxId} — refusing to guess who this data belongs to` };
  }
  const orgId = orgs[0];

  const classRows = await db.execute(sql`
    SELECT DISTINCT size_class FROM billing_events WHERE sandbox_id = ${sandboxId}`) as any[];
  const classes = classRows.map(r => r.size_class as string | null);
  const spec = specFromSizeClasses(classes);
  if (!spec) {
    return { ok: false, status: 409, code: 'spec_unprovable',
      error: `no billing row proves cpu/ram/disk for ${sandboxId} — rebuild the row by hand` };
  }
  // Without its GPUs in the row, the restore would boot it on a host that has none.
  const gpus = await provenGpus(sandboxId, classes);
  if (gpus === null) {
    return { ok: false, status: 409, code: 'gpus_unprovable',
      error: `${sandboxId} (${spec.cpu} vCPU, ${spec.ramMb} MB) had a GPU, and no billing record proves how many — rebuild the row by hand` };
  }
  // Its gpu_type went with its row, and no record tells a sandbox that had none: untyped, it could boot on another model.
  if (gpus > 0) {
    return { ok: false, status: 409, code: 'gpu_type_unprovable',
      error: `${sandboxId} had ${gpus} GPU(s), and no record proves which gpu_type it asked for, if any — rebuild the row by hand` };
  }

  // The template gate is the cross-org guard on the one operator-supplied
  // field. A global template (org_id IS NULL) is shared by construction.
  const [tpl] = await db.execute(sql`
    SELECT id, org_id, state FROM templates WHERE id = ${templateId} LIMIT 1`) as any[];
  if (!tpl) return { ok: false, status: 404, code: 'template_not_found', error: `template ${templateId} not found` };
  if (tpl.org_id && tpl.org_id !== orgId) {
    return { ok: false, status: 403, code: 'template_cross_org',
      error: `template ${templateId} belongs to ${tpl.org_id}, but this backup belongs to ${orgId}` };
  }

  // Verified BEFORE the INSERT, for the same reason /restore-from-backup proves
  // the object before un-deleting: a row that points at bytes which are not
  // there is worse than no row, because it reads as recoverable.
  const proof = await args.verify(row.bucket ?? null, row.s3_key);
  if (proof === 'missing') {
    return { ok: false, status: 410, code: 'backup_object_missing', error: `${row.s3_key} no longer exists in S3` };
  }
  if (proof === 'unverifiable') {
    return { ok: false, status: 503, code: 'backup_unverifiable', error: `could not verify ${row.s3_key} in S3 — refusing to adopt on an unproven claim` };
  }

  // region/host are left NULL: nothing proves them either, and both are inputs
  // the restore path re-derives (it re-schedules onto a fresh host by design).
  // The claim and the insert commit together: a reap that claimed the row
  // first (it may be deleting the object right now) makes this a refusal, and
  // once this claim lands no reap can take the row.
  const adopted = await db.transaction(async (tx) => {
    if (!await claimForAdopt(tx, row.s3_key)) return false;
    await tx.execute(sql`
      INSERT INTO sandboxes (id, org_id, template_id, state, cpu, ram_mb, disk_gb, gpus,
                             backup_state, backup_s3_bucket, backup_s3_key, backup_size_bytes,
                             deleted_at, error_message)
      VALUES (${sandboxId}, ${orgId}, ${templateId}, 'stopped', ${spec.cpu}, ${spec.ramMb}, ${spec.diskGb}, ${gpus},
              'completed', ${row.bucket ?? null}, ${row.s3_key}, ${Number(row.size_bytes)},
              NOW(), 'adopted orphan backup: row was hard-deleted by the failed-start purge')`);
    return true;
  });
  if (!adopted) {
    return { ok: false, status: 409, code: 'orphan_claimed',
      error: `${row.s3_key} was reaped or adopted while this adopt ran — scan again before retrying` };
  }
  console.log(`[orphan-backups] adopted ${sandboxId} for ${orgId} from ${row.s3_key}`);
  return { ok: true, sandboxId, orgId, cpu: spec.cpu, ramMb: spec.ramMb, diskGb: spec.diskGb, gpus, s3Key: row.s3_key };
}
