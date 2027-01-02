// GET /v1/volumes/:v/health: why a volume is stuck, read-only.
//
// A volume can stop taking writes with nothing on its own row to say so: on
// 2026-10-25 every file write to a home volume waited 90 s and failed while a
// metadata fork of it took writes in 0.8 s, and a detach of its mount stayed
// `unmounting` (`home-stuck-20261025`). What holds a volume up lives in five
// places, and this reads all of them at once:
//
//   gateway lock     every write, mutate, upload commit and merge of a volume
//                    runs one at a time under its gateway's lock (volgw);
//                    the gateway names the holder (GET /v1/vol-gw/health),
//                    and without it the holder is inferred from the merge
//                    running and the API writes in flight
//   intents          volume_commit_intents still active: upload plans, API
//                    writes and mount commits that never ended
//   merge queue      volume_merge_jobs: one batch at a time, FIFO
//   mounts           volume_mounts: a transition that never finished, and
//                    mounts behind the head on commits they did not write
//   fast-ack blocks  volume_pending_blocks not yet in S3
//   fenced writers   mount generations another one took over, and what they
//                    dropped (host_events vol_mount_fenced, fencedDrops.ts)
//   lost hosts       unsaved writes a lost host took with it (host_events
//                    vol_mount_host_lost, hostLostWrites.ts)
//   ext4 features    ext4 features a writer's guest turned on that the host
//                    does not handle (volume_ext4_features, ext4Features.ts)
//
// gatherHealth reads (one round of parallel indexed queries and one gateway
// probe of at most PROBE_TIMEOUT_MS); judgeHealth is a pure function of what
// it read, so every verdict is unit-tested without a database. Nothing here
// writes: no row, no gateway reassignment (ensureGateway would), no lock.

import { sql } from 'drizzle-orm';
import { db } from '../db/client';
import type { VolumeRecord } from './commits';
import { probeGatewayHealth, type GatewayHealth } from './gateway';
import { UPLOAD_MAX_LIFETIME_MS } from './files';
import { VOL_BOOT_OPS } from '../hostCommandPolicy';
import { newsToMount, shownJoins, shownSeq } from './staleSql';
import { readFencedDrops, type FencedDrop } from './fencedDrops';
import { hostLostWritesMessage, readHostLostWrites, type HostLostWrites } from './hostLostWrites';
import { EXT4_UNREAD, ext4Notices, readExt4Features, type Ext4Report } from './ext4Features';
import { mountOwnerError, ownerError } from './ownerError';

/** Thresholds, in seconds. Each is the point past which the normal path would have ended the state. */
export const HEALTH_LIMITS = {
  /** A gateway op holding the volume lock this long: merges and writes take seconds. */
  lockHeldS: 120,
  /** An API write's intent older than this was abandoned: the CP waits 300 s on the gateway (files.ts writeFile). */
  writeAbandonedS: 360,
  /** An intent past its lease that the minute reaper (gc.ts runReapers) did not end. */
  lapsedGraceS: 120,
  /** The oldest due merge job waiting this long with nothing running: nobody dispatches. */
  mergeStalledS: 300,
  /** A running merge whose host command ended or was never picked up this long ago. */
  mergeOrphanS: 120,
  mergeUnclaimedS: 300,
  /** A mount transition past its host command's visibility timeout (hostCommandPolicy.ts). */
  mountPendingS: 180,
  mountPullingS: 300,
  mountUnmountingS: 300,
  /** Fast-acked blocks still not in S3: a silent writer's are copied from L2 after 30 s, checked against S3 after 120 s. */
  pendingBlocksS: 300,
  /** Lost fast-acked blocks, fenced writers' drops, a lost host's unsaved writes and ext4 feature reports are reported for this long (their rows are kept 7 days). */
  lostRecentS: 7 * 86_400,
} as const;

const PROBE_TIMEOUT_MS = 1_500;
const MAX_INTENTS = 50;
const MAX_MOUNTS = 200;
const MAX_BEHIND = 1000;

type Severity = 'stuck' | 'degraded' | 'notice';
type HealthStatus = 'ok' | 'degraded' | 'stuck';

export type IntentFact = {
  id: string; hostId: string; mountId: string | null; uploadId: string | null; commitId: string;
  createdAt: Date; leaseExpiresAt: Date; pendingBytes: number;
};
export type JobFact = {
  id: string; seq: number; state: string; createdAt: Date; attempts: number; failures: number;
  notBefore: Date | null; error: string | null; commandId: string | null;
};
type CommandFact = { id: string; hostId: string; status: string; createdAt: Date; pickedAt: Date | null; finishedAt: Date | null };
export type MountFact = {
  id: string; sandboxId: string; hostId: string | null; mountPath: string; state: string; readOnly: boolean;
  mountedCommitId: string | null; pinnedCommitId: string | null; lastCommitAt: Date | null; updatedAt: Date; error: string | null;
  shareEffective: string | null;
  /** A held optional mount (vol/optionalMounts.ts): its last failure's code; null when not held. */
  heldCode?: string | null;
  /** Commits on the head after the mounted one that this mount did not write; null when not known (pinned, or no mounted seq). */
  behind: number | null; behindSince: Date | null;
  /** Of a mount behind: its last sync since the first commit it misses. openDatabase: kept at the mount's version, because a program there has it open. unsureDatabase: kept too, because the look for such a program did not finish. */
  lastSync?: { openDatabase: string | null; unsureDatabase?: string | null; error: string | null } | null;
  /** The live host command deciding a transitional mount (mount, pull, detach). */
  command: { id: string; op: string; status: string; createdAt: Date; pickedAt: Date | null } | null;
};

