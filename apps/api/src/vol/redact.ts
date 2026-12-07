// Redaction of a block volume's versions (POST /v1/volumes/{v}/redactions).
//
// A redaction removes, for good, the content one or more versions (commits)
// added or changed, and keeps every other version as it reads today:
//
//   - The named versions become tombstones: redacted_at (with expired_at and
//     purged_at), a fixed message, author and on_behalf_of kept. Every read,
//     mount, tag, restore and fork that names one answers 410
//     version_redacted (service.ts resolveRef); the history lists it; its
//     files (image.json, index.bin, commit.json, boot trace) are deleted, and
//     its tags with them. The head is never redactable.
//   - The gateway host (volume.gateway.redact, host-agent volgw/redact.go)
//     computes the 4 KiB units each version wrote against its base (less
//     those its base serves in a file), and finds them by their bytes, at
//     any offset, in every other kept version of the volume (the holders,
//     sent oldest first). A holder that still serves a unit as a file, as an
//     uncheckpointed journal or as filesystem metadata answers 409
//     content_still_live, naming each version and path: a kept version's
//     live file is never changed. Units that are free in a holder (residue a
//     removed file left) or in its clean journal are zeroed: the holder gets
//     a new image whose every file reads as before (the Go test checks each
//     file byte for byte and fsck).
//   - A version that wrote file data all of which its base already serves
//     in a file has nothing of its own to remove: 422 nothing_to_redact
//     names it, its base and the oldest kept version that serves the
//     content (the one that added it, to add to commits), and nothing is
//     changed. A version
//     that wrote no file data (a message, a rename) is redacted: its
//     message is replaced.
//   - A folder (sub_path) version's image is re-rooted, so no host reads it:
//     it is redacted only with the volume version(s) its merge made, which
//     are checked as any version is (422 not_redactable otherwise). A folder
//     version made since the oldest named one is a blocker.
//   - A fork in another volume made from a named version or a holder that
//     holds a unit answers 409 content_in_fork: no redaction crosses volumes.
//   - Mounts, node replicas, upload intents, merge jobs and unflushed writes
//     on the versions involved answer 409 redaction_blocked (retryable).
//
// Order: the record (state running), the host command, then one transaction
// that locks the volume and the rows it changes, rechecks the volume (head,
// seq, no new version), the blockers and the forks, swaps the holders' image
// shas (each new image.json held in volume_commit_meta, meta_flushed false,
// until it is in the bucket), tombstones the named versions and marks the
// record cleaning; then the bucket work (flush the held image.json, delete
// the redacted files), retried by the volume loop (resumeRedactions) until it
// lands; then done.
//
// Locks of that transaction, in order: the volume row FOR NO KEY UPDATE,
// then the rows it changes FOR UPDATE (by id), then the reads. NO KEY UPDATE
// is the lock every new version takes (commits.ts submitCommit, the merge,
// a restore's FOR UPDATE), so none lands meanwhile; a mount, tag or replica
// row's foreign key takes KEY SHARE, which it lets through, so such an insert
// never waits on it (FOR UPDATE here deadlocked with every mount insert that
// had read its version FOR SHARE). A restore, a fork, a grow at a mount
// (service.ts growHead), a new mount (each of the 4 mount paths, the held
// mount retry and a drive conversion's block reattach: mounts.ts
// mountedImages), an upload intent (commits.ts beginIntent) and a tag read
// the version again FOR SHARE, after any volume row lock of their own that
// conflicts with NO KEY UPDATE (a restore's, a grow's, a single-writer
// create's, an ownership change's), never before it: the same order as here.
// Each one either committed before the version was locked
// here (and is a blocker below) or waits for this transaction and then sees
// the tombstone or the new image sha (410, 409 version_changed or
// base_changed); a files API commit names the base image it was built on
// (commits.ts baseImageSha).
//
// Bytes at rest: blocks no image references any more stay in the bucket
// until the sweep (48 h unreferenced, then 48 h in trash), in shared format 2
// packs until a repack, and in host block caches until evicted
// (docs/volumes.md "Redact versions").
import { and, eq, inArray, isNotNull, sql } from 'drizzle-orm';
import { ulid } from 'ulid';
import { createHash } from 'node:crypto';
import { db } from '../db/client';
import { hostCommands, volumeCommitMeta, volumeCommitRedactions, volumeCommits, volumeSubimages, volumeTags, volumes } from '../db/schema';
import { enqueueHostCommandUnless } from '../hostCommandPolicy';
import { wakeHost } from '../commandWake';
import { myDatacenters } from '../regions';
import { auditRaw } from '../audit';
import { MAX_REQUEST_BODY_BYTES } from '../limits';
import { refOf, VolConflict, type CommitRecord, type VolumeRecord } from './commits';
import { flushCommitMeta } from './meta';
import { COMMIT_ID_RE } from './paths';
import { commitDir, deleteObject, isNotFound, orgPrefix, volS3 } from './s3';
import { BOOT_TRACE_FILE, rewriteTagsJson, versionRedacted } from './service';
import { isSharedfs } from './sharedfs';

export const REDACT_OP = 'volume.gateway.redact';
/** volRedactV of a host that runs REDACT_OP (host-agent vol_prewarm.go volRedactV). */
export const VOL_REDACT_V = 1;
/** The message every redacted version carries in place of its own. */
export const REDACTED_MESSAGE = 'This version was redacted.';
export const MAX_REDACT_COMMITS = 100;
/**
 * Kept versions one redaction checks; past it a 422 redaction_too_large. It
 * bounds the payloads, not the work: the host reads each distinct stored
 * block once, up to 64 GiB (volgw MaxRedactScanBytes), however many versions
 * share it. One ref per holder goes in the host command (224 bytes: 11.2 MB
 * at the cap) and one id and sha in the record's plan (129 bytes: 6.5 MB);
 * volumes.redact.int measures both.
 */
