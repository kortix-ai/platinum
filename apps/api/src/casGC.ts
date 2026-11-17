// S3 CAS chunk garbage collection — the global-bucket counterpart to the
// host-agent's LOCAL cas-chunk GC (hosts/host-agent/cmd/host-agent/gc.go).
//
// The host GC only reclaims a host's local /var/platinum/data/cas-chunks dir.
// Nothing reclaimed the CHUNKS IN S3: the reconciler deletes a deleted
// sandbox's manifest/archive/backup objects but DELIBERATELY never touches
// chunks — they're content-addressed and shared across every template / snap /
// org that ever produced the same plaintext page, so a per-sandbox delete can't
// know whether a chunk is still referenced elsewhere. Net effect: S3 chunk
// bytes grew monotonically. A slow leak (dedup keeps it sub-linear, never a
// correctness or availability problem) — but a leak.
//
// This is the missing refcount sweep. It runs CP-side, leader-gated, because it
// is a single GLOBAL operation over one bucket — exactly one CP should ever run
// it, and the CP already owns the live-manifest set that backs
// /internal/gc/chunk-manifests. A chunk is an orphan iff NO live manifest
// references its SHA. Live = active templates (ready/building, not the
// __deleted rebuild leftovers) built in this region or copied into its bucket
// (liveTemplates) + every non-deleted sandbox's stop-snap
// rootfs+memory manifest. Identical predicate to the route at server.ts.
//
// ── SAFETY ──────────────────────────────────────────────────────────────────
// Unlike the local GC (where a wrong delete is merely a re-fetch from S3), here
// S3 *is* the backing store: a wrongly-deleted chunk that is actually
// referenced = PERMANENT data loss (a template/snapshot becomes unrestorable).
// So every guard below is load-bearing:
//
//   1. FAIL-CLOSED. If the manifest list, ANY single manifest fetch, or ANY
//      bucket LIST page errors, we ABORT the whole run without deleting one
//      byte. A partial live set would mis-classify in-use chunks as orphans.
//   2. NON-EMPTY GUARD. If the computed live set is empty (0 live manifests or
//      0 live chunks) we abort — the fleet always has active templates, so an
//      empty set means the live-set computation is broken, not that everything
//      is garbage.
//   3. SAFETY WINDOW. Skip any chunk whose S3 LastModified is younger than 48h.
//      Covers a just-built snapshot whose chunks are PUT but whose DB snap_refs
//      row hasn't committed yet (so its manifest isn't in this cycle's live
//      set). Snapshots complete in seconds; 48h is enormous head-room.
//   4. WHITELIST IS SHA-KEYED, BUCKET-AGNOSTIC. liveChunks is the union of SHAs
//      across ALL live manifests regardless of which bucket the manifest sits
//      in, so a chunk in our swept prefix that's referenced by a manifest in a
//      different bucket is still protected. We only ever DELETE from the single
//      configured chunk store (PT_S3_BUCKET/<PT_S3_PREFIX>/chunks/) — the
//      authoritative location every host writes to. Chunks in any other
//      bucket/prefix are left untouched (logged, never deleted).
//
// Operability: runCasChunkGc({ dryRun:true }) reports exactly what it WOULD
// delete (count + bytes) without touching anything. Wired to a manual admin
// trigger (POST /internal/gc/cas-sweep?dryRun=1) and run dry-run-first before
// the daily real loop is trusted.

import { capabilityLost } from './capabilityLoss';
import { hostname } from 'node:os';
import { randomBytes, createHash } from 'node:crypto';
import { request as httpRequest, type IncomingMessage } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { sql } from './db/client';
import { isLeader } from './leader';
import { readOwnMemory } from './memoryWatch';
import { myDatacenters } from './regions';
import { classifyCacheNodeSamples } from './cacheNodeInsight';
import { publishCacheLiveset } from './cacheLiveset';
import { s3Cfg, makeClient, type S3Cfg } from './s3';
import { sameLastModified } from './lastModified';
import { templateHotHours } from './templateHot';
import {
  SWEEP_REPORT_KEY, keyspaceSpan, medianCopyMs, newCopyThrottle, nextCopyThrottle, nextSweepReport,
  s3ThrottleSignal, sweepBehindAlertDue, sweepBehindMessage, sweepBehindReasons,
  type CopyThrottle, type SweepPassProgress, type SweepReport, type SweepRun, type SweepRunOutcome,
} from './casSweepAutopilot';

// Mirror the host GC's 24h, doubled for the S3 path because the stakes are
// permanent loss rather than a re-fetch. No env knob — this is a safety floor,
// not a tunable.
export const SAFETY_WINDOW_MS = 48 * 60 * 60 * 1000;

// ── The two numbers below are load-bearing on EACH OTHER ─────────────────────
//
// cas/upload.go refreshes a dedup-hit chunk's LastModified only when it is
// older than dedupRefreshMaxAge (24 h). That is what makes the pre-delete
// freshness check in quarantineChunk able to see a mid-sweep reference at all —
// and it is only sound while a chunk too young to be refreshed is also too
// young to be classified:
//
//   classifiable  =>  mtime >= SAFETY_WINDOW_MS (48 h) at LIST time
//   refreshed     =>  mtime >= DEDUP_REFRESH_MAX_AGE_MS (24 h) at HEAD time
//
// so an unrefreshed chunk has 48 - 24 = 24 h before it could be classified,
// against a sweep that must finish inside that margin. Prod's longest measured
// run is 8.7 h (2026-08-16, 366 k chunks), leaving 15 h of slack.
//
// Drop SAFETY_WINDOW_MS toward 24 h, or let a sweep run past 24 h, and the
// guard goes quietly blind — no error, just chunks deleted out from under
// manifests again. The relationship is asserted in casGC.revalidate.test.ts so
// it fails loudly instead.
export const DEDUP_REFRESH_MAX_AGE_MS = 24 * 60 * 60 * 1000;
export const MAX_SWEEP_DURATION_MS = 12 * 60 * 60 * 1000;
export const SWEEP_DURATION_ABORT = 'maximum safe sweep duration exceeded';

/**
 * The LastModified revalidation is only sound while a run finishes inside the
 * blind-window budget documented above. This used to be a tested constant but
 * not an enforced deadline, which allowed a live process to renew its lease for
 * more than a day and keep moving chunks after the safety argument had expired.
 */
export function sweepDurationAbort(startedAt: number, now: number = Date.now()): string | undefined {
  const elapsed = now - startedAt;
  if (elapsed < MAX_SWEEP_DURATION_MS) return undefined;
  return `${SWEEP_DURATION_ABORT}: ${Math.floor(elapsed / 60_000)}m >= ${
    Math.floor(MAX_SWEEP_DURATION_MS / 60_000)}m; stopping before any more objects are moved`;
}
// Bounded delete fan-out. Scaleway Object Storage rate-limits per-bucket
// request rate; 64-wide tripped "You're being rate limited!" on the initial
// 320k-object cleanup. 24-wide stays under the throttle while still draining a
// large backlog in a couple of minutes. Steady-state daily runs delete only a
// handful, so this is never the bottleneck.
const DELETE_CONCURRENCY = 24;
// A quarantine costs four requests where a delete cost one, so it gets its own,
// lower bound against the same per-bucket throttle.
const QUARANTINE_CONCURRENCY = 8;
// Daily — the leak is slow; there is nothing to gain from running it hotter,
// and a destructive global sweep should be infrequent + observable.
const DAY_MS = 24 * 60 * 60 * 1000;
/** UTC hour the daily sweep is anchored to. Off-peak by default. */
const GC_HOUR_UTC = Math.min(23, Math.max(0, parseInt(process.env.PT_CAS_GC_HOUR_UTC ?? '4', 10) || 0));
/**
 * Spread so several CPs do not converge on the same instant.
 *
 * Validated as FINITE, not merely clamped. `Math.max(0, NaN)` is `NaN`, which
 * flows into `new Date(now + NaN).toISOString()` and throws — after
 * `started = true`, so that process would never arm GC again and the failure
 * would read as "GC silently stopped" rather than "bad env var".
 */
const GC_JITTER_MS = (() => {
  const raw = Number(process.env.PT_CAS_GC_JITTER_MS ?? 30 * 60_000);
  if (!Number.isFinite(raw) || raw < 0) {
    console.warn(`[cas-gc-s3] PT_CAS_GC_JITTER_MS=${process.env.PT_CAS_GC_JITTER_MS} is not a non-negative number — using 0`);
    return 0;
  }
  return raw;
})();

/**
 * The day's jitter offset — DETERMINISTIC, not random.
 *
 * Random-per-call jitter silently loses a day's GC. Say the anchor is 04:00 and
 * a process rolls +20 min, so it is waiting for 04:20. It restarts at 04:05 —
 * which, while the CP is recycling every ~25 minutes, is routine. The new
 * process compares against the UNJITTERED 04:00, sees it passed, and schedules
 * tomorrow. Today's sweep never happens, and nothing says so. Enough restarts
 * landing in that window and GC stops running for days, which surfaces as
 * ENOSPC on a host and reads as a host fault.
 *
 * Derived from the UTC date so every process, on every restart, computes the
 * SAME instant for a given day — that is what makes the convergence guarantee
 * true rather than merely intended. Salted with the hostname so a fleet still
 * spreads across the window instead of stampeding one bucket.
 *
 * FNV-1a: tiny, no dependency, and its output distribution is far better than
 * this needs.
 */
export function dailyJitterMs(now: number, jitterMs: number, salt: string): number {
  if (!Number.isFinite(jitterMs) || jitterMs < 1) return 0;
  const day = new Date(now).toISOString().slice(0, 10); // YYYY-MM-DD, UTC
  const s = `${day}|${salt}`;
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); }
  return (h >>> 0) % Math.floor(jitterMs);
}

/**
 * Milliseconds until the next daily run, anchored to a UTC hour plus a stable
 * per-day jitter.
 *
 * Pure and exported because the SCHEDULE is half the fix: the previous
 * boot-relative timer (15 min after every process start) let a sweep that
 * OOM-killed the control plane arm its own successor on the restart, which is
 * why prod froze roughly hourly for two days. A wall-clock anchor cannot do
 * that — a restart at 03:00 and one at 03:59 wait for the same instant.
 *
 * The jittered target is built BEFORE the past/future comparison. Comparing
 * against the bare anchor and adding jitter afterwards is what skips a day.
 */
export function msUntilNextRun(
  now: number, hourUtc: number, jitterMs: number, salt: string = hostname(),
): number {
  const d = new Date(now);
  const anchor = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), hourUtc, 0, 0, 0);
  const today = anchor + dailyJitterMs(anchor, jitterMs, salt);
  // Strictly future: exactly ON the target means tomorrow, never a zero wait
  // that would spin a destructive sweep in a loop.
  if (today > now) return today - now;
  const tomorrowAnchor = anchor + DAY_MS;
  return tomorrowAnchor + dailyJitterMs(tomorrowAnchor, jitterMs, salt) - now;
}

// The quarantine namespace's wire version: the reader contract a host must
// implement before this sweep is allowed to move a byte into it. Bump only if
// the trash key layout changes, and only together with cas.TrashChunkKey.
export const CAS_TRASH_WIRE_VERSION = 1;

// Host states that can still need to READ a chunk, now or shortly.
//
// Materialization happens on start/resume, so any host that can hold a running
// VM can demand any chunk its manifests name. `draining` is in for the same
// reason it is in LEASEABLE_HOST_STATES: it is still running every VM it holds.
//
// `quarantined` and `verifying` are in because BOTH CAN BECOME ACTIVE AGAIN
// without any new information reaching this sweep. `quarantined` is an
// operator-set sticky state (hosts.ts: "operator-set states and stay sticky"),
// so it is one dashboard click from `ready`. `verifying` is the state a host
// registers into, and nothing guarantees it registered on a current binary — a
// rollback lands exactly there. Excluding them meant a host could sit out the
// gate at v0, get flipped to ready, and immediately be asked to materialize
// something whose chunks were moved while it was not being counted.
//
// `lost` and `gone` are deliberately OUT. Waiting on a box that is not
// answering would wedge the sweep behind a dead machine forever, and this file
// has learned twice now that a sweep which silently never runs is its own
// outage. A `lost` host that comes back re-registers into `verifying`, which is
// gated above, so it cannot slip in unnoticed either.
//
// `installing` is OUT because there is no agent yet to have an opinion: it has
// never heartbeaten, so counting it would gate the sweep on every install in
// progress. It becomes `verifying` before it can serve anything.
export const QUARANTINE_READER_STATES = ['ready', 'draining', 'quarantined', 'verifying'] as const;

// How many chunks move between gate re-checks. The gate is a statement about
// the fleet AT AN INSTANT, and a sweep is not an instant — prod's took long
// enough to move 118,837 objects across two days. A single check up front
// licenses every move that follows it, including the ones that happen after an
// agent rolls back or an operator un-quarantines a host still on an old build.
//
// 500 is ~a minute of moving at QUARANTINE_CONCURRENCY, so a fleet that
// regresses is noticed in about that, against one extra host query per batch.
const QUARANTINE_BATCH = 500;

// How many classified orphans the listing holds before it stops to quarantine
// them. The only per-orphan memory the sweep keeps: ~100 B of key plus two
// numbers each, so ~10 MB here regardless of how large the bucket grows.
export const ORPHAN_FLUSH_AT = 50_000;
let orphanFlushAt = ORPHAN_FLUSH_AT;
/** Test seam: flush after N orphans instead of 50,000. */
export function __setOrphanFlushAt(n: number | null): void { orphanFlushAt = n ?? ORPHAN_FLUSH_AT; }

// Where a stopped sweep resumes. An object in the bucket rather than a table:
// it belongs to this bucket's keyspace, and a missing or unreadable cursor
// only means "start at the top", which is always safe.
export function sweepCursorKey(cfg: { prefix?: string | null }): string {
  return cfg.prefix ? `${cfg.prefix}/gc-state/cas-sweep-cursor.json` : 'gc-state/cas-sweep-cursor.json';
}

// The 256 two-hex shards of the chunk keyspace (<prefix>/chunks/<sha[:2]>/<sha>),
// in key order. The chunk pass walks them in parallel, like the trash purge.
export const CHUNK_SHARDS: readonly string[] = Array.from({ length: 256 }, (_, i) => i.toString(16).padStart(2, '0'));

/** Per-shard progress: true = swept this pass; a key = swept up to and including it. Absent = not started. */
export type SweepCursorState = Map<string, string | true>;

/**
 * Read a stored cursor. Version 2 records each shard; a version-1 cursor
 * (`{startAfter}`, one sequential listing) becomes "every shard before its
 * shard is done, its shard resumes after the key". Anything unreadable is an
 * empty state, i.e. the top of the keyspace, which is always safe.
 */
export function parseSweepCursor(text: string | null, chunkPrefix: string): SweepCursorState {
  const state: SweepCursorState = new Map();
  if (!text) return state;
  let j: any;
  try { j = JSON.parse(text); } catch { return state; }
  if (j?.v === 2 && j.shards && typeof j.shards === 'object') {
    for (const [shard, v] of Object.entries(j.shards)) {
      if (!CHUNK_SHARDS.includes(shard)) continue;
      if (v === true) state.set(shard, true);
      else if (typeof v === 'string' && v.startsWith(`${chunkPrefix}${shard}/`)) state.set(shard, v);
    }
    return state;
  }
  const after = j?.startAfter;
  if (typeof after !== 'string' || !after.startsWith(chunkPrefix)) return state;
  const shard = after.slice(chunkPrefix.length, chunkPrefix.length + 2);
  if (!CHUNK_SHARDS.includes(shard)) return state;
  for (const s of CHUNK_SHARDS) { if (s < shard) state.set(s, true); }
  if (after.startsWith(`${chunkPrefix}${shard}/`)) state.set(shard, after);
  return state;
}

/**
 * The version-1 `startAfter` this state is equivalent to, or null at the top:
 * written beside the shards so a binary that predates them (a rollback)
 * resumes no LATER than this one would. It can only re-list swept ranges.
 */
export function legacyStartAfter(state: SweepCursorState, chunkPrefix: string): string | null {
  for (const s of CHUNK_SHARDS) {
    const v = state.get(s);
    if (v === true) continue;
    if (typeof v === 'string') return v;
    return s === '00' ? null : `${chunkPrefix}${s}`;
  }
  return null;
}

export function encodeSweepCursor(state: SweepCursorState | null, chunkPrefix: string): string {
  const at = new Date().toISOString();
  if (!state) return JSON.stringify({ startAfter: null, at });
  return JSON.stringify({ startAfter: legacyStartAfter(state, chunkPrefix), v: 2, shards: Object.fromEntries(state), at });
}

async function readSweepCursor(client: any, cfg: { prefix?: string | null }, chunkPrefix: string): Promise<SweepCursorState> {
  try {
    return parseSweepCursor(await client.file(sweepCursorKey(cfg)).text(), chunkPrefix);
  } catch {
    return new Map(); // absent, unreadable or corrupt: start at the top
  }
}

async function writeSweepCursor(client: any, cfg: { prefix?: string | null }, state: SweepCursorState | null, chunkPrefix: string): Promise<void> {
  try {
    await client.write(sweepCursorKey(cfg), encodeSweepCursor(state, chunkPrefix));
  } catch (e: any) {
    console.warn(`[cas-gc-s3] could not persist the sweep cursor (next run re-lists from the last saved point): ${e?.message ?? e}`);
  }
}

// The two chunk-pass throughput knobs (config.ts storage.cas_*), with the
// constants as the fallback wherever config cannot be read.
async function sweepKnob(key: 'CAS_SWEEP_SHARD_WORKERS' | 'CAS_QUARANTINE_COPY_CONCURRENCY' | 'CAS_TRASH_PURGE_MIN_AGE_DAYS' | 'CAS_SWEEP_MAX_PASS_DAYS', fallback: number, max: number): Promise<number> {
  try {
    const { cfgNumber, K } = await import('./config');
    const v = Math.floor(Number(cfgNumber(K[key])));
    return Number.isFinite(v) && v >= 1 ? Math.min(v, max) : fallback;
  } catch {
    return fallback;
  }
}

/** Off wherever config cannot be read: both of these only ever add behaviour. */
async function sweepFlag(key: 'CAS_SWEEP_AUTOTHROTTLE' | 'CAS_SWEEP_CATCHUP'): Promise<boolean> {
  try {
    const { cfgBool, K } = await import('./config');
    return cfgBool(K[key]);
  } catch {
    return false;
  }
}

/** The fallback for storage.cas_sweep_max_pass_days. */
const SWEEP_MAX_PASS_DAYS = 7;

// ── The sweep's own memory ceiling ──────────────────────────────────────────
// A CONTINGENCY, not the fix. readManifestText removes the growth; this bounds
// what happens if some future body-materializing call, a larger fleet, or
// ordinary request load walks the process toward the cgroup limit anyway.
//
// An incomplete sweep is a deferred cleanup — every chunk it did not classify
// is still an orphan tomorrow, and the run is idempotent. An OOM is a control
// plane outage. So when those two are the choices, the sweep yields.
//
// A FRACTION of the limit the kernel actually kills on, not a hardcoded size:
// MemoryMax is 6 GiB today (measured on pt-cp), and a threshold in bytes
// silently stops meaning anything the moment that changes.
//
// 0.75 is calibrated against a MEASURED healthy sweep, which is the only way
// this number is worth anything — memoryWatch.ts has the scar tissue from
// calibrating twice off a working set nobody had actually measured.
//
// Phase 2 replayed at full scale with the streaming read (5,390 manifests, a
// live Set of 4.42 M distinct SHAs, Bun 1.3.14) peaks at 1.60 GiB rss, and
// nearly all of it is the Set — heapUsed tracks it at 0.94-1.46 GiB. That part
// is real, bounded and irreducible: it is what phase 3 classifies against.
// On top of that the CP carries its own 0.26-0.99 GB, so a HEALTHY sweep can
// legitimately reach ~2.6 GiB.
//
// So half the limit (3.0 GiB) would sit ~15% above normal operation and stand
// the sweep down on good nights. 0.75 — 4.5 GiB — is ~1.7x the measured healthy
// peak, and still leaves 1.5 GiB of headroom below the 6 GiB the kernel kills
// at. Manifest reads check this before every object: rapid allocation can
// exhaust the remaining headroom within the old 100-manifest interval.
const SWEEP_MEM_ABORT_FRACTION = 0.75;

