// Is there a JuiceFS metadata backup, and is it recent enough to be worth
// having?
//
// The object bucket holds file content addressed only by integer slice id. The
// metadata engine — a managed PostgreSQL database — holds everything that turns
// those integers back into a filesystem. A metadata backup is therefore not a
// nice-to-have alongside the object data; without it the object data is not
// recoverable at all, only present.
//
// infra/scripts/juicefs-meta-backup.sh takes that backup on a timer. This
// module is the half that notices when it stops, because a backup job nobody
// watches is indistinguishable from no backup job at all, right up until the
// day it matters.
//
// WHY THIS READS OBJECT STORAGE DIRECTLY RATHER THAN A RECORDED VERDICT
//
// The repo already has an alert that gets this wrong: `backup_stale` keeps
// firing for up to a full backoff interval after the underlying problem is
// fixed, because what it reads is a stored judgement rather than the thing
// being judged. An operator who fixes a backup and still gets paged learns to
// ignore the page.
//
// So there is deliberately no `last_backup_ok` column, no cached verdict, and
// no in-process memo of the answer. Every evaluation LISTs the backup prefix
// and computes the age from what is in the bucket at that instant. The moment a
// good dump lands, the very next read is healthy — the alert's suppression map
// holds only "have I already paged about this", never "is it broken".
//
// The one piece of state, the suppression map, is cleared by recovery rather
// than by a timer, exactly as cacheNodeStaleWatch.ts does it, so a filesystem
// that goes stale, is fixed, and goes stale again pages twice.

import { s3Cfg, makeClient, type S3Cfg } from './s3';
import { cfgNumber, K } from './config';
import { captureMessage } from './observability';

/**
 * The object key the backup script writes:
 *   <prefix>/<filesystem name>/<YYYYMMDDTHHMMSSZ>-<host>.dump.json.gz
 * The stamp is UTC and lexically sortable, which is also what lets the script's
 * own retention pass order backups without reading any metadata.
 */
const DUMP_KEY = /\/(\d{8})T(\d{6})Z-[A-Za-z0-9._-]+\.dump\.json\.gz$/;

export type BackupObject = { key: string; sizeBytes: number; modifiedAt: Date | null };

/**
 * A dump's effective time is the OLDER of the two things we know about it: the
 * instant the script stamped into its own name, and the instant object storage
 * says the bytes landed.
 *
 * They normally agree to within the upload duration. They disagree in exactly
 * one interesting case — an old dump re-uploaded, by a copy, a bucket
 * migration, a replication rule — where LastModified is now and the CONTENT is
 * months old. Trusting LastModified there would report a fresh backup of a
 * filesystem as it existed in the spring. Taking the older of the two cannot be
 * fooled that way, and in the ordinary case costs nothing.
 */
export function backupInstant(object: BackupObject): number | null {
  const m = DUMP_KEY.exec(object.key);
  const stamped = m
    ? Date.parse(`${m[1].slice(0, 4)}-${m[1].slice(4, 6)}-${m[1].slice(6, 8)}T${m[2].slice(0, 2)}:${m[2].slice(2, 4)}:${m[2].slice(4, 6)}Z`)
    : NaN;
  const modified = object.modifiedAt ? object.modifiedAt.getTime() : NaN;
  const candidates = [stamped, modified].filter((t) => Number.isFinite(t)) as number[];
  if (!candidates.length) return null;
  return Math.min(...candidates);
}

export type NewestBackup = { key: string; atMs: number; sizeBytes: number };

/** The most recent dump in a listing, ignoring sidecars and anything unrecognised. */
export function newestBackup(objects: BackupObject[]): NewestBackup | null {
  let best: NewestBackup | null = null;
  for (const object of objects) {
    if (!DUMP_KEY.test(object.key)) continue;
    // A zero-byte object is not a backup. The script verifies its dump before
    // publishing it, but a truncated multipart abort or a hand-made placeholder
    // must never be allowed to satisfy the freshness check.
    if (!(object.sizeBytes > 0)) continue;
    const atMs = backupInstant(object);
    if (atMs === null) continue;
    if (!best || atMs > best.atMs) best = { key: object.key, atMs, sizeBytes: object.sizeBytes };
  }
  return best;
}

/**
 * How far into the future a dump may be stamped before the reading is treated
 * as unusable rather than as extremely fresh.
 *
 * A backup host whose clock is ahead produces keys in the future. Subtracting
 * gives a negative age, which every naive `age > max` comparison reports as
 * perfectly healthy — a broken clock would hide a stopped backup indefinitely.
 * Five minutes absorbs ordinary NTP drift and the upload window; past that the
 * answer is `skewed`, which is not healthy and is not silently stale either.
 */
export const BACKUP_CLOCK_SKEW_TOLERANCE_MS = 5 * 60_000;