export const MAX_REDACT_HOLDERS = 50_000;
/**
 * The most the host's answer may need, every holder scrubbed: each one's new
 * image.json comes back in it (base64), and image.json grows with the
 * version's size (67 bytes per 4 GiB segment). Refused past 7/8 of the
 * completion body limit (MAX_REQUEST_BODY_BYTES, 128 MiB: 112 MiB), the rest
 * left for the paths. A 64 GiB version takes 2,028 bytes, so the count cap
 * binds first up to there; a 1 TiB version takes 23,468, about 5,000 of them.
 */
const maxAnswerBytes = () => Math.floor(MAX_REQUEST_BODY_BYTES * 7 / 8);
const answerBytesOf = (sizeBytes: number) => 256 + 4 * Math.ceil((256 + 67 * Math.ceil(sizeBytes / (4 * 2 ** 30))) / 3);
const COMMIT_FILES = ['commit.json', 'index.bin', 'image.json', BOOT_TRACE_FILE];

export type RedactionRow = typeof volumeCommitRedactions.$inferSelect;

/**
 * Test seam: the final transaction pauses here, given its transaction:
 * afterVolumeLock once it holds the volume row and found it unchanged,
 * beforeCommit once every write is done and the record is cleaning.
 */
type RedactFaults = { afterVolumeLock?: (tx: any) => Promise<void> | void; beforeCommit?: (tx: any) => Promise<void> | void };
let redactFaults: RedactFaults | null = null;
export function __redactFaults(f: RedactFaults | null): void { redactFaults = f; }

type Blockers = {
  mounts: Array<{ mount_id: string; sandbox_id: string | null; commit_id: string }>;
  replicas: Array<{ replica_id: string; host_id: string; commit_id: string }>;
  uploads: Array<{ intent_id: string; commit_id: string }>;
  merges: Array<{ job_id: string; state: string; commit_id: string }>;
  unflushed: string[];
  sub_path_versions: string[];
};

type HostLive = { path?: string; owner: string; units: number };
type HostHolder = { commitId: string; live?: HostLive[]; residue: number; journal: number; imageSha?: string; sizeBytes?: number; imageJson?: string };
/** A redacted version with nothing of its own to remove (volgw RedactNothing). */
type HostNothing = { commitId: string; baseId: string; addedBy?: string; units: number };
type HostResult = {
  units: number; journalUnits: number; paths: Array<{ commitId: string; paths: string[] }>; holders: HostHolder[];
  nothing?: HostNothing[]; applied: boolean; code?: string;
};

type Plan = {
  head_id: string | null;
  commit_seq: number;
  latest_at: string;
  versions: Array<{ commit_id: string; base_id: string | null; sub_path: string }>;
  holders: Array<{ commit_id: string; image_sha: string }>;
  forks: Array<{ volume_id: string; name: string; commit_id: string }>;
  blockers: Blockers;
  // From the host's answer.
  units?: number;
  journal_units?: number;
  holding?: Array<{ commit_id: string; live: Array<{ path: string | null; owner: string; units: number }>; residue_units: number; journal_units: number }>;
  scrub?: string[];
  refusal?: Record<string, unknown> | null;
};

const iso = (d: Date | string | null | undefined) => (d ? new Date(d).toISOString() : null);
/**
 * Ids as one text[] parameter. One parameter per id, a list of
 * MAX_REDACT_HOLDERS ids passes the 65,535 a statement takes.
 */
const idArray = (xs: string[]) => sql`${sql.param(xs)}::text[]`;

/** The public shape of a redaction record. Never file content: paths only. */
export function serializeRedaction(r: RedactionRow) {
  const plan = (r.plan ?? {}) as Plan;
  return {
    id: r.id, volume_id: r.volumeId, state: r.state, dry_run: r.dryRun, commits: r.commits, reason: r.reason,
    requested_by: { api_key_id: r.apiKeyId, user_id: r.userId },
    created_at: iso(r.createdAt), finished_at: iso(r.finishedAt),
    removed_paths: r.removedPaths ?? [],
    plan: {
      versions: plan.versions ?? [], holders: plan.holding ?? [], scrub: plan.scrub ?? [],
      units: plan.units ?? null, journal_units: plan.journal_units ?? null,
      forks: plan.forks ?? [], blockers: plan.blockers ?? null, refusal: plan.refusal ?? null,
    },
    error: r.error ?? null,
  };
}

/**
 * The comparison base of a version: the newest head version before it whose
 * files exist. On the head that is its parent unless the parent was purged
 * (then an older one: every unit the purged ones changed counts as this
 * version's, which can only add holders); a side version's base by seq. A
 * version with none (the first one, a fork's or an import's) is not redactable.
 */
async function baseOf(c: CommitRecord): Promise<CommitRecord | null> {
  let seq = c.seq;
  if (!c.onHead) {
    if (!c.baseId) return null;
    const [b] = await db.select().from(volumeCommits).where(eq(volumeCommits.id, c.baseId)).limit(1);
    if (!b) return null;
    if (!b.purgedAt && !b.subPath) return b;
    if (b.seq === null) return null;
    seq = b.seq + 1;
  }
  if (seq === null) return null;
  const [b] = await db.select().from(volumeCommits).where(and(
    eq(volumeCommits.volumeId, c.volumeId), eq(volumeCommits.onHead, true), sql`${volumeCommits.seq} < ${seq}`,
    sql`${volumeCommits.purgedAt} IS NULL`, eq(volumeCommits.subPath, ''),
  )).orderBy(sql`${volumeCommits.seq} DESC`).limit(1);
  return b ?? null;
}