// The abort reason's stable prefix. reportAbort dispatches on it, so it is a
// contract between the two, not a message.
const MEM_ABORT = 'memory guard:';

/**
 * Should the sweep stop here?
 *
 * Pure over a reading, because the DECISION is the part that has to be right
 * and arranging a 3 GB control plane to test it is not an option.
 *
 * Reads the CGROUP, not process.memoryUsage(): the cgroup is the number the
 * kernel kills on, and it counts precisely the native pages that made this
 * incident invisible to heapUsed. No reading (a dev box, no cgroup v2) and no
 * finite limit both mean "no ceiling to be measured against" — return null and
 * let the sweep run rather than refusing to sweep on a box we cannot measure.
 */
export function sweepMemoryAbort(m: { usedBytes: number; limitBytes: number } | null): string | null {
  if (!m || !Number.isFinite(m.limitBytes) || m.limitBytes <= 0) return null;
  const ceiling = m.limitBytes * SWEEP_MEM_ABORT_FRACTION;
  if (m.usedBytes < ceiling) return null;
  const gib = (b: number) => (b / 1024 ** 3).toFixed(2);
  return `${MEM_ABORT} rss ${gib(m.usedBytes)} GiB crossed ${Math.round(SWEEP_MEM_ABORT_FRACTION * 100)}%`
    + ` of the ${gib(m.limitBytes)} GiB cgroup limit`;
}

/**
 * Track consecutive memory stand-downs, and decide when one deserves a human.
 *
 * ONE stand-down is the mechanism working: the sweep noticed pressure, stopped
 * without deleting anything, and the next daily run picks the same orphans up —
 * they are still orphans tomorrow. Paging for that trains people to ignore the
 * channel, which is the lesson of the 2026-08-07 alert-noise purge.
 *
 * TWO IN A ROW says something different: the sweep can no longer FINISH at this
 * fleet size or under this load, so nothing is being reclaimed and it will not
 * recover on its own. That is a capability loss and it gets a human.
 *
 * The whole policy is one pure function so both halves — the streak rule and
 * the threshold — are testable without arranging a 3 GB control plane.
 *
 * Only a run that REACHED THE END clears the streak. Any other abort (a lost
 * lease, a bad credential) says nothing about memory, so it must not launder
 * the streak back to zero: otherwise a CP alternating "already running" with a
 * memory stand-down never reaches two and never reports that GC has stopped.
 */
export function memAbortPolicy(
  prev: number, res: { ran: boolean; reason?: string },
): { streak: number; alert: boolean } {
  const isMem = !!res.reason?.startsWith(MEM_ABORT);
  const streak = res.ran ? 0 : isMem ? prev + 1 : prev;
  return { streak, alert: isMem && streak >= 2 };
}

let memAbort = { streak: 0, alert: false };


// ── Server-side copy ────────────────────────────────────────────────────────
// Quarantine used to read the whole chunk into the control plane and write it
// back: `arrayBuffer()` then `write(bytes)`. Both halves crossed the internet,
// and the buffer was a NATIVE allocation the JS heap never accounted for — so
// the collector felt no pressure and never reclaimed it. Measured on prod
// 2026-08-09: a sweep pulled 2.3 GB from Scaleway and the CP's RSS tracked it
// almost 1:1, from 0.16 GB to over 3 GB, until the cgroup killed the process.
// Every ~hourly freeze since 2026-08-07 was one of those sweeps: boot -> 15 min
// -> sweep -> OOM -> restart -> repeat.
//
// S3 can copy an object to another key entirely inside the storage backend.
// The control plane sends one signed instruction and no bytes at all. Same
// 1 MiB in the same place, byte-identical — the returned ETag matches the
// source's exactly.
//
// Measured against the real Scaleway endpoint (s3.fr-par.scw.cloud) 2026-08-09,
// two separate runs, both flat:
//   exploratory canary, 200 x 1 MiB : RSS 71 -> 90 MB
//   this code end-to-end, 150 x 1 MiB : RSS 97 -> 93 MB
// The old path would have moved every one of those MiB through the process.
//
// Bun's S3Client has no CopyObject and presign() only signs method/acl, not
// arbitrary headers — so `x-amz-copy-source` cannot be carried by anything
// already in the tree. That leaves a SigV4 signer. aws4fetch is 88 KB and one
// package; @aws-sdk/client-s3 measured 13 MB across five, for a single call, in
// an apps/api that runs on eleven deliberately-chosen dependencies. Signing is
// still not hand-rolled, which was the actual risk.
//
// S3-COMPATIBLE, not AWS-specific: pointed at the Scaleway endpoint with
// Scaleway credentials, nothing goes near Amazon. Imported LAZILY so a control
// plane that never sweeps never pays to load it.
let awsClientPromise: Promise<any> | null = null;
function awsClient(cfg: S3Cfg): Promise<any> {
  if (!awsClientPromise) {
    awsClientPromise = (async () => {
      const { AwsClient } = await import('aws4fetch');
      return new AwsClient({
        accessKeyId: cfg.access, secretAccessKey: cfg.secret,
        region: cfg.region, service: 's3',
      });
    })();
  }
  return awsClientPromise;
}

/**
 * ETags arrive quoted, and from a RESPONSE BODY they arrive XML-escaped:
 * `&#34;abc&#34;` where the same ETag in a header reads `"abc"`. Comparing the
 * two forms raw returns false for a copy that is byte-perfect — and since a
 * mismatch REFUSES the quarantine, that would have silently reclaimed nothing,
 * for ever, while reporting success. Caught by the live canary, not by review.
 */
export function normalizeEtag(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const s = String(raw).replace(/&#34;|&quot;/g, '"').trim();
  return s.replace(/^"+|"+$/g, '') || null;
}

/** Test seam: swap the copy implementation without reaching S3. */
export type CopyFn = (bucket: string, srcKey: string, dstKey: string) => Promise<{ etag: string | null }>;
let copyImpl: CopyFn | null = null;
export function __setCopyImpl(fn: CopyFn | null): void { copyImpl = fn; awsClientPromise = null; }

async function serverSideCopy(cfg: S3Cfg, srcKey: string, dstKey: string): Promise<{ etag: string | null }> {
  if (copyImpl) return copyImpl(cfg.bucket, srcKey, dstKey);
  const aws = await awsClient(cfg);
  const enc = (k: string) => k.split('/').map(encodeURIComponent).join('/');
  const res = await aws.fetch(`${cfg.endpoint}/${cfg.bucket}/${enc(dstKey)}`, {
    method: 'PUT',
    // Path-style source, exactly as verified against Scaleway. The leading
    // slash is required; the key is encoded per segment because slashes are
    // structural and the prefix is operator-supplied.
    headers: { 'x-amz-copy-source': `/${cfg.bucket}/${enc(srcKey)}` },
  });
  const body = await res.text();
  if (!res.ok) throw new Error(`CopyObject HTTP ${res.status}: ${body.slice(0, 200)}`);
  // S3 writes the status line BEFORE the copy completes, so a failure can land
  // inside a 200 with an <Error> body. A 200 without <CopyObjectResult> is that
  // condition wearing a success code and must never be read as one.
  if (!body.includes('<CopyObjectResult')) {
    throw new Error(`CopyObject 200 with no CopyObjectResult (error inside a 200): ${body.slice(0, 200)}`);
  }
  return { etag: normalizeEtag(body.match(/<ETag>([\s\S]*?)<\/ETag>/)?.[1]) };
}

/** Test seam: swap the batch delete without reaching S3. */
export type BatchDeleteFn = (bucket: string, keys: string[]) => Promise<{ deleted: number; errors: string[] }>;
let batchDeleteImpl: BatchDeleteFn | null = null;
export function __setBatchDeleteImpl(fn: BatchDeleteFn | null): void { batchDeleteImpl = fn; }

const xmlEscape = (k: string) => k.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
  .replace(/"/g, '&quot;').replace(/'/g, '&apos;');

/**
 * DeleteObjects: up to 1,000 keys in ONE request. The single-object delete the
 * quarantine uses costs a request per key against a per-bucket throttle
 * (DELETE_CONCURRENCY's note), which is why a trash of ~20 M objects could
 * never be emptied one key at a time.
 */
async function deleteObjectsBatch(cfg: S3Cfg, keys: string[]): Promise<{ deleted: number; errors: string[] }> {
  if (!keys.length) return { deleted: 0, errors: [] };
  if (keys.length > 1000) throw new Error(`DeleteObjects takes at most 1000 keys, got ${keys.length}`);
  if (batchDeleteImpl) return batchDeleteImpl(cfg.bucket, keys);
  const aws = await awsClient(cfg);
  const xml = `<?xml version="1.0" encoding="UTF-8"?><Delete><Quiet>true</Quiet>`
    + keys.map((k) => `<Object><Key>${xmlEscape(k)}</Key></Object>`).join('') + `</Delete>`;
  const md5 = createHash('md5').update(xml).digest('base64');
  const res = await aws.fetch(`${cfg.endpoint}/${cfg.bucket}?delete`, {
    method: 'POST',
    headers: { 'content-md5': md5, 'content-type': 'application/xml' },
    body: xml,
  });
  const body = await res.text();
  if (!res.ok) throw new Error(`DeleteObjects HTTP ${res.status}: ${body.slice(0, 200)}`);
  // Quiet mode: the response lists only the keys that FAILED.
  const errors = [...body.matchAll(/<Error>[\s\S]*?<Key>([\s\S]*?)<\/Key>[\s\S]*?<Code>([\s\S]*?)<\/Code>[\s\S]*?<\/Error>/g)]
    .map((m) => `${m[1]}: ${m[2]}`);
  return { deleted: keys.length - errors.length, errors };
}

// ── THE TRASH PURGE ──────────────────────────────────────────────────────────
//
// chunks-trash/ was designed as a one-way door: the sweep MOVES orphans there
// and nothing ever empties it. So the sweep, when it works, frees no bytes at
// all — it relocates them. Measured 2026-09-29: 18.8 TiB in ~19.7 M objects.
//
// What trash protects is exactly one case: a chunk quarantined while a live
// manifest still referenced it (the dedup race; prod 2026-08-08 found 27,866),
// which the reader then serves from trash. Every such chunk is IN THE LIVE SET,
// because the manifest that references it is live. So a trash object whose SHA
// no live manifest references, and which has sat in trash for
// TRASH_PURGE_MIN_AGE_DAYS, protects nothing:
//
//   - a writer never dedups against trash (its HEAD only looks in chunks/), so
//     a NEW reference always lands a fresh copy in chunks/ first;
//   - a manifest published during the purge is re-read before every batch
//     (the same revalidation phase 4 uses), and its SHAs are spared;
//   - archiveTarballReap.ts's premise ("nothing ever purges chunks-trash") is
//     about chunks referenced by the refs it trusts. Those refs are current
//     snap_refs of non-deleted sandboxes, which is precisely the live set.
//
// 7 days. The age floor is belt-and-braces — the live set is what protects a
// referenced chunk — so it only needs to outlast any upload or restore in
// flight by a wide margin. It is also what trash costs in steady state: at
// ~1-2 TiB of new garbage a day (2026-09-29), each day of floor is that much
// storage, so 14 days would have kept ~20 TiB in trash permanently.
// OFF by default: flags.cas_trash_purge_enabled (or PT_CAS_TRASH_PURGE=1).
export const TRASH_PURGE_MIN_AGE_DAYS = 7;
/** The least storage.cas_trash_purge_min_age_days can say: past any upload or restore in flight. */
export const TRASH_PURGE_MIN_AGE_FLOOR_DAYS = 2;
/** The age floor one purge applies. Never below the floor, whatever config says. */
export function clampTrashMinAgeDays(days: number): number {
  return Number.isFinite(days) ? Math.max(TRASH_PURGE_MIN_AGE_FLOOR_DAYS, Math.min(30, Math.floor(days))) : TRASH_PURGE_MIN_AGE_DAYS;
}
const TRASH_PURGE_BATCH = 1000;
export const TRASH_PURGE_REVALIDATE_MS = 60_000;
// Trash shards listed and purged at once. Each holds one listing and at most
// one DeleteObjects in flight, inside the per-bucket request budget.
export const TRASH_PURGE_CONCURRENCY = 16;

async function trashPurgeEnabled(): Promise<boolean> {
  if (process.env.PT_CAS_TRASH_PURGE === '1') return true;
  if (process.env.PT_CAS_TRASH_PURGE === '0') return false;
  try {
    // Lazy: casGC is imported by tests that mock the database module out from
    // under config.ts. An unreadable flag is OFF.
    const { cfgBool } = await import('./config');
    return cfgBool('flags.cas_trash_purge_enabled');
  } catch {
    return false;
  }
}

/** Pure: may this trash object be purged? Exported so the rule is tested directly. */
export function trashPurgeable(
  o: { sha: string; lastModifiedMs: number }, isLive: (sha: string) => boolean, nowMs: number,
  minAgeDays: number = TRASH_PURGE_MIN_AGE_DAYS,
): boolean {
  if (!Number.isFinite(o.lastModifiedMs)) return false; // unknown age: keep
  if (nowMs - o.lastModifiedMs < minAgeDays * 24 * 60 * 60 * 1000) return false;
  return !isLive(o.sha);
}

const MAX_MANIFEST_BYTES = 64 * 1024 * 1024;
const MAX_MANIFEST_ERROR_BYTES = 64 * 1024;
const MANIFEST_READ_TIMEOUT_MS = 30_000;
const MANIFEST_RANGE = `bytes=0-${MAX_MANIFEST_BYTES - 1}`;

function header(response: IncomingMessage, name: string): string | undefined {
  const value = response.headers[name];
  return Array.isArray(value) ? value[0] : value;
}

function destroyResponse(response: IncomingMessage, error?: Error): void {
  if (!response.destroyed) response.destroy(error);
}

async function readNodeResponseText(response: IncomingMessage, timeoutMs: number): Promise<string> {
  const timer = setTimeout(() => destroyResponse(response, new Error(`manifest response timed out after ${timeoutMs}ms`)), timeoutMs);
  const chunks: Buffer[] = [];
  let total = 0;
  let complete = false;
  try {
    for await (const raw of response) {
      const chunk = Buffer.isBuffer(raw) ? raw : Buffer.from(raw);
      total += chunk.byteLength;
      if (total > MAX_MANIFEST_ERROR_BYTES) {
        throw new Error(`manifest error body exceeds ${MAX_MANIFEST_ERROR_BYTES} bytes`);
      }
      chunks.push(chunk);
    }
    complete = true;
    return Buffer.concat(chunks).toString('utf8');
  } finally {
    clearTimeout(timer);
    if (!complete) destroyResponse(response);
  }
}

function requestManifest(url: string, timeoutMs: number): Promise<IncomingMessage> {
  return new Promise((resolve, reject) => {
    const target = new URL(url);
    const request = target.protocol === 'https:' ? httpsRequest : target.protocol === 'http:' ? httpRequest : null;
    if (!request) {
      reject(new Error(`unsupported manifest URL protocol ${target.protocol}`));
      return;
    }
    let settled = false;
    const req = request(target, {
      method: 'GET',
      headers: { range: MANIFEST_RANGE },
      // Keep the reader's requested high-water mark small; the copy below
      // independently rejects any chunk that would exceed the fixed body cap.
      highWaterMark: 64 * 1024,
    } as any, (response) => {
      clearTimeout(timer);
      // A response that lands after the timer already rejected (a race, or a
      // slow origin that answers just after we gave up): drop it rather than
      // resolving a promise that has already settled and leaking the socket.
      if (settled) { destroyResponse(response); return; }
      settled = true;
      resolve(response);
    });
    // Bun 1.3.14's node:http does NOT emit 'error' when a ClientRequest is
    // destroyed with an error while still waiting on a response — only
    // 'close'/'abort' fire (measured; Bun 1.4.2 is not known to differ, but
    // this function must not depend on that event either way). Relying on
    // req.once('error', ...) alone left a request to a stalled origin hung
    // forever even though this timer fired and destroyed it. Settle the
    // promise HERE, synchronously with the timer, and let destroy() below
    // just be cleanup rather than the thing this depends on.
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      reject(new Error(`manifest request timed out after ${timeoutMs}ms`));
      req.destroy();
    }, timeoutMs);
    req.once('error', (error) => {
      clearTimeout(timer);
      if (settled) return;
      settled = true;
      reject(error);
    });
    req.end();
  });
}

function manifestLength(response: IncomingMessage): number {
  if (response.statusCode !== 206) throw new Error(`manifest range response was ${response.statusCode ?? 0}, expected 206`);
  if (header(response, 'transfer-encoding')) throw new Error('manifest range response must not use Transfer-Encoding');
  const match = /^bytes 0-(\d+)\/(\d+)$/.exec(header(response, 'content-range') ?? '');
  if (!match) throw new Error('manifest range response has invalid Content-Range');
  const end = Number(match[1]);
  const total = Number(match[2]);
  if (!Number.isSafeInteger(end) || !Number.isSafeInteger(total) || total < 1 || end !== total - 1 || total > MAX_MANIFEST_BYTES) {
    throw new Error(`manifest range response has invalid size ${match[2]}`);
  }
  const length = end + 1;
  const contentLength = header(response, 'content-length');
  if (!contentLength || !/^\d+$/.test(contentLength) || Number(contentLength) !== length) {
    throw new Error('manifest range response requires matching Content-Length');
  }
  return length;
}

async function readManifestBytes(response: IncomingMessage, length: number, timeoutMs: number): Promise<Uint8Array> {
  const timer = setTimeout(() => destroyResponse(response, new Error(`manifest response timed out after ${timeoutMs}ms`)), timeoutMs);
  const bytes = new Uint8Array(length);
  let offset = 0;
  let complete = false;
  try {
    for await (const raw of response) {
      const chunk = Buffer.isBuffer(raw) ? raw : Buffer.from(raw);
      if (chunk.byteLength > length - offset) throw new Error(`manifest range response exceeds ${length} bytes`);
      bytes.set(chunk, offset);
      offset += chunk.byteLength;
    }
    complete = true;
    if (offset !== length) throw new Error(`manifest range response truncated at ${offset} bytes`);
    return bytes;
  } catch (error) {
    if (error instanceof Error && (error.message.startsWith('manifest range response exceeds') || /timed out/i.test(error.message))) throw error;
    throw new Error(`manifest range response truncated at ${offset} bytes`);
  } finally {
    clearTimeout(timer);
    if (!complete) destroyResponse(response);
  }
}

/**
 * Read one complete manifest without retaining an unbounded native response.
 * A strict S3 range response is copied into one capped buffer, then decoded for
 * the live-set parser. Unexpected framing fails the sweep closed.
 */
export async function readManifestText(client: any, key: string, timeoutMs = MANIFEST_READ_TIMEOUT_MS): Promise<string> {
  // Bounded and fail-closed: a fixed byte-range request, a strict check of
  // the 206/Content-Range/Content-Length framing, and a copy into one capped
  // buffer. Any response that does not fit that contract — wrong status,
  // missing or mismatched framing, truncation, or overflow — throws instead
  // of being materialized.
  const url = client.file(key).presign({ method: 'GET', expiresIn: 60 });
  const response = await requestManifest(url, timeoutMs);
  if (response.statusCode !== 206) {
    if ((response.statusCode ?? 0) >= 400) {
      const detail = await readNodeResponseText(response, timeoutMs).catch((error) => error instanceof Error ? error.message : '');
      // The status travels in the message: transientS3Err() decides retry-vs-
      // abort from the text alone, and Scaleway's 500 body is the bare phrase
      // "an unexpected error has occurred" with nothing in it to match.
      throw new Error(`manifest GET ${response.statusCode ?? 0}${detail ? `: ${detail}` : ''}`);
    }
    destroyResponse(response);
    throw new Error(`manifest range response was ${response.statusCode ?? 0}, expected 206`);
  }
  let length: number;
  try {
    length = manifestLength(response);
  } catch (error) {
    destroyResponse(response);
    throw error;
  }
  return new TextDecoder().decode(await readManifestBytes(response, length, timeoutMs));
}