export type HealthFacts = {
  volume: { id: string; headCommitId: string | null; commitSeq: number; durableSeq: number; lastCommitAt: Date | null; syncMode: string };
  gateway: GatewayHealth;
  intents: { total: number; rows: IntentFact[] };
  merge: { pending: number; running: number; parked: number; oldestPending: JobFact | null; runningJob: JobFact | null; runningCommand: CommandFact | null; oldestParked: JobFact | null };
  mounts: { total: number; rows: MountFact[] };
  blocks: { pending: number; commits: number; oldest: Date | null; hosts: string[]; lost: number; lastLost: Date | null };
  /** Fenced mount generations of the last lostRecentS, newest first. Absent: not read. */
  fenced?: FencedDrop[];
  /** Unsaved writes lost with their host in the last lostRecentS, newest first. Absent: not read. */
  hostLost?: HostLostWrites[];
  /** The writers whose image carries an unhandled ext4 feature (ext4Features.ts readExt4Features); absent: none. */
  ext4?: Ext4Report[];
};

type Reason = {
  code: string; severity: Severity; message: string;
  since: string | null; age_seconds: number | null;
  /** What it is about: an intent, a job, a mount, a command. */
  ref?: Record<string, string | number | null>;
};

type LockHolder = { kind: string; id: string | null; host_id: string | null; since: string | null; age_seconds: number | null };
type LockView = { source: 'gateway' | 'inferred'; held: boolean; holder: LockHolder | null; waiters: number | null };

const SEVERITY_RANK: Record<Severity, number> = { stuck: 0, degraded: 1, notice: 2 };

const toDate = (v: unknown): Date | null => (v === null || v === undefined ? null : v instanceof Date ? v : new Date(String(v)));
const iso = (d: Date | null | undefined) => (d ? d.toISOString() : null);
const ageS = (d: Date | null | undefined, now: number) => (d ? Math.max(0, Math.floor((now - d.getTime()) / 1000)) : null);
const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/** Text a guest had a hand in, a file's name: one line, cut to a length. */
const guestText = (s: string, max: number) => {
  const chars = [...s.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, '?')];
  return chars.length > max ? `${chars.slice(0, max).join('')}...` : chars.join('');
};

/** What holds a mount back from the head, for its mount_stale message; null when its last sync does not say. */
function whyBehind(m: MountFact): string | null {
  if (m.lastSync?.openDatabase) {
    return `a program in the sandbox has the database ${guestText(`${m.mountPath}/${m.lastSync.openDatabase}`, 200)} open, and its newer version waits until the program closes it`;
  }
  if (m.lastSync?.unsureDatabase) {
    return `it could not be told whether a program in the sandbox has the database ${guestText(`${m.mountPath}/${m.lastSync.unsureDatabase}`, 200)} open, so its newer version waits; it is tried again every minute`;
  }
  return m.lastSync?.error ? `its last sync failed: ${m.lastSync.error}` : null;
}

type IntentKind = 'upload' | 'write' | 'mount_commit';
export const intentKind = (i: Pick<IntentFact, 'uploadId' | 'mountId'>): IntentKind => (i.uploadId ? 'upload' : i.mountId ? 'mount_commit' : 'write');

/**
 * What holds the volume's gateway lock: the gateway's own answer when it
 * gave one, else inferred. Inferred, the holder is the oldest of the merge
 * batch the gateway has picked up and the API writes still in flight (a
 * write older than writeAbandonedS was given up by its control plane, and
 * the gateway call it made has ended with it); the others are its waiters.
 */