/** Everything that holds one of `commitIds` open right now (ex: inside the final transaction too). */
async function blockersOf(volumeId: string, commitIds: string[], ex: any = db): Promise<Omit<Blockers, 'sub_path_versions'>> {
  const out: Omit<Blockers, 'sub_path_versions'> = { mounts: [], replicas: [], uploads: [], merges: [], unflushed: [] };
  if (!commitIds.length) return out;
  const set = idArray(commitIds);
  const mounts = await ex.execute(sql`
    SELECT m.id, m.sandbox_id, x.c AS commit_id FROM volume_mounts m
      CROSS JOIN LATERAL (VALUES (m.base_commit_id), (m.mounted_commit_id), (m.pinned_commit_id), (m.sub_current_commit_id),
                                 (m.prev_mounted_commit_id), (m.prev_base_commit_id), (m.last_commit_id)) AS x(c)
     WHERE m.volume_id = ${volumeId} AND m.unmounted_at IS NULL AND x.c = ANY(${set})`) as Array<{ id: string; sandbox_id: string | null; commit_id: string }>;
  const seen = new Set<string>();
  for (const m of mounts) if (!seen.has(m.id)) { seen.add(m.id); out.mounts.push({ mount_id: m.id, sandbox_id: m.sandbox_id, commit_id: m.commit_id }); }
  const replicas = await ex.execute(sql`
    SELECT r.id, r.host_id, x.c AS commit_id FROM volume_node_replicas r
      CROSS JOIN LATERAL (VALUES (r.mounted_commit_id), (r.last_commit_id), (r.open_commit_id)) AS x(c)
     WHERE r.volume_id = ${volumeId} AND r.closed_at IS NULL AND x.c = ANY(${set})`) as Array<{ id: string; host_id: string; commit_id: string }>;
  seen.clear();
  for (const r of replicas) if (!seen.has(r.id)) { seen.add(r.id); out.replicas.push({ replica_id: r.id, host_id: r.host_id, commit_id: r.commit_id }); }
  const intents = await ex.execute(sql`
    SELECT id, CASE WHEN commit_id = ANY(${set}) THEN commit_id ELSE base_commit_id END AS commit_id FROM volume_commit_intents
     WHERE volume_id = ${volumeId} AND state = 'active' AND (commit_id = ANY(${set}) OR base_commit_id = ANY(${set}))`) as Array<{ id: string; commit_id: string }>;
  out.uploads = intents.map((i) => ({ intent_id: i.id, commit_id: i.commit_id }));
  const jobs = await ex.execute(sql`
    SELECT j.id, j.state, COALESCE(CASE WHEN j.side_commit_id = ANY(${set}) THEN j.side_commit_id END,
                                   CASE WHEN j.result_commit_id = ANY(${set}) THEN j.result_commit_id END, s.base_id) AS commit_id
      FROM volume_merge_jobs j LEFT JOIN volume_commits s ON s.id = j.side_commit_id
     WHERE j.volume_id = ${volumeId}
       AND (j.state IN ('pending', 'running') OR (j.state = 'failed' AND j.superseded_at IS NULL))
       AND (j.side_commit_id = ANY(${set}) OR j.result_commit_id = ANY(${set}) OR s.base_id = ANY(${set}))`) as Array<{ id: string; state: string; commit_id: string }>;
  out.merges = jobs.map((j) => ({ job_id: j.id, state: j.state, commit_id: j.commit_id }));
  const unflushed = await ex.execute(sql`
    SELECT id FROM volume_commits WHERE id = ANY(${set}) AND (meta_flushed = false OR index_sha IS NULL)
    UNION SELECT commit_id FROM volume_pending_blocks WHERE volume_id = ${volumeId} AND lost_at IS NULL AND commit_id = ANY(${set})
    UNION SELECT commit_id FROM volume_pending_commits WHERE volume_id = ${volumeId} AND lost_at IS NULL AND commit_id = ANY(${set})`) as Array<{ id: string }>;
  out.unflushed = unflushed.map((r) => r.id).sort();
  return out;
}

const anyBlocker = (b: Partial<Blockers>) => !!(b.mounts?.length || b.replicas?.length || b.uploads?.length || b.merges?.length || b.unflushed?.length || b.sub_path_versions?.length);

function blockedError(b: Blockers): VolConflict {
  const transient = !b.sub_path_versions.length;
  return new VolConflict(409, 'redaction_blocked',
    transient
      ? 'mounts, node replicas, uploads, merges or unflushed writes hold versions the redaction changes: detach and let them finish, then retry'
      : 'folder (sub_path) versions made since the oldest redacted version may hold its content and cannot be checked: add them to commits',
    { blockers: b, retryable: transient, ...(transient ? { retry_after: 30 } : {}) });
}

/** Live forks (another volume, a volume cache entry included) made from any of `commitIds`. */
async function forksOf(volumeId: string, commitIds: string[], ex: any = db): Promise<Plan['forks']> {
  if (!commitIds.length) return [];
  const rows = await ex.select({ id: volumes.id, name: volumes.name, at: volumes.forkedFromCommitId }).from(volumes)
    .where(and(eq(volumes.forkedFromVolumeId, volumeId), sql`${volumes.forkedFromCommitId} = ANY(${idArray(commitIds)})`, sql`${volumes.deletedAt} IS NULL`));
  return rows.map((r: { id: string; name: string; at: string | null }) => ({ volume_id: r.id, name: r.name, commit_id: r.at! }));
}

function forkError(forks: Plan['forks']): VolConflict {
  return new VolConflict(409, 'content_in_fork', `the content is in ${forks.length} other volume(s) forked from these versions; a redaction never crosses volumes: delete the fork(s) first`, { forks });
}