export const MANIFEST_READ_ATTEMPTS = 6;
// Live-manifest reads in flight during the fill. Each is a bounded (64 MiB cap,
// typically 1-4 MB) body, and memory is checked before every one.
export const MANIFEST_FILL_CONCURRENCY = 16;
/** New manifests one revalidation reads at once (the chunk pass's batches all wait on it). */
export const REVALIDATE_READ_CONCURRENCY = 8;
let revalidateReadConcurrency = REVALIDATE_READ_CONCURRENCY;
/** Test seam (null = the default). */
export function __setRevalidateReadConcurrency(n: number | null): void { revalidateReadConcurrency = n ?? REVALIDATE_READ_CONCURRENCY; }
let manifestFillConcurrency = MANIFEST_FILL_CONCURRENCY;
// Manifests the fill may set aside after exhausting their retries, to re-read
// one at a time once it drains. One more failure than this aborts on the spot,
// so a bucket-wide outage still stops in minutes, not after 80 k timeouts.
export const MANIFEST_DEFER_MAX = 32;
/** Test seam: how many manifest reads the fill keeps in flight. */
export function __setManifestFillConcurrency(n: number | null): void { manifestFillConcurrency = n ?? MANIFEST_FILL_CONCURRENCY; }

/**
 * readManifestText, with the persistence a multi-hour job owes each request.
 *
 * PROD 2026-09-17 04:13Z: sweep number 31,7xx of the night's manifests, one
 * GET answered 500 "an unexpected error has occurred", and the sweep aborted
 * fail-closed with nothing deleted — correct for a manifest we truly cannot
 * read, and the wrong answer for an object store that hiccupped once in 30k
 * requests. Yesterday's run had already stood down on memory; the fleet had
 * gone two nights without reclaiming a chunk, and the same odds apply to
 * every night after. Fail-closed is the contract; it is not a reason to give
 * up on the first try.
 *
 * Retries ONLY what transientS3Err() and the connection layer classify as
 * transient (5xx, throttling, timeouts, resets). NoSuchKey and AccessDenied
 * still throw on the first answer: a manifest that is gone or forbidden does
 * not come back with patience, and the sweep must not spend 7 s learning that
 * for each of them.
 */
export async function readManifestTextWithRetry(
  client: any, key: string,
  opts: { attempts?: number; timeoutMs?: number; sleep?: (ms: number) => Promise<unknown>; onRetry?: (attempt: number, msg: string) => void } = {},
): Promise<string> {
  const attempts = Math.max(1, opts.attempts ?? MANIFEST_READ_ATTEMPTS);
  const sleep = opts.sleep ?? ((ms: number) => Bun.sleep(ms));
  for (let attempt = 1; ; attempt++) {
    try {
      return await readManifestText(client, key, opts.timeoutMs);
    } catch (e: any) {
      const msg = String(e?.message ?? e);
      if (attempt >= attempts || !(transientS3Err(msg) || transientConnErr(msg))) throw e;
      opts.onRetry?.(attempt, msg);
      await sleep(1000 * 2 ** (attempt - 1)); // 1, 2, 4, 8, 16 s: 31 s worst case per manifest
    }
  }
}

// THE live-manifest set, shared by both sweeps. This used to exist twice —
// here and inline in the /internal/gc/chunk-manifests route — under a comment
// asserting the two predicates were identical. They now differ on purpose, so
// they get one definition rather than a comment promising they match.
//
// bucket is null for template manifests (→ default bucket).
//
// pinLocal answers "must a HOST keep these chunks on its disk?", and only the
// host sweep reads it:
//
//   S3 sweep (below)      — ignores pinLocal and protects EVERY entry. S3 is
//                           the backing store; a wrong delete is permanent
//                           loss of a template or snapshot.
//   host sweep (gc.go)    — keeps only pinLocal entries. Its chunk dir is a
//                           cache in front of S3 (materialize.go: "correctness
//                           comes from S3"), so a wrong delete is a re-fetch.
//
// For an identified host, a sandbox snapshot pins only on its current host or
// on a host with a replica of the current snap_version. Every other host can
// re-fetch those chunks from S3 if it later becomes responsible for the box.
// Unknown identity deliberately falls back to pinning every non-archived snap.
//
// ARCHIVED sandboxes are the one class with no local presence even on those
// hosts: archiving uploads the chunks and deletes the VM dir. Pinning them
// locally anyway meant archiving freed a VM dir and left the same bytes in
// cas-chunks forever: 1976 GiB of a 5.57 TiB host, measured on prod node-1.
// Exactly 'archived' is unpinned; 'archiving' is mid-upload and stays pinned on
// the host currently serving it.
//
// publishedAt answers "when did this reference last change?", and only the
// phase-4 revalidation reads it. A snap manifest can be REPUBLISHED at a key
// the sweep already saw — generation-unique keys make that rare on current
// agents, but the fleet rolls independently and an older agent rewriting a
// stable key must not become invisible. `snap_refs_uploaded_at` is stamped on
// every snap-refs publish, so it catches the same-key case that comparing key
// sets alone would miss — and it would miss it in the DATA-LOSS direction.
// Templates are written once per id (a rebuild mints a new id and renames the
// old row `__deleted_`), so for them a new key IS the new reference and this
// stays null.
export type LiveManifest = {
  bucket: string | null; key: string; pinLocal: boolean;
  // 'template' is written ONCE per id — a rebuild mints a new id and renames
  // the old row `__deleted_` — so for it the key IS the identity and a key
  // the sweep has already read cannot have changed underneath it. 'snap' can
  // be republished at a key that is already in the set, which is why it needs
  // a timestamp and the template does not.
  kind: 'template' | 'snap';
  publishedAt: number | null;
};

/**
 * Resolve the host identity that may narrow a local CAS sweep.
 *
 * Only the authenticated AuthCtx is accepted. Headers, query parameters and
 * request bodies are deliberately irrelevant: letting a caller choose another
 * host would turn a cache-reclamation hint into an under-pinning primitive.
 * An admin credential, bootstrap token, or legacy/unparseable host key has no
 * reliable host identity, so callers pass null and retain the old conservative
 * behaviour of pinning every non-archived sandbox snapshot.
 */
export function localGcHostId(auth: {
  role?: string | null;
  hostId?: string | null;
  hostIdSource?: string | null;
} | null | undefined): string | null {
  if (auth?.role !== 'host' || auth.hostIdSource !== 'binding') return null;
  const hostId = auth.hostId?.trim();
  return hostId || null;
}

/**
 * On a host cordoned for disk_pressure, a stopped sandbox that has been idle
 * this long and whose CURRENT stop is fully in S3 no longer pins its snapshot
 * chunks locally. The chunk store is a cache (every local chunk is written
 * after its S3 PUT) and it is the disk: node-6 carried 4.5 TB of chunks for
 * 1,500 stopped sandboxes on 2026-09-16 and crossed the 90 % floor while the
 * evictor, the re-push and the rebalancer could only shuffle bytes. A resume
 * of an unpinned box re-fetches through the regional cache — slower, correct.
 */
export const DISK_PRESSURE_UNPIN_IDLE_HOURS = 2;

export async function liveManifestKeys(requestingHostId?: string | null): Promise<LiveManifest[]> {
  const hostId = requestingHostId?.trim() || null;
  return buildLiveSet(await readLiveSet(), hostId, await replicasHeldBy(hostId));
}

/**
 * The live set for one host's local sweep, sharing an in-flight read with any
 * other host asking at the same moment.
 *
 * A template delete enqueues cas.gc on every ready host at once, so the whole
 * fleet asks for this list in the same second. Each answer is a full scan of
 * every snapshotted sandbox (prod 2026-10-14: 69,780 rows, ~140k manifests,
 * ~18 MB of JSON), and five of them at once on an already-busy database ran
 * into the 30 s statement timeout together: every host's sweep aborted with
 * "fetch live-manifest list from CP", once per delete. The rows do not depend
 * on who is asking, only pinLocal does, so one read serves them all.
 *
 * Only the host route shares. A caller that joins a read already under way
 * gets rows from slightly before it asked; the host sweep tolerates that by
 * construction, since it walks its disk for tens of seconds after this list
 * is taken, never sweeps a chunk younger than its safety window, and a wrong
 * local delete is a re-fetch from S3. The S3 sweep keeps its own fresh read
 * through liveManifestKeys(), where a stale set would be permanent loss.
 */
export async function liveManifestKeysForHost(requestingHostId: string | null): Promise<LiveManifest[]> {
  const hostId = requestingHostId?.trim() || null;
  if (!sharedLiveSetRead) {
    sharedLiveSetRead = readLiveSet().finally(() => { sharedLiveSetRead = null; });
  }
  const [rows, replicas] = await Promise.all([sharedLiveSetRead, replicasHeldBy(hostId)]);
  return buildLiveSet(rows, hostId, replicas);
}

let sharedLiveSetRead: Promise<LiveSetRows> | null = null;

type LiveSnapRow = {
  id: string; host_id: string | null; state: string; snap_version: string | null;
  bucket: string | null; rootfs: string | null; mem: string | null;
  idle_in_s3: boolean; published_at: string | Date | null;
};
type LiveSetRows = {
  tpls: Array<{ key: string; hot: boolean | null }>;
  snaps: LiveSnapRow[];
  diskPressureHosts: Set<string>;
  /** The database's now() in the transaction that read `snaps` (see liveManifestKeysSince). */
  readAt: string;
};

async function readLiveSet(since: string | null = null): Promise<LiveSetRows> {
  // Region-scoped. A template built in another region has its manifest in THAT
  // region's bucket, so this CP can neither read it nor is it responsible for
  // the chunks it references (unless a ready copy of it lives in this CP's
  // bucket: see liveTemplates). Without this filter the sweep tries to fetch a
  // US manifest key out of the EU bucket, 404s, and — being fail-closed —
  // ABORTS THE ENTIRE FLEET-WIDE SWEEP, permanently, from the day the first US
  // template exists. No-op today: regionScope() is `true` until PT_REGION is set.
  // PT_REGION IS ALREADY SET in both prod and dev (eu-west), so this filter is
  // ACTIVE — not dormant. It matches everything today only because every host
  // and sandbox sits in an eu-west datacenter.
  //
  // A NULL or empty region MUST be treated as ours. This is a GC live set: an
  // over-inclusive set merely fails to reclaim something, while an
  // under-inclusive one DELETES DATA. `'' = ANY(ARRAY[...])` is false, so
  // without this clause an unregioned row drops out of the live set and the S3
  // sweep frees its chunks — permanently, because for an ARCHIVED sandbox S3 is
  // the only copy.
  //
  // Not hypothetical: prod carries sbx_01KYK6HNFFXRJR0ZGWZY6XR26C, archived,
  // region '', WITH snap refs. Caught before this shipped. Fail-open here is
  // the same discipline the rest of the module already applies (the non-empty
  // guard, the 48h safety window, the abort on any unreadable manifest).
  const dcs = myDatacenters();
  // The read's clock, on the database, taken BEFORE it: the sweep's next delta
  // read starts from here (liveSnapsSince), and an earlier start only reads more.
  const [clock] = (await sql`SELECT now()::text AS t`) as any[];
  const readAt = String(clock?.t ?? '');
  // null is intentionally the compatibility/fail-closed mode. S3 callers omit
  // the argument and therefore keep the global live set exactly as before;
  // hosts whose authenticated identity is unavailable also over-pin rather
  // than risk sweeping chunks they may still be serving.
  const tpls = (await liveTemplates(sql, dcs, s3Cfg()?.bucket ?? null)) as any[];
  // Host-independent on purpose, so one read can serve every host
  // (liveManifestKeysForHost). Whether a row pins on a GIVEN host is decided
  // in snapPinsLocal() from the facts selected here.
  //
  // In physical order, not through an index. This reads every live snapshotted
  // sandbox (prod 2026-11-03: 66,849 of 221k rows), and with random_page_cost
  // 1.1 the planner walks sandboxes_created_idx instead, fetching the heap in
  // created_at order, page after page out of order: ~29 s, so a host's
  // POST /internal/gc/chunk-manifests answered 503 at ~35 s on 15 of 34 calls
  // in a day, each re-sent by the read hedge at 5 s. The same read in heap
  // order (sequential or bitmap scan) took 3.4 s (read-only EXPLAIN ANALYZE).
  // SET LOCAL holds for this one transaction only.
  const pressuredHosts = async () => new Set(((await sql`
    SELECT id FROM hosts
     WHERE (metadata->>'cordoned') = 'true'
       AND (metadata->>'cordonReason') = 'disk_pressure'`) as any[]).map((h) => h.id as string));
  if (since !== null) {
    const delta = (await liveSnapsSince(sql, since, dcs)) as any[];
    return { tpls, snaps: delta, diskPressureHosts: await pressuredHosts(), readAt };
  }
  const snaps = (await sql.begin(async (tx: any) => {
    await tx`SET LOCAL enable_indexscan = off`;
    return tx`
    SELECT s.id, s.host_id, s.state, s.snap_version::text AS snap_version,
           snap_refs_bucket AS bucket, snap_refs_rootfs_key AS rootfs, snap_refs_mem_key AS mem,
           (s.state = 'stopped'
            AND s.stopped_at IS NOT NULL AND s.snap_refs_uploaded_at >= s.stopped_at
            AND COALESCE(s.last_activity_at, s.stopped_at) < now() - make_interval(hours => ${DISK_PRESSURE_UNPIN_IDLE_HOURS})
           ) IS TRUE AS idle_in_s3,
           snap_refs_uploaded_at AS published_at
      FROM sandboxes s
     WHERE s.deleted_at IS NULL
       AND (s.snap_refs_rootfs_key IS NOT NULL OR s.snap_refs_mem_key IS NOT NULL)
       AND (${dcs === null} OR s.region IS NULL OR s.region = ''
            OR s.region = ANY(${dcs ?? []}::text[]))`;
  })) as any[];
  return { tpls, snaps, diskPressureHosts: await pressuredHosts(), readAt };
}

/**
 * The live set's templates, as seen by the control plane that sweeps `bucket`
 * for the datacenters `dcs` (null = every region, as on a single-region CP).
 *
 * Two kinds of template keep their chunks in that bucket, and both are roots:
 *
 *   - one BUILT here: its region is one of `dcs` (or unset, which fails open);
 *   - a COPY of one built elsewhere: replicateTemplate() wrote its manifest and
 *     chunks into this bucket at the same keys and marked its template_regions
 *     row `ready` with `bucket` naming where they went. Leaving these out let
 *     the sweep of that bucket quarantine, and the purge then delete, chunks a
 *     ready copy needed. Only `ready`: a copy in flight has no manifest here to
 *     read yet, and its chunks are young (written or claimed by the copy).
 *
 * The soft-delete rename appends `__deleted_<id>` (api/templates.ts). The
 * match is literal: under LIKE, `_` is any one character, so `NOT LIKE
 * '%__deleted%'` also dropped every live template named like `app-deleted-x`.
 *
 * Exported with its scope as arguments so the tests run this exact query.
 */
export function liveTemplates(q: any, dcs: string[] | null, bucket: string | null) {
  return q`
    SELECT t.manifest_s3_key AS key,
           (t.state = 'building'
            OR COALESCE(t.last_used_at, t.created_at) >= now() - make_interval(hours => ${templateHotHours()})) AS hot
      FROM templates t
     WHERE t.manifest_s3_key IS NOT NULL AND t.state IN ('ready','building')
       AND strpos(t.name, '__deleted') = 0
       AND (${dcs === null} OR t.region IS NULL OR t.region = ''
            OR t.region = ANY(${dcs ?? []}::text[])
            OR EXISTS (SELECT 1 FROM template_regions tr
                        WHERE tr.template_id = t.id AND tr.state = 'ready'
                          AND tr.bucket = ${bucket}::text))`;
}

/**
 * The sweep's revalidation, between its full reads: only the snapshots
 * published since its previous read. Its select list and every filter are the
 * full read's (readLiveSet); the one addition is the stamp, served by
 * sandboxes_snap_refs_uploaded_idx, whose predicate this WHERE repeats
 * literally so the planner can use it.
 *
 * Why it is safe to skip a row stamped earlier. The only writer of the snap-ref
 * keys (POST /internal/hosts/:id/sandboxes/:sbx/snap-refs, api/hosts.ts) sets
 * snap_refs_uploaded_at = NOW() in the same UPDATE, on the database's clock,
 * and nothing un-deletes a sandbox or moves its region. So a row stamped before
 * `since` was visible, with those keys, to the read that set `since` - unless
 * its transaction began before that read and committed after it, which the
 * REVALIDATE_DELTA_SLACK_MIN look-back covers. A row with keys and NO stamp is
 * always read (prod has none; isNewReference treats them as new anyway).
 * The sweep still reads in full every REVALIDATE_FULL_EVERY_MS, so a writer
 * added later that breaks this rule is caught within that bound.
 */
export function liveSnapsSince(q: any, since: string, dcs: string[] | null) {
  return q`
    SELECT s.id, s.host_id, s.state, s.snap_version::text AS snap_version,
           snap_refs_bucket AS bucket, snap_refs_rootfs_key AS rootfs, snap_refs_mem_key AS mem,
           (s.state = 'stopped'
            AND s.stopped_at IS NOT NULL AND s.snap_refs_uploaded_at >= s.stopped_at
            AND COALESCE(s.last_activity_at, s.stopped_at) < now() - make_interval(hours => ${DISK_PRESSURE_UNPIN_IDLE_HOURS})
           ) IS TRUE AS idle_in_s3,
           snap_refs_uploaded_at AS published_at
      FROM sandboxes s
     WHERE s.deleted_at IS NULL
       AND (s.snap_refs_rootfs_key IS NOT NULL OR s.snap_refs_mem_key IS NOT NULL)
       AND (s.snap_refs_uploaded_at >= ${since}::timestamptz - make_interval(mins => ${REVALIDATE_DELTA_SLACK_MIN})
            OR s.snap_refs_uploaded_at IS NULL)
       AND (${dcs === null} OR s.region IS NULL OR s.region = ''
            OR s.region = ANY(${dcs ?? []}::text[]))`;
}

/**
 * How often the S3 sweep's revalidation reads the whole live set; between
 * those it reads only what was published since its previous read
 * (liveSnapsSince).
 *
 * Prod 2026-11-05: the sweep revalidates before every 500-key batch (~21 s)
 * and every revalidation was a full read - a sequential scan of the 381 MB
 * sandboxes heap, 1.5-8 s each, 28 in ten minutes. That was 209k of the
 * database's ~280k disk block reads a minute (pg_statio, 60 s delta), for the
 * sweep's whole 04:09-17:09 UTC window. The per-batch cadence stays: it is what
 * keeps a manifest published mid-sweep from losing its chunks to the
 * quarantine (casGC.revalidate.test.ts, 2026-08-08). Only its cost changes.
 */
export const REVALIDATE_FULL_EVERY_MS = 10 * 60_000;
/** How far before the previous read a delta read starts: covers a publish whose transaction straddled it. */
export const REVALIDATE_DELTA_SLACK_MIN = 10;
/** How long the chunk pass's shard workers share one finished revalidation before a batch asks for a new one. */
export const REVALIDATE_REUSE_MS = 5_000;
let revalidateReuseMs = REVALIDATE_REUSE_MS;
/** Test seam: how long shard workers share a finished revalidation (null = the default). */
export function __setRevalidateReuseMs(n: number | null): void { revalidateReuseMs = n ?? REVALIDATE_REUSE_MS; }
let shardWorkersOverride: number | null = null;
/** Test seam: shard workers regardless of storage.cas_sweep_shard_workers (null = read the knob). */
export function __setSweepShardWorkers(n: number | null): void { shardWorkersOverride = n; }
let copyCeilingOverride: (() => number) | null = null;
/** Test seam: the copy concurrency each batch reads (null = read the knob). */
export function __setCopyCeilingRead(fn: (() => number) | null): void { copyCeilingOverride = fn; }
let autothrottleOverride: boolean | null = null;
/** Test seam: the self-throttle regardless of storage.cas_sweep_autothrottle (null = read the knob). */
export function __setSweepAutothrottle(v: boolean | null): void { autothrottleOverride = v; }

/** Full or delta, for the sweep's next revalidation. Pure, for the tests. */
export function revalidationMode(lastFullMs: number, nowMs: number): 'full' | 'delta' {
  return nowMs - lastFullMs >= REVALIDATE_FULL_EVERY_MS ? 'full' : 'delta';
}

/** liveManifestKeys() for the S3 sweep, with the database time of the read. */
export async function liveManifestKeysClocked(): Promise<{ manifests: LiveManifest[]; readAt: string }> {
  const rows = await readLiveSet();
  return { manifests: buildLiveSet(rows, null, new Map()), readAt: rows.readAt };
}

/** The snapshots published since `since` (a previous read's readAt) plus every template. */
export async function liveManifestKeysSince(since: string): Promise<{ manifests: LiveManifest[]; readAt: string }> {
  const rows = await readLiveSet(since);
  return { manifests: buildLiveSet(rows, null, new Map()), readAt: rows.readAt };
}