export function lockView(f: HealthFacts, now: number): LockView {
  const g = f.gateway;
  if (g.probe === 'ok' && g.lock) {
    const since = g.lock.since ? new Date(g.lock.since) : null;
    return {
      source: 'gateway', held: g.lock.held, waiters: g.lock.waiters,
      holder: g.lock.held ? { kind: g.lock.op ?? 'unknown', id: null, host_id: g.hostId, since: iso(since), age_seconds: Math.floor(g.lock.heldMs / 1000) } : null,
    };
  }
  const cands: Array<{ kind: string; id: string | null; hostId: string | null; since: Date }> = [];
  const cmd = f.merge.runningCommand;
  if (cmd && cmd.status === 'in_progress') {
    cands.push({ kind: 'merge', id: f.merge.runningJob?.id ?? null, hostId: cmd.hostId, since: cmd.pickedAt ?? cmd.createdAt });
  }
  for (const i of f.intents.rows) {
    if (intentKind(i) !== 'write') continue;
    if ((now - i.createdAt.getTime()) / 1000 >= HEALTH_LIMITS.writeAbandonedS) continue;
    cands.push({ kind: 'write', id: i.commitId, hostId: i.hostId, since: i.createdAt });
  }
  cands.sort((a, b) => a.since.getTime() - b.since.getTime());
  const h = cands[0];
  return {
    source: 'inferred', held: !!h, waiters: Math.max(0, cands.length - 1),
    holder: h ? { kind: h.kind, id: h.id, host_id: h.hostId, since: iso(h.since), age_seconds: ageS(h.since, now) } : null,
  };
}

const HOLDER_TEXT: Record<string, string> = {
  merge: 'a merge', write: 'a file write', mutate: 'a file copy, move or delete', upload_commit: 'an upload commit',
};