/** A host that runs REDACT_OP for the volume: the volume's gateway host first. */
async function pickRedactHost(vol: Pick<VolumeRecord, 'storageConfigFingerprint' | 'gatewayHostId'>): Promise<string | null> {
  const dcs = myDatacenters();
  const rows = await db.execute(sql`
    SELECT h.id FROM hosts h
     WHERE h.state = 'ready' AND h.vol_v >= 1 AND h.last_heartbeat > now() - interval '60 seconds'
       AND COALESCE(h.metadata->>'cordoned', '') <> 'true'
       AND h.vol_config_fingerprint IS NOT NULL
       AND ${vol.storageConfigFingerprint ? sql`h.vol_config_fingerprint = ${vol.storageConfigFingerprint}` : sql`true`}
       AND COALESCE((h.metadata->>'volRedactV')::int, 0) >= ${VOL_REDACT_V}
       AND ${dcs ? sql`h.region = ANY(ARRAY[${sql.join(dcs.map((d) => sql`${d}`), sql`, `)}]::text[])` : sql`true`}
     ORDER BY (h.id = ${vol.gatewayHostId ?? ''}) DESC, random() LIMIT 1`) as Array<{ id: string }>;
  return rows[0]?.id ?? null;
}

/**
 * Validate a redaction, write its record and send the host command. A dry run
 * does the same with nothing applied: its record holds the plan, blockers and
 * forks included, and the volume is not changed.
 */
export async function startRedaction(vol: VolumeRecord, input: { commits: string[]; reason: string; dryRun: boolean }, who: { apiKeyId: string | null; userId: string | null }): Promise<RedactionRow> {
  if (isSharedfs(vol)) throw new VolConflict(400, 'bad_request', 'redaction applies to block volumes only');
  const wanted = [...new Set(input.commits)];
  const rows: CommitRecord[] = wanted.length ? await db.select().from(volumeCommits).where(inArray(volumeCommits.id, wanted)) : [];
  const byId = new Map(rows.filter((r) => r.volumeId === vol.id).map((r) => [r.id, r]));
  for (const id of wanted) {
    const c = byId.get(id);
    if (c?.redactedAt) throw versionRedacted(vol, c);
    if (!c || c.purgedAt) throw new VolConflict(404, 'commit_not_found', `volume ${vol.name} has no commit ${JSON.stringify(id)}`, { ref: id });
    if (c.id === vol.headCommitId) {
      throw new VolConflict(422, 'not_redactable', `version ${id} is the head: restore an earlier version (or write over the content), then redact this one`, { commit_id: id, why: 'head' });
    }
  }
  const set = wanted.map((id) => byId.get(id)!);
  // A folder version's content reached the volume through its merge: the
  // version(s) that merge made must be named with it, or a kept volume
  // version still serves what the folder version wrote.
  const folders = set.filter((c) => c.subPath).map((c) => c.id);
  if (folders.length) {
    const merged = await db.execute(sql`
      SELECT j.side_commit_id AS side, j.result_commit_id AS result FROM volume_merge_jobs j
        JOIN volume_commits r ON r.id = j.result_commit_id AND r.purged_at IS NULL
       WHERE j.volume_id = ${vol.id} AND j.state = 'done' AND j.side_commit_id = ANY(${idArray(folders)})`) as Array<{ side: string; result: string }>;
    const missing = [...new Set(merged.filter((m) => !wanted.includes(m.result)).map((m) => m.result))].sort();
    if (missing.length) {
      throw new VolConflict(422, 'not_redactable', `folder (sub_path) versions are redacted with the volume version their merge made: add ${missing.join(', ')} to commits`,
        { commit_ids: folders, why: 'sub_path_merged', merged_into: missing });
    }
  }
  const versions: Plan['versions'] = [];
  const computed: Array<{ commit: CommitRecord; base: CommitRecord }> = [];
  for (const c of set) {
    if (c.subPath) { versions.push({ commit_id: c.id, base_id: null, sub_path: c.subPath }); continue; }
    const base = await baseOf(c);
    if (!base) throw new VolConflict(422, 'not_redactable', `version ${c.id} has no earlier version to compare with (the first version, a fork's or an import's)`, { commit_id: c.id, why: 'no_base' });
    versions.push({ commit_id: c.id, base_id: base.id, sub_path: '' });
    computed.push({ commit: c, base });
  }
  const setIds = new Set(wanted);
  const oldest = set.reduce((a, c) => (new Date(c.createdAt) < new Date(a.createdAt) ? c : a), set[0]!);
  const [snap] = await db.execute(sql`
    SELECT v.head_commit_id, COALESCE(v.commit_seq, 0)::bigint AS commit_seq,
           (SELECT to_char(max(created_at) AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') FROM volume_commits WHERE volume_id = v.id) AS latest_at
      FROM volumes v WHERE v.id = ${vol.id}`) as Array<{ head_commit_id: string | null; commit_seq: string | number; latest_at: string | null }>;
  // Every kept version holds what it holds, whenever it was made: the same
  // bytes may be in a version older than the named one (a file removed and
  // written again). Folder versions cannot be read here: those made since the
  // oldest named one are blockers. Oldest first: volgw names the first holder
  // that serves a version's content as the one that added it (nothing_to_redact).
  const kept = await db.select({
    id: volumeCommits.id, imageSha: volumeCommits.imageSha, indexSha: volumeCommits.indexSha, sizeBytes: volumeCommits.sizeBytes,
    subPath: volumeCommits.subPath, createdAt: volumeCommits.createdAt,
  }).from(volumeCommits).where(and(eq(volumeCommits.volumeId, vol.id), sql`${volumeCommits.purgedAt} IS NULL`))
    .orderBy(volumeCommits.createdAt, volumeCommits.id);
  const holders = kept.filter((c) => !setIds.has(c.id) && !c.subPath);
  const since = new Date(oldest.createdAt).getTime();
  const subOutside = kept.filter((c) => !setIds.has(c.id) && c.subPath && new Date(c.createdAt).getTime() >= since).map((c) => c.id).sort();
  if (holders.length > MAX_REDACT_HOLDERS) {
    throw new VolConflict(422, 'redaction_too_large', `the volume keeps ${holders.length} other versions; one redaction checks up to ${MAX_REDACT_HOLDERS}`,
      { versions: holders.length, max: MAX_REDACT_HOLDERS, retryable: false });
  }
  const answerBytes = holders.reduce((n, h) => n + answerBytesOf(Number(h.sizeBytes)), 0);
  if (answerBytes > maxAnswerBytes()) {
    throw new VolConflict(422, 'redaction_too_large',
      `the host's answer for the volume's ${holders.length} other versions could take ${Math.ceil(answerBytes / 2 ** 20)} MiB (one new image.json each); one redaction's answer takes up to ${Math.floor(maxAnswerBytes() / 2 ** 20)} MiB`,
      { versions: holders.length, answer_bytes: answerBytes, max_answer_bytes: maxAnswerBytes(), retryable: false });
  }
  const forks = await forksOf(vol.id, wanted);
  const involved = [...wanted, ...holders.map((h) => h.id), ...computed.map((x) => x.base.id)];
  const blockers: Blockers = { ...(await blockersOf(vol.id, [...new Set(involved)])), sub_path_versions: subOutside };
  if (!input.dryRun) {
    if (forks.length) throw forkError(forks);
    if (anyBlocker(blockers)) throw blockedError(blockers);
  }
  const hostId = await pickRedactHost(vol);
  if (!hostId) throw new VolConflict(503, 'unavailable', 'no host that can run a redaction is available; retry shortly', { retryable: true, retry_after: 30 });
  const plan: Plan = {
    head_id: snap?.head_commit_id ?? null, commit_seq: Number(snap?.commit_seq ?? 0), latest_at: snap?.latest_at ?? new Date(0).toISOString(),
    versions, holders: holders.map((h) => ({ commit_id: h.id, image_sha: h.imageSha })), forks, blockers,
  };
  const id = `vrd_${ulid()}`;
  const payload = {
    orgId: vol.orgId, volumeId: vol.id, redactionId: id, apply: !input.dryRun,
    redact: computed.map((x) => ({ commit: refOf(x.commit), base: refOf(x.base) })),
    holders: holders.map((h) => refOf(h)),
  };
  try {
    return await db.transaction(async (tx: any) => {
      const [rec] = await tx.insert(volumeCommitRedactions).values({
        id, orgId: vol.orgId, volumeId: vol.id, state: 'running', dryRun: input.dryRun, commits: wanted, reason: input.reason,
        apiKeyId: who.apiKeyId, userId: who.userId, hostId, plan,
      }).returning();
      // Only sub_path versions: nothing for a host to compute.
      if (!computed.length) return rec;
      const enq = await enqueueHostCommandUnless({ hostId, sandboxId: null, op: REDACT_OP, payload } as any, tx,
        sql`SELECT id FROM host_commands WHERE op = ${REDACT_OP} AND status IN ('pending', 'in_progress') AND payload->>'redactionId' = ${id} LIMIT 1`);
      const [out] = await tx.update(volumeCommitRedactions).set({ commandId: enq.id }).where(eq(volumeCommitRedactions.id, id)).returning();
      return out;
    }).then(async (rec: RedactionRow) => {
      if (rec.commandId) wakeHost(hostId);
      else await finishRedaction(rec.id);
      return (await redactionById(rec.id)) ?? rec;
    });
  } catch (e: any) {
    if (String(e?.code ?? e?.cause?.code) === '23505' || /volume_commit_redactions_one_open_uq/.test(String(e?.message ?? ''))) {
      throw new VolConflict(409, 'redaction_in_progress', 'another redaction of this volume is running; wait for it to finish', { retryable: true, retry_after: 30 });
    }
    throw e;
  }
}