export type BackupFreshness = {
  status: 'healthy' | 'stale' | 'missing' | 'skewed' | 'unconfigured';
  newest_key: string | null;
  newest_at: string | null;
  age_hours: number | null;
  max_age_hours: number;
  /** Plain English, for the admin surface and for the alert body. */
  detail: string;
};

/**
 * Pure. Given the newest dump (or its absence), the current instant and the
 * configured ceiling, say whether this filesystem has a metadata backup worth
 * relying on. No I/O, no clock of its own, no memory of previous answers.
 */
export function evaluateBackupFreshness(
  newest: NewestBackup | null,
  nowMs: number,
  maxAgeHours: number,
): BackupFreshness {
  const base = { newest_key: null, newest_at: null, age_hours: null, max_age_hours: maxAgeHours };
  // A ceiling of zero disables the judgement without disabling the reporting:
  // the newest backup is still shown, it is just never called stale.
  if (!Number.isFinite(maxAgeHours) || maxAgeHours <= 0) {
    return newest
      ? {
        ...base, status: 'unconfigured', newest_key: newest.key,
        newest_at: new Date(newest.atMs).toISOString(), age_hours: hoursBetween(newest.atMs, nowMs),
        detail: 'metadata backup freshness enforcement is disabled (max age 0)',
      }
      : { ...base, status: 'unconfigured', detail: 'metadata backup freshness enforcement is disabled (max age 0)' };
  }
  if (!newest) {
    return {
      ...base, status: 'missing',
      detail: 'no JuiceFS metadata dump exists under the configured backup prefix; the object data is present but not recoverable',
    };
  }
  const newestAt = new Date(newest.atMs).toISOString();
  if (newest.atMs > nowMs + BACKUP_CLOCK_SKEW_TOLERANCE_MS) {
    return {
      ...base, status: 'skewed', newest_key: newest.key, newest_at: newestAt,
      age_hours: hoursBetween(newest.atMs, nowMs),
      detail: 'the newest JuiceFS metadata dump is stamped in the future; its age cannot be trusted, so freshness is unproven',
    };
  }
  const ageHours = hoursBetween(newest.atMs, nowMs);
  if (ageHours > maxAgeHours) {
    return {
      ...base, status: 'stale', newest_key: newest.key, newest_at: newestAt, age_hours: ageHours,
      detail: `the newest JuiceFS metadata dump is ${ageHours.toFixed(1)}h old, past the ${maxAgeHours}h ceiling`,
    };
  }
  return {
    ...base, status: 'healthy', newest_key: newest.key, newest_at: newestAt, age_hours: ageHours,
    detail: `the newest JuiceFS metadata dump is ${ageHours.toFixed(1)}h old`,
  };
}

function hoursBetween(thenMs: number, nowMs: number): number {
  return Math.round(((nowMs - thenMs) / 3_600_000) * 100) / 100;
}

/**
 * Where the dumps live, read from the environment rather than app_config.
 *
 * DELIBERATELY ITS OWN SET OF VARIABLES. The control plane's PT_S3_* points at
 * the CAS/template bucket; the metadata backups live in the JuiceFS object
 * account under a sibling prefix, and the whole point of the split is that one
 * credential cannot reach both. Falling back to PT_S3_* here would quietly
 * re-merge them and make the check report "missing" against the wrong bucket.
 */
export function metaBackupLocation(): { cfg: S3Cfg; prefix: string } | null {
  const bucket = process.env.PT_JUICEFS_META_BACKUP_BUCKET;
  const endpoint = process.env.PT_JUICEFS_META_BACKUP_S3_ENDPOINT;
  const access = process.env.PT_JUICEFS_META_BACKUP_S3_ACCESS_KEY;
  const secret = process.env.PT_JUICEFS_META_BACKUP_S3_SECRET_KEY;
  const prefix = (process.env.PT_JUICEFS_META_BACKUP_PREFIX ?? '').replace(/^\/+|\/+$/g, '');
  if (!bucket || !endpoint || !access || !secret || !prefix) return null;
  const fallback = s3Cfg();
  return {
    cfg: {
      bucket,
      endpoint: endpoint.startsWith('http') ? endpoint : `https://${endpoint}`,
      access,
      secret,
      region: process.env.PT_JUICEFS_META_BACKUP_S3_REGION ?? fallback?.region ?? 'us-east-1',
      prefix: '',
    },
    prefix,
  };
}

/** List every dump under the backup prefix. Live read; nothing is memoised. */
export async function listMetaBackups(): Promise<BackupObject[] | null> {
  const where = metaBackupLocation();
  if (!where) return null;
  const client = makeClient(where.cfg);
  const out: BackupObject[] = [];
  let token: string | undefined;
  do {
    const page: any = await client.list({ prefix: `${where.prefix}/`, maxKeys: 1000, continuationToken: token });
    for (const c of (page?.contents ?? [])) {
      const t = c.lastModified ? new Date(c.lastModified) : null;
      out.push({ key: c.key, sizeBytes: Number(c.size ?? 0), modifiedAt: t && !isNaN(+t) ? t : null });
    }
    token = page?.isTruncated ? page?.nextContinuationToken : undefined;
  } while (token);
  return out;
}