/** The verdict: every reason found, worst first, and the status they add up to. */
export function judgeHealth(f: HealthFacts, now: number): { status: HealthStatus; reason: string | null; reasons: Reason[]; lock: LockView } {
  const L = HEALTH_LIMITS;
  const out: Reason[] = [];
  const add = (code: string, severity: Severity, message: string, since: Date | null, ref?: Reason['ref']) =>
    out.push({ code, severity, message, since: iso(since), age_seconds: ageS(since, now), ...(ref ? { ref } : {}) });

  // ── the gateway and its lock ──
  const g = f.gateway;
  if (g.hostId && !g.healthy) {
    add('gateway_unhealthy', 'degraded', `the volume's gateway host ${g.hostId} is not healthy; the next file call moves the volume to another host`, null, { host_id: g.hostId });
  } else if (g.probe === 'unreachable') {
    add('gateway_probe_failed', 'notice', `the gateway host did not answer the health probe (${g.error ?? 'no answer'}); the lock below is inferred`, null, { host_id: g.hostId });
  }
  const lock = lockView(f, now);
  if (lock.held && lock.holder && (lock.holder.age_seconds ?? 0) >= L.lockHeldS) {
    const what = HOLDER_TEXT[lock.holder.kind] ?? lock.holder.kind;
    const waiting = lock.waiters ? `; ${plural(lock.waiters, 'call')} ${lock.waiters === 1 ? 'waits' : 'wait'} behind it` : '';
    add('gateway_lock_held', 'stuck',
      `the volume's gateway lock has been held by ${what} for ${lock.holder.age_seconds} s${lock.source === 'inferred' ? ' (inferred)' : ''}${waiting}; every write, upload commit and merge of the volume waits for it`,
      lock.holder.since ? new Date(lock.holder.since) : null,
      { kind: lock.holder.kind, id: lock.holder.id, host_id: lock.holder.host_id, source: lock.source });
  }

  // ── intents that never ended ──
  for (const i of f.intents.rows) {
    const kind = intentKind(i);
    const lapsedS = (now - i.leaseExpiresAt.getTime()) / 1000;
    const ref = { intent_id: i.id, commit_id: i.commitId, upload_id: i.uploadId, mount_id: i.mountId, host_id: i.hostId };
    if (kind === 'upload') {
      if (lapsedS >= L.lapsedGraceS) {
        add('upload_intent_stale', 'stuck', `upload ${i.uploadId} is still open ${Math.floor(lapsedS)} s after its lease lapsed; nothing ended it`, i.createdAt, ref);
      } else if (now - i.createdAt.getTime() >= UPLOAD_MAX_LIFETIME_MS + L.lapsedGraceS * 1000) {
        add('upload_intent_stale', 'stuck', `upload ${i.uploadId} has been open for ${ageS(i.createdAt, now)} s, past the longest an upload may live`, i.createdAt, ref);
      }
    } else if (kind === 'write') {
      if ((now - i.createdAt.getTime()) / 1000 >= L.writeAbandonedS) {
        add('write_intent_stale', 'degraded', `a file write started ${ageS(i.createdAt, now)} s ago never finished; its commit ${i.commitId} was abandoned`, i.createdAt, ref);
      }
    } else if (lapsedS >= L.lapsedGraceS) {
      add('commit_intent_stale', 'degraded', `mount ${i.mountId}'s commit ${i.commitId} is still open ${Math.floor(lapsedS)} s after its lease lapsed`, i.createdAt, ref);
    }
  }

  // ── the merge queue ──
  const m = f.merge;
  const cmd = m.runningCommand;
  if (m.runningJob) {
    const job = m.runningJob;
    const ref = { job_id: job.id, command_id: job.commandId, host_id: cmd?.hostId ?? null, command_status: cmd?.status ?? null };
    const ended = !cmd || cmd.status === 'done' || cmd.status === 'failed';
    const endedAt = cmd?.finishedAt ?? null;
    if (ended && (endedAt === null || (now - endedAt.getTime()) / 1000 >= L.mergeOrphanS)) {
      add('merge_queue_stalled', 'stuck', `merge job ${job.id} is still marked running but its command ${cmd ? `ended ${cmd.status}` : 'is gone'}; the queue behind it (${plural(m.pending, 'job')}) never moves`, endedAt ?? job.createdAt, ref);
    } else if (cmd && cmd.status === 'pending' && (now - cmd.createdAt.getTime()) / 1000 >= L.mergeUnclaimedS) {
      add('merge_queue_stalled', 'stuck', `the merge sent to gateway host ${cmd.hostId} ${ageS(cmd.createdAt, now)} s ago was never picked up`, cmd.createdAt, ref);
    } else if (cmd && cmd.status === 'in_progress' && g.probe === 'ok' && g.hostId === cmd.hostId && !lock.held) {
      // The gateway answered and nothing holds or waits for its lock: the
      // host lost the command (an agent restart), and the job waits out its
      // visibility timeout. (A merge queued behind another holder is that
      // holder's gateway_lock_held.)
      const picked = cmd.pickedAt ?? cmd.createdAt;
      if ((now - picked.getTime()) / 1000 >= L.mergeOrphanS) {
        add('merge_queue_stalled', 'stuck', `merge job ${job.id} has been running on ${cmd.hostId} for ${ageS(picked, now)} s, but that gateway is not merging the volume`, picked, ref);
      }
    }
  } else if (m.oldestPending) {
    const job = m.oldestPending;
    const due = !job.notBefore || job.notBefore.getTime() <= now;
    if (due && (now - job.createdAt.getTime()) / 1000 >= L.mergeStalledS) {
      add('merge_queue_stalled', 'stuck', `${plural(m.pending, 'merge job')} ${m.pending === 1 ? 'waits' : 'wait'} and nothing is merging; the oldest was queued ${ageS(job.createdAt, now)} s ago`, job.createdAt, { job_id: job.id });
    } else if (!due) {
      add('merge_backing_off', 'notice', `the oldest merge job retries at ${iso(job.notBefore)} after ${plural(job.attempts + job.failures, 'failure')}${job.error ? `: ${job.error}` : ''}`, job.createdAt, { job_id: job.id });
    }
  }
  if (m.parked > 0 && m.oldestParked) {
    add('merge_job_parked', 'degraded', `${plural(m.parked, 'merge job')} failed for good and ${m.parked === 1 ? 'is' : 'are'} not on the head${m.oldestParked.error ? `: ${m.oldestParked.error}` : ''}; the writing mount resubmits its changes`, m.oldestParked.createdAt, { job_id: m.oldestParked.id });
  }

  // ── mounts ──
  const transitions: Record<string, number> = { pending: L.mountPendingS, pulling: L.mountPullingS, unmounting: L.mountUnmountingS };
  for (const mt of f.mounts.rows) {
    const ref = { mount_id: mt.id, sandbox_id: mt.sandboxId, state: mt.state, command_id: mt.command?.id ?? null };
    const limit = transitions[mt.state];
    if (mt.heldCode) {
      // Optional, held by the control plane, which retries it: a state its
      // caller sees (code, retry_at), not a stuck transition.
      add('mount_held', 'notice', `optional mount ${mt.id} (${mt.mountPath} on ${mt.sandboxId}) is ${mt.state}, held by the control plane: ${mt.heldCode}${mt.error ? `: ${mt.error}` : ''}`, mt.updatedAt, { ...ref, code: mt.heldCode });
    } else if (limit !== undefined && (now - mt.updatedAt.getTime()) / 1000 >= limit) {
      const by = mt.command ? `its ${mt.command.op} command is ${mt.command.status}` : 'no host command is working on it';
      add(`mount_stuck_${mt.state}`, 'stuck', `mount ${mt.id} (${mt.mountPath} on ${mt.sandboxId}) has been ${mt.state} for ${ageS(mt.updatedAt, now)} s; ${by}`, mt.updatedAt, ref);
    } else if (mt.state === 'unflushed' || mt.state === 'lost' || mt.state === 'failed') {
      const what = mt.state === 'unflushed' ? 'has committed changes that are not on the head yet' : mt.state === 'lost' ? 'lost its device' : 'failed';
      add(`mount_${mt.state}`, 'degraded', `mount ${mt.id} (${mt.mountPath} on ${mt.sandboxId}) ${what}${mt.error ? `: ${mt.error}` : ''}`, mt.updatedAt, ref);
    }
    if (!mt.readOnly && mt.state === 'mounted' && (mt.behind ?? 0) > 0) {
      const why = whyBehind(mt);
      add('mount_stale', 'notice', `mount ${mt.id} (${mt.mountPath} on ${mt.sandboxId}) is ${mt.behind! >= MAX_BEHIND ? `${MAX_BEHIND}+` : mt.behind} ${mt.behind === 1 ? 'commit' : 'commits'} behind the head on changes it did not write${why ? `: ${why}` : '; pull it before it commits'}`, mt.behindSince,
        { ...ref, mounted_commit_id: mt.mountedCommitId });
    }
  }

  // ── fast-acked blocks ──
  const b = f.blocks;
  if (b.pending > 0 && b.oldest && (now - b.oldest.getTime()) / 1000 >= L.pendingBlocksS) {
    add('fast_ack_blocks_stuck', 'degraded', `${plural(b.pending, 'block')} of ${plural(b.commits, 'commit')} acknowledged ${ageS(b.oldest, now)} s ago ${b.pending === 1 ? 'is' : 'are'} still not in object storage (on ${b.hosts.join(', ') || 'unknown hosts'})`, b.oldest, { hosts: b.hosts.join(',') });
  }
  if (b.lost > 0 && b.lastLost && (now - b.lastLost.getTime()) / 1000 < L.lostRecentS) {
    add('fast_ack_lost', 'notice', `${plural(b.lost, 'acknowledged block')} never reached object storage; the head was rewound to the last durable commit`, b.lastLost);
  }

  // ── fenced writers ──
  for (const d of f.fenced ?? []) {
    if ((now - d.at.getTime()) / 1000 >= L.lostRecentS) continue;
    add('mount_fenced_writes_dropped', 'notice',
      `the writer of mount ${d.mountId}${d.sandboxId ? ` (on ${d.sandboxId})` : ''} was fenced at generation ${d.generation}; ${plural(d.bytes, 'byte')} in ${plural(d.blocks, 'block')} unsaved since commit ${d.sinceCommitId ?? 'unknown'} were dropped`,
      d.at, { mount_id: d.mountId, sandbox_id: d.sandboxId, host_id: d.hostId, generation: d.generation, dropped_bytes: d.bytes, dropped_blocks: d.blocks, since_commit_id: d.sinceCommitId });
  }

  // ── unsaved writes a lost host took with it ──
  for (const w of f.hostLost ?? []) {
    if ((now - w.at.getTime()) / 1000 >= L.lostRecentS) continue;
    add('mount_host_lost_writes_dropped', 'notice', hostLostWritesMessage(w), w.at, {
      mount_id: w.mountId, sandbox_id: w.sandboxId, host_id: w.hostId, generation: w.generation, lost_bytes: w.bytes,
      unsaved_since: iso(w.unsavedSince), last_report_at: iso(w.lastReportAt), last_commit_id: w.lastCommitId,
    });
  }

  // ── ext4 features the host does not handle (every writer's, as one set) ──
  const ext4 = f.ext4 ?? []; // already the live writers' and the last week's (readExt4Features)
  for (const n of ext4Notices(ext4)) {
    add(n.code, n.severity, n.message, n.at, { mounts: n.mounts.join(','), features: EXT4_UNREAD.filter((x) => ext4.some((r) => n.mounts.includes(r.mountId) && r.features.includes(x))).join(',') });
  }

  out.sort((x, y) => SEVERITY_RANK[x.severity] - SEVERITY_RANK[y.severity] || (y.age_seconds ?? -1) - (x.age_seconds ?? -1));
  const status: HealthStatus = out.some((r) => r.severity === 'stuck') ? 'stuck' : out.some((r) => r.severity === 'degraded') ? 'degraded' : 'ok';
  const reason = status === 'ok' ? null : out[0]!.code;
  return { status, reason, reasons: out, lock };
}