export async function redactionById(id: string, volumeId?: string): Promise<RedactionRow | null> {
  const [r] = await db.select().from(volumeCommitRedactions)
    .where(volumeId ? and(eq(volumeCommitRedactions.id, id), eq(volumeCommitRedactions.volumeId, volumeId)) : eq(volumeCommitRedactions.id, id)).limit(1);
  return r ?? null;
}

async function fail(tx: any, rec: RedactionRow, plan: Plan, error: Record<string, unknown>): Promise<void> {
  await tx.update(volumeCommitRedactions).set({ state: 'failed', plan, error, finishedAt: new Date() }).where(eq(volumeCommitRedactions.id, rec.id));
}

/** The outcome's audit entry: written by the one caller whose transaction moved the record to it. */
async function auditOutcome(rec: RedactionRow): Promise<void> {
  try {
    const err = rec.error as { code?: string } | null;
    await auditRaw({
      orgId: rec.orgId, apiKeyId: rec.apiKeyId, actorUserId: rec.userId, actorType: rec.apiKeyId ? 'api_key' : rec.userId ? 'user' : 'system',
      action: 'volume.redact', resourceType: 'volume', resourceId: rec.volumeId, status: err ? 'error' : 'ok',
      metadata: { redaction_id: rec.id, state: rec.state, dry_run: rec.dryRun, commits: rec.commits, ...(err?.code ? { error: err.code } : {}), scrub: ((rec.plan ?? {}) as Plan).scrub ?? [] },
    } as any, { sync: true });
  } catch (e: any) {
    console.warn(`[vol] redaction ${rec.id} audit: ${e?.message ?? e}`);
  }
}

/**
 * Apply the host's answer to a running redaction: refuse it, record a dry
 * run's plan, or redact. Idempotent and serialized on the record row: the
 * command hook, the waiting request and the volume loop may all call it.
 */