/** sandbox id → snap_version of every replica the host holds. Empty for an unidentified host. */
async function replicasHeldBy(hostId: string | null): Promise<Map<string, string>> {
  if (hostId === null) return new Map();
  const rows = (await sql`
    SELECT sandbox_id, snap_version::text AS snap_version
      FROM sandbox_replicas
     WHERE host_id = ${hostId}`) as any[];
  return new Map(rows.map((r) => [r.sandbox_id, r.snap_version]));
}

/**
 * Must THIS host keep a snapshot's chunks on its disk? Ordered exactly as the
 * rules read in the comment above LiveManifest: archived never, an unknown host
 * always, the owning host unless it is under disk pressure and the box is idle
 * with its stop fully in S3, otherwise only a host holding a replica of the
 * current snap_version.
 */
function snapPinsLocal(
  s: LiveSnapRow, hostId: string | null, diskPressureHosts: Set<string>, replicas: Map<string, string>,
): boolean {
  if (s.state === 'archived') return false;
  if (hostId === null) return true;
  if (s.host_id === hostId) return !(s.idle_in_s3 && diskPressureHosts.has(hostId));
  const held = replicas.get(s.id);
  return held !== undefined && s.snap_version !== null && held === s.snap_version;
}

function buildLiveSet(rows: LiveSetRows, hostId: string | null, replicas: Map<string, string>): LiveManifest[] {
  const out: LiveManifest[] = [];
  for (const t of rows.tpls) out.push({ bucket: null, key: t.key, pinLocal: t.hot !== false, kind: 'template', publishedAt: null });
  for (const s of rows.snaps) {
    const pinLocal = snapPinsLocal(s, hostId, rows.diskPressureHosts, replicas);
    // An unparseable/absent timestamp becomes null, which the revalidation
    // treats as "cannot prove it is unchanged" and re-reads. Over-reading a
    // manifest costs one GET; under-reading it deletes data.
    const at = s.published_at ? new Date(s.published_at).getTime() : NaN;
    const publishedAt = Number.isFinite(at) ? at : null;
    if (s.rootfs) out.push({ bucket: s.bucket ?? null, key: s.rootfs, pinLocal, kind: 'snap', publishedAt });
    if (s.mem) out.push({ bucket: s.bucket ?? null, key: s.mem, pinLocal, kind: 'snap', publishedAt });
  }
  return out;
}

/**
 * Must phase 4 re-read this manifest, or are its SHAs already in the live set?
 *
 * Pure, and separate from the closure that uses it, because it is the whole
 * correctness of the revalidation in four lines and both of its answers are
 * expensive to get wrong: a false "new" re-reads a manifest for nothing (one
 * GET), a false "seen" leaves the sweep deleting chunks something started
 * referencing while it ran.
 *
 * A template is identified by its key — written once per id, a rebuild mints a
 * new id — so a key already read cannot have changed underneath us.
 *
 * A snapshot can be republished AT A KEY ALREADY IN THE SET. Current agents
 * write generation-unique snap keys, but the fleet rolls independently and an
 * older agent rewriting a stable key must not become invisible, so the answer
 * comes from `snap_refs_uploaded_at` rather than from the key. If that stamp is
 * missing we cannot prove anything and re-read: prod carries zero such rows
 * (3,001 snap rows, 0 null, measured 2026-08-19), so the safe answer is also
 * the free one.
 */
export function isNewReference(
  m: { key: string; kind: 'template' | 'snap'; publishedAt: number | null },
  ingested: Map<string, number | null>,
): boolean {
  if (!ingested.has(m.key)) return true;
  if (m.kind === 'template') return false;
  if (m.publishedAt === null) return true;
  return ingested.get(m.key) !== m.publishedAt;
}

const transientS3Err = (msg: string) =>
  /rate limit|throttl|timeout|temporar|503|500|reset/i.test(msg);
// The connection failing under the request rather than S3 answering: same
// remedy, a short wait and another try.
const transientConnErr = (msg: string) =>
  /ECONNRESET|ECONNREFUSED|EPIPE|ETIMEDOUT|EAI_AGAIN|socket hang up|timed out|502|504/i.test(msg);

/**
 * May this sweep move chunks into the quarantine namespace yet?
 *
 * The quarantine is only half a mechanism. Moving a chunk to chunks-trash/ is
 * safe BECAUSE a reader that still needs it looks there and finds it
 * (cas/materialize.go, "served from quarantine"). That reader ships in the
 * host-agent, on its own rollout, days after the control plane that sweeps.
 * Between the two the sweep is not reversible at all: a chunk it misjudges is,
 * for every host on the old binary, exactly as gone as if it had been deleted —
 * the failure the quarantine was built to remove.
 *
 * Nothing checked. The ordering held in prod on 2026-08-07 because a person
 * remembered it, and the same person's runbook opens with "after the host
 * rollout". A precondition that only a human enforces is one a new host
 * install, a rollback, or a second region will eventually violate quietly. So
 * it becomes a gate, on the same wire-version channel the org-secret datapath
 * already uses (hosts.secret_policy_v).
 *
 * Fail CLOSED, and note WHICH hosts: not knowing what the fleet can read is not
 * a licence to move data out from under it.
 */
export async function fleetCanReadQuarantine(): Promise<QuarantineGate> {
  try {
    const rows = (await sql`
      SELECT id, agent_version, cas_trash_v
        FROM hosts
       WHERE state = ANY(${[...QUARANTINE_READER_STATES]}::text[])`) as any[];
    return quarantineGate(rows.map(r => ({
      id: r.id, agentVersion: r.agent_version, casTrashV: r.cas_trash_v,
    })));
  } catch (e: any) {
    return { ok: false, reason: `host capability query failed (abort): ${e?.message ?? e}` };
  }
}

/** Exactly the columns the decision needs — nothing else is read. */
export type QuarantineReaderRow = { id: string; agentVersion: string | null; casTrashV: number | null };
export type QuarantineGate = { ok: boolean; reason?: string };

/**
 * The policy half, pure, over the rows fleetCanReadQuarantine() fetched. Split
 * out for the same reason orgSecrets/lease.ts splits hostLeaseGate from its
 * query: this is a safety decision, so it should be testable by stating a fleet
 * rather than by arranging one.
 */
export function quarantineGate(rows: QuarantineReaderRow[]): QuarantineGate {
  // An empty fleet is not a green light. Either every host is down — in which
  // case there is no hurry to reclaim — or this CP cannot see the fleet, and
  // that is the state in which it is least entitled to move anything.
  if (rows.length === 0) return { ok: false, reason: 'no ready/draining hosts — refusing to quarantine' };
  const lagging = rows.filter(h => (h.casTrashV ?? 0) < CAS_TRASH_WIRE_VERSION);
  if (lagging.length === 0) return { ok: true };
  // Name the hosts. A refusal an operator cannot act on just becomes noise they
  // learn to skip, and the action here is specific: roll THESE boxes.
  const named = lagging.slice(0, 5)
    .map(h => `${h.id}(v${h.casTrashV ?? 0}, agent ${h.agentVersion ?? '?'})`).join(', ');
  return {
    ok: false,
    reason: `${lagging.length} of ${rows.length} hosts cannot read the quarantine namespace `
      + `(need casTrashV>=${CAS_TRASH_WIRE_VERSION}): ${named}${lagging.length > 5 ? ', …' : ''}`
      + ' — roll the host-agent before sweeping',
  };
}

/** Where a chunk key's quarantined twin lives. */
// Release a large typed array's memory now rather than whenever the collector
// next runs: the sweep's memory guard reads the cgroup, which counts a dead
// 2 GiB buffer exactly like a live one. No-op where transfer() is missing.
function detach(a: BigUint64Array): void {
  try { (a.buffer as any).transfer?.(0); } catch { /* already detached */ }
}

// ShaPrefixSet keeps u64 prefixes as (hi, lo) u32 pairs in a little-endian view.
if (new Uint8Array(new Uint32Array([1]).buffer)[0] !== 1) {
  throw new Error('ShaPrefixSet assumes a little-endian host');
}
let PREFIX_HI = 0, PREFIX_LO = 0;
const cmp = (ah: number, al: number, bh: number, bl: number): number =>
  ah !== bh ? (ah < bh ? -1 : 1) : al !== bl ? (al < bl ? -1 : 1) : 0;

/**
 * Membership set for hex chunk SHAs, held as sorted 64-bit prefixes.
 *
 * WHY THIS EXISTS — measured, prod 2026-08-15. The live set was
 * `new Set<string>()`, one JS string per live chunk. At 5,462,413 live chunks
 * that is roughly 765 MB of strings before hash-table overhead. The sweep
 * reached rss=3.02 GB at 15:46:04Z and selfHeal's HANDOVER_FRACTION (0.50 of
 * the 6 GB cgroup limit = 3.0 GB) swapped the colour out from under it: 3h46m
 * of work discarded, the lease expired, ~363 GiB left unreclaimed.
 *
 * The bug was not the memory alone, it was TWO LIMITS FOR ONE RESOURCE. This
 * sweep's own stand-down is memAbortPolicy's 0.75 x 6 GB = 4.5 GiB, so it was
 * built expecting headroom it could never have — the guard protecting the CP
 * always fired 1.5 GB earlier. A stand-down logs why and releases the lease; a
 * handover just kills the work. The stricter mechanism silently won.
 *
 * Raising the handover is the wrong repair: it exists to swap BEFORE the 6 GB
 * cgroup kill, and an OOM loses in-flight work without draining. So the sweep
 * is made to fit instead — 8 bytes per SHA instead of ~140, about 44 MB at
 * today's chunk count.
 *
 * SAFETY — the only property that matters, since this decides what gets
 * deleted. A 64-bit prefix can collide, and the direction of that error is
 * safe by construction: a live chunk's own prefix is always present, so has()
 * can never return false for something live, and NO LIVE CHUNK CAN BE DELETED.
 * A collision can only make an ORPHAN look live, which keeps it — less
 * reclaim, never data loss. At 5.46 M entries the birthday probability of even
 * one collision in a sweep is ~8e-7.
 *
 * Anything that is not exactly 64 lowercase hex chars goes to a string
 * fallback rather than being dropped, so behaviour is identical to the Set for
 * malformed input instead of risking a live chunk being unmatched.
 */
export class ShaPrefixSet {
  // [0, n) of buf is the set: sorted, distinct. New prefixes queue in `pend`
  // and are merged in by flush(); see flush() for why the buffer never doubles.
  //
  // Every loop here reads the arrays through Uint32 views, never as BigInt: a
  // u64 above 2^53 read out of a BigUint64Array is a fresh heap BigInt, so one
  // merge pass over 150 M entries allocated gigabytes of them, and the old
  // prefix() built ~32 per SHA added. Element i is (lo = u32[2i], hi = u32[2i+1])
  // on the little-endian hosts this runs on; only sort() and sortedPrefixes()
  // see the u64s, and sort() is native.
  private buf = new BigUint64Array(1 << 16);
  private w = new Uint32Array(this.buf.buffer);
  private n = 0;
  private pend = new BigUint64Array(1 << 16);
  private pw = new Uint32Array(this.pend.buffer);
  private k = 0;
  private sealedAt = -1;
  /** Non-hex or wrong-length SHAs — expected empty; keeps exact Set parity. */
  private readonly odd = new Set<string>();

  /** Bytes this structure holds for its entries — the number the sweep's memory
   *  budget actually pays. Deterministic (the backing arrays' lengths), unlike an
   *  RSS delta, which is whatever the allocator and the collector were doing at
   *  the moment of measurement. */
  get byteLength(): number { return this.buf.byteLength + this.pend.byteLength; }

  // The first 16 hex chars as two u32s, into PREFIX_HI / PREFIX_LO; false for
  // anything that is not 64 hex chars.
  private static prefix(sha: string): boolean {
    if (sha.length !== 64) return false;
    let hi = 0, lo = 0;
    for (let i = 0; i < 16; i++) {
      const c = sha.charCodeAt(i);
      let d: number;
      if (c >= 48 && c <= 57) d = c - 48;            // 0-9
      else if (c >= 97 && c <= 102) d = c - 87;      // a-f
      else if (c >= 65 && c <= 70) d = c - 55;       // A-F
      else return false;
      if (i < 8) hi = ((hi << 4) | d) >>> 0; else lo = ((lo << 4) | d) >>> 0;
    }
    PREFIX_HI = hi; PREFIX_LO = lo;
    return true;
  }

  add(sha: string): void {
    // Re-arm the seal guard on EVERY add, including the malformed path. The
    // buffer is still sorted after an odd-only add, so this is stricter than
    // strictly needed — but "any add requires a re-seal" is one invariant to
    // hold in your head instead of two, and the cost is one extra sort.
    this.sealedAt = -1;
    if (!ShaPrefixSet.prefix(sha)) { this.odd.add(sha); return; }
    if (this.k === this.pend.length) this.flush();
    this.pw[2 * this.k] = PREFIX_LO;
    this.pw[2 * this.k + 1] = PREFIX_HI;
    this.k++;
  }

  /**
   * Sort + dedupe the pending prefixes and merge them into the set.
   *
   * PROD 2026-10-20: the fill used to grow ONE buffer by doubling whenever a
   * compaction left it over half full. At 149,359 manifests the live set
   * crossed 2^27 distinct SHAs, the next compaction asked for a 4 GiB array
   * while the 2 GiB one it was copying from was still alive, and the cgroup
   * read 7.58 GiB of a 10 GiB limit: five nights of stand-downs at 90% of the
   * fill, nothing reclaimed. Replayed at that size on Bun 1.4.2 the old code
   * peaked at 9.74 GiB rss.
   *
   * So the set is kept nearly exact. Pending prefixes are merged in place from
   * the back when the slack holds them, and only when it does not is a new
   * array allocated, 1/8 larger than needed; the old one is detached on the
   * spot rather than left for the collector.
   *
   * The pending batch scales with the set (1/8 of it, 64 Ki..16 Mi entries),
   * so the number of merges stays near 8 x references / distinct whatever the
   * fleet's size.
   */
  private flush(): void {
    const k = this.k;
    this.k = 0;
    if (k > 0) {
      this.pend.subarray(0, k).sort();
      const p = this.pw;
      let u = 0;
      for (let r = 0; r < k; r++) {
        if (u > 0 && p[2 * r] === p[2 * u - 2] && p[2 * r + 1] === p[2 * u - 1]) continue;
        p[2 * u] = p[2 * r]!; p[2 * u + 1] = p[2 * r + 1]!; u++;
      }
      const n = this.n, b = this.w;
      // How many pending prefixes are not already in the set.
      let m = 0;
      for (let i = 0, j = 0; j < u;) {
        const c = i < n ? cmp(b[2 * i + 1]!, b[2 * i]!, p[2 * j + 1]!, p[2 * j]!) : 1;
        if (c < 0) i++;
        else { if (c > 0) m++; else i++; j++; }
      }
      if (m > 0) {
        let dbuf = this.buf, d = b;
        if (n + m > this.buf.length) {
          dbuf = new BigUint64Array(n + m + Math.max((n + m) >>> 3, 1 << 16));
          d = new Uint32Array(dbuf.buffer);
        }
        // Merge from the back: the write cursor never overtakes the read one,
        // so this is safe in place and equally right into a fresh array.
        let i = n - 1, j = u - 1, w = n + m - 1;
        while (j >= 0) {
          const c = i >= 0 ? cmp(b[2 * i + 1]!, b[2 * i]!, p[2 * j + 1]!, p[2 * j]!) : -1;
          if (c >= 0) {
            d[2 * w] = b[2 * i]!; d[2 * w + 1] = b[2 * i + 1]!; w--; i--;
            if (c === 0) j--;
          } else {
            d[2 * w] = p[2 * j]!; d[2 * w + 1] = p[2 * j + 1]!; w--; j--;
          }
        }
        if (dbuf !== this.buf) {
          d.set(b.subarray(0, 2 * (i + 1)));
          const old = this.buf;
          this.buf = dbuf; this.w = d;
          detach(old);
        }
        this.n = n + m;
      }
    }
    const want = Math.min(1 << 24, Math.max(1 << 16, 2 ** Math.ceil(Math.log2(Math.max(1, this.n >>> 3)))));
    if (want !== this.pend.length) {
      detach(this.pend);
      this.pend = new BigUint64Array(want);
      this.pw = new Uint32Array(this.pend.buffer);
    }
  }

  seal(): void { this.flush(); this.sealedAt = this.n; }

  /** The sealed set's prefixes, ascending and distinct — a view, not a copy.
   *  The L2 liveset is exactly this array (cacheLiveset.ts). */
  sortedPrefixes(): BigUint64Array {
    if (this.sealedAt !== this.n) throw new Error('ShaPrefixSet.sortedPrefixes() before seal()');
    return this.buf.subarray(0, this.n);
  }

  get size(): number { return this.n + this.odd.size; }

  has(sha: string): boolean {
    if (this.sealedAt !== this.n) {
      throw new Error('ShaPrefixSet.has() before seal() — the live set is not sorted, every chunk would read as an orphan');
    }
    if (this.odd.size && this.odd.has(sha)) return true;
    if (!ShaPrefixSet.prefix(sha)) return false;
    const hi = PREFIX_HI, lo = PREFIX_LO, b = this.w;
    let l = 0, h = this.n - 1;
    while (l <= h) {
      const mid = (l + h) >>> 1;
      const c = cmp(b[2 * mid + 1]!, b[2 * mid]!, hi, lo);
      if (c === 0) return true;
      if (c < 0) l = mid + 1; else h = mid - 1;
    }
    return false;
  }
}

/**
 * One object's LastModified in epoch-ms, or null if it cannot be established.
 *
 * Null is not "unchanged" — every caller here treats it as a refusal. The three
 * ways to get it (missing object, a backend that omits the header, a thrown
 * request) are indistinguishable from this side, and only one of them is
 * benign, so they collapse to the safe answer.
 *
 * LIST and HEAD are compared against each other, so the parse has to be the
 * same on both: `lastModified` arrives as a Date from one and an RFC-1123
 * string from the other depending on the client, and `new Date(...)` folds
 * both. The wire precision may differ between them (milliseconds listed,
 * whole seconds on HEAD), so callers compare with sameLastModified, never ===.
 */
export async function statMtimeMs(client: any, key: string): Promise<number | null> {
  const st = await client.file(key).stat().catch(() => null);
  if (!st?.lastModified) return null;
  const ms = new Date(st.lastModified).getTime();
  return Number.isFinite(ms) ? ms : null;
}

export function trashKeyFor(chunkKey: string, trashPrefix: string): string {
  const sha = chunkKey.slice(chunkKey.lastIndexOf('/') + 1);
  return `${trashPrefix}${sha.slice(0, 2)}/${sha}`;
}

/**
 * Move one chunk out of the live namespace, reversibly.
 *
 * Copy first, PROVE the copy landed with the same byte count, and only then drop
 * the original. The size check is the whole safety argument: if the read is
 * short, the write fails, or the landed object is the wrong size, the source is
 * left exactly where it was and the chunk is simply swept again next run. There
 * is no ordering here that can end with zero copies.
 *
 * Idempotent: a trash object of the right size already present means a previous
 * run got as far as the copy, so it goes straight to dropping the source.
 *
 * `classifiedMtimeMs` is the LastModified this key had when phase 3 judged it an
 * orphan, and it is checked again in the instant before the DELETE. Every other
 * guard in this sweep answers "was this an orphan when we looked?"; this one is
 * the only one that answers "is it still?" against the irreversible step itself.
 * A writer that dedups onto a classified chunk now refreshes its LastModified
 * (cas/upload.go), so a changed value means someone took a reference during the
 * hours this sweep has been running — and the source stays exactly where it is.
 * A stat that FAILS also refuses: not knowing is not a licence to delete.
 *
 * Pass null (or omit) to skip that check — that is the pre-existing behaviour,
 * kept so callers that never classified the object are not forced to invent a
 * timestamp.
 *
 * `allowDelete` is a synchronous final fence for run-scoped safety proofs such
 * as deadline and lease ownership. It runs immediately before the irreversible
 * source DELETE on BOTH copy paths. A refusal leaves both namespaces intact:
 * this call may have copied the object, but withdrawing that copy after losing
 * the run's proof would itself be an unlicensed destructive mutation.
 *
 * Exported so this can be exercised against a real bucket — it is the only part
 * of the sweep that destroys anything.
 */