// ── reads ─────────────────────────────────────────────────────────────────

const num = (v: unknown) => Number(v ?? 0) || 0;

async function readIntents(vol: VolumeRecord): Promise<HealthFacts['intents']> {
  // volume_commit_intents_org_active_idx: (org_id, created_at) WHERE state = 'active'.
  const rows = await db.execute(sql`
    SELECT id, host_id, mount_id, upload_id, commit_id, created_at, lease_expires_at, pending_bytes, count(*) OVER () AS total
      FROM volume_commit_intents
     WHERE org_id = ${vol.orgId} AND state = 'active' AND volume_id = ${vol.id}
     ORDER BY created_at LIMIT ${MAX_INTENTS}`) as any[];
  return {
    total: rows.length ? num(rows[0].total) : 0,
    rows: rows.map((r) => ({
      id: r.id, hostId: r.host_id, mountId: r.mount_id ?? null, uploadId: r.upload_id ?? null, commitId: r.commit_id,
      createdAt: toDate(r.created_at)!, leaseExpiresAt: toDate(r.lease_expires_at)!, pendingBytes: num(r.pending_bytes),
    })),
  };
}

const jobOf = (r: any): JobFact | null => (r?.id ? {
  id: r.id, seq: num(r.seq), state: r.state, createdAt: toDate(r.created_at)!, attempts: num(r.attempts), failures: num(r.failures),
  notBefore: toDate(r.not_before), error: ownerError(r.error, 'the merge did not complete on its host'), commandId: r.command_id ?? null,
} : null);