export async function finishRedaction(id: string): Promise<RedactionRow | null> {
  const pre = await redactionById(id);
  if (!pre) return null;
  if (pre.state === 'cleaning') return cleanRedaction(pre);
  if (pre.state !== 'running') return pre;
  let cmd: typeof hostCommands.$inferSelect | undefined;
  if (pre.commandId) {
    [cmd] = await db.select().from(hostCommands).where(eq(hostCommands.id, pre.commandId)).limit(1);
    if (cmd && cmd.status !== 'done' && cmd.status !== 'failed') return pre;
  }
  // Set by the one transaction that moves the record out of running: only
  // it audits the outcome (the hook, the waiting request and the volume loop
  // may all get here).
  let ownsOutcome = false;
  const after = await db.transaction(async (tx: any) => {
    const [rec] = await tx.select().from(volumeCommitRedactions).where(eq(volumeCommitRedactions.id, id)).for('update');
    if (!rec || rec.state !== 'running') return rec as RedactionRow | undefined;
    ownsOutcome = true;
    const plan = { ...(rec.plan as Plan) };
    if (rec.commandId && (!cmd || cmd.status === 'failed')) {
      const r = (cmd?.result ?? {}) as { code?: string; error?: string };
      await fail(tx, rec, plan, { code: r.code ?? 'redaction_failed', message: cmd?.errorMessage ?? r.error ?? 'the host command was lost', ...(r.code ? { detail: r } : {}) });
      return;
    }
    const res = (cmd?.result ?? { units: 0, journalUnits: 0, paths: [], holders: [], applied: true }) as HostResult;
    plan.units = res.units;
    plan.journal_units = res.journalUnits;
    plan.holding = (res.holders ?? []).map((h) => ({
      commit_id: h.commitId, live: (h.live ?? []).map((l) => ({ path: l.path || null, owner: l.owner, units: l.units })),
      residue_units: h.residue, journal_units: h.journal,
    }));
    plan.scrub = (res.holders ?? []).filter((h) => !(h.live ?? []).length).map((h) => h.commitId).sort();
    const removed = [
      ...(res.paths ?? []).map((p) => ({ commit_id: p.commitId, paths: p.paths ?? [] })),
      ...plan.versions.filter((v) => v.sub_path).map((v) => ({ commit_id: v.commit_id, paths: [] as string[] })),
    ];
    const live = (res.holders ?? []).filter((h) => (h.live ?? []).length);
    const nothing = res.nothing ?? [];
    // A dry run's plan names the forks of the holders too. A run that applies
    // reads them in the final check, under the volume lock.
    if (rec.dryRun) plan.forks = [...plan.forks, ...await forksOf(rec.volumeId, (res.holders ?? []).map((h) => h.commitId), tx)];
    let refusal: Record<string, unknown> | null = null;
    if (nothing.length) {
      // Named first: the caller named a version that would remove none of
      // what it was named for, whatever else holds the rest.
      refusal = {
        code: 'nothing_to_redact', status: 422,
        message: `${nothing.length} version(s) wrote only content their base already serves in a file, so redacting them removes none of it: add the version that added it (added_by) to commits`,
        versions: nothing.map((n) => ({ commit_id: n.commitId, base_id: n.baseId, added_by: n.addedBy || null, units: n.units })),
        retryable: false,
      };
    } else if (live.length) {
      refusal = {
        code: 'content_still_live', status: 409,
        message: `${live.length} kept version(s) still hold the content as live data; add them to commits, or write over the content and redact again`,
        holders: live.map((h) => ({ commit_id: h.commitId, paths: (h.live ?? []).filter((l) => l.path).map((l) => l.path!), owners: [...new Set((h.live ?? []).map((l) => l.owner))] })),
      };
    } else if (plan.forks.length) {
      refusal = { code: 'content_in_fork', status: 409, message: forkError(plan.forks).message, forks: plan.forks };
    } else if (anyBlocker(plan.blockers)) {
      const e = blockedError(plan.blockers);
      refusal = { code: e.code, status: e.status, message: e.message, ...e.extra };
    }
    plan.refusal = refusal;
    if (rec.dryRun) {
      await tx.update(volumeCommitRedactions).set({ state: 'done', plan, removedPaths: removed, finishedAt: new Date() }).where(eq(volumeCommitRedactions.id, id));
      return;
    }
    if (refusal) { await fail(tx, rec, plan, refusal); return; }
    if (rec.commandId && !res.applied) { await fail(tx, rec, plan, { code: 'redaction_failed', message: 'the host stored no scrubbed image' }); return; }
    const scrubbed = (res.holders ?? []).filter((h) => h.imageSha && h.imageJson);
    // The image.json the host returns is the one its sha names.
    const bad = scrubbed.find((h) => createHash('sha256').update(Buffer.from(h.imageJson!, 'base64')).digest('hex') !== h.imageSha);
    if (bad) { await fail(tx, rec, plan, { code: 'redaction_failed', message: `the host's image.json for ${bad.commitId} does not hash to its sha` }); return; }
    // The final check, under the volume's row lock: nothing changed since the
    // plan, and nothing holds the versions now. NO KEY UPDATE, as every new
    // version takes it (the header says why not FOR UPDATE).
    const [v] = await tx.execute(sql`SELECT id, org_id, name, head_commit_id, COALESCE(commit_seq, 0)::bigint AS commit_seq FROM volumes WHERE id = ${rec.volumeId} FOR NO KEY UPDATE`) as Array<{ id: string; org_id: string; name: string; head_commit_id: string | null; commit_seq: string | number }>;
    if (!v) { await fail(tx, rec, plan, { code: 'volume_not_found', message: 'the volume was deleted' }); return; }
    const [moved] = await tx.execute(sql`SELECT 1 AS x FROM volume_commits WHERE volume_id = ${rec.volumeId} AND created_at > ${plan.latest_at}::timestamptz LIMIT 1`) as Array<{ x: number }>;
    if (v.head_commit_id !== plan.head_id || Number(v.commit_seq) !== plan.commit_seq || moved) {
      await fail(tx, rec, plan, { code: 'volume_changed', status: 409, message: 'the volume got a new version while the redaction ran; retry', retryable: true });
      return;
    }
    if (redactFaults?.afterVolumeLock) await redactFaults.afterVolumeLock(tx);
    // The rows this transaction changes, locked before the blockers and the
    // forks are read: a restore, a fork, a mount, an upload intent or a tag
    // that reads one of them FOR SHARE either committed first (and is seen
    // below) or waits for this transaction and then sees the tombstone or the
    // new image sha.
    const changed = [...new Set([...rec.commits, ...scrubbed.map((h) => h.commitId)])].sort();
    await tx.execute(sql`SELECT id FROM volume_commits WHERE id = ANY(${idArray(changed)}) ORDER BY id FOR UPDATE`);
    const bases = plan.versions.map((x) => x.base_id).filter((x): x is string => !!x);
    const now = await blockersOf(rec.volumeId, [...new Set([...rec.commits, ...plan.holders.map((h) => h.commit_id), ...bases])], tx);
    if (anyBlocker(now)) {
      const e = blockedError({ ...now, sub_path_versions: [] });
      await fail(tx, rec, plan, { code: e.code, status: e.status, message: e.message, ...e.extra });
      return;
    }
    const forks = await forksOf(rec.volumeId, [...rec.commits, ...(res.holders ?? []).map((h) => h.commitId)], tx);
    if (forks.length) {
      plan.forks = forks;
      await fail(tx, rec, plan, { code: 'content_in_fork', status: 409, message: forkError(forks).message, forks });
      return;
    }
    const oldSha = new Map(plan.holders.map((h) => [h.commit_id, h.image_sha]));
    if (scrubbed.length) {
      // Every swap in one statement (up to MAX_REDACT_HOLDERS rows, while
      // this transaction holds the volume row): a holder only while it still
      // has the image the host scrubbed and is not purged.
      const got = await tx.execute(sql`
        UPDATE volume_commits c SET image_sha = n.sha, s3_written = false, meta_flushed = false
          FROM unnest(${idArray(scrubbed.map((h) => h.commitId))}, ${idArray(scrubbed.map((h) => h.imageSha!))},
                      ${idArray(scrubbed.map((h) => oldSha.get(h.commitId) ?? ''))}) AS n(id, sha, old)
         WHERE c.id = n.id AND c.volume_id = ${rec.volumeId} AND c.image_sha = n.old AND c.purged_at IS NULL
        RETURNING c.id`) as unknown[];
      // A holder purged (retention) or changed since the plan: nothing of
      // this transaction stays; the failure is written after the rollback.
      if (got.length !== scrubbed.length) throw new RolledBack();
      // The new image.json is held in Postgres until it is in the bucket
      // (meta.ts): every reader, the sweep included, gets it by its sha.
      // 1,000 rows (6,000 parameters) a statement.
      for (let i = 0; i < scrubbed.length; i += 1000) {
        await tx.insert(volumeCommitMeta).values(scrubbed.slice(i, i + 1000).map((h) => ({
          commitId: h.commitId, volumeId: rec.volumeId, orgId: rec.orgId, kind: 'image', sha: h.imageSha!, body: Buffer.from(h.imageJson!, 'base64'),
        }))).onConflictDoNothing();
      }
    }
    await tx.update(volumeCommits).set({
      redactedAt: sql`now()`, purgedAt: sql`COALESCE(${volumeCommits.purgedAt}, now())`, expiredAt: sql`COALESCE(${volumeCommits.expiredAt}, now())`,
      message: REDACTED_MESSAGE, s3Written: true,
    }).where(and(inArray(volumeCommits.id, rec.commits), eq(volumeCommits.volumeId, rec.volumeId)));
    const tags = await tx.delete(volumeTags).where(and(eq(volumeTags.volumeId, rec.volumeId), inArray(volumeTags.commitId, rec.commits))).returning({ name: volumeTags.name });
    await tx.delete(volumeCommitMeta).where(inArray(volumeCommitMeta.commitId, rec.commits));
    // A kept holder's bodies held since its flush describe the content before
    // the scrub (its old image.json among them): served by sha, or written
    // back by a check, they would undo it. Its new image.json is unflushed.
    if (scrubbed.length) {
      await tx.delete(volumeCommitMeta).where(and(inArray(volumeCommitMeta.commitId, scrubbed.map((h) => h.commitId)), isNotNull(volumeCommitMeta.flushedAt)));
    }
    const subs = await tx.delete(volumeSubimages).where(and(eq(volumeSubimages.volumeId, rec.volumeId),
      sql`${volumeSubimages.commitId} = ANY(${idArray(changed)})`)).returning({ c: volumeSubimages.commitId, p: volumeSubimages.subPath });
    const pending = {
      flush: scrubbed.map((h) => h.commitId),
      delete_commits: rec.commits,
      delete_subimages: subs.map((s: { c: string; p: string }) => ({ commit_id: s.c, sub_path: s.p })),
      tags: tags.map((t: { name: string }) => t.name),
    };
    await tx.update(volumeCommitRedactions).set({ state: 'cleaning', plan, removedPaths: removed, pending }).where(eq(volumeCommitRedactions.id, id));
    if (redactFaults?.beforeCommit) await redactFaults.beforeCommit(tx);
  }).catch((e: unknown) => { if (!(e instanceof RolledBack)) throw e; return 'retry' as const; });
  if (after === 'retry') {
    // The swap was rolled back with the failure: write the failure alone.
    const set = await db.update(volumeCommitRedactions).set({ state: 'failed', error: { code: 'volume_changed', status: 409, message: 'a version changed while the redaction ran; retry', retryable: true }, finishedAt: new Date() })
      .where(and(eq(volumeCommitRedactions.id, id), eq(volumeCommitRedactions.state, 'running'))).returning({ id: volumeCommitRedactions.id });
    ownsOutcome = set.length > 0;
  }
  const rec = await redactionById(id);
  if (!rec) return null;
  if (rec.state === 'cleaning') return cleanRedaction(rec);
  if (ownsOutcome && rec.state !== 'running') await auditOutcome(rec);
  return rec;
}