export type MetaBackupProjection = BackupFreshness & {
  /** False when the control plane has no credentials for the backup prefix. */
  observable: boolean;
};

/**
 * THE SINGLE ENFORCEMENT CALL-SITE for limits.juicefs_meta_backup_max_age_hours.
 *
 * Both the admin health rail and the alert watch go through here, so there is
 * exactly one place that decides what "stale" means and exactly one place the
 * config key is read.
 */
export async function juicefsMetaBackupFreshness(now = new Date()): Promise<MetaBackupProjection> {
  const maxAgeHours = cfgNumber(K.JUICEFS_META_BACKUP_MAX_AGE_HOURS);
  let objects: BackupObject[] | null;
  try {
    objects = await listMetaBackups();
  } catch (e: any) {
    // A listing that throws is NOT an absent backup. Saying `missing` here
    // would page on a transient 5xx and, worse, would say the words "not
    // recoverable" about a filesystem whose backups are fine.
    console.warn(`[juicefs-meta-backup] listing the backup prefix failed: ${e?.message ?? e}`);
    return {
      observable: false, status: 'unconfigured', newest_key: null, newest_at: null,
      age_hours: null, max_age_hours: maxAgeHours,
      detail: 'the metadata backup prefix could not be listed; freshness is unknown, not proven bad',
    };
  }
  if (objects === null) {
    return {
      observable: false, status: 'unconfigured', newest_key: null, newest_at: null,
      age_hours: null, max_age_hours: maxAgeHours,
      detail: 'no PT_JUICEFS_META_BACKUP_* credentials are configured on this control plane',
    };
  }
  return { observable: true, ...evaluateBackupFreshness(newestBackup(objects), now.getTime(), maxAgeHours) };
}

// ---------------------------------------------------------------------------
// The alert.
// ---------------------------------------------------------------------------

const CHECK_INTERVAL_MS = 15 * 60_000;
/** One page per hour while the backup stays broken. */
export const META_BACKUP_SUPPRESSION_MS = 60 * 60_000;

/** alert key -> when we last escalated. Cleared the moment the answer is healthy. */
const escalated = new Map<string, number>();
let started = false;

/**
 * Decide whether this verdict deserves a page right now, and record it.
 *
 * `healthy` (and `unconfigured`, which means we could not look) clears the
 * suppression instead of holding it: the next failure after a recovery is a
 * fresh page rather than a silent one, and — this is the part the existing
 * `backup_stale` alert gets wrong — nothing here can keep paging about a
 * verdict that has already been recomputed as good.
 */
export function shouldEscalateBackupFreshness(freshness: BackupFreshness, nowMs: number): boolean {
  const key = freshness.status;
  if (key === 'healthy' || key === 'unconfigured') { escalated.clear(); return false; }
  // A filesystem that moves from `missing` to `stale` (or back) is a different
  // fact and pages again rather than inheriting the other's suppression.
  for (const seen of [...escalated.keys()]) if (seen !== key) escalated.delete(seen);
  const last = escalated.get(key);
  if (last !== undefined && nowMs - last < META_BACKUP_SUPPRESSION_MS) return false;
  escalated.set(key, nowMs);
  return true;
}

/** One pass. Exported so a test, or an operator, can run it on demand. */
export async function checkJuicefsMetaBackupFreshness(now = new Date()): Promise<BackupFreshness> {
  const freshness = await juicefsMetaBackupFreshness(now);
  if (shouldEscalateBackupFreshness(freshness, now.getTime())) {
    captureMessage(
      `JuiceFS metadata backup is ${freshness.status}: ${freshness.detail}`,
      'error',
      {
        alertKey: `juicefs.meta_backup.${freshness.status}`,
        newestKey: freshness.newest_key, ageHours: freshness.age_hours,
        maxAgeHours: freshness.max_age_hours,
      },
    );
  }
  return freshness;
}

/**
 * `isLeader` is required for the same reason cacheNodeStaleWatch.ts requires
 * it: blue-green runs two control planes against one database, and the
 * suppression map is per-process, so an ungated check pages twice.
 */
export function startJuicefsMetaBackupWatch(isLeader: () => boolean): void {
  if (started) return;
  started = true;
  const tick = () => {
    if (!isLeader()) { escalated.clear(); return; }
    checkJuicefsMetaBackupFreshness().catch((e) => {
      console.warn('[juicefs-meta-backup] freshness check failed:', e);
    });
  };
  const timer = setInterval(tick, CHECK_INTERVAL_MS);
  if (typeof timer === 'object' && timer !== null && 'unref' in timer) (timer as any).unref();
}

export function resetJuicefsMetaBackupWatchForTest(): void {
  escalated.clear();
  started = false;
}