async function readMerge(volumeId: string): Promise<HealthFacts['merge']> {
  // volume_merge_jobs_volume_pending_idx and volume_merge_jobs_failed_idx.
  const JOB = sql`id, seq, state, created_at, attempts, failures, not_before, error, command_id`;
  const [counts, pending, running, parked] = await Promise.all([
    db.execute(sql`
      SELECT count(*) FILTER (WHERE state = 'pending')::int AS pending, count(*) FILTER (WHERE state = 'running')::int AS running
        FROM volume_merge_jobs WHERE volume_id = ${volumeId} AND state IN ('pending', 'running')`),
    db.execute(sql`SELECT ${JOB} FROM volume_merge_jobs WHERE volume_id = ${volumeId} AND state = 'pending' ORDER BY seq LIMIT 1`),
    db.execute(sql`
      SELECT j.id, j.seq, j.state, j.created_at, j.attempts, j.failures, j.not_before, j.error, j.command_id,
             c.id AS c_id, c.host_id AS c_host, c.status AS c_status, c.created_at AS c_created, c.picked_at AS c_picked, c.finished_at AS c_finished
        FROM volume_merge_jobs j LEFT JOIN host_commands c ON c.id = j.command_id
       WHERE j.volume_id = ${volumeId} AND j.state = 'running' ORDER BY j.seq LIMIT 1`),
    db.execute(sql`
      SELECT ${JOB}, count(*) OVER () AS total FROM volume_merge_jobs
       WHERE volume_id = ${volumeId} AND state = 'failed' AND superseded_at IS NULL ORDER BY seq LIMIT 1`),
  ]) as any[][];
  const run = running[0];
  return {
    pending: num(counts[0]?.pending), running: num(counts[0]?.running), parked: parked[0] ? num(parked[0].total) : 0,
    oldestPending: jobOf(pending[0]), runningJob: jobOf(run), oldestParked: jobOf(parked[0]),
    runningCommand: run?.c_id ? {
      id: run.c_id, hostId: run.c_host, status: run.c_status, createdAt: toDate(run.c_created)!, pickedAt: toDate(run.c_picked), finishedAt: toDate(run.c_finished),
    } : null,
  };
}