class RolledBack extends Error {}

/**
 * The bucket half: flush each scrubbed holder's held image.json (meta.ts,
 * which then writes its commit.json), delete the redacted versions' files and
 * their folder images, rewrite tags.json. Each step is idempotent; a failure
 * leaves the record cleaning for the volume loop to retry
 * (resumeRedactions), and the metadata flush loop flushes a held image.json
 * on its own too.
 */
async function cleanRedaction(rec: RedactionRow): Promise<RedactionRow> {
  const p = (rec.pending ?? {}) as { flush?: string[]; delete_commits?: string[]; delete_subimages?: Array<{ commit_id: string; sub_path: string }>; tags?: string[] };
  const s3 = volS3();
  const [vol] = await db.select().from(volumes).where(eq(volumes.id, rec.volumeId)).limit(1);
  try {
    if (s3 && vol) {
      const del = (k: string) => deleteObject(s3, k).catch((e) => { if (!isNotFound(e)) throw e; });
      // flushCommitMeta throws when a put fails (after its retries); its one
      // false answer is "no bucket", which the branch above excludes.
      for (const c of p.flush ?? []) await flushCommitMeta({ id: c, volumeId: rec.volumeId, orgId: rec.orgId });
      for (const c of p.delete_commits ?? []) {
        await Promise.all(COMMIT_FILES.map((f) => del(`${commitDir(s3.cfg, rec.orgId, rec.volumeId, c)}${f}`)));
      }
      for (const s of p.delete_subimages ?? []) {
        const dir = `${orgPrefix(s3.cfg, rec.orgId)}${rec.volumeId}/sub/${s.commit_id}/${createHash('sha256').update(s.sub_path).digest('hex')}/`;
        await Promise.all(['image.json', 'index.bin'].map((f) => del(`${dir}${f}`)));
      }
      if ((p.tags ?? []).length) await rewriteTagsJson(vol);
    }
  } catch (e: any) {
    console.warn(`[vol] redaction ${rec.id} bucket work: ${e?.message ?? e} (the volume loop retries)`);
    return rec;
  }
  const [done] = await db.update(volumeCommitRedactions).set({ state: 'done', pending: {}, finishedAt: new Date() })
    .where(and(eq(volumeCommitRedactions.id, rec.id), eq(volumeCommitRedactions.state, 'cleaning'))).returning();
  if (!done) return (await redactionById(rec.id)) ?? rec;
  await auditOutcome(done);
  return done;
}