export async function quarantineChunk(
  client: any, key: string, size: number, trashPrefix: string, cfg: S3Cfg,
  classifiedMtimeMs?: number | null, allowDelete?: () => string | undefined,
): Promise<boolean> {
  const trashKey = trashKeyFor(key, trashPrefix);
  const expect = typeof size === 'number' && size > 0 ? size : null;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const already = await client.file(trashKey).stat().catch(() => null);
      if (!already || (expect !== null && already.size !== expect)) {
        // The bytes are copied INSIDE the storage backend and never enter this
        // process — see serverSideCopy for why reading them here cost us eight
        // OOM kills. Throws on any failure, which lands in the retry below with
        // the source still in place.
        const { etag: copyEtag } = await serverSideCopy(cfg, key, trashKey);
        const landed = await client.file(trashKey).stat();
        // Same guarantee as before, one step shorter. The old path proved
        // landed.size === bytes.byteLength === expect; without the bytes we
        // compare landed.size to expect directly, which is what that chain
        // established anyway.
        if (expect !== null && landed.size !== expect) {
          console.warn(`[cas-gc-s3] ${trashKey}: copy landed ${landed.size}, LIST said ${expect} — not deleting source`);
          return false;
        }
        // Content identity, which reading the bytes never actually checked: it
        // only ever compared LENGTHS. CopyObject echoes the object's ETag, so a
        // mismatch against what is now at rest means the thing we are about to
        // trust is not the thing the copy produced — a concurrent overwrite, or
        // a copy that did not land. Costs no extra request.
        // BOTH sides normalized here, not upstream. The body form (&#34;x&#34;)
        // and the header form ("x") are the same ETag, and a comparison that
        // depends on some caller having already folded them is one refactor
        // away from silently refusing every quarantine. Normalize where the
        // comparison happens.
        const atRest = normalizeEtag(landed?.etag);
        const copied = normalizeEtag(copyEtag);
        if (copied && atRest && copied !== atRest) {
          console.warn(`[cas-gc-s3] ${trashKey}: etag ${atRest} != copy ${copied} — not deleting source`);
          return false;
        }
      }
      // LAST LOOK, on both paths into this line — the fresh-copy one above and
      // the idempotent already-in-trash one that skips the copy entirely.
      //
      // Everything before this point reasoned about a snapshot taken hours ago:
      // the live set was frozen at t0 and the LIST that classified this key
      // finished, in prod, up to 4.8 h before the move reaches it. A dedup HEAD
      // does not move LastModified, which is why the 48 h safety window never
      // protected a re-referenced chunk; a dedup that REFRESHES it (upload.go)
      // does, and this is where that refresh is read.
      if (classifiedMtimeMs != null) {
        const now = await statMtimeMs(client, key);
        if (now === null) {
          console.warn(`[cas-gc-s3] ${key}: source stat failed before delete — not deleting`);
          return false;
        }
        if (!sameLastModified(now, classifiedMtimeMs)) {
          console.warn(`[cas-gc-s3] ${key}: touched since classification (${
            new Date(classifiedMtimeMs).toISOString()} -> ${new Date(now).toISOString()}) — not deleting`);
          // Keep the trash copy even when THIS call made it. A stale run can
          // reach this branch after another CP has taken the lease and begun
          // trusting that trash object; withdrawing it is then a cross-run
          // source delete and can leave the successor with zero copies. The
          // duplicate is reversible and tiny compared with that loss mode.
          return false;
        }
      }
      const stop = allowDelete?.();
      if (stop) {
        console.warn(`[cas-gc-s3] ${key}: final delete fence refused: ${stop}`);
        return false;
      }
      await client.delete(key);
      return true;
    } catch (e: any) {
      const msg = String(e?.message ?? e);
      if (!transientS3Err(msg) || attempt === 2) {
        console.warn(`[cas-gc-s3] quarantine ${key} (attempt ${attempt + 1}): ${msg}`);
        if (!transientS3Err(msg)) return false;
      }
      await Bun.sleep(250 * (attempt + 1) ** 2); // 250ms, 1s
    }
  }
  return false;
}

/** What one batch's copies saw, for the self-throttle. Observes only: no decision reads it here. */
export type CopyMeter = { copyMs: number[]; throttled: number };

/**
 * The quarantine at scale: COPY to trash and re-check the source's mtime; the
 * caller deletes sources afterwards in DeleteObjects batches of up to 1,000.
 *
 * quarantineChunk spends five requests per chunk (stat trash, copy, stat trash,
 * stat source, delete) at concurrency 8 — about 40 chunks/s against a bucket
 * that produces ~10 M orphans a day (2026-09-29: 19.4 M unreferenced chunks
 * younger than 48 h) on top of a 38.6 M backlog. It could never catch up.
 *
 * This keeps every property that matters and drops the rest:
 *   - the copy is verified by CopyObject's own result (serverSideCopy throws on
 *     a non-2xx and on an error inside a 200);
 *   - the source's mtime is re-read AFTER the copy and must equal the mtime it
 *     was classified at, so a writer's dedup refresh or a re-encode that landed
 *     at any point before that read refuses the move;
 *   - a refresh that lands between that read and the batched delete is the
 *     race trash exists for: the verified copy is in trash and the reader falls
 *     back to it. Batching widens that window from one round trip to seconds;
 *     it does not open a new failure.
 */
export async function quarantineChunkCopyOnly(
  client: any, key: string, trashPrefix: string, cfg: S3Cfg,
  classifiedMtimeMs: number | null, allowDelete?: () => string | undefined, meter?: CopyMeter,
): Promise<boolean> {
  const trashKey = trashKeyFor(key, trashPrefix);
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const copyT0 = meter ? performance.now() : 0;
      await serverSideCopy(cfg, key, trashKey);
      meter?.copyMs.push(performance.now() - copyT0);
      if (classifiedMtimeMs != null) {
        const now = await statMtimeMs(client, key);
        if (now === null || !sameLastModified(now, classifiedMtimeMs)) return false; // touched since classification
      }
      if (allowDelete?.()) return false;
      return true;
    } catch (e: any) {
      const msg = String(e?.message ?? e);
      if (meter && s3ThrottleSignal(msg)) meter.throttled++;
      if (!transientS3Err(msg) || attempt === 2) {
        if (!/NoSuchKey|404/.test(msg)) console.warn(`[cas-gc-s3] quarantine ${key} (attempt ${attempt + 1}): ${msg}`);
        if (!transientS3Err(msg)) return false;
      }
      await Bun.sleep(250 * (attempt + 1) ** 2);
    }
  }
  return false;
}

// Concurrent copy+check workers for the batched quarantine. Two requests per
// chunk where quarantineChunk spent five, so this fits the same per-bucket
// throttle budget as DELETE_CONCURRENCY's 24.
export const QUARANTINE_COPY_CONCURRENCY = 24;
// Chunks per gate/revalidate/delete cycle in the batched quarantine: exactly one
// DeleteObjects call.
export const QUARANTINE_COPY_BATCH = 1000;

export type CasGcResult = {
  ran: boolean;
  reason?: string; // set when ran=false (aborted)
  dryRun: boolean;
  liveManifests: number;
  liveChunks: number;
  scanned: number;
  orphans: number;
  skippedFresh: number;
  freed: number; // chunks actually deleted (0 in dry-run)
  // Orphans that became referenced again between classification and the move,
  // and were therefore left alone. This is the race counter: on the first night
  // after this shipped it should be NONZERO, because that is what the sweep was
  // doing silently before. A run of zeroes means either the fleet is quiet or
  // the revalidation stopped working — read it next to the host-side
  // cas-quarantine-hit rate, which should fall as this rises.
  skippedRelive: number;
  bytesOrphan: number;
  bytesFreed: number;
  otherBuckets: string[]; // snap buckets != configured bucket, left unswept
  // Phase 5, the trash purge. Absent when the pass did not run.
  trashScanned?: number;
  trashPurgeable?: number;
  trashPurgeableBytes?: number;
  trashPurged?: number;
  trashPurgedBytes?: number;
  trashStop?: string;
  // Why a run that moved chunks stopped short of the end of the pass. Unset when
  // it reached the end, or when ran=false (see `reason`).
  stop?: string;
  // How far the chunk pass got. Absent when the run never reached it.
  pass?: SweepPassProgress;
  ms: number;
};

/**
 * One global S3 CAS chunk sweep. Fail-closed: any enumeration error aborts with
 * ran=false and deletes nothing. Pass dryRun to classify without deleting.
 */
export async function runCasChunkGc(opts: { dryRun: boolean }): Promise<CasGcResult> {
  const t0 = Date.now();
  // Single holder, fleet-wide. The daily tick is leader-gated but the manual
  // trigger (POST /internal/gc/cas-sweep) is not, and two sweeps overlapping is
  // not the harmless duplicate it was when this only issued DELETEs: one run can
  // be moving a chunk to trash while the other reads chunks/ and concludes it is
  // already gone.
  //
  // A LEASE ROW, not pg_advisory_lock. A session-level advisory lock needs the
  // connection pinned for the whole sweep, and it is pinned for neither hop:
  // postgres-js hands each query whichever pooled connection is free, and prod
  // sits behind a transaction pooler on top of that (db/client.ts). So the
  // unlock runs on a backend that does not hold the lock, returns false, and the
  // lock stays on the backend that took it — after which every later sweep that
  // draws a different connection reports "already running" and the GC is off for
  // good, silently, which is the exact failure this file's own abort logging was
  // just added to catch. leader.ts spells the same reasoning out at line 3 and
  // is why leader_lease exists; this is a second scope in that table.
  const holder = `cas-sweep-${hostname()}-${process.pid}-${randomBytes(4).toString('hex')}`;
  let renew: ReturnType<typeof setInterval> | undefined;
  let leaseGuard: SweepLeaseGuard | undefined;
  if (!opts.dryRun) {
    const initialLeaseRequestStartedAt = performance.now();
    const initialLease = await sweepLeaseRequest(holder);
    if (initialLease !== 'held') {
      return { ran: false, dryRun: false, liveManifests: 0, liveChunks: 0, scanned: 0, orphans: 0,
        skippedFresh: 0, freed: 0, skippedRelive: 0, bytesOrphan: 0, bytesFreed: 0, otherBuckets: [],
        reason: initialLease === 'lost'
          ? 'another cas sweep is already running'
          : 'sweep lease could not be confirmed (database request failed)',
        ms: Date.now() - t0 };
    }
    // The sweep is O(objects in the bucket) and a quarantine is four requests
    // where a delete was one, so its runtime has no useful upper bound to pick a
    // TTL from. Renewing on a timer keeps the lease alive for exactly as long as
    // this process is alive to renew it: a CP killed mid-sweep stops renewing
    // and the next run takes over one TTL later, while a slow-but-healthy sweep
    // is never stolen from. unref'd so it cannot hold the process open.
    leaseGuard = newSweepLeaseGuard(
      () => sweepLeaseRequest(holder), () => performance.now(), SWEEP_LEASE_MS,
      initialLeaseRequestStartedAt,
    );
    // Keep the existing timer cadence. The guard coalesces a slow query with the
    // next tick, tolerates a transient unknown result while the previous local
    // proof remains valid, and every source DELETE checks that proof.
    renew = setInterval(() => { void leaseGuard?.renew(); }, SWEEP_LEASE_RENEW_MS);
    renew.unref?.();
  }
  // Set only for a real sweep. A dry run classifies without moving anything and
  // holds no lease, so cp-swap would not refuse a swap during one either.
  if (!opts.dryRun) sweepActive = true;
  // A side effect of the run, never a part of it: a sweep that finished must not
  // become a failed unit and a page because its report could not be built.
  const report = (r: Partial<CasGcResult> & { ran: boolean }) => reportSweepRun(t0, r)
    .catch((e: any) => console.warn(`[cas-gc-s3] could not report this run: ${e?.message ?? e}`));
  try {
    let res: CasGcResult;
    try {
      res = await runCasChunkGcInner(opts, t0, leaseGuard);
    } catch (e: any) {
      if (!opts.dryRun) await report({ ran: false, reason: `run threw: ${e?.message ?? e}` });
      throw e;
    }
    // Dry runs classify without moving anything and are operator-triggered, so
    // they are not evidence about the nightly sweep's health either way.
    if (!opts.dryRun) {
      memAbort = memAbortPolicy(memAbort.streak, res);
      await report(res);
    }
    return res;
  } finally {
    sweepActive = false;
    if (!opts.dryRun) {
      if (renew) clearInterval(renew);
      // Scoped to `holder`, so a run that already lost its lease to a takeover
      // cannot delete the row belonging to the sweep that supplanted it.
      await sql`DELETE FROM leader_lease WHERE scope = ${SWEEP_LEASE_SCOPE} AND holder = ${holder}`
        .catch((e: any) => console.warn(`[cas-gc-s3] lease release failed (expires in ${
          Math.round(SWEEP_LEASE_MS / 1000)}s regardless): ${e?.message ?? e}`));
    }
  }
}

/** The latest report, one primary-key read. Null before the first run. */
export async function readSweepReport(): Promise<SweepReport | null> {
  const [row] = await sql<{ value: SweepReport }[]>`SELECT value FROM region_state WHERE key = ${SWEEP_REPORT_KEY}`;
  return row?.value ?? null;
}

/**
 * One row per run, and the only place anything compares the sweep to the garbage.
 *
 * Inside the lease, so a report has one writer, and after the run, so it adds no
 * load to the run itself: one primary-key read and one upsert. Neither can cost
 * the run anything: a report that cannot be read starts a fresh one, and a report
 * that cannot be written is logged, and the alert still goes out.
 */
async function reportSweepRun(startedAtMs: number, res: Partial<CasGcResult> & { ran: boolean }): Promise<void> {
  const run: SweepRun = {
    startedAtMs, finishedAtMs: Date.now(), ran: res.ran, stopReason: res.reason ?? res.stop ?? null,
    scanned: res.scanned ?? 0, orphans: res.orphans ?? 0, skippedFresh: res.skippedFresh ?? 0,
    freed: res.freed ?? 0, bytesOrphan: res.bytesOrphan ?? 0, bytesFreed: res.bytesFreed ?? 0,
    trashPurged: res.trashPurged ?? 0, trashPurgedBytes: res.trashPurgedBytes ?? 0,
    liveChunks: res.liveChunks ?? 0, pass: res.pass ?? null,
  };
  let prev: SweepReport | null = null;
  try {
    prev = await readSweepReport();
    // A row this code did not write starts a fresh report. Building on it could
    // throw on every run, and the row would then never be replaced.
    if (prev?.v !== 1) prev = null;
  } catch (e: any) {
    console.warn(`[cas-gc-s3] could not read the last sweep report (this one starts fresh): ${e?.message ?? e}`);
  }
  const report = nextSweepReport(prev, run, SAFETY_WINDOW_MS);
  // An empty namespace has no pass to finish, on any run, for ever, so a fresh
  // dev or staging store would age past the limit and page about nothing: the
  // daily page this file already removed once (EMPTY_NAMESPACE_REASON).
  const reasons = sweepRunOutcome(res) === 'benign' ? []
    : sweepBehindReasons(report, await sweepKnob('CAS_SWEEP_MAX_PASS_DAYS', SWEEP_MAX_PASS_DAYS, 365));
  const alert = reasons.length > 0 && sweepBehindAlertDue(report);
  if (alert) report.behindAlertAt = report.finishedAt;
  try {
    await sql`
      INSERT INTO region_state (key, value, updated_by, updated_at)
      VALUES (${SWEEP_REPORT_KEY}, ${JSON.stringify(report)}::jsonb, ${hostname()}, now())
      ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_by = EXCLUDED.updated_by, updated_at = now()
    `;
  } catch (e: any) {
    console.warn(`[cas-gc-s3] could not write the sweep report: ${e?.message ?? e}`);
  }
  const rate = (n: number | null) => (n === null ? '?' : Math.round(n));
  console.log(`[cas-gc-s3] report: pass ${report.shardsDone}/256 started ${report.passStartedAt}, `
    + `moved ${report.freed} at ${rate(report.chunksPerSec)}/s (${rate(report.effectiveChunksPerSec)}/s over the cycle), `
    + `new garbage ~${rate(report.arrivalChunksPerSec)}/s, ${
      report.garbageFraction === null ? '?' : Math.round(report.garbageFraction * 100)}% of listed chunks garbage`);
  if (alert) {
    capabilityLost('cas.gc.behind', sweepBehindMessage(report, reasons), {
      reasons, shardsDone: report.shardsDone, passStartedAt: report.passStartedAt,
      passCompletedAt: report.passCompletedAt, effectiveChunksPerSec: report.effectiveChunksPerSec,
      arrivalChunksPerSec: report.arrivalChunksPerSec,
    });
  }
}

/**
 * Is a CAS sweep running IN THIS PROCESS right now?
 *
 * The self-heal needs this and there is no other honest way to ask. A sweep
 * legitimately carries the control plane to ~2.6 GiB (see
 * SWEEP_MEM_ABORT_FRACTION's derivation: 1.60 GiB for the live set on top of
 * the CP's own 0.26-0.99 GB), which is high enough to look exactly like the
 * leak that memoryWatch exists to catch, and is not one.
 *
 * In-process rather than a leader_lease read, and that is not a shortcut: the
 * sweep only ever runs on the leader, so the process being asked is the same
 * process that would hand over. A DB round trip in the 30 s memory loop would
 * add a failure mode (what does a timeout mean here?) to answer a question this
 * process already knows the answer to.
 */
let sweepActive = false;
export function sweepInProgress(): boolean { return sweepActive; }

// Scope key in leader_lease. Distinct from leader.ts's 'global' / 'region:<dc>'
// rows, which is the whole reason that table keys on an opaque scope string.
export const SWEEP_LEASE_SCOPE = 'cas-sweep';
const SWEEP_LEASE_MS = 10 * 60 * 1000;
const SWEEP_LEASE_RENEW_MS = 2 * 60 * 1000; // 5× headroom against the TTL
export const SWEEP_LEASE_ABORT = 'sweep lease no longer held';
export type SweepLeaseStatus = 'held' | 'lost' | 'unknown';

export type SweepLeaseGuard = {
  renew(): Promise<boolean>;
  stopReason(): string | undefined;
};

/**
 * Local proof that this run still owns the database lease.
 *
 * A timer alone is not proof: an event-loop stall can postpone it past the TTL,
 * and a failed renewal previously vanished into `void`. A confirmed competing
 * holder, local proof expiry, or clock regression permanently fences the run.
 * An unknown DB result gets retries only inside the already-proven TTL.
 */
export function newSweepLeaseGuard(
  renewLease: () => Promise<SweepLeaseStatus>, now: () => number = () => performance.now(),
  leaseMs: number = SWEEP_LEASE_MS, initialRequestStartedAt: number = now(),
): SweepLeaseGuard {
  // DB expiry is assigned while handling the request, never before its local
  // start. requestStart + TTL is therefore a proven LOWER bound on expiry;
  // responseTime + TTL would overstate it by the request's latency.
  let validUntil = initialRequestStartedAt + leaseMs;
  let lastObservedAt = initialRequestStartedAt;
  let lost: string | undefined;
  let inFlight: Promise<boolean> | undefined;
  const sampleNow = () => {
    const current = now();
    // Production uses performance.now(), but keep the proof fail-closed even if
    // a future caller accidentally supplies a wall clock or a broken test fake.
    // A clock that moves backwards cannot prove how much of the DB TTL remains.
    if (!lost && current < lastObservedAt) {
      lost = `${SWEEP_LEASE_ABORT}: local monotonic clock moved backwards`;
    }
    if (current > lastObservedAt) lastObservedAt = current;
    return current;
  };
  const stopReason = () => {
    const current = sampleNow();
    if (!lost && current >= validUntil) {
      lost = `${SWEEP_LEASE_ABORT}: local validity expired before renewal`;
    }
    return lost;
  };
  const runRenewal = async () => {
    if (stopReason()) return false;
    const requestStartedAt = sampleNow();
    if (lost) return false;
    const status = await renewLease();
    // The query itself can stall past the locally proven TTL. Do not let a
    // late successful response resurrect a run that another CP was entitled
    // to take over while we were waiting.
    if (stopReason()) return false;
    if (status === 'lost') {
      lost = `${SWEEP_LEASE_ABORT}: database confirmed another holder`;
      return false;
    }
    // A failed request proves neither loss nor renewal. Keep using the prior
    // lower bound and let the 2m timer retry; final deletes stop at its 10m
    // expiry if the database stays unavailable.
    if (status === 'unknown') return true;
    // Defensive even though renewals are coalesced: completion order can never
    // move the locally proven expiry backwards.
    validUntil = Math.max(validUntil, requestStartedAt + leaseMs);
    return true;
  };
  return {
    stopReason,
    renew() {
      if (stopReason()) return Promise.resolve(false);
      if (!inFlight) {
        inFlight = runRenewal().finally(() => { inFlight = undefined; });
      }
      return inFlight;
    },
  };
}