async function readMounts(volumeId: string): Promise<HealthFacts['mounts']> {
  // Behind: head commits after what the mount shows that are news to it
  // (staleSql.ts, the same judgment as the mount's `stale`: its own commits,
  // and merges of only its own side commits, are not, and what it shows
  // starts at the head commit its own last commit shows, not only the
  // mounted one). volume_commits_volume_seq_uq walks them in seq order, at
  // most MAX_BEHIND per mount. A mount pinned to a commit is never behind.
  //
  // The command deciding a transition: the one the row names (an attach's
  // volume.mount or volume.share.attach, a detach's volume.unmount or
  // volume.share.detach; neither carries a top-level mountId), a pull (the
  // row does not name it), or for a pending mount the sandbox's boot op,
  // whose payload carries every mount of the sandbox.
  //
  // The last sync: of a mount behind only, and only one sent since the first
  // commit it misses. An older one speaks of changes that are in by now. The
  // minute reconcile (driveSync.ts) sends such a mount one a minute, so the
  // last minutes hold it, however long the sandbox's history. One that joined
  // a sync already running (coalesced) says nothing.
  const rows = await db.execute(sql`
    SELECT m.id, m.sandbox_id, m.host_id, m.mount_path, m.state, m.read_only, m.mounted_commit_id, m.pinned_commit_id,
           m.last_commit_at, m.updated_at, m.error, m.share_effective, count(*) OVER () AS total,
           CASE WHEN m.retry_at IS NOT NULL THEN COALESCE(m.error_code, 'held') END AS held_code,
           mc.seq AS mounted_seq, b.behind, b.behind_since,
           sy.open_database, sy.unsure_database, sy.sync_error,
           cmd.id AS cmd_id, cmd.op AS cmd_op, cmd.status AS cmd_status, cmd.created_at AS cmd_created, cmd.picked_at AS cmd_picked
      FROM volume_mounts m
      ${shownJoins}
      LEFT JOIN LATERAL (
        SELECT count(*)::int AS behind, min(f.created_at) AS behind_since FROM (
          SELECT c.created_at FROM volume_commits c
           WHERE m.pinned_commit_id IS NULL AND c.volume_id = m.volume_id AND c.seq > ${shownSeq} AND c.on_head
             AND ${newsToMount}
           ORDER BY c.seq LIMIT ${MAX_BEHIND}) f
      ) b ON true
      LEFT JOIN LATERAL (
        SELECT hc.id, hc.op, hc.status, hc.created_at, hc.picked_at FROM host_commands hc
         WHERE m.state IN ('pending', 'pulling', 'unmounting') AND hc.sandbox_id = m.sandbox_id
           AND hc.status IN ('pending', 'in_progress')
           AND (hc.id = m.command_id
                OR (hc.op IN ('volume.pull', 'volume.unmount') AND hc.payload->>'mountId' = m.id)
                OR (m.state = 'pending' AND hc.op IN (${sql.join([...VOL_BOOT_OPS].map((o) => sql`${o}`), sql`, `)})))
         ORDER BY hc.created_at DESC LIMIT 1
      ) cmd ON true
      LEFT JOIN LATERAL (
        SELECT CASE WHEN hc.status = 'done' THEN hc.result->>'openDatabase' END AS open_database,
               CASE WHEN hc.status = 'done' THEN hc.result->>'unsureDatabase' END AS unsure_database,
               CASE WHEN hc.status = 'failed' THEN hc.error_message END AS sync_error
          FROM host_commands hc
         WHERE b.behind > 0 AND m.state = 'mounted' AND NOT m.read_only AND hc.sandbox_id = m.sandbox_id AND hc.op = 'volume.sync'
           AND hc.payload->>'mountId' = m.id AND hc.status IN ('done', 'failed') AND hc.created_at >= b.behind_since AND hc.created_at > now() - interval '10 minutes'
           AND hc.result->>'coalesced' IS NULL
         ORDER BY hc.created_at DESC LIMIT 1
      ) sy ON true
     WHERE m.volume_id = ${volumeId} AND m.unmounted_at IS NULL
     ORDER BY m.created_at LIMIT ${MAX_MOUNTS}`) as any[];
  return {
    total: rows.length ? num(rows[0].total) : 0,
    rows: rows.map((r) => ({
      id: r.id, sandboxId: r.sandbox_id, hostId: r.host_id ?? null, mountPath: r.mount_path, state: r.state, readOnly: r.read_only === true,
      mountedCommitId: r.mounted_commit_id ?? null, pinnedCommitId: r.pinned_commit_id ?? null, lastCommitAt: toDate(r.last_commit_at),
      updatedAt: toDate(r.updated_at)!, error: mountOwnerError({ error: r.error ?? null, errorCode: r.held_code ?? null }), shareEffective: r.share_effective ?? null, heldCode: r.held_code ?? null,
      behind: r.pinned_commit_id || r.mounted_seq === null || r.mounted_seq === undefined ? null : num(r.behind),
      behindSince: toDate(r.behind_since),
      lastSync: r.open_database || r.unsure_database || r.sync_error ? { openDatabase: r.open_database ?? null, unsureDatabase: r.unsure_database ?? null, error: ownerError(r.sync_error, 'it did not complete on its host') } : null,
      command: r.cmd_id ? { id: r.cmd_id, op: r.cmd_op, status: r.cmd_status, createdAt: toDate(r.cmd_created)!, pickedAt: toDate(r.cmd_picked) } : null,
    })),
  };
}

async function readBlocks(volumeId: string): Promise<HealthFacts['blocks']> {
  // The volume indexes of both pending tables (lost_at IS NULL); lost rows by
  // the legacy lost index and a scan of the few per-commit rows, over the window
  // they are reported for (they are few, and kept a week).
  const [[p], [l]] = await Promise.all([
    db.execute(sql`
      SELECT count(*)::int AS n, count(DISTINCT commit_id)::int AS commits, min(created_at) AS oldest, array_agg(DISTINCT host_id) AS hosts
        FROM volume_pending_rows WHERE volume_id = ${volumeId} AND lost_at IS NULL`),
    db.execute(sql`SELECT count(*)::int AS n, max(lost_at) AS last FROM volume_pending_rows
       WHERE lost_at > now() - make_interval(secs => ${HEALTH_LIMITS.lostRecentS}) AND volume_id = ${volumeId}`),
  ]) as any[][];
  const hosts = Array.isArray(p?.hosts) ? p.hosts.filter(Boolean).map(String)
    : typeof p?.hosts === 'string' ? p.hosts.replace(/^\{|\}$/g, '').split(',').filter((h: string) => h && h !== 'NULL') : [];
  return { pending: num(p?.n), commits: num(p?.commits), oldest: toDate(p?.oldest), hosts, lost: num(l?.n), lastLost: toDate(l?.last) };
}