/**
 * The volume loop's step: finish redactions whose command ended without the
 * hook (a lost host, a control plane restart) and retry the bucket work of
 * cleaning ones.
 */
export async function resumeRedactions(): Promise<number> {
  const rows = await db.execute(sql`
    SELECT r.id FROM volume_commit_redactions r LEFT JOIN host_commands c ON c.id = r.command_id
     WHERE r.state = 'cleaning'
        OR (r.state = 'running' AND (r.command_id IS NULL OR c.id IS NULL OR c.status IN ('done', 'failed')) AND r.created_at < now() - interval '1 minute')
     ORDER BY r.created_at LIMIT 100`) as Array<{ id: string }>;
  let n = 0;
  for (const r of rows) {
    try {
      const out = await finishRedaction(r.id);
      if (out && out.state !== 'running' && out.state !== 'cleaning') n++;
    } catch (e: any) {
      console.warn(`[vol] resume redaction ${r.id}: ${e?.message ?? e}`);
    }
  }
  return n;
}

/** The REDACT_OP completion (vol/hostApi.ts onVolCommandComplete). */
export async function onRedactCommandComplete(cmd: { payload: unknown }): Promise<void> {
  const id = (cmd.payload as { redactionId?: string } | null)?.redactionId;
  if (id) await finishRedaction(id);
}

/** Parse the POST body; a 400 names the rule. */
export function parseRedactBody(body: Record<string, unknown>): { commits: string[]; reason: string; dryRun: boolean } {
  const bad = (m: string) => new VolConflict(400, 'bad_request', m);
  const commits = body.commits;
  if (!Array.isArray(commits) || !commits.length || commits.length > MAX_REDACT_COMMITS || commits.some((c) => typeof c !== 'string' || !COMMIT_ID_RE.test(c))) {
    throw bad(`commits must be 1 to ${MAX_REDACT_COMMITS} commit ids (vc_...) of the volume`);
  }
  if (body.dry_run !== undefined && typeof body.dry_run !== 'boolean') throw bad('dry_run must be a boolean');
  const dryRun = body.dry_run === true;
  if (!dryRun && body.confirm_data_loss !== true) {
    throw bad('confirm_data_loss must be true: a redaction deletes these versions and their content for good (dry_run: true shows the plan first)');
  }
  if (typeof body.reason !== 'string' || !body.reason.trim() || body.reason.length > 1000) throw bad('reason is required: 1 to 1000 characters');
  return { commits: commits as string[], reason: body.reason.trim(), dryRun };
}