/**
 * Claim or renew the sweep lease. True iff we hold it afterwards.
 *
 * One atomic statement, the same shape leader.ts uses: the row is taken only
 * when it is ours already (a renew) or the previous holder's lease has lapsed.
 * `holder` is minted per RUN rather than per process, so two sweeps started in
 * one CP contend with each other exactly as two CPs would.
 */
export async function sweepLeaseRequest(holder: string): Promise<SweepLeaseStatus> {
  const ttl = `${Math.round(SWEEP_LEASE_MS / 1000)} seconds`;
  try {
    const rows = await sql<{ holder: string }[]>`
      INSERT INTO leader_lease (scope, holder, acquired_at, renewed_at, expires_at)
      VALUES (${SWEEP_LEASE_SCOPE}, ${holder}, now(), now(), now() + ${ttl}::interval)
      ON CONFLICT (scope) DO UPDATE
        SET holder      = ${holder},
            acquired_at = CASE WHEN leader_lease.holder = ${holder}
                               THEN leader_lease.acquired_at ELSE now() END,
            renewed_at  = now(),
            expires_at  = now() + ${ttl}::interval
        WHERE leader_lease.holder = ${holder}
           OR leader_lease.expires_at < now()
      RETURNING holder
    `;
    return rows.length > 0 && rows[0]!.holder === holder ? 'held' : 'lost';
  } catch (e: any) {
    console.warn(`[cas-gc-s3] lease request failed (ownership unknown): ${e?.message ?? e}`);
    return 'unknown';
  }
}

/** Compatibility/test helper: true only when the database positively confirms ownership. */
export async function claimSweepLease(holder: string): Promise<boolean> {
  return (await sweepLeaseRequest(holder)) === 'held';
}

/**
 * Move the orphan set in batches, re-asking the gate before each one.
 *
 * Takes its gate and its mover as functions so the stop behaviour can be tested
 * against a fleet that regresses mid-sweep — the case that matters and the one
 * that is impossible to arrange against a real bucket.
 *
 * Stopping early is deliberately NOT a failure. Every batch that ran was
 * licensed by a gate that was open when it ran, and those moves are safe and
 * reversible; the run reports how far it got and the next one resumes, because
 * a chunk that is still an orphan is still an orphan tomorrow.
 *
 * `revalidate` re-asks the OTHER question, the one the orphan list itself can no
 * longer answer: has anything started referencing these chunks since they were
 * classified? It runs before EVERY batch INCLUDING THE FIRST, and that first
 * call is the important one — it is what retires the entire phase-3 LIST window
 * (prod: up to 4.8 h) in a single step, before one object has moved. It returns
 * the set of SHAs that have become live; anything in it is skipped, not moved.
 *
 * A revalidation that THROWS stops the run exactly like a closed gate. A new
 * manifest we failed to read could reference any orphan in this list, so
 * continuing would be the under-inclusive live set this file forbids — the one
 * error class where "carry on and try again tomorrow" destroys data.
 */
export async function quarantineInBatches(args: {
  keys: string[];
  sizes: number[];
  gate: () => Promise<QuarantineGate>;
  // The index is passed because the caller carries per-orphan data parallel to
  // `keys` (the classification mtime). Looking it up by key instead would be a
  // linear scan per move — 366 k² on prod's worst night.
  move: (key: string, size: number, index: number) => Promise<boolean>;
  revalidate?: () => Promise<{ has(sha: string): boolean }>;
  // Runs after every batch's moves. The copy-then-batch-delete quarantine uses
  // it to delete the batch's sources in DeleteObjects calls; a returned string
  // stops the run like a closed gate.
  afterBatch?: () => Promise<string | undefined>;
  batchSize?: number;
  // A function is asked before each batch, so the self-throttle reaches a flush
  // already under way. A number is the same width for the whole call.
  concurrency?: number | (() => number);
}): Promise<{ moved: number; skippedRelive: number; stoppedBy?: string }> {
  const batchSize = args.batchSize ?? QUARANTINE_BATCH;
  const width = args.concurrency ?? QUARANTINE_CONCURRENCY;
  let moved = 0, skippedRelive = 0;
  let relive: { has(sha: string): boolean } | null = null;
  for (let start = 0; start < args.keys.length; start += batchSize) {
    const gate = await args.gate();
    if (!gate.ok) {
      if (moved) {
        console.warn(`[cas-gc-s3] stopping after ${moved} of ${args.keys.length}: ${gate.reason}`);
      }
      return { moved, skippedRelive, stoppedBy: gate.reason };
    }
    if (args.revalidate) {
      try {
        relive = await args.revalidate();
      } catch (e: any) {
        const detail = String(e?.message ?? e);
        const reason = detail.startsWith(MEM_ABORT) ? detail : `live-set revalidation failed (abort, fail-closed): ${detail}`;
        console.warn(`[cas-gc-s3] stopping after ${moved} of ${args.keys.length}: ${reason}`);
        return { moved, skippedRelive, stoppedBy: reason };
      }
    }
    const end = Math.min(start + batchSize, args.keys.length);
    let i = start;
    const worker = async () => {
      while (i < end) {
        const idx = i++;
        const key = args.keys[idx]!;
        // Referenced since it was classified: the exact race this guard exists
        // for. Not an error and not a stop — the chunk is simply live again, and
        // a chunk that is live is not garbage.
        if (relive?.has(key.slice(key.lastIndexOf('/') + 1))) { skippedRelive++; continue; }
        if (await args.move(key, args.sizes[idx] ?? 0, idx)) moved++;
      }
    };
    // Lower than the delete concurrency: a quarantine is a GET + PUT + stat +
    // DELETE rather than one DELETE, and 64-wide already tripped Scaleway's
    // per-bucket throttle on the original cleanup.
    const concurrency = typeof width === 'function' ? width() : width;
    await Promise.all(Array.from({ length: Math.min(concurrency, end - start) }, worker));
    if (args.afterBatch) {
      const stop = await args.afterBatch();
      if (stop) return { moved, skippedRelive, stoppedBy: stop };
    }
  }
  return { moved, skippedRelive };
}

/** A final source-delete fence is as terminal as a closed batch gate. */
export function mergeQuarantineStop(
  stoppedBy: string | undefined, finalDeleteStop: string | undefined,
): string | undefined {
  // Prefer the final fence: when it fired in the last batch there may be no
  // next batch gate to report it, and it names the actual safety proof lost.
  return finalDeleteStop ?? stoppedBy;
}

export type QuarantineStopKind = 'duration' | 'lease' | 'memory' | 'gate' | undefined;
export function quarantineStopKind(stop: string | undefined): QuarantineStopKind {
  if (!stop) return undefined;
  if (stop.startsWith(SWEEP_DURATION_ABORT)) return 'duration';
  if (stop.startsWith(SWEEP_LEASE_ABORT)) return 'lease';
  if (stop.startsWith(MEM_ABORT)) return 'memory';
  return 'gate';
}