/** Everything judgeHealth needs, read in parallel. `probe: false` skips the gateway call. */
async function gatherHealth(vol: VolumeRecord, opts: { probe?: boolean } = {}): Promise<HealthFacts> {
  const probe = probeGatewayHealth(vol, PROBE_TIMEOUT_MS, opts.probe !== false);
  const [gateway, intents, merge, mounts, blocks, fenced, hostLost, ext4] = await Promise.all([probe, readIntents(vol), readMerge(vol.id), readMounts(vol.id), readBlocks(vol.id),
    readFencedDrops(vol.id, HEALTH_LIMITS.lostRecentS), readHostLostWrites(vol.id, HEALTH_LIMITS.lostRecentS), readExt4Features(vol.id, HEALTH_LIMITS.lostRecentS)]);
  return {
    volume: {
      id: vol.id, headCommitId: vol.headCommitId ?? null, commitSeq: num(vol.commitSeq), durableSeq: num(vol.durableSeq),
      lastCommitAt: toDate(vol.lastCommitAt), syncMode: vol.syncMode ?? 'git',
    },
    gateway, intents, merge, mounts, blocks, fenced, hostLost, ext4,
  };
}

// ── the answer ────────────────────────────────────────────────────────────

const jobOut = (j: JobFact | null, now: number) => (j ? {
  job_id: j.id, seq: j.seq, state: j.state, created_at: iso(j.createdAt), age_seconds: ageS(j.createdAt, now),
  attempts: j.attempts, failures: j.failures, not_before: iso(j.notBefore), error: j.error,
} : null);

/** The public shape of GET /v1/volumes/:v/health. */
export function serializeHealth(f: HealthFacts, now: number) {
  const v = judgeHealth(f, now);
  const onGateway = new Set((f.gateway.uploads ?? []).map((u) => u.uploadId));
  const intents = f.intents.rows;
  const oldest = intents[0]?.createdAt ?? null;
  return {
    volume_id: f.volume.id,
    status: v.status,
    reason: v.reason,
    reasons: v.reasons,
    checked_at: new Date(now).toISOString(),
    head: {
      commit_id: f.volume.headCommitId, seq: f.volume.commitSeq, durable_seq: f.volume.durableSeq,
      last_commit_at: iso(f.volume.lastCommitAt), sync_mode: f.volume.syncMode,
    },
    gateway: {
      host_id: f.gateway.hostId, healthy: f.gateway.hostId ? f.gateway.healthy : null, probe: f.gateway.probe,
      lock: v.lock,
    },
    intents: {
      open: f.intents.total,
      oldest_age_seconds: ageS(oldest, now),
      items: intents.map((i) => ({
        intent_id: i.id, kind: intentKind(i), commit_id: i.commitId, upload_id: i.uploadId, mount_id: i.mountId, host_id: i.hostId,
        created_at: iso(i.createdAt), age_seconds: ageS(i.createdAt, now), expires_at: iso(i.leaseExpiresAt),
        lapsed: i.leaseExpiresAt.getTime() <= now, reserved_bytes: i.pendingBytes,
        // Whether the gateway still holds the plan; null when it was not asked or the plan is on another host.
        on_gateway: i.uploadId && f.gateway.probe === 'ok' && i.hostId === f.gateway.hostId ? onGateway.has(i.uploadId) : null,
      })),
    },
    merge_queue: {
      depth: f.merge.pending + f.merge.running,
      pending: f.merge.pending, running: f.merge.running, parked: f.merge.parked,
      oldest: jobOut(f.merge.runningJob ?? f.merge.oldestPending, now),
      running_command: f.merge.runningCommand ? {
        command_id: f.merge.runningCommand.id, host_id: f.merge.runningCommand.hostId, status: f.merge.runningCommand.status,
        created_at: iso(f.merge.runningCommand.createdAt), picked_at: iso(f.merge.runningCommand.pickedAt), finished_at: iso(f.merge.runningCommand.finishedAt),
      } : null,
      oldest_parked: jobOut(f.merge.oldestParked, now),
    },
    mounts: {
      live: f.mounts.total,
      items: f.mounts.rows.map((m) => ({
        mount_id: m.id, sandbox_id: m.sandboxId, host_id: m.hostId, mount_path: m.mountPath, state: m.state, read_only: m.readOnly,
        share_effective: m.shareEffective === 'node' ? 'node' : 'private',
        since: iso(m.updatedAt), age_seconds: ageS(m.updatedAt, now),
        mounted_commit_id: m.mountedCommitId, pinned_commit_id: m.pinnedCommitId, last_commit_at: iso(m.lastCommitAt),
        stale: m.behind === null ? null : m.behind > 0,
        commits_behind: m.behind, behind_since: iso(m.behindSince),
        command: m.command ? { command_id: m.command.id, op: m.command.op, status: m.command.status, created_at: iso(m.command.createdAt) } : null,
        error: m.error,
      })),
    },
    pending_blocks: {
      count: f.blocks.pending, commits: f.blocks.commits, oldest_age_seconds: ageS(f.blocks.oldest, now), hosts: f.blocks.hosts,
      lost: f.blocks.lost, last_lost_at: iso(f.blocks.lastLost),
    },
  };
}

type VolumeHealth = ReturnType<typeof serializeHealth>;

export async function volumeHealth(vol: VolumeRecord, opts: { probe?: boolean } = {}): Promise<VolumeHealth> {
  const facts = await gatherHealth(vol, opts);
  return serializeHealth(facts, Date.now());
}