async function runCasChunkGcInner(
  opts: { dryRun: boolean }, t0: number, leaseGuard?: SweepLeaseGuard,
): Promise<CasGcResult> {
  const base: CasGcResult = {
    ran: false, dryRun: opts.dryRun, liveManifests: 0, liveChunks: 0, scanned: 0,
    orphans: 0, skippedFresh: 0, freed: 0, skippedRelive: 0, bytesOrphan: 0, bytesFreed: 0, otherBuckets: [], ms: 0,
  };
  const cfg = s3Cfg();
  if (!cfg) return { ...base, reason: 'S3 not configured (PT_S3_* unset)', ms: Date.now() - t0 };

  // 1) Live manifest keys.
  let manifests: LiveManifest[];
  let liveSetReadAt: string;
  try {
    ({ manifests, readAt: liveSetReadAt } = await liveManifestKeysClocked());
  } catch (e: any) {
    return { ...base, reason: `live-manifest query failed (abort): ${e?.message ?? e}`, ms: Date.now() - t0 };
  }
  if (manifests.length === 0) {
    // Zero live manifests has two completely different meanings, and until now
    // both raised the same alarm.
    //
    //   the live-set query is broken   → every chunk in the store would
    //                                    classify as an orphan. Catastrophic,
    //                                    and exactly what this guard is for.
    //   the environment is empty       → nothing has ever built a chunked
    //                                    template here. Zero is the TRUTH, and
    //                                    there is nothing to reclaim.
    //
    // The store tells them apart: no manifests AND no chunks is the second one.
    // A fresh dev or staging namespace sits there permanently, so alerting on it
    // produced a daily page about a system with nothing in it — noise that
    // teaches people to ignore this alert, which is the one alert that must not
    // be ignored.
    //
    // The refusal to sweep is UNCHANGED in both cases. Only the reporting
    // differs. If the LIST fails we cannot tell the two apart, so we keep the
    // loud reason — not knowing is not a reason to relax.
    const emptyChunkStore = await chunkStoreIsEmpty(cfg);
    if (emptyChunkStore === true) {
      return { ...base, reason: EMPTY_NAMESPACE_REASON, ms: Date.now() - t0 };
    }
    return { ...base, reason: 'live set empty (0 manifests) — refusing to sweep', ms: Date.now() - t0 };
  }

  // 2) Union every live manifest's chunk SHAs. ANY fetch/parse failure aborts.
  const live = new ShaPrefixSet();
  const otherBuckets = new Set<string>();
  // What this run has already folded into `live`, so phase 4 can re-ask the DB
  // and read ONLY what is new. Key → the publishedAt it was ingested at (null
  // for templates, which are written once per id). ~5.4 k entries in prod: a
  // rounding error next to the 5.5 M-SHA set it guards, and bounded by the same
  // manifest count the memory checkpoints already accept.
  const ingestedAt = new Map<string, number | null>();
  const defClient = makeClient(cfg);
  const clientFor = (bucket: string | null): any =>
    !bucket || bucket === cfg.bucket ? defClient : makeClient({ ...cfg, bucket });
  // CONCURRENT, bounded. Prod 2026-09-29 read ~80 k live manifests (~73 GB)
  // one at a time: four hours in, one rootfs manifest timed out four times and
  // the night aborted fail-closed, having reclaimed nothing — the second night
  // running. MANIFEST_FILL_CONCURRENCY readers share the list; any other
  // failure stops every reader and aborts exactly as before (fail-closed: an
  // incomplete live set must never classify anything). Memory is still checked
  // before every manifest; at most this many bounded bodies are in flight.
  // The concurrent fill hit the same timeout on 2026-09-29 (`manifest request
  // timed out after 30000ms`) and aborted the night on ONE manifest. A fetch
  // that exhausts its retries is now deferred and re-read at concurrency 1,
  // with a fresh budget, after the workers drain; only a failure there aborts.
  let fillQueue = manifests, fillNext = 0, fillDone = 0;
  let fillStop: CasGcResult | null = null;
  const deferred: LiveManifest[] = [];
  let deferring = true;
  const fillWorker = async () => {
    while (!fillStop) {
      const i = fillNext++;
      if (i >= fillQueue.length) return;
      const durationStop = sweepDurationAbort(t0);
      if (durationStop) {
        fillStop ??= { ...base, liveManifests: manifests.length,
          reason: `${durationStop}; stopped after ${fillDone} of ${manifests.length} manifests, nothing deleted`,
          ms: Date.now() - t0 };
        return;
      }
      const m = fillQueue[i]!;
      // Check before EVERY manifest, including the first. A sweep must yield
      // its headroom to serving requests before it starts another allocation.
      const stop = sweepMemoryAbort(await readOwnMemory());
      if (stop) {
        fillStop ??= { ...base, liveManifests: manifests.length,
          reason: `${stop} — stopped after ${fillDone} of ${manifests.length} manifests, nothing deleted; next run retries`,
          ms: Date.now() - t0 };
        return;
      }
      // A manifest in ANOTHER region's bucket is not ours to read, and not ours
      // to protect: with region-local storage its chunks live in that bucket
      // too, so nothing it references can be in the prefix we delete from.
      if (m.bucket && m.bucket !== cfg.bucket) { otherBuckets.add(m.bucket); fillDone++; continue; }
      let text: string;
      try {
        text = await readManifestTextWithRetry(clientFor(m.bucket), m.key, {
          onRetry: (attempt, msg) => console.warn(`[cas-gc-s3] manifest ${m.key} attempt ${attempt} of ${MANIFEST_READ_ATTEMPTS}: ${msg} — retrying`),
        });
      } catch (e: any) {
        if (deferring && deferred.length < MANIFEST_DEFER_MAX) {
          deferred.push(m);
          console.warn(`[cas-gc-s3] manifest ${m.key} failed every attempt, deferred to a retry after the fill: ${e?.message ?? e}`);
          continue;
        }
        // A manifest in OUR OWN bucket that we cannot read still aborts: the
        // live set would be incomplete and we would delete chunks in use.
        fillStop ??= { ...base, reason: `manifest fetch ${m.bucket ?? cfg.bucket}/${m.key} failed${deferring ? '' : ' again on its deferred retry'} (abort, fail-closed): ${e?.message ?? e}`, ms: Date.now() - t0 };
        return;
      }
      if (fillStop) return;
      let chunks: unknown;
      try {
        chunks = JSON.parse(text)?.chunks;
      } catch (e: any) {
        fillStop ??= { ...base, reason: `manifest parse ${m.key} failed (abort): ${e?.message ?? e}`, ms: Date.now() - t0 };
        return;
      }
      if (!Array.isArray(chunks)) {
        fillStop ??= { ...base, reason: `manifest ${m.key} has no chunks[] (abort)`, ms: Date.now() - t0 };
        return;
      }
      for (const sha of chunks) if (typeof sha === 'string') live.add(sha);
      ingestedAt.set(m.key, m.publishedAt);
      fillDone++;
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(manifestFillConcurrency, manifests.length)) }, fillWorker));
  if (!fillStop && deferred.length) {
    console.warn(`[cas-gc-s3] re-reading ${deferred.length} deferred manifest(s) one at a time`);
    fillQueue = deferred; fillNext = 0; deferring = false;
    await fillWorker();
  }
  if (fillStop) return fillStop;
  // The fill parsed ~73 GB of manifest JSON; return that garbage before the
  // listing phases, so the memory guard (which reads the cgroup, freed-but-held
  // heap included) measures the live set and not the fill's leftovers.
  try { Bun.gc(true); } catch { /* not Bun: nothing to do */ }
  // Sort + dedupe once, here, between the fill phase and the scan phase. has()
  // refuses to answer before this, so a future edit that interleaves the two
  // fails loudly instead of silently reporting every chunk as an orphan.
  live.seal();
  if (live.size === 0) {
    return { ...base, liveManifests: manifests.length, reason: 'live chunk set empty — refusing to sweep', ms: Date.now() - t0 };
  }
  // The same live set, asked of the L2 cache nodes' object samples: which
  // cached chunks nothing references any more. Telemetry; never throws.
  await classifyCacheNodeSamples(live, t0);
  // ...and handed to the cache nodes themselves, so they can evict what no
  // manifest references before anything that one does. Never throws.
  await publishCacheLiveset(defClient, cfg, live, t0);
  // 3) List the single configured chunk store and classify orphans. Sweep ONLY
  //    PT_S3_BUCKET/<prefix>/chunks/ — the authoritative location every host
  //    writes to. The whitelist is SHA-keyed, so a chunk here referenced by a
  //    manifest in any OTHER bucket is still protected.
  const chunkPrefix = (cfg.prefix ? `${cfg.prefix}/chunks/` : 'chunks/');
  // Sibling of chunks/, deliberately OUTSIDE the namespace a writer's dedup HEAD
  // can see (cas/upload.go builds its key as <prefix>/chunks/<sha[:2]>/<sha>).
  // That invisibility is what makes the quarantine unraceable.
  const trashPrefix = (cfg.prefix ? `${cfg.prefix}/chunks-trash/` : 'chunks-trash/');
  const cutoff = Date.now() - SAFETY_WINDOW_MS;
  const relive = new ShaPrefixSet();
  relive.seal();
  // The freeze above was a full read. Between full reads a revalidation reads
  // only what was published since the previous one (REVALIDATE_FULL_EVERY_MS).
  let lastFullReadMs = Date.now();
  let lastReadAt = liveSetReadAt;
  const revalidate = async () => {
    const startedMs = Date.now();
    const mode = revalidationMode(lastFullReadMs, startedMs);
    const { manifests: now, readAt } = mode === 'full'
      ? await liveManifestKeysClocked()
      : await liveManifestKeysSince(lastReadAt);
    // READ everything first, APPLY it in one synchronous block. relive is read
    // concurrently — the trash purge's shard workers look SHAs up while one of
    // them revalidates — and ShaPrefixSet refuses has() between add() and
    // seal(). Adding as each manifest arrived left it unsealed across the
    // awaits: prod 2026-09-30 13:16, a worker's lookup hit that window and the
    // purge stopped fail-closed. With no await between the first add() and
    // seal(), no other task can observe the set half-built. ingestedAt moves in
    // the same block, so a revalidation that fails part way records nothing and
    // the next one re-reads every manifest it did not finish.
    // The new manifests are READ concurrently, REVALIDATE_READ_CONCURRENCY at a
    // time; nothing is applied until every one has arrived (below). Prod
    // 2026-11-05: one at a time, a revalidation read 4-27 new ~0.8 MB memory
    // manifests serially, and every shard worker's next batch waited on it, so
    // the chunk pass held at ~40 objects/s per worker whatever the copy
    // concurrency. Any failure stops the other readers and throws, exactly as
    // the serial loop did; the memory guard still runs before every read.
    const todo = now.filter((m) => !(m.bucket && m.bucket !== cfg.bucket) && isNewReference(m, ingestedAt));
    const fresh: Array<{ key: string; publishedAt: number | null; shas: string[] }> = [];
    let nextRead = 0;
    let readFailure: unknown = null;
    const reader = async () => {
      while (readFailure === null) {
        const i = nextRead++;
        if (i >= todo.length) return;
        const m = todo[i]!;
        try {
          const memoryStop = sweepMemoryAbort(await readOwnMemory());
          if (memoryStop) throw new Error(memoryStop);
          const chunks = JSON.parse(await readManifestText(clientFor(m.bucket), m.key))?.chunks;
          if (!Array.isArray(chunks)) throw new Error(`manifest ${m.key} has no chunks[]`);
          fresh.push({ key: m.key, publishedAt: m.publishedAt, shas: chunks.filter((x: unknown): x is string => typeof x === 'string') });
        } catch (e) {
          readFailure ??= e;
          return;
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(revalidateReadConcurrency, todo.length) }, reader));
    if (readFailure !== null) throw readFailure;
    let added = 0;
    for (const f of fresh) { for (const sha of f.shas) relive.add(sha); added += f.shas.length; }
    if (added) relive.seal();
    for (const f of fresh) ingestedAt.set(f.key, f.publishedAt);
    // Only a revalidation that got this far moves the clock: one that failed
    // part way leaves the next to read from the older point again.
    lastReadAt = readAt;
    if (mode === 'full') lastFullReadMs = startedMs;
    if (added) console.log(`[cas-gc-s3] revalidate (${mode}, ${now.length} manifests read): +${added} chunk refs published since the live set was frozen`);
    return relive;
  };
  // 2b) TRASH PURGE, BEFORE the chunk pass. Same live set, same revalidation,
  //     same lease and duration fences. It runs first because it is cheap
  //     (1,000 deletes per request) and bounded (one listing of trash), while
  //     the chunk pass is neither: with ~38 M orphans it spends whole nights
  //     moving them and would never reach a purge scheduled after it.
  //     A dry run reports what it would purge.
  const trash: Partial<CasGcResult> = {};
  if (opts.dryRun || await trashPurgeEnabled()) {
    let tScanned = 0, tPurgeable = 0, tPurgeableBytes = 0, tPurged = 0, tPurgedBytes = 0;
    const trashMinAgeDays = clampTrashMinAgeDays(await sweepKnob('CAS_TRASH_PURGE_MIN_AGE_DAYS', TRASH_PURGE_MIN_AGE_DAYS, 30));
    let tStop: string | undefined;
    const now = Date.now();
    let lastPurgeRevalidateAt = 0;
    // One revalidation at a time, shared by every worker: at most once a
    // minute, not per batch. Every purge candidate has sat in trash >=
    // TRASH_PURGE_MIN_AGE_DAYS; a manifest that could still name it would have
    // had to dedup onto it in chunks/ before the move, and no upload lives that
    // long. The re-read is belt-and-braces here.
    let revalidating: Promise<void> | null = null;
    const freshLiveSet = async (): Promise<{ has(sha: string): boolean }> => {
      if (Date.now() - lastPurgeRevalidateAt >= TRASH_PURGE_REVALIDATE_MS) {
        revalidating ??= (async () => { await revalidate(); lastPurgeRevalidateAt = Date.now(); })()
          .finally(() => { revalidating = null; });
        await revalidating;
      }
      return relive;
    };
    const purge = async (pending: Array<{ key: string; sha: string; size: number }>): Promise<string | undefined> => {
      if (!pending.length || opts.dryRun) return undefined;
      const fence = sweepDurationAbort(t0) ?? leaseGuard?.stopReason();
      if (fence) return fence;
      let latest: { has(sha: string): boolean };
      try { latest = await freshLiveSet(); }
      catch (e: any) { return `live-set revalidation failed (abort, fail-closed): ${e?.message ?? e}`; }
      const doomed = pending.filter((p) => !latest.has(p.sha));
      const res = await deleteObjectsBatch(cfg, doomed.map((p) => p.key));
      const failed = new Set(res.errors.map((e) => e.slice(0, e.lastIndexOf(': '))));
      for (const d of doomed) if (!failed.has(d.key)) { tPurged++; tPurgedBytes += d.size; }
      if (res.errors.length) console.warn(`[cas-gc-s3] trash purge: ${res.errors.length} key(s) refused, e.g. ${res.errors[0]}`);
      return undefined;
    };
    // SHARDED, CONCURRENT. Trash keys are <trash>/<sha[:2]>/<sha> (trashKeyFor),
    // so the 256 two-hex prefixes partition it exactly. One listing and one
    // DeleteObjects at a time managed ~170 objects/s on prod (2026-09-30: a
    // third of 19.7 M in ten hours); TRASH_PURGE_CONCURRENCY shards at once
    // divide that wall time without changing a single decision. A key outside
    // a two-hex shard is never listed and so never purged — the safe direction.
    const shards = Array.from({ length: 256 }, (_, i) => i.toString(16).padStart(2, '0'));
    let nextShard = 0;
    const purgeWorker = async () => {
      while (!tStop) {
        const i = nextShard++;
        if (i >= shards.length) return;
        const pending: Array<{ key: string; sha: string; size: number }> = [];
        // Listed under trashPrefix itself (vol/gc.test.ts pins every LIST in
        // this file to chunkPrefix or trashPrefix), starting just before this
        // shard's first key and stopping at the first key past it.
        const shardKeys = `${trashPrefix}${shards[i]!}/`;
        let after: string = `${trashPrefix}${shards[i]!}`;
        let leftShard = false;
        for (;;) {
          if (tStop) return;
          const durationStop = sweepDurationAbort(t0) ?? leaseGuard?.stopReason();
          if (durationStop) { tStop ??= durationStop; return; }
          const mem = sweepMemoryAbort(await readOwnMemory());
          if (mem) { tStop ??= mem; return; }
          const page: any = await defClient.list({ prefix: trashPrefix, maxKeys: 1000, startAfter: after });
          const contents: any[] = page?.contents ?? [];
          for (const obj of contents) {
            const key: string = obj.key;
            if (!key.startsWith(shardKeys)) { leftShard = true; break; }
            tScanned++;
            const sha = key.slice(key.lastIndexOf('/') + 1);
            const lm = obj.lastModified ? new Date(obj.lastModified).getTime() : NaN;
            if (!trashPurgeable({ sha, lastModifiedMs: lm }, (x) => live.has(x) || relive.has(x), now, trashMinAgeDays)) continue;
            const size = typeof obj.size === 'number' ? obj.size : 0;
            tPurgeable++; tPurgeableBytes += size;
            pending.push({ key, sha, size });
            if (pending.length >= TRASH_PURGE_BATCH) {
              const stop = await purge(pending.splice(0));
              if (stop) { tStop ??= stop; return; }
            }
          }
          if (leftShard || !page?.isTruncated || !contents.length) break;
          after = contents[contents.length - 1].key;
        }
        const stop = await purge(pending.splice(0));
        if (stop) { tStop ??= stop; return; }
      }
    };
    try {
      await Promise.all(Array.from({ length: TRASH_PURGE_CONCURRENCY }, purgeWorker));
    } catch (e: any) {
      tStop ??= `trash purge failed (stopped, fail-closed): ${e?.message ?? e}`;
    }
    Object.assign(trash, {
      trashScanned: tScanned, trashPurgeable: tPurgeable, trashPurgeableBytes: tPurgeableBytes,
      trashPurged: tPurged, trashPurgedBytes: tPurgedBytes, ...(tStop ? { trashStop: tStop } : {}),
    });
    console.log(`[cas-gc-s3] trash ${opts.dryRun ? 'DRY-RUN' : 'purge'}: min_age=${trashMinAgeDays}d scanned=${tScanned} purgeable=${tPurgeable} `
      + `(${(tPurgeableBytes / (1 << 30)).toFixed(2)} GiB) purged=${tPurged} (${(tPurgedBytes / (1 << 30)).toFixed(2)} GiB)`
      + (tStop ? ` | STOPPED: ${tStop}` : ''));
  }


  // STREAMED, NOT COLLECTED. Orphans are quarantined in flushes of
  // ORPHAN_FLUSH_AT while the listing continues, instead of all at once after
  // it. Prod 2026-09-28: the bucket had grown to ~138 M chunks and the sweep
  // stood down on memory after listing 35,359,000 of them — every orphan's key
  // was held as a string until the listing ended, so at this size the sweep
  // could never reach phase 4 at all, and nothing had been reclaimed since
  // ~09-20. A flush holds at most ORPHAN_FLUSH_AT keys; memory no longer scales
  // with the bucket.
  // The mtime each orphan had WHEN IT WAS JUDGED. quarantineChunk re-reads the
  // object's mtime in the instant before it deletes and refuses on any change,
  // so the per-worker `mtimes` array is what turns "was an orphan hours ago"
  // into "still is".
  type OrphanBuf = { keys: string[]; sizes: number[]; mtimes: number[] };
  let scanned = 0, skippedFresh = 0, bytesOrphan = 0, orphansTotal = 0;

  // 4) QUARANTINE (unless dry-run), bounded concurrency.
  //
  // Not a delete. The orphan set was computed BEFORE this phase, and it cannot
  // be revalidated into correctness: a build or stop-snapshot running right now
  // may DEDUP onto one of these chunks, and dedup is a HEAD
  // (cas/upload.go ChunkAndUpload), which does not move LastModified. So the
  // 48h window gives a re-referenced chunk exactly zero protection, and any
  // amount of re-checking still loses to "classify, writer references, delete".
  //
  // The NAMESPACE covers one half of that race, and this comment used to claim
  // it covered all of it: "the writer's dedup gate only ever HEADs
  // <prefix>/chunks/<sha[:2]>/<sha>, so a concurrent writer HEAD-misses and
  // simply re-uploads". True — but ONLY for a writer whose HEAD lands AFTER the
  // move. A writer whose HEAD lands BEFORE it gets a HIT, skips its upload, and
  // publishes a manifest pointing at a chunk this loop is on its way to
  // deleting. Nothing self-heals, because the writer never learns it lost.
  //
  // MEASURED, prod bucket 2026-08-08: of 27,875 SHAs that were quarantined while
  // still referenced, 27,866 had NO live copy under chunks/. The re-upload
  // rescue this paragraph promised had fired for NINE of them — 0.03%. It left
  // 822 of 1,642 template manifests (50%) readable only through the reader's
  // trash fallback. The window is not narrow either: prod's phase 3 + phase 4
  // run 4–9 h nightly, and a dedup HEAD does not move LastModified, so the 48 h
  // safety window above gives a re-referenced chunk exactly zero protection.
  //
  // So the namespace is now the THIRD line of defence, not the only one:
  //
  //   1. revalidate (below) re-reads manifests published since t0 before every
  //      batch, which retires the whole phase-3 window before anything moves;
  //   2. quarantineChunk re-reads the object's mtime in the instant before the
  //      DELETE and refuses if a deduping writer refreshed it (cas/upload.go);
  //   3. the move stays reversible, and the reader still falls back to trash.
  //
  // None of that is atomic — S3 has no conditional delete — so a residual
  // remains between (2)'s stat and its DELETE. It is one round-trip wide
  // instead of nine hours, and (3) still catches it.
  //
  // Reclaiming the trash needs one more thing to be true first: readers must
  // fall back to chunks-trash/ on a miss, so that a chunk quarantined while
  // still referenced is served rather than failing the materialize. That lands
  // with the host-agent, and the fleet has to carry it BEFORE anything expires
  // trash. Until then this sweep is monotonic: it moves bytes out of the way and
  // never destroys them.
  //
  // Monotonic is not the same as harmless, which is why the gate below exists.
  // "The bytes still exist somewhere" only helps a host that knows to look
  // there. On a host still running the previous binary the fallback is absent,
  // so a chunk quarantined while referenced fails its materialize exactly as a
  // deleted one would — with the added insult that the data was right there.
  // The reader has to be fleet-wide BEFORE the writer starts moving things, and
  // that ordering is now enforced here instead of being remembered.
  // Re-checked PER BATCH, not once. The gate answers a question about the fleet
  // at an instant, and a sweep is not an instant — prod's has been moving
  // objects across two days. A single check up front licenses every move that
  // follows it, including the ones after an agent rolls back mid-sweep or an
  // operator returns a quarantined host to service on an old build.
  let freed = 0, bytesFreed = 0, skippedRelive = 0, gateStop: string | undefined;
  let finalDeleteStop: string | undefined;
  const finalDeleteFence = () => {
    const stop = sweepDurationAbort(t0) ?? leaseGuard?.stopReason();
    if (stop) finalDeleteStop ??= stop;
    return stop;
  };
  // ONE revalidation at a time, shared by every shard worker. Each batch still
  // revalidates before it moves anything (casGC.revalidate.test.ts): it joins
  // the read in flight, or reuses one that finished under REVALIDATE_REUSE_MS
  // ago, which is fresher than the single-worker sweep ever was (a batch moved
  // for ~25 s after its own read). N workers do not mean N reads: the full read
  // stays once per REVALIDATE_FULL_EVERY_MS and the rest are deltas.
  // One worker (the default) revalidates before every batch exactly as the
  // sequential pass did: sharing only exists between workers.
  const shardWorkers = shardWorkersOverride ?? await sweepKnob('CAS_SWEEP_SHARD_WORKERS', 1, 32);
  const reuseMs = shardWorkers > 1 ? revalidateReuseMs : 0;
  let revalidating: Promise<{ has(sha: string): boolean }> | null = null;
  let revalidatedAt = 0;
  const batchRevalidate = (): Promise<{ has(sha: string): boolean }> => {
    if (revalidating) return revalidating;
    if (Date.now() - revalidatedAt < reuseMs) return Promise.resolve(relive);
    revalidating = revalidate()
      .then((r) => { revalidatedAt = Date.now(); return r; })
      .finally(() => { revalidating = null; });
    return revalidating;
  };
  // storage.cas_quarantine_copy_concurrency, as this process has it: the oneshot
  // loads config once, so a change reaches the next run, not this one. With
  // storage.cas_sweep_autothrottle on it is a ceiling under one controller that
  // every shard worker shares: the throttle belongs to the bucket, not to a
  // worker, so one SlowDown slows them all. Off, nothing below reads a clock.
  const readCopyCeiling = async (): Promise<number> => copyCeilingOverride?.()
    ?? sweepKnob('CAS_QUARANTINE_COPY_CONCURRENCY', QUARANTINE_COPY_CONCURRENCY, 128);
  let copyCeiling = await readCopyCeiling();
  const copyThrottle: { state: CopyThrottle } | null = (autothrottleOverride ?? await sweepFlag('CAS_SWEEP_AUTOTHROTTLE'))
    ? { state: newCopyThrottle(copyCeiling) } : null;
  // Quarantine what one worker's listing has classified so far, then forget it.
  const flush = async (buf: OrphanBuf): Promise<string | undefined> => {
    if (!buf.keys.length) return undefined;
    // Copied-and-checked sources, deleted once per batch in one DeleteObjects.
    const toDelete: Array<{ key: string; size: number }> = [];
    let ceiling = copyCeiling = await readCopyCeiling();
    const meter: CopyMeter | undefined = copyThrottle ? { copyMs: [], throttled: 0 } : undefined;
    let batchEpoch = 0;
    const res = await quarantineInBatches({
      keys: buf.keys, sizes: buf.sizes,
      gate: async () => {
        // Per batch, not per flush: a 50,000-key flush lasts ~16 min at 50/s, too
        // slow to be a brake. A lowered knob reaches every worker within a batch.
        ceiling = copyCeiling = await readCopyCeiling();
        const durationStop = sweepDurationAbort(t0);
        if (durationStop) return { ok: false, reason: durationStop };
        const leaseStop = leaseGuard?.stopReason();
        if (leaseStop) return { ok: false, reason: leaseStop };
        return fleetCanReadQuarantine();
      },
      revalidate: batchRevalidate,
      move: async (key, size, idx) => {
        const ok = await quarantineChunkCopyOnly(defClient, key, trashPrefix, cfg,
          buf.mtimes[idx] ?? null, finalDeleteFence, meter);
        if (ok) toDelete.push({ key, size });
        return ok;
      },
      afterBatch: async () => {
        try {
          if (!toDelete.length) return undefined;
          // The final fence, once per batch: a sweep past its duration or without
          // its lease deletes nothing more (the copies in trash are harmless).
          const fence = finalDeleteFence();
          if (fence) { toDelete.length = 0; return fence; }
          for (let i = 0; i < toDelete.length; i += 1000) {
            const slice = toDelete.slice(i, i + 1000);
            try {
              const r = await deleteObjectsBatch(cfg, slice.map((d) => d.key));
              const failed = new Set(r.errors.map((e) => e.slice(0, e.lastIndexOf(': '))));
              // Per batch, not per flush: a flush is 50,000 orphans, so counting
              // here is what stops the shard line's rate reading low mid-flush.
              for (const d of slice) if (!failed.has(d.key)) { freed++; bytesFreed += d.size; }
              if (r.errors.length) console.warn(`[cas-gc-s3] quarantine delete: ${r.errors.length} refused, e.g. ${r.errors[0]}`);
              if (meter) meter.throttled += r.errors.filter(s3ThrottleSignal).length;
            } catch (e: any) {
              // Sources stay in chunks/ with a copy in trash: a duplicate, not a
              // loss. The next sweep classifies them again.
              console.warn(`[cas-gc-s3] quarantine delete batch failed: ${e?.message ?? e}`);
              if (meter && s3ThrottleSignal(String(e?.message ?? e))) meter.throttled++;
            }
          }
          toDelete.length = 0;
          return undefined;
        } finally {
          if (copyThrottle && meter) {
            copyThrottle.state = nextCopyThrottle(copyThrottle.state, {
              epoch: batchEpoch, copies: meter.copyMs.length, throttled: meter.throttled,
              medianCopyMs: medianCopyMs(meter.copyMs),
            }, ceiling);
            meter.copyMs.length = 0; meter.throttled = 0;
          }
        }
      },
      batchSize: QUARANTINE_COPY_BATCH,
      concurrency: copyThrottle
        ? () => { batchEpoch = copyThrottle.state.epoch; return Math.min(copyThrottle.state.concurrency, ceiling); }
        : () => ceiling,
    });
    skippedRelive += res.skippedRelive;
    buf.keys.length = 0; buf.sizes.length = 0; buf.mtimes.length = 0;
    return mergeQuarantineStop(res.stoppedBy, finalDeleteStop);
  };

  // SHARDED AND RESUMABLE. Chunk keys are <prefix>/chunks/<sha[:2]>/<sha>, so
  // the 256 two-hex shards partition the store exactly, and storage.
  // cas_sweep_shard_workers of them are listed and quarantined at once. Prod
  // 2026-11-05: ONE sequential listing with one 24-wide quarantine moved ~35
  // objects/s, the cursor crossed 1/256 of the keyspace in 8.5 h, and 308 M
  // orphans (~86 TB of a 145 TB chunk store) had piled up behind it while
  // stop-snapshots added ~170/s. Every decision is unchanged: the same
  // classification, the same per-batch gate, revalidation, mtime re-check and
  // final fence; only how many shards move at once.
  //
  // A night that stops on its duration budget, its lease or memory keeps what
  // it moved, and the next night resumes each shard after its last completed
  // flush (and skips the shards it finished). A shard's position only advances
  // after a flush SUCCEEDS, so a stop between flushes re-lists (and re-judges)
  // the unflushed tail. Skipping a range can only delay reclaim; it can never
  // mark a live chunk.
  const cursor: SweepCursorState = opts.dryRun ? new Map() : await readSweepCursor(defClient, cfg, chunkPrefix);
  const partial = CHUNK_SHARDS.filter((x) => typeof cursor.get(x) === 'string');
  const queue = [...partial, ...CHUNK_SHARDS.filter((x) => !cursor.has(x))];
  const doneAtStart = CHUNK_SHARDS.length - queue.length;
  // Where each shard began and how far this run listed it: how much of the
  // keyspace the run's counts stand for, which is what lets the report scale
  // skippedFresh up to the whole store.
  const passFrom = new Map(cursor);
  const passTo = new Map<string, string | true>();
  if (doneAtStart || partial.length) {
    console.log(`[cas-gc-s3] resuming: ${doneAtStart} of 256 shards already swept this pass, ${partial.length} part way (${partial.join(',')})`);
  }
  let cursorWrite: Promise<void> = Promise.resolve();
  const saveCursor = (): Promise<void> => {
    cursorWrite = cursorWrite.then(() => writeSweepCursor(defClient, cfg, cursor, chunkPrefix));
    return cursorWrite;
  };
  // The first stop wins and every worker stands down at its next check. Where
  // it came from decides how a run that moved nothing reports it (below).
  let stop: string | undefined;
  let stopFrom: 'listing' | 'list-error' | 'flush' | undefined;
  const halt = (why: string, from: 'listing' | 'list-error' | 'flush') => { if (!stop) { stop = why; stopFrom = from; } };
  const passT0 = Date.now();
  let shardsDone = doneAtStart;
  let nextShard = 0;
  const shardWorker = async () => {
    const buf: OrphanBuf = { keys: [], sizes: [], mtimes: [] };
    while (!stop) {
      const i = nextShard++;
      if (i >= queue.length) return;
      const shard = queue[i]!;
      const shardKeys = `${chunkPrefix}${shard}/`;
      const resumeAt = cursor.get(shard);
      // Listed under chunkPrefix itself (vol/gc.test.ts pins every LIST in this
      // file to chunkPrefix or trashPrefix), starting just before this shard's
      // first key, or after its last completed flush, and stopping at the first
      // key past it. startAfter, not a continuation token: a flush can pause
      // the listing for minutes, and a key survives that where a token may not.
      let after: string = typeof resumeAt === 'string' ? resumeAt : `${chunkPrefix}${shard}`;
      let lastKey: string | undefined;
      try {
        for (;;) {
          if (stop) return;
          const durationStop = sweepDurationAbort(t0);
          if (durationStop) { halt(durationStop, 'listing'); return; }
          // The listing holds almost nothing, so this guards against the REST
          // of the CP walking toward the limit while the sweep holds its lease.
          const mem = sweepMemoryAbort(await readOwnMemory());
          if (mem) { halt(mem, 'listing'); return; }
          const page: any = await defClient.list({ prefix: chunkPrefix, maxKeys: 1000, startAfter: after });
          const contents: any[] = page?.contents ?? [];
          let leftShard = false;
          for (const obj of contents) {
            const key: string = obj.key;
            if (!key.startsWith(shardKeys)) { leftShard = true; break; }
            scanned++;
            lastKey = key;
            const sha = key.slice(key.lastIndexOf('/') + 1);
            if (live.has(sha)) continue; // referenced — keep
            const lm = obj.lastModified ? new Date(obj.lastModified).getTime() : NaN;
            // Unknown/parse-failed mtime → treat as fresh (keep). Never delete on
            // missing metadata.
            if (!Number.isFinite(lm) || lm > cutoff) { skippedFresh++; continue; }
            const size = typeof obj.size === 'number' ? obj.size : 0;
            orphansTotal++;
            bytesOrphan += size;
            if (opts.dryRun) continue; // a dry run counts; it holds nothing
            buf.keys.push(key);
            buf.sizes.push(size);
            buf.mtimes.push(lm);
          }
          if (lastKey) passTo.set(shard, lastKey);
          if (!opts.dryRun && buf.keys.length >= orphanFlushAt) {
            const fstop = await flush(buf);
            if (fstop) { halt(fstop, 'flush'); return; }
            if (lastKey) { cursor.set(shard, lastKey); await saveCursor(); }
          }
          if (leftShard || !page?.isTruncated || !contents.length) break;
          after = contents[contents.length - 1].key;
        }
      } catch (e: any) {
        halt(`bucket LIST failed (abort, fail-closed): ${e?.message ?? e}`, 'list-error');
        return;
      }
      if (opts.dryRun) { shardsDone++; continue; }
      if (stop) return;
      const fstop = await flush(buf);
      if (fstop) { halt(fstop, 'flush'); return; }
      cursor.set(shard, true);
      passTo.set(shard, true);
      await saveCursor();
      shardsDone++;
      const s = (Date.now() - passT0) / 1000;
      console.log(`[cas-gc-s3] shard ${shard} swept: pass ${shardsDone}/256 | this run scanned=${scanned} moved=${freed} `
        + `(${(bytesFreed / (1 << 30)).toFixed(1)} GiB, ${s > 0 ? Math.round(freed / s) : 0}/s) `
        + `copy=${copyThrottle ? copyThrottle.state.concurrency : copyCeiling}/${copyCeiling}`);
    }
  };
  const workers = Math.max(1, Math.min(queue.length, shardWorkers));
  if (queue.length) console.log(`[cas-gc-s3] chunk pass: ${queue.length} shard(s) to sweep, ${workers} at a time`);
  await Promise.all(Array.from({ length: workers }, shardWorker));
  await cursorWrite;
  const reachedEnd = !stop && CHUNK_SHARDS.every((x) => cursor.get(x) === true);
  // A clean end restarts the next run at the top of the keyspace.
  if (!opts.dryRun && reachedEnd) await writeSweepCursor(defClient, cfg, null, chunkPrefix);
  const pass: SweepPassProgress = {
    resumed: passFrom.size > 0, shardsDone, complete: reachedEnd,
    keyspaceSwept: CHUNK_SHARDS.reduce((n, x) => n + keyspaceSpan(passFrom.get(x), passTo.get(x)), 0),
    moveMs: Date.now() - passT0,
  };
  if (stop) {
    if (freed === 0 && stopFrom === 'listing') {
      // Nothing moved yet: the pre-streaming contract, a clean "nothing deleted" abort.
      return { ...base, liveManifests: manifests.length, liveChunks: live.size, scanned, skippedFresh, ...trash, pass,
        reason: `${stop} — stopped after ${scanned} objects listed, nothing deleted; next run retries`,
        ms: Date.now() - t0 };
    }
    if (freed === 0 && stopFrom === 'list-error') {
      return { ...base, liveManifests: manifests.length, liveChunks: live.size, scanned, skippedFresh, ...trash, pass, reason: stop, ms: Date.now() - t0 };
    }
    // Something moved: a partial run, reported like a phase-4 stop.
    gateStop = stop;
  }
  if (!opts.dryRun && gateStop && freed === 0) {
    const stopKind = quarantineStopKind(gateStop);
    return {
      ...base, liveManifests: manifests.length, liveChunks: live.size, scanned,
      orphans: orphansTotal, skippedFresh, skippedRelive, bytesOrphan,
      otherBuckets: [...otherBuckets], ...trash, pass,
      reason: stopKind === 'duration' || stopKind === 'lease' || stopKind === 'memory'
        ? gateStop : `quarantine gate closed: ${gateStop}`,
      ms: Date.now() - t0,
    };
  }

  const result: CasGcResult = {
    ran: true,
    dryRun: opts.dryRun,
    liveManifests: manifests.length,
    liveChunks: live.size,
    scanned,
    orphans: orphansTotal,
    skippedFresh,
    freed,
    skippedRelive,
    bytesOrphan,
    bytesFreed,
    otherBuckets: [...otherBuckets],
    ...trash,
    ...(gateStop ? { stop: gateStop } : {}),
    pass,
    ms: Date.now() - t0,
  };
  console.log(
    `[cas-gc-s3] ${opts.dryRun ? 'DRY-RUN (nothing deleted)' : 'swept'}: ` +
    `liveManifests=${result.liveManifests} liveChunks=${result.liveChunks} | ` +
    `scanned=${scanned} orphans=${result.orphans} (${(bytesOrphan / 1 / (1 << 30)).toFixed(2)} GiB) ` +
    `deleted=${freed} skippedFresh=${skippedFresh} skippedRelive=${skippedRelive} | ${result.ms}ms` +
    (gateStop ? ` | STOPPED EARLY: ${gateStop}` : '') +
    (otherBuckets.size ? ` | NOTE unswept other-bucket manifests: ${[...otherBuckets].join(',')}` : ''),
  );
  // A run that moved some and then stopped is not an abort — it did real work —
  // but the fleet regressed under it, and that is the same thing an operator has
  // to go fix. Reported here because the ran=true path never reaches reportAbort.
  if (gateStop) {
    if (quarantineStopKind(gateStop) === 'duration') {
      // With catch-up on, the cap is how a long pass hands over to the next run,
      // twice a day for as long as the backlog lasts: a mitigation doing its job
      // reports a warning (capabilityLoss.ts). Whether it is keeping up is what
      // cas.gc.behind answers, and that one pages.
      capabilityLost('cas.gc.duration',
        `the S3 chunk sweep exceeded its safe runtime and stopped part way (${freed} of ${orphansTotal} moved): `
        + `${gateStop}. A run beyond this deadline outlives the LastModified refresh safety budget; investigate `
        + 'bucket LIST latency or backlog before increasing any limit.',
        { reason: gateStop, moved: freed, planned: orphansTotal },
        await sweepFlag('CAS_SWEEP_CATCHUP') ? 'warning' : 'error');
    } else if (quarantineStopKind(gateStop) === 'lease') {
      capabilityLost('cas.gc.lease',
        `the S3 chunk sweep stopped after losing its database lease (${freed} of ${orphansTotal} moved): `
        + `${gateStop}. The run fenced itself before any further source deletes; the next fresh sweep will `
        + 'rebuild its live set and retry the remaining backlog.',
        { reason: gateStop, moved: freed, planned: orphansTotal });
    } else if (quarantineStopKind(gateStop) === 'memory') {
      capabilityLost('cas.gc.memory',
        `the S3 chunk sweep stopped on memory pressure after moving ${freed} of ${orphansTotal} chunks: ${gateStop}`,
        { reason: gateStop, moved: freed, planned: orphansTotal });
    } else {
      capabilityLost('cas.gc.gated',
        `the S3 chunk sweep stopped part way (${freed} of ${orphansTotal} moved): ${gateStop}. `
        + 'A host stopped being able to read the quarantine namespace while the sweep was running.',
        { reason: gateStop, moved: freed, planned: orphansTotal });
    }
  }
  return result;
}

let started = false;

/** Leader-gated daily S3 chunk GC. Safe no-op until S3 is configured. */
export function startCasChunkGc(): void {
  if (started) return;
  started = true;
  if (!s3Cfg()) {
    // Chunk GC is what keeps hosts from filling. Disabled, nothing reclaims, and
    // the first symptom is ENOSPC in a build or a boot — hours or days later,
    // looking like a host fault. See the 2026-07-21 disk-pressure incident.
    capabilityLost('cas.gc.disabled',
      'S3 is not configured, so periodic CAS chunk GC will not run. Nothing reclaims dead chunks: '
      + 'host disks fill until builds and boots fail with ENOSPC, which presents as a host fault rather '
      + 'than as missing configuration.');
    return;
  }
  // KILL SWITCH. Until 2026-08-09 there was no way to stop this sweep short of
  // unsetting PT_S3_*, which is shared with templates and backups — so the only
  // lever during the OOM incident was a deploy. One env var is the difference
  // between "restart the CP with a flag" and "ship code at 4 AM".
  // Checked before the out-of-process return: the oneshot sweep only logs when
  // disabled, so this per-boot reminder is the one that reaches a human.
  if ((process.env.PT_CAS_GC_ENABLED ?? '1') === '0') {
    capabilityLost('cas.gc.disabled',
      'periodic CAS chunk GC is DISABLED by PT_CAS_GC_ENABLED=0. Nothing reclaims dead chunks while '
      + 'this is set: host disks fill until builds and boots fail with ENOSPC, which presents as a host '
      + 'fault rather than as configuration. Intended as a temporary incident lever — unset it.');
    return;
  }
  // OUT OF PROCESS by default. 2026-09-29: a sweep run on this process pinned
  // the API's single event loop — ~73 GB of live manifests parsed as JSON with
  // 16 reads in flight — and API p50 went from 38 ms to 3 s (p95 9.8 s) until
  // the colour was swapped. The nightly sweep now runs as its own unit,
  // platinum-cas-gc.timer -> scripts/cas-sweep.ts, in its own cgroup (nice,
  // CPU- and memory-capped), where it cannot starve request handling. Same
  // code, same lease, same fences. PT_CAS_GC_IN_PROCESS=1 restores the old
  // in-process scheduler for a box without the timer.
  if (process.env.PT_CAS_GC_IN_PROCESS !== '1') {
    console.log('[cas-gc-s3] the nightly sweep runs out of process (platinum-cas-gc.timer); '
      + 'PT_CAS_GC_IN_PROCESS=1 runs it on this process instead');
    return;
  }
  void preflightS3Access();
  const tick = async () => {
    // Re-check leadership at fire time: runAsLeader started us, but a long-lived
    // timer must not run on a CP that has since lost the lease.
    if (!isLeader()) return;
    try {
      const res = await runCasChunkGc({ dryRun: false });
      if (!res.ran) reportAbort(res.reason);
    } catch (e: any) { console.warn(`[cas-gc-s3] periodic run errored (retries next cycle): ${e?.message ?? e}`); }
  };
  // WALL CLOCK, NOT BOOT-RELATIVE. FIRST_RUN_DELAY_MS scheduled a heavy sweep 15
  // minutes after every process start — including every crash restart. Combined
  // with the OOM the sweep itself caused, that closed a loop: boot -> 15 min ->
  // sweep -> OOM -> restart -> 15 min -> sweep. Prod froze on roughly the hour
  // for two days (00:53, 01:53, 02:56, 03:54, 04:59 on 2026-08-08) and every
  // deploy re-armed it. Anchoring to a UTC hour breaks the loop structurally: a
  // restart no longer schedules anything, so a sweep that kills the CP cannot
  // schedule its own successor.
  //
  // Jitter so a fleet of CPs (or a redeploy of the same one) does not converge
  // on the same instant. The lease still decides who actually runs.
  const reschedule = () => {
    const wait = msUntilNextRun(Date.now(), GC_HOUR_UTC, GC_JITTER_MS);
    const at = new Date(Date.now() + wait).toISOString().replace('T', ' ').slice(0, 16);
    console.log(`[cas-gc-s3] next sweep ~${at}Z (in ${Math.round(wait / 60000)}m; daily at ${GC_HOUR_UTC}:00Z +jitter)`);
    setTimeout(() => { void tick().finally(reschedule); }, wait).unref();
  };
  reschedule();
}

/**
 * A namespace with no manifests AND no chunks. Nothing to reclaim, nothing
 * wrong — a control plane that has never built a chunked template. Exported so
 * the abort reporter and its test agree on one string rather than two regexes.
 */
export const EMPTY_NAMESPACE_REASON =
  'nothing to sweep: no live manifests and no chunks in the store (empty namespace)';

/**
 * True when the configured chunk store holds no objects, false when it holds
 * some, null when we could not tell (the LIST failed).
 *
 * Null is deliberately not false: a namespace we cannot read is not a namespace
 * we can call empty, and the caller keeps the loud reason on null.
 */
async function chunkStoreIsEmpty(cfg: S3Cfg): Promise<boolean | null> {
  const chunkPrefix = cfg.prefix ? `${cfg.prefix}/chunks/` : 'chunks/';
  try {
    const page: any = await makeClient(cfg).list({ prefix: chunkPrefix, maxKeys: 1 });
    return (page?.contents ?? []).length === 0;
  } catch {
    return null;
  }
}

// Aborts that are the system working, not a capability to page someone about.
// Losing the lease means another CP holds the sweep and is running it right
// now; an empty namespace means there is nothing to run it on.
const BENIGN_ABORT = new RegExp(
  `another cas sweep is already running|${EMPTY_NAMESPACE_REASON.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`,
);

/** How a run ended, for the catch-up backoff (casSweepAutopilot.ts). Null = it threw. */
export function sweepRunOutcome(res: Pick<CasGcResult, 'ran' | 'reason' | 'stop'> | null): SweepRunOutcome {
  if (!res) return 'failed';
  if (!res.ran) return BENIGN_ABORT.test(res.reason ?? '') ? 'benign' : 'failed';
  return !res.stop || quarantineStopKind(res.stop) === 'duration' ? 'clean' : 'failed';
}

/**
 * Is a pass part way? One GET of the cursor object. A clean end clears the
 * cursor, so progress in it means unfinished work; a cursor that cannot be read
 * answers no, and the worst that costs is waiting for the daily run.
 */
export async function sweepPassIncomplete(): Promise<boolean> {
  const cfg = s3Cfg();
  if (!cfg) return false;
  const chunkPrefix = cfg.prefix ? `${cfg.prefix}/chunks/` : 'chunks/';
  return (await readSweepCursor(makeClient(cfg), cfg, chunkPrefix)).size > 0;
}

/**
 * One scheduled sweep, reported exactly as the in-process tick reports it.
 * scripts/cas-sweep.ts calls this from platinum-cas-gc.service. A oneshot
 * process forgets the memory stand-down streak between nights, so the caller
 * seeds it from the previous run and persists it after (see the script).
 */
export async function runScheduledCasSweepOnce(priorMemStreak = 0): Promise<{ result: CasGcResult; memStreak: number }> {
  memAbort = { streak: Math.max(0, priorMemStreak), alert: false };
  const result = await runCasChunkGc({ dryRun: false });
  if (!result.ran) reportAbort(result.reason);
  return { result, memStreak: memAbort.streak };
}

/**
 * Report a sweep that did not run.
 *
 * An aborted run used to return its reason to nobody: only the success path
 * logged. Then it became a console.warn, which is the same nobody with extra
 * steps — capabilityLoss.ts opens with why ("console.log is not a signal.
 * Nobody tails a control plane at 03:00"), and a sweep that fail-closes on every
 * execution is precisely a capability the CP has silently lost.
 *
 * Not theoretical. On 2026-08-08, across the fleet: the staging namespace and
 * the local control plane were BOTH aborting on `Access Denied` on every run —
 * their S3 key could not read a single manifest — and had been since the sweep
 * shipped. Six PT_S3_* variables were set, so every check that asks "is S3
 * configured" said yes. Nothing reclaimed, and nothing said so.
 */
function reportAbort(reason: string | undefined): void {
  const why = reason ?? 'unknown';
  if (BENIGN_ABORT.test(why)) {
    console.log(`[cas-gc-s3] sweep skipped: ${why}`);
    return;
  }
  // Loud on the console every time — an operator reading logs should see that
  // the sweep stood down and why. But a SINGLE stand-down is the contingency
  // doing its job and recovering by itself, so it does not page.
  if (why.startsWith(MEM_ABORT)) {
    console.warn(`[cas-gc-s3] SWEEP STOOD DOWN ON MEMORY (${memAbort.streak} in a row, nothing deleted): ${why}`);
    if (!memAbort.alert) return;
    capabilityLost('cas.gc.memory',
      `the S3 chunk sweep has aborted on memory pressure ${memAbort.streak} runs in a row and is `
      + `reclaiming nothing: ${why}. One abort is self-healing — the next run retries the same `
      + 'orphans — so two means it can no longer FINISH, and it will keep standing down nightly '
      + 'until something changes. Check whether the control plane is carrying unrelated growth at '
      + 'sweep time (the [mem] lines: heapUsed flat while rss climbs = native, not JS), and whether '
      + 'the live-manifest count has outgrown the headroom. Dead chunks accumulate meanwhile; the '
      + 'first visible symptom is the object-storage bill or a host disk filling, days later.',
      { reason: why, consecutive: memAbort.streak });
    return;
  }
  // Separate fingerprint for the gate, because it is a different job. A gated
  // sweep is waiting on a host roll somebody can finish this afternoon; an
  // aborted one is a broken credential or a bad manifest row. capabilityLost's
  // `what` is the alert's identity, so folding them together would bury the
  // actionable one under the recurring one.
  if (why.startsWith('quarantine gate closed')) {
    capabilityLost('cas.gc.gated',
      `the S3 chunk sweep is holding off because the fleet cannot read the quarantine namespace: `
      + `${why}. Nothing is being reclaimed until those hosts run an agent whose materializer falls `
      + 'back to chunks-trash/ — sweeping first would make a misjudged chunk unrecoverable on exactly '
      + 'those hosts.',
      { reason: why });
    return;
  }
  if (why.startsWith(SWEEP_LEASE_ABORT)) {
    capabilityLost('cas.gc.lease',
      `the S3 chunk sweep refused to start quarantine because it no longer holds its database lease: ${why}. `
      + 'No source objects were moved; the next fresh sweep will take a new lease and rebuild the live set.',
      { reason: why });
    return;
  }
  capabilityLost('cas.gc.aborted',
    `the S3 chunk sweep fail-closed and reclaimed nothing: ${why}. The next nightly run retries from `
    + 'scratch, so a one-off object-store fault clears by itself; the same reason on consecutive nights '
    + 'means it will not, and dead chunks accumulate meanwhile. First visible symptom is the '
    + 'object-storage bill or a host disk filling, days later.',
    { reason: why });
}

/**
 * Prove the configured credentials can actually READ the chunk store.
 *
 * s3Cfg() only checks that six environment variables are non-empty, and every
 * "is S3 configured?" test in this codebase is that same presence check. A key
 * that is set and refused looks identical to a working one from inside the
 * process — the CP logs "armed", reports full capability, and then aborts every
 * run 15 minutes later and daily after that.
 *
 * One bounded LIST at arm time collapses that gap: after this, "armed" means
 * "has read the bucket", and a credential that cannot is reported at boot,
 * beside the deploy that caused it, rather than inferred later from a bill.
 * Deliberately not fatal — a CP that cannot GC is still a CP that serves
 * traffic.
 */
async function preflightS3Access(): Promise<void> {
  const cfg = s3Cfg();
  if (!cfg) return;
  const chunkPrefix = cfg.prefix ? `${cfg.prefix}/chunks/` : 'chunks/';
  const client = makeClient(cfg);
  try {
    // LIST first, then actually FETCH one of the objects it named. ListBucket
    // and GetObject are separate grants and a policy can hold one without the
    // other, so a LIST that succeeds proves only that a LIST succeeds — while
    // the sweep spends its whole life doing GETs (every manifest, and the body
    // of every chunk it quarantines).
    const page: any = await client.list({ prefix: chunkPrefix, maxKeys: 1 });
    const first = (page?.contents ?? [])[0];
    if (!first) {
      // Nothing to fetch. Say exactly that rather than calling it verified — an
      // empty namespace is normal for a fleet that has not built anything yet.
      console.log(`[cas-gc-s3] preflight — ${cfg.bucket}/${chunkPrefix} is listable but empty (no object to read)`);
      return;
    }
    await client.file(first.key).slice(0, 1).arrayBuffer();
    console.log(`[cas-gc-s3] preflight OK — ${cfg.bucket}/${chunkPrefix} list + read verified`);
  } catch (e: any) {
    capabilityLost('cas.gc.unreadable',
      `PT_S3_* is fully configured but the credentials cannot read ${cfg.bucket}/${chunkPrefix}: `
      + `${e?.message ?? e}. Every sweep will fail-closed and reclaim nothing, and the same key is `
      + 'copied into every host installed from this control plane (/install.sh), where it silently '
      + 'breaks chunked-template materialization too. This is an IAM grant, not a code fix.',
      { bucket: cfg.bucket, prefix: chunkPrefix, endpoint: cfg.endpoint });
  }
}
