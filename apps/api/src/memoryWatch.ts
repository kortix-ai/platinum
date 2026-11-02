// Self-watch on the control plane's own memory.
//
// Between 2026-08-07 and 2026-08-08 this process was OOM-killed EIGHT times,
// every one at ~15.8 GB of a 16 GB node, and nobody was told. The kernel's
// global OOM killer took the whole box with it: sshd could not fork a session
// while the box still answered ping, so recovery needed a Scaleway power-cycle.
// The first anyone knew was a customer reporting a bricked session.
//
// Three things now stand between us and that. The systemd unit carries
// MemoryMax, so the CGROUP killer takes this unit alone and systemd restarts it
// — the node survives regardless. That is containment. This file is the
// WARNING: the growth is not instant (minutes), so there is time to page a
// human while the CP is still serving, and time to see WHICH way it is
// climbing.
//
// And as of 2026-08-14 it ACTS, at a line derived from measurement rather than
// from a plausible-looking fraction: at 50% of the cgroup limit it hands over to
// the peer colour via the ordinary blue-green swap (selfHeal.ts). That file
// carries the derivation, the three-day rss corpus it came from, and the reason
// the PREVIOUS self-recycler was deleted in 16c00a26 — read it before changing
// any number in either file.
//
// Note what the action is NOT. The old recycler SIGTERMed itself, which drains
// cleanly but leaves nothing serving until systemd restarts it. This starts the
// peer first, health-gates it, and only then stops this instance; the peer is
// already bound to :3000 via SO_REUSEPORT, so there is no gap. And it never
// signals its own process — only the swap script does, after the gate passes.
//
// WHAT DRIVES THE GROWTH — NOT ESTABLISHED. Two climbs have been measured and
// they agree on the mechanism but DISAGREE on the trigger, so this section
// records both rather than picking one.
//
// AGREED, and re-confirmed on 2026-08-14: the growth is NATIVE, not JS objects.
// On 2026-08-09, 0.29 -> 5.03 GB in ~20 min (~4 MB/s) with heapUsed FLAT at
// 0.57 GB, sitting in four [anon] arenas of exactly 1 GiB re-sampled 58 s apart
// at the SAME addresses (one grew +177 MB in that window) — the native
// allocator's arenas, not the JS heap (which shows separately as
// [anon:WKFastMalloc], 211 MB). On 2026-08-14, 0.80 -> 5.94 GB in 24 min
// (~3.6 MB/s) with heapUsed between 0.35 and 0.99 GB throughout. Same shape,
// same order of magnitude, heap nowhere near rss in either.
//
// DISPUTED — whether it is load-driven. 2026-08-09 concluded it was, and idle
// runs really are flat at 0.17-0.24 GB for 15+ min. But the 2026-08-14 climb ran
// with inFlight at 0 on almost every one of its 48 samples, and the busiest
// window of that whole night (101 creates in ten minutes, inFlight peaking at
// 37) produced NO climb at all — rss stayed between 0.82 and 0.91 GB and fell
// back to 0.28 GB immediately after. So request volume does not predict it in
// either direction. Do not treat "load-driven" as settled; a separate workflow
// is hunting the actual cause.
//
// It is NOT the database: on 2026-08-09, throughout the climb, pg_stat_activity
// showed ZERO application queries running — the pool reported a 69 s acquire
// against an IDLE server because the event loop was stalled, not because
// connections were scarce. Pool saturation is DOWNSTREAM of this.
//
// HEALTHY SHAPE, for comparison (3731 samples, 2026-08-11..14): rss sawtooths
// between ~0.25 and ~0.9 GB on a ~30 min period and resets sharply each time.
// The pathology is not a high number; it is the RESET FAILING TO HAPPEN.
//
// ALERTS on the cgroup, because that is the number the kernel kills on, and it
// counts the buffers, sockets and pending request bodies that made up the
// 15.8 GB. REPORTS the heap alongside it, because the cgroup alone cannot tell
// a leak from freed-but-unreturned pages — see readHeap().

import { capabilityLost } from './capabilityLoss';
import { shedBrakeCounters } from './sheddingBrake';
import { updateMemoryShedLatch, memoryAdmissionCounters } from './memoryAdmission';
import { responseStreamDiagnostics } from './responseStream';
import {
  announceHandover,
  announceBudgetExhausted,
  attemptsInWindow,
  decideHandover,
  handoverTrigger,
  launchHandover,
  loadState,
  recordAttempt,
  saveState,
  MAX_PER_DAY,
  HANDOVER_FRACTION,
  type HandoverState, handoverTookUsDown } from './selfHeal';

/** Set by server.ts so the memory sample can report queue depth beside it. */
let inFlightProbe: (() => { now: number; peak: number }) | null = null;
export function registerInFlightProbe(fn: () => { now: number; peak: number }): void {
  inFlightProbe = fn;
}

const CGROUP_ROOT = '/sys/fs/cgroup';

/**
 * Thresholds are calibrated against MEASURED steady state, not a guess.
 *
 * The first cut of this file used 0.70/0.85 on the belief that the CP's working
 * set was ~283 MB. That number came from a freshly-booted process. Measured on
 * prod after ~40 minutes of serving, with a healthy database, it settles at
 * 4.2-4.3 GB and then goes FLAT (4338 → 4329 → 4316 → 4340 MB over a minute).
 * So 0.70 of a 6 GB limit sat directly on normal operation and paged for it.
 *
 * An alert that fires on healthy steady state is worse than no alert: it trains
 * people to ignore the one channel that carries real outages. Thresholds are
 * now set as a multiple of observed steady state, so the gap between "normal"
 * and "someone should look" is real. 15.8 GB — the eight OOM kills — is ~4x
 * steady state and still trips both.
 *
 * ── 2026-08-09: "4.2-4.3 GB steady state" IS PROBABLY NOT STEADY STATE ──
 * Re-measured across a full process lifetime: idle it sits at 0.17-0.24 GB and
 * stays there for 15+ minutes; under load it climbs ~4 MB/s from 0.29 GB with no
 * plateau at all, straight through 4.2 to 5.03 GB and on to the ceiling. The
 * "flat 4338 -> 4329 -> 4316 -> 4340 MB" reading above is almost certainly a
 * one-minute lull mid-climb, not a resting point.
 *
 * ── 2026-08-14: the working set IS now stated, and these are still alert-only ──
 * Measured over 3731 samples across 2026-08-11..14: p50 0.26 GB, p90 0.80 GB,
 * p99 1.83 GB. Healthy rss sawtooths between ~0.25 and ~0.9 GB on a ~30 min
 * period; every sample above 1.9 GB in three days belongs to the single terminal
 * climb. So the 2026-08-09 note above was right to distrust "4.2-4.3 GB" — that
 * really was a lull mid-climb, and normal is roughly a fifth of it.
 *
 * These fractions are STILL left alone, now for a different reason. 0.85 (5.11
 * GB) and 0.93 (5.58 GB) sit far above p99, so they do not fire on healthy
 * operation — but measured against the real climb they give 3 min 44 s and
 * 1 min 44 s of lead time respectively, which is too late to be acted on by a
 * human and much too late to be acted on by anything else. They are kept as the
 * LAST-DITCH page. The number that now matters is the handover line in
 * selfHeal.ts (50% of the limit = 3.0 GB, ~12 min of lead), and the useful
 * property is that it fires first: a cp.memory.pressure page arriving WITHOUT a
 * preceding cp.memory.handover means the self-heal did not run, and the reason
 * it did not run is the thing to look at.
 *
 * DO NOT hang self-terminating behaviour off THESE numbers. A recycler pinned
 * below a contested "normal" is a scheduled restart loop (16c00a26), and one
 * pinned at 0.93 arms with under two minutes left.
 */
const WARN_FRACTION = 0.85;
/** By here it is going to be killed unless something changes. */
const CRITICAL_FRACTION = 0.93;

export type MemoryLevel = 'ok' | 'warn' | 'critical';

/**
 * Which level does this reading deserve, and is it worth saying out loud?
 *
 * Exported and pure because the alerting decision — not the reading — is what
 * has to be right. Announces only on an INCREASE in level, so a CP sitting at
 * 72% for an hour pages once rather than 120 times; dropping back to ok re-arms
 * it, so a genuine recurrence is always news. Same discipline as the alert-cron
 * re-notify gate (decideDeliveries), for the same reason.
 */
export function decideMemoryLevel(args: {
  usedBytes: number;
  limitBytes: number;
  prevLevel: MemoryLevel;
}): { level: MemoryLevel; announce: boolean } {
  const { usedBytes, limitBytes, prevLevel } = args;
  // No limit configured (limitBytes = 0 or Infinity for cgroup "max") means the
  // GLOBAL killer is what would fire — the 2026-08-08 shape exactly. There is
  // no fraction to compute, so stay quiet here and let the unit's MemoryMax be
  // the thing that is asserted; a missing limit is reported separately at boot.
  if (!Number.isFinite(limitBytes) || limitBytes <= 0) {
    return { level: 'ok', announce: false };
  }
  const frac = usedBytes / limitBytes;
  const level: MemoryLevel =
    frac >= CRITICAL_FRACTION ? 'critical' : frac >= WARN_FRACTION ? 'warn' : 'ok';
  const rank = { ok: 0, warn: 1, critical: 2 } as const;
  return { level, announce: rank[level] > rank[prevLevel] };
}


/** Read a cgroup v2 file as a number. `max` (no limit) reads as Infinity. */
async function readCgroupNumber(relPath: string): Promise<number | null> {
  try {
    const text = (await Bun.file(`${CGROUP_ROOT}/${relPath}`).text()).trim();
    if (text === 'max') return Infinity;
    const n = Number(text);
    return Number.isFinite(n) ? n : null;
  } catch {
    return null;
  }
}

/**
 * This process's own cgroup path, from /proc/self/cgroup.
 *
 * Resolved at read time rather than assumed: the unit is templated by colour
 * (platinum-control-plane@blue/@green), so a hardcoded path would silently
 * measure nothing on whichever colour was not hardcoded — the classic shape of
 * a monitor that reports healthy because it is looking at the wrong thing.
 */
async function ownCgroupPath(): Promise<string | null> {
  try {
    const text = await Bun.file('/proc/self/cgroup').text();
    // cgroup v2: a single line "0::/system.slice/....service"
    const line = text.split('\n').find((l) => l.startsWith('0::'));
    return line ? line.slice(3).trim().replace(/^\//, '') : null;
  } catch {
    return null;
  }
}

/**
 * Clean page cache in a cgroup's memory.stat: the file LRU pages less those
 * dirty or under writeback. The kernel drops these before it kills anything,
 * so they are not memory the process is at risk of running out of.
 */
export function pageCacheBytes(stat: string): number {
  const v: Record<string, number> = {};
  for (const line of stat.split('\n')) {
    const [k, n] = line.split(' ');
    if (k && n !== undefined) v[k] = Number(n) || 0;
  }
  const clean = (v.active_file ?? 0) + (v.inactive_file ?? 0) - (v.file_dirty ?? 0) - (v.file_writeback ?? 0);
  return Math.max(0, clean);
}

/**
 * The cgroup's memory less its clean page cache, which memory.current also
 * counts. Prod 2026-10-29 22:39: the self-heal handed over at "rss 4.26 GB"
 * with the process at 1.87 GB; 2.1-2.6 GB of it was page cache, the volume
 * block sweep's spill files (/tmp/pt-vol-sweep-*). That cache
 * is reclaimed before any OOM, so counting it handed over a healthy instance
 * and drained its 127 in-flight requests.
 */
export async function readOwnMemory(): Promise<{ usedBytes: number; limitBytes: number; pageCacheBytes: number } | null> {
  const cg = await ownCgroupPath();
  if (!cg) return null;
  const [used, limit, stat] = await Promise.all([
    readCgroupNumber(`${cg}/memory.current`),
    readCgroupNumber(`${cg}/memory.max`),
    Bun.file(`${CGROUP_ROOT}/${cg}/memory.stat`).text().catch(() => ''),
  ]);
  if (used === null || limit === null) return null;
  const cache = Math.min(used, pageCacheBytes(stat));
  return { usedBytes: used - cache, limitBytes: limit, pageCacheBytes: cache };
}

/**
 * Is the memory LIVE OBJECTS, or heap the runtime simply has not given back?
 *
 * These need opposite responses and we could not tell them apart. Measured on
 * prod, the CP climbs ~0.7 MB per request to a ~4.2 GB plateau; none of the
 * in-process caches explain that (rateLimit is bounded at 200k buckets with LRU
 * eviction; the proxy caches are keyed by sandbox — thousands of small entries).
 *
 * The cgroup counts RESIDENT PAGES, which includes heap the collector has freed
 * but the allocator has not returned to the kernel. So:
 *
 * `heapUsed` covers JavaScript objects; `external` covers native allocations
 * attributed to those objects; process RSS covers resident pages for the Bun
 * process; cgroup memory.current additionally includes other charged pages in
 * the unit. A large RSS/cgroup gap above heapUsed can therefore mean live native
 * socket buffers (a stalled streamed response below the Bun floor), external
 * buffers, allocator-retained pages, or some combination. These readings locate
 * the ownership domain; none alone proves that the pages are garbage.
 *
 * One cheap call, reported on every sample. Without it, any conclusion about
 * "the CP leaks" is a guess — and the last guess (a 283 MB working set, taken
 * from a freshly-booted process) is what miscalibrated this file's thresholds.
 */
export function readHeap(): { rss: number; heapUsed: number; heapTotal: number; external: number } {
  try {
    const m = process.memoryUsage();
    return { rss: m.rss ?? 0, heapUsed: m.heapUsed ?? 0, heapTotal: m.heapTotal ?? 0, external: (m as any).external ?? 0 };
  } catch {
    return { rss: 0, heapUsed: 0, heapTotal: 0, external: 0 };
  }
}

const gb = (b: number) => (b / 1024 ** 3).toFixed(2) + ' GB';

// ── FORCED COLLECTION: make the reset happen instead of waiting for it ────────
//
// The shape of every climb in this file's history is the same: heapTotal sits
// at 0.05-0.15 GB, `external` carries the gigabytes, and rss follows external.
// admin.ts (2026-08-14) already named the mechanism — JSC schedules its full
// collection off the size of the JS OBJECT heap, which stays tiny, while the
// request and response bodies that actually fill the cgroup are native buffers
// it only frees as a by-product of that collection. So the CP sawtooths: ~30
// minutes of growth, then a collapse to ~0.3 GB when a full GC finally runs.
// "The pathology is not a high number; it is the RESET FAILING TO HAPPEN."
//
// Under enough load the reset comes too late. Prod 2026-09-15 17:54-18:17 UTC:
// one tenant at ~12 req/s (exec, file reads, file writes — 6405 + 5060 + 1405
// in 17 min) took a freshly-booted instance from external 0.2 GB to 4.25 GB
// (heapTotal 0.15 GB) in 23 minutes at 150-500 MB/min; rss crossed the 3.0 GB
// handover line at 18:17:29 and the CP replaced itself. The handover worked,
// but it is the wrong tool: a 10 s blue-green swap and a page, to do what one
// full collection does in milliseconds on a 100 MB object heap.
//
// So the sample loop now asks for that collection itself, once `external` has
// reached FORCE_GC_EXTERNAL_BYTES, at most once a minute, including during a
// CAS sweep. The sweep holds a compact SHA-prefix array, but its response
// buffers and parsed manifests are temporary. A running sweep does not prove
// that all external memory is live, and must not disable collection for hours.
// Bun.gc(true) is
// synchronous; the line it logs carries external and rss before and after and
// the pause in ms, so whether this works is on the [mem] lines within an hour
// of deploying it and not a matter of opinion. If external does NOT fall, the
// buffers are genuinely referenced and the hunt moves to who holds them; the
// handover stays underneath either way.
export const FORCE_GC_EXTERNAL_BYTES = 1 * 1024 ** 3;
export const FORCE_GC_MIN_INTERVAL_MS = 60_000;
export function shouldForceCollection(a: {
  externalBytes: number; now: number; lastAt: number;
}): { force: boolean; reason: string } {
  if (a.externalBytes < FORCE_GC_EXTERNAL_BYTES) {
    return { force: false, reason: `external ${gb(a.externalBytes)} is under the ${gb(FORCE_GC_EXTERNAL_BYTES)} line` };
  }
  if (a.now - a.lastAt < FORCE_GC_MIN_INTERVAL_MS) {
    return { force: false, reason: `last forced collection was ${Math.round((a.now - a.lastAt) / 1000)}s ago` };
  }
  return { force: true, reason: `external ${gb(a.externalBytes)} at or above the ${gb(FORCE_GC_EXTERNAL_BYTES)} line` };
}

// ── A HEAP SNAPSHOT WHEN THE BYTES ARE HELD ─────────────────────────────────
//
// The holder line names object TYPES; 190,000 Uint8Arrays holding 5 GB with
// the body budget idle (prod 2026-09-16 08:17 UTC, low load) needs the
// RETAINERS, and only a heap snapshot has them. Written to disk, analysed
// off-process by scripts/heap-holders.ts - the analysis allocates maps over a
// million nodes, which is exactly the memory this process is short of when
// the snapshot is worth taking. Once an hour at most; the walk pauses the
// event loop for seconds, which a handover would cost anyway.
export const HEAP_SNAPSHOT_AT_BYTES = parseBytesEnv('PT_HEAP_SNAPSHOT_AT_BYTES', 2.5 * 1024 ** 3);
export const HEAP_SNAPSHOT_MIN_INTERVAL_MS = 60 * 60_000;
export const HEAP_SNAPSHOT_DIR = process.env.PT_HEAP_SNAPSHOT_DIR || '/var/lib/platinum/heap';

/**
 * The same directory, resolved per call.
 *
 * HEAP_SNAPSHOT_DIR freezes the env at module load, which is right for the
 * watcher (one process, one directory, decided at boot) and wrong for anything
 * that wants to point a single snapshot somewhere else — a test, or an
 * operator with a bigger disk mounted after the fact.
 */
export function heapSnapshotDir(): string {
  return process.env.PT_HEAP_SNAPSHOT_DIR || '/var/lib/platinum/heap';
}
export const HEAP_SNAPSHOT_KEEP = 3;

function parseBytesEnv(name: string, dflt: number): number {
  const v = Number(process.env[name]);
  return Number.isFinite(v) && v > 0 ? Math.floor(v) : dflt;
}

/**
 * How close to the handover line RSS must be for the snapshot to be worth
 * taking on RSS alone.
 *
 * WHY AN RSS ARM EXISTS AT ALL. The external-bytes trigger catches a pile of
 * ArrayBuffers, which is one way a CP fills up and the one this file was
 * written for. It is not the only way, and it does not catch the leak prod has
 * now: measured 2026-09-23, external held at ~48% of RSS the whole way up, so a
 * process walking 0.6 GB -> 3.5 GB in ~23 minutes tops out near 1.6 GB
 * external — under the 2.5 GB gate, every single cycle. The CP handed itself
 * over roughly 62 times that day (the comment above calls 48/day "a bug that
 * must be found") and never once wrote the snapshot that would name the holder.
 * heapHolders.ts was ready to answer the question and was never given an input.
 *
 * 0.9 of the handover trigger, not of the cgroup limit: the snapshot is only
 * diagnostically interesting when the process is about to be replaced, and
 * taking it just BEFORE the swap puts the walk's event-loop pause in a window
 * the handover was going to cost anyway — the same trade the interval comment
 * above already accepts.
 */
export const HEAP_SNAPSHOT_AT_HANDOVER_FRACTION = 0.9;

export function shouldSnapshotHeap(a: {
  externalBytes: number;
  now: number;
  lastAt: number;
  enabled?: boolean;
  /** cgroup memory.current. Absent from an older caller, which keeps external-only behaviour. */
  rssBytes?: number;
  /** handoverTrigger(limitBytes).triggerBytes for this process. */
  handoverTriggerBytes?: number;
}): boolean {
  if (a.enabled === false) return false;
  // The interval is the cost control and governs BOTH arms, so it is checked
  // once, first, rather than duplicated into each.
  if (a.now - a.lastAt < HEAP_SNAPSHOT_MIN_INTERVAL_MS) return false;
  if (a.externalBytes >= HEAP_SNAPSHOT_AT_BYTES) return true;
  const rss = a.rssBytes, trig = a.handoverTriggerBytes;
  if (Number.isFinite(rss) && Number.isFinite(trig) && (trig as number) > 0
      && (rss as number) >= (trig as number) * HEAP_SNAPSHOT_AT_HANDOVER_FRACTION) return true;
  return false;
}

/** Take the snapshot, write it, prune to the newest HEAP_SNAPSHOT_KEEP. Returns the path or null. */
export async function writeHeapSnapshot(dir = HEAP_SNAPSHOT_DIR): Promise<string | null> {
  try {
    const { mkdirSync, readdirSync, unlinkSync, statSync } = await import('node:fs');
    const { join } = await import('node:path');
    mkdirSync(dir, { recursive: true });
    const t0 = performance.now();
    const snap = (Bun as any).generateHeapSnapshot?.();
    if (!snap) return null;
    const walkMs = Math.round(performance.now() - t0);
    const path = join(dir, `heap-${new Date().toISOString().replace(/[:.]/g, '-')}.json`);
    const text = JSON.stringify(snap);
    await Bun.write(path, text);
    const nodes = Array.isArray(snap.nodes) ? snap.nodes.length / 4 : 0;
    console.warn(`[mem] heap snapshot written: ${path} (${(text.length / 1048576).toFixed(0)} MB, ${nodes} nodes, walk ${walkMs} ms). ` +
      `Analyse: bun scripts/heap-holders.ts ${path}`);
    const files = readdirSync(dir).filter((f) => f.startsWith('heap-') && f.endsWith('.json'))
      .map((f) => ({ f, t: statSync(join(dir, f)).mtimeMs })).sort((a, b) => b.t - a.t);
    for (const old of files.slice(HEAP_SNAPSHOT_KEEP)) { try { unlinkSync(join(dir, old.f)); } catch { /* best effort */ } }
    return path;
  } catch (e: any) {
    console.warn(`[mem] heap snapshot failed: ${e?.message ?? e}`);
    return null;
  }
}

/** casGC's lease flag, imported lazily so memoryWatch boots on a CP with the GC off. */
async function sweepInProgressSafe(): Promise<boolean> {
  try { return (await import('./casGC')).sweepInProgress(); } catch { return false; }
}

/**
 * Run the collection and say what it did. Returns what the next sample should
 * see; the caller logs it on the [mem] stream.
 */
export async function forceCollection(reason: string, before: { external: number; rss: number }): Promise<void> {
  const t0 = performance.now();
  try { Bun.gc(true); } catch { /* not running under Bun — nothing to force */ }
  const pauseMs = Math.round(performance.now() - t0);
  const after = readHeap();
  const m = await readOwnMemory();
  console.log(`[mem] forced full collection (${reason}): external ${gb(before.external)} -> ${gb(after.external)}, ` +
    `rss ${gb(before.rss)} -> ${gb(m?.usedBytes ?? before.rss)}, pause ${pauseMs} ms`);
  // A COLLECTION THAT FREES LITTLE MEANS THE BYTES ARE HELD. Say by whom, on
  // the same line stream, so the next climb explains itself instead of
  // costing a night of guessing. Prod 2026-09-15 21:58 UTC: external 2.17 ->
  // 1.63 GB with the body budget never full - the holder was the via-proxy
  // GET /files path the budget had not covered. bun:jsc's heap statistics are
  // an object-type histogram (cheap; no snapshot), joined with what this
  // process already knows: the body budget and the in-flight probe.
  if (before.external >= 1 * 1024 ** 3 && after.external > before.external * 0.8) {
    let types = 'n/a';
    try {
      const { heapStats } = await import('bun:jsc');
      const h = heapStats();
      types = Object.entries(h.objectTypeCounts as Record<string, number>)
        .sort((a, b) => b[1] - a[1]).slice(0, 8).map(([k, v]) => `${k}=${v}`).join(' ') +
        ` extraMemory=${gb(h.extraMemorySize ?? 0)}`;
    } catch { /* not under Bun */ }
    let budget = 'n/a';
    try {
      const { bodyBudgetStats } = await import('./bodyBudget');
      const b = bodyBudgetStats();
      const busiest = b.perOrg[0];
      budget = `inUse=${gb(b.inUseBytes)} totalReserved=${gb(b.totalReservedBytes)} waiters=${b.waiters} transfers=${b.activeTransfers} ` +
        `transferWaiters=${b.transferWaiters} busiestOrgTransfers=${busiest ? busiest.active + busiest.waiting : 0} ` +
        `admitted=${b.admitted} refused=${b.refused} transfersRefused=${b.transfersRefused} peakInUse=${gb(b.peakInUse)} peakTotalReserved=${gb(b.peakTotalReserved)}`;
    } catch { /* absent */ }
    const q = inFlightProbe?.() ?? { now: -1, peak: -1 };
    console.warn(`[mem] collection freed <20% of ${gb(before.external)} external — the bytes are HELD. ` +
      `inFlight=${q.now} peak=${q.peak}; body budget ${budget}; heap types: ${types}`);
  }
}

/** Samples used for the growth rate. 10 x 30 s = a 5-minute window. */
export const SAMPLES_FOR_RATE = 10;

// ── SAMPLING CADENCE vs REPORTING CADENCE ───────────────────────────────────
//
// These used to be the same thing and that is what made the fastest excursion
// ever recorded invisible. Measured cgroup trace, one control plane:
//
//     0.23 -> 0.98 -> 2.43 -> 3.96 -> 5.45 GB in four seconds  (~1.3 GB/s)
//
// then OOM-killed against MemoryMax=6G. The self-watch sampled every 30 s and
// arms its handover at 3.00 GB, so it crossed the arm line somewhere between
// second 2 and second 3 of a five-second event. No threshold tuning reaches
// that: the loop was ASLEEP for the whole excursion. Two operator-facing
// numbers then lied about it — this process logged
// `rss=0.17 GB ... level=ok growth=-7MB/min` sixteen seconds before it died, and
// systemd reported `245.3M memory peak` on a unit the kernel killed at anon-rss
// 6,276,844 kB.
//
// So the two cadences are now separate.
//
//   SAMPLE_INTERVAL_MS is what the loop does: two small reads out of
//   /sys/fs/cgroup. At one second it sees a four-second event four times over,
//   and it costs nothing measurable.
//
//   REPORT_INTERVAL_MS is what the journal sees, unchanged at 30 s, so log
//   volume and the ten-sample growth window are exactly what they were.
//
// AND THE ARMING TIMELINE IS UNCHANGED. SUSTAIN_SAMPLES is stated in selfHeal.ts
// as a count of 30-second samples because that is how often this loop used to
// run. Sampling 30x more often must not arm a handover 30x sooner, so sustained
// pressure is measured as a DURATION here and converted back into the same
// sample count: first observation over the line counts as 1, and one further
// REPORT_INTERVAL_MS of continuous pressure counts as 2 — the same instants the
// old loop would have reached.
//
// WHAT FAST SAMPLING DOES NOT FIX, stated so nobody expects it to. A handover
// takes roughly two minutes: start the peer, health-gate it, drain this one. It
// cannot outrun 1.3 GB/s and no sampling rate makes it able to. What one-second
// sampling buys is that the excursion is SEEN, recorded, and alerted on instead
// of being absent from every number an operator can read afterwards. The
// shed brake reduces refusal churn; it does not bound every source of growth.
export const SAMPLE_INTERVAL_MS = (): number => {
  const raw = process.env.PT_MEM_SAMPLE_MS;
  const n = raw === undefined || raw === '' ? NaN : parseInt(raw, 10);
  // Floor at 100 ms. Below that the read cost stops being negligible and the
  // loop starts competing with the thing it is watching.
  return Number.isFinite(n) && n >= 100 ? n : 1_000;
};

/** How often a sample reaches the journal and the growth window. */
export const REPORT_INTERVAL_MS = 30_000;

/**
 * A one-sample climb this large is an EXCURSION, reported whatever the absolute
 * level is.
 *
 * The level thresholds answer "how close is this process to its cap"; they
 * cannot answer "is it moving faster than anything can respond to", and that is
 * the question the 1.3 GB/s event posed. 256 MiB in one second is ~5x the
 * fastest sustained climb ever recorded outside an excursion (266 MB/min) and
 * far above the sawtooth, so it does not fire on healthy operation.
 */
export const EXCURSION_BYTES_PER_S = 256 * 1024 ** 2;

/** How often cp.memory.selfheal_exhausted may re-raise while the condition holds. */
export const BUDGET_ALERT_INTERVAL_MS = 60 * 60_000;

/**
 * MB/min across the sample window, or null if we cannot yet say.
 *
 * Reported because "5.11 GB" alone does not distinguish the two situations that
 * matter: a CP parked just over a threshold, and one 24 minutes from the cap.
 * Last night's climb ran at 214 MB/min; healthy sawtooth traffic averages out
 * near zero over five minutes and goes NEGATIVE on the down-stroke, which is why
 * the projection below refuses to extrapolate a non-positive rate rather than
 * printing a nonsense ETA.
 *
 * Endpoint-to-endpoint on purpose, not a fit: the question is "how far has it
 * moved in five minutes", and a least-squares slope over a sawtooth would smooth
 * away exactly the step changes worth seeing.
 */
export function growthRateMbPerMin(samples: { t: number; used: number }[]): number | null {
  if (samples.length < 2) return null;
  const a = samples[0]!;
  const b = samples[samples.length - 1]!;
  const minutes = (b.t - a.t) / 60_000;
  if (minutes <= 0) return null;
  return (b.used - a.used) / (1024 ** 2) / minutes;
}

/** Human ETA to the cap at the current rate, or an honest refusal to guess. */
export function etaText(
  m: { usedBytes: number; limitBytes: number },
  growthMbMin: number | null,
): string {
  if (growthMbMin === null) return 'unknown (not enough samples yet)';
  if (growthMbMin <= 0) return 'never at the current rate (flat or falling)';
  const remainingMb = (m.limitBytes - m.usedBytes) / (1024 ** 2);
  if (remainingMb <= 0) return 'already there';
  return `~${Math.round(remainingMb / growthMbMin)} min`;
}

let started = false;
let prevLevel: MemoryLevel = 'ok';
/** First instant of the current unbroken run above the handover line, or null. */
let overSinceMs: number | null = null;
/** Latched for the lifetime of a launched handover, so we never launch twice. */
let handoverInProgress = false;

// ── THE HIGH-WATER MARK ─────────────────────────────────────────────────────
//
// A gauge that reads healthy on a dying process is worse than no gauge. The
// instantaneous value is a fair answer to "what is it now" and a completely
// false answer to "what has this process done", and the second question is the
// one an operator is asking after an OOM kill. So the peak is kept, with the
// instant it happened and the fastest rate ever observed, and it is reported on
// every line and offered to /metrics — an instantaneous number is never the
// whole story again.
//
// PEAK IS NEVER RESET at runtime. It is a property of this process's life; the
// successor gets a fresh one because it is a fresh process, which is the correct
// boundary.
let peakBytes = 0;
let peakAtMs = 0;
let fastestBytesPerS = 0;
let fastestAtMs = 0;
let lastSampleAtMs = 0;
let lastSampleBytes = 0;
let excursions = 0;

// ── THE HIGH-WATER MARK THAT SURVIVES THE KILL ──────────────────────────────
//
// Everything above is in-process, so an OOM kill erases all of it: the alert
// fires, the process dies, and the successor starts with peakBytes = 0. That is
// correct for "what has THIS process done" and useless for "what happened".
//
// The two places an operator looks after the fact are both wrong:
//
//   - `systemctl show -p MemoryPeak` reads the cgroup of the unit's CURRENT
//     invocation. After a restart that is the SUCCESSOR's cgroup, which has
//     been up for seconds. This is not a subtlety — it is how the original
//     triage of this failure got `MemoryPeak=245.3M` for a process the kernel
//     had killed at 2 GB, and concluded memory was fine.
//   - `[mem] rss=… rssPeak=…` in the journal stops at the last report BEFORE
//     the kill, and the reports are 30 s apart while an excursion is 3 s long.
//
// So the peak is written to the state directory, which systemd creates before
// ExecStart and which OUTLIVES the process — the same directory and the same
// reasoning as selfHeal.ts's handover budget. The successor reads it at boot
// and reports what its predecessor reached. Detection is still not mitigation:
// the excursion alert fires in the same second as the kill, and nothing here
// changes that. What it changes is that the evidence is still there afterwards.
//
// Written from the fast loop, so it captures the samples DURING an excursion
// (0.13 -> 0.97 -> 1.46 -> 1.98 GB at one second apart, in the measured case),
// not just the 30 s report cadence. Throttled so an ordinary hour of serving
// does not write: only a NEW peak at least PEAK_WRITE_DELTA above the one on
// disk, and at most one write per PEAK_WRITE_MIN_MS.
const PEAK_WRITE_DELTA = 16 * 1024 ** 2;
const PEAK_WRITE_MIN_MS = 2_000;

/** systemd's StateDirectory=, when it set one; the shared path otherwise. */
function stateDir(): string {
  const d = (process.env.STATE_DIRECTORY ?? '').split(':')[0].trim();
  return d || '/var/lib/platinum';
}
const peakStatePath = (): string => `${stateDir()}/cp-memory-peak.json`;

export interface MemoryPeakRecord {
  peakBytes: number;
  peakAt: string;
  limitBytes: number;
  fastestBytesPerS: number;
  excursions: number;
  pid: number;
  /** Identifies the WRITING life, so a record cannot be read back as its own predecessor. */
  instance: string;
  startedAt: string;
  sourceVersion: string | null;
}

let priorPeak: MemoryPeakRecord | null = null;
let lastPeakWriteAt = 0;
let lastPeakWriteBytes = 0;
let peakWriteFailed = false;
let processStartedAt = new Date().toISOString();
// Not the pid: a pid is stable across a test's simulated restart and would make
// the own-record guard untestable, and a recycled pid would make it wrong.
let instanceId = crypto.randomUUID();

/**
 * The predecessor's high-water mark, or null when there is no usable record.
 *
 * Null is the honest answer for a first boot, a unit with no StateDirectory, a
 * read-only or missing state directory, and a corrupt file — every one of which
 * must read as "not known", never as zero.
 */
export function previousPeak(): MemoryPeakRecord | null {
  return priorPeak;
}

/** True when the peak could not be persisted, so /metrics can say the record is stale. */
export function peakPersistenceFailed(): boolean {
  return peakWriteFailed;
}

async function loadPriorPeak(): Promise<void> {
  try {
    const f = Bun.file(peakStatePath());
    if (!(await f.exists())) return;
    const r = JSON.parse(await f.text());
    if (typeof r?.peakBytes !== 'number' || !Number.isFinite(r.peakBytes) || r.peakBytes <= 0) return;
    // A record this process itself wrote is not a PREDECESSOR's record. Only
    // possible if the file survived without a restart (a crash-free reload), but
    // reporting our own peak as the last life's would be a lie of exactly the
    // kind this exists to stop.
    if (r.instance === instanceId) return;
    priorPeak = r as MemoryPeakRecord;
  } catch {
    // A corrupt or unreadable record is "not known". It must never be fatal:
    // this is diagnostics, and a control plane that refuses to boot because it
    // could not read its own postmortem file is strictly worse than the failure.
  }
}

async function persistPeak(usedBytes: number, limitBytes: number, atMs: number): Promise<void> {
  if (usedBytes < lastPeakWriteBytes + PEAK_WRITE_DELTA) return;
  if (atMs - lastPeakWriteAt < PEAK_WRITE_MIN_MS) return;
  lastPeakWriteAt = atMs;
  lastPeakWriteBytes = usedBytes;
  const rec: MemoryPeakRecord = {
    peakBytes: usedBytes,
    peakAt: new Date(atMs).toISOString(),
    limitBytes,
    fastestBytesPerS: Math.round(fastestBytesPerS),
    excursions,
    pid: process.pid,
    instance: instanceId,
    startedAt: processStartedAt,
    sourceVersion: process.env.PT_SOURCE_VERSION ?? null,
  };
  try {
    // Whole-file write of a ~200-byte JSON object. Deliberately NOT
    // write-temp-then-rename: a torn read is already handled (loadPriorPeak
    // treats unparseable content as "not known"), and a rename per excursion
    // sample is more filesystem work in the exact seconds this process can least
    // afford it.
    await Bun.write(peakStatePath(), JSON.stringify(rec));
    peakWriteFailed = false;
  } catch (e: any) {
    // Once, then silent. A state directory that cannot be written is a
    // deployment fact, not a per-second event.
    if (!peakWriteFailed) {
      peakWriteFailed = true;
      console.warn(`[mem] could not persist the memory high-water mark to ${peakStatePath()} ` +
        `(${e?.message ?? e}) — after a restart this unit's peak will be unrecoverable, and ` +
        `systemctl's MemoryPeak reports the SUCCESSOR's cgroup, not the killed process's`);
    }
  }
}

/**
 * What this process has actually done to memory, for /metrics and /health/deep.
 *
 * `ageMs` is part of the answer, not decoration: a gauge read from a sampler
 * that has not run for 16 seconds must say so, because that is exactly the state
 * in which the old one reported `level=ok` on a process that was already dying.
 */
export function memorySnapshot(): {
  usedBytes: number; peakBytes: number; peakAgeMs: number; ageMs: number;
  fastestBytesPerS: number; excursions: number; sampleIntervalMs: number;
} {
  const now = Date.now();
  return {
    usedBytes: lastSampleBytes,
    peakBytes,
    peakAgeMs: peakAtMs ? now - peakAtMs : -1,
    ageMs: lastSampleAtMs ? now - lastSampleAtMs : -1,
    fastestBytesPerS: Math.round(fastestBytesPerS),
    excursions,
    sampleIntervalMs: SAMPLE_INTERVAL_MS(),
  };
}

/** Test-only: reset the announce latch. */
export function __resetMemoryWatch(): void {
  prevLevel = 'ok';
  overSinceMs = null;
  handoverInProgress = false;
  peakBytes = 0; peakAtMs = 0; fastestBytesPerS = 0; fastestAtMs = 0;
  lastSampleAtMs = 0; lastSampleBytes = 0; excursions = 0;
  priorPeak = null; lastPeakWriteAt = 0; lastPeakWriteBytes = 0; peakWriteFailed = false;
  // A reset stands in for a restart, so it must look like a different life.
  instanceId = crypto.randomUUID();
  processStartedAt = new Date().toISOString();
}

/** Test-only: exercise the two halves of the persisted peak without a loop. */
export const __peakStateForTest = {
  path: peakStatePath,
  load: loadPriorPeak,
  persist: persistPeak,
};

/**
 * Fold one sample into the high-water state.
 *
 * Pure apart from the module counters, and exported so the excursion arithmetic
 * is testable without a cgroup: this is the calculation that decides whether an
 * event like the measured 0.23 -> 5.45 GB in four seconds is seen at all.
 */
export function observeSample(usedBytes: number, atMs: number): {
  bytesPerS: number | null; excursion: boolean; sampleIntervalMs: number | null;
} {
  let bytesPerS: number | null = null;
  let sampleIntervalMs: number | null = null;
  let excursion = false;
  if (lastSampleAtMs) {
    const dt = (atMs - lastSampleAtMs) / 1000;
    if (dt > 0) {
      sampleIntervalMs = atMs - lastSampleAtMs;
      bytesPerS = (usedBytes - lastSampleBytes) / dt;
      if (bytesPerS > fastestBytesPerS) { fastestBytesPerS = bytesPerS; fastestAtMs = atMs; }
      if (bytesPerS >= EXCURSION_BYTES_PER_S) { excursion = true; excursions++; }
    }
  }
  if (usedBytes > peakBytes) { peakBytes = usedBytes; peakAtMs = atMs; }
  lastSampleAtMs = atMs;
  lastSampleBytes = usedBytes;
  return { bytesPerS, excursion, sampleIntervalMs };
}

/**
 * Fast growth with ample headroom is a diagnostic, not a proven capability
 * loss. On 2026-09-18 all 21 morning alerts recovered within the next report,
 * in the same process, below half of its 7 GiB limit. Use the existing
 * handover fraction as the escalation line. Below it, keep logs and metrics
 * without sending even warning events. Retain errors for an unknown
 * limit, where there is no evidence that the process has safe headroom.
 */
export function shouldReportMemoryExcursion(a: { usedBytes: number; limitBytes: number }): boolean {
  const hasHeadroom = Number.isFinite(a.limitBytes) && a.limitBytes > 0 &&
    Number.isFinite(a.usedBytes) && a.usedBytes >= 0 &&
    a.usedBytes < a.limitBytes * HANDOVER_FRACTION;
  return !hasHeadroom;
}

/** A logged benign spike must not consume a dangerous spike's alert cooldown. */
export function excursionDelivery(a: {
  usedBytes: number; limitBytes: number; now: number; lastLogAt: number; lastAlertAt: number;
}): { log: boolean; alert: boolean } {
  return {
    log: a.now - a.lastLogAt >= 60_000,
    alert: shouldReportMemoryExcursion(a) && a.now - a.lastAlertAt >= 60_000,
  };
}

/** A rate sample establishes growth, not its cause or whether it will persist. */
export function memoryExcursionMessage(a: {
  usedBytes: number; limitBytes: number; peakBytes: number;
  bytesPerSecond: number; sampleIntervalMs: number;
}): string {
  return `control plane memory rose at ${(a.bytesPerSecond / 1024 ** 2).toFixed(0)} MB/s over ` +
    `a measured ${a.sampleIntervalMs} ms interval — ${gb(a.usedBytes)} of a ${gb(a.limitBytes)} ` +
    `cgroup limit, process-lifetime cgroup peak ${gb(a.peakBytes)}. ` +
    `If this growth persists, the cgroup limit can be reached before a blue-green handover completes. ` +
    `The cause is not established by this sample. Compare heap/external bytes, CAS sweep activity, ` +
    `and the braked/unbraked refusal counts for this interval in the event context. ` +
    `A historical refusal storm caused rapid growth, but this event alone does not prove request churn ` +
    `or an imminent OOM. Detection is not mitigation. ` +
    `After a restart, systemctl MemoryPeak describes the successor; this process's sampled peak is ` +
    `persisted at ${peakStatePath()} and reported by the successor at boot.`;
}

export function startMemoryWatch(): void {
  if (started) return;
  started = true;
  (async () => {
    // Read the predecessor's record BEFORE anything else can overwrite it, and
    // say what it found. This is the line that would have prevented the original
    // misdiagnosis: it names the peak the LAST life reached, in the journal, at
    // the top of this life.
    await loadPriorPeak();
    if (priorPeak) {
      console.warn(`[mem] previous instance of this unit peaked at ${gb(priorPeak.peakBytes)} ` +
        `of a ${gb(priorPeak.limitBytes)} limit at ${priorPeak.peakAt} ` +
        `(pid ${priorPeak.pid}, up since ${priorPeak.startedAt}, ${priorPeak.excursions} excursions, ` +
        `fastest ${(priorPeak.fastestBytesPerS / 1024 ** 2).toFixed(0)} MB/s). ` +
        `systemctl's MemoryPeak for this unit now reports THIS process's cgroup, not that one's.`);
    }
    const first = await readOwnMemory();
    if (!first) {
      // Not fatal — a dev box or a container without cgroup v2. Say so once
      // rather than looping silently, so "no memory alerts" is never mistaken
      // for "memory is fine".
      console.log('[mem] cgroup v2 memory accounting unavailable — self-watch disabled');
      return;
    }
    if (!Number.isFinite(first.limitBytes)) {
      // THE 2026-08-08 CONDITION, stated at boot. Without MemoryMax this
      // process can reach the node's limit and take sshd down with it, which
      // is what made a 13-minute outage need a power-cycle to end.
      capabilityLost(
        'cp.memory.unbounded',
        `this control plane has NO cgroup memory limit (memory.max = max), so if it grows it will ` +
          `exhaust the NODE and the kernel's global OOM killer will fire — taking sshd and caddy ` +
          `with it, which is how 2026-08-08 needed a power-cycle to recover. Set MemoryMax on ` +
          `platinum-control-plane@.service.`,
        { usedBytes: first.usedBytes },
      );
    } else {
      const h0 = readHeap();
      console.log(`[mem] self-watch on: ${gb(first.usedBytes)} rss of ${gb(first.limitBytes)} limit ` +
        `(heapUsed ${gb(h0.heapUsed)}, heapTotal ${gb(h0.heapTotal)})`);
    }
    // State the self-heal's posture at boot, whichever way it lands. "No
    // handover happened" must never be ambiguous between "not needed" and
    // "silently disarmed" — that ambiguity is what let the removed drain be
    // believed in for four days.
    const t0 = handoverTrigger(first.limitBytes);
    console.log(`[mem] self-heal handover ${t0.armed ? 'ARMED at ' + t0.why : 'DISARMED — ' + t0.why}`);
    if (!t0.armed && Number.isFinite(first.limitBytes)) {
      capabilityLost(
        'cp.selfheal.disarmed',
        `the memory self-heal is NOT armed on this control plane: ${t0.why}. Memory pressure will be ` +
          `handled exactly as it was before 2026-08-14 — the cgroup OOM killer takes this unit at ` +
          `MemoryMax and Restart=always brings it back, with in-flight requests DROPPED rather than ` +
          `drained and the leader lease left to expire on its 30 s TTL.`,
        { limitBytes: first.limitBytes, triggerBytes: t0.triggerBytes },
      );
    }
    let state: HandoverState = await loadState();
    // Rate limit for the budget-exhausted alert. The condition it reports is
    // held, not momentary — it stays true for as long as it takes an attempt to
    // age out of the 24h window — so the sample loop would otherwise re-raise it
    // every 30 s. Hourly is enough to keep "still uncovered" on the board without
    // becoming the storm this change is undoing; the first one is immediate
    // because lastBudgetAlertAt starts at 0.
    let lastBudgetAlertAt = 0;
    let lastForcedGcAt = 0;
    let lastHeapSnapshotAt = 0;
    const recent: { t: number; used: number }[] = [];
    let lastReportAt = 0;
    let lastExcursionAlertAt = 0;
    let lastExcursionLogAt = 0;
    let previousShed = shedBrakeCounters();
    while (true) {
      await Bun.sleep(SAMPLE_INTERVAL_MS());
      const m = await readOwnMemory();
      if (!m) continue;
      const now = Date.now();
      const { bytesPerS, excursion, sampleIntervalMs } = observeSample(m.usedBytes, now);
      const heap = readHeap();
      const shed = shedBrakeCounters();
      const shedBrakedInSample = Math.max(0, shed.braked - previousShed.braked);
      const shedUnbrakedInSample = Math.max(0, shed.unbraked - previousShed.unbraked);
      previousShed = shed;
      const sweepRunning = await sweepInProgressSafe();
      // On the FAST loop, so an excursion's own samples reach disk. Awaited
      // rather than fired and forgotten: an unawaited write per sample is
      // another unbounded set of live objects, which is the failure mode this
      // whole file is about.
      await persistPeak(peakBytes, m.limitBytes, now);

      // Every excursion remains in metrics and the persisted peak. With ample
      // headroom it produces only a rate-limited journal line, not an external
      // error-tracking event. Error reporting has its own cooldown so a benign
      // sample cannot silence a dangerous one seconds later.
      if (excursion) {
        const delivery = excursionDelivery({ ...m, now,
          lastLogAt: lastExcursionLogAt, lastAlertAt: lastExcursionAlertAt });
        const q0 = inFlightProbe?.() ?? { now: -1, peak: -1 };
        if (delivery.log) {
          lastExcursionLogAt = now;
          console.warn(`[mem] EXCURSION ${(bytesPerS! / 1024 ** 2).toFixed(0)} MB/s ` +
            `rss=${gb(m.usedBytes)} peak=${gb(peakBytes)} inFlight=${q0.now}`);
        }
        if (delivery.alert) {
          lastExcursionAlertAt = now;
          capabilityLost(
            'cp.memory.excursion',
            memoryExcursionMessage({ ...m, peakBytes, bytesPerSecond: bytesPerS!, sampleIntervalMs: sampleIntervalMs! }),
            { usedBytes: m.usedBytes, limitBytes: m.limitBytes, peakBytes,
              bytesPerSecond: Math.round(bytesPerS!), sampleIntervalMs,
              excursions, inFlight: q0.now, inFlightPeak: q0.peak,
              ...heap, sweepRunning, shedBrakedInSample, shedUnbrakedInSample,
              shedDelayed: shed.delayed, shedMaxDelayed: shed.maxDelayed },
          );
        }
      }

      // Fold this sample into the memory-admission valve (memoryAdmission.ts).
      // Single writer: the request path only reads the latched boolean. One
      // journal line per engage/release transition, never per sample — the
      // per-request refusals are counted, not logged, so a flood cannot turn
      // the mitigation into the log storm this whole file exists to avoid.
      const shedTransition = updateMemoryShedLatch({ usedBytes: m.usedBytes, limitBytes: m.limitBytes, excursion }, now);
      if (shedTransition === 'engaged') {
        const c = memoryAdmissionCounters();
        console.warn(`[mem] ADMISSION VALVE ENGAGED at rss=${gb(m.usedBytes)} of ${gb(m.limitBytes)} ` +
          `(${((m.usedBytes / m.limitBytes) * 100).toFixed(0)}%) — shedding customer writes (POST/PUT/PATCH /v1/*) ` +
          `with a braked 503 + Connection: close until rss falls, so the armed handover can complete before the ` +
          `cgroup kill. episode #${c.engagements}. /health and /internal fleet control stay served.`);
      } else if (shedTransition === 'released') {
        const c = memoryAdmissionCounters();
        console.warn(`[mem] admission valve RELEASED at rss=${gb(m.usedBytes)} of ${gb(m.limitBytes)} ` +
          `(${((m.usedBytes / m.limitBytes) * 100).toFixed(0)}%) — customer writes flowing again; ` +
          `${c.sheds} write(s) shed across ${c.engagements} episode(s) this process.`);
      }
      const { level, announce } = decideMemoryLevel({ ...m, prevLevel });
      const fc = shouldForceCollection({ externalBytes: heap.external, now, lastAt: lastForcedGcAt });
      if (fc.force) {
        lastForcedGcAt = now;
        await forceCollection(fc.reason, { external: heap.external, rss: m.usedBytes });
      }
      if (shouldSnapshotHeap({
          externalBytes: heap.external, now, lastAt: lastHeapSnapshotAt,
          rssBytes: m.usedBytes, handoverTriggerBytes: handoverTrigger(m.limitBytes).triggerBytes,
        })) {
        lastHeapSnapshotAt = now;
        await writeHeapSnapshot();
      }
      // The growth window stays on the REPORT cadence: SAMPLES_FOR_RATE is
      // documented as "10 x 30 s = a 5-minute window", and feeding it one-second
      // samples would quietly turn it into a ten-second one.
      const dueForReport = now - lastReportAt >= REPORT_INTERVAL_MS;
      if (dueForReport) {
        recent.push({ t: now, used: m.usedBytes });
        if (recent.length > SAMPLES_FOR_RATE) recent.shift();
      }
      const growthMbMin = growthRateMbPerMin(recent);
      // Sampled on every tick, not just on alert: the SHAPE of the divergence
      // over time is the evidence, and it is worthless if only captured once
      // things are already bad.
      // Queue depth beside memory, on the same line: the growth and the reason
      // for it are the same event, and correlating them after the fact across
      // two log streams is how the cause stayed unidentified for eight OOMs.
      const q = inFlightProbe?.() ?? { now: -1, peak: -1 };
      const transport = responseStreamDiagnostics();
      // THE PEAK IS ON THE LINE, next to the instantaneous value.
      //
      // `rss=0.17 GB ... level=ok growth=-7MB/min` was logged sixteen seconds
      // before this process was OOM-killed at 6.3 GB. Every word of it was true
      // and the line as a whole was a lie, because an instantaneous sample
      // cannot describe a process that spends most of its time somewhere else.
      // rssPeak is this process's own high-water mark and never falls; maxRate
      // is the fastest climb ever observed on the fast loop. Between them, a
      // healthy-looking line can no longer hide an excursion that has already
      // happened.
      if (dueForReport) {
        lastReportAt = now;
        // `rss=`/`rssPeak=` are the cgroup reading less its clean page cache
        // (the keys operators and alert-cron grep for); `pageCache=` is that
        // cache; `processRss=` is this process alone.
        console.log(`[mem] rss=${gb(m.usedBytes)} rssPeak=${gb(peakBytes)} processRss=${gb(heap.rss)} ` +
          `pageCache=${gb(m.pageCacheBytes)} ` +
          `maxRate=${(fastestBytesPerS / 1024 ** 2).toFixed(0)}MB/s excursions=${excursions} ` +
          `heapUsed=${gb(heap.heapUsed)} ` +
          `heapTotal=${gb(heap.heapTotal)} external=${gb(heap.external)} ` +
          `inFlight=${q.now} peak=${q.peak} responseStreams=${transport.active} level=${level} ` +
          `growth=${growthMbMin === null ? '?' : growthMbMin.toFixed(0)}MB/min`);
      }
      if (announce) {
        capabilityLost(
          'cp.memory.pressure',
          `control plane memory at ${gb(m.usedBytes)} of its ${gb(m.limitBytes)} cgroup limit ` +
            `(${Math.round((m.usedBytes / m.limitBytes) * 100)}%), heapUsed ${gb(heap.heapUsed)}, ` +
            `growth ${growthMbMin === null ? 'unknown' : growthMbMin.toFixed(0) + ' MB/min'} over the ` +
            `last ${SAMPLES_FOR_RATE} samples, projected to the ${gb(m.limitBytes)} cap in ` +
            `${etaText(m, growthMbMin)}. ` +
            `MEASURED: rss and heapUsed are read from this process's own cgroup and runtime each 30 s; ` +
            `the growth rate and projection are extrapolated from those samples and assume the current ` +
            `rate holds. ` +
            `WHAT HAPPENS NOW, AUTOMATICALLY: at 50% of the cap this process hands over to the peer ` +
            `colour — the peer is started, health-gated, and binds :3000 alongside this one via ` +
            `SO_REUSEPORT before this one drains and exits (selfHeal.ts). If you are reading THIS page ` +
            `it means the handover did not happen, so check for a cp.memory.handover or ` +
            `cp.selfheal.disarmed event first: the self-heal is bounded to ${MAX_PER_DAY} handovers per ` +
            `rolling 24h and one per 15 min, and refuses when either bound is hit. Underneath it, unchanged: ` +
            `the cgroup OOM killer takes this unit at MemoryMax (OOMPolicy=kill) and Restart=always ` +
            `brings it back in ~2 s, with in-flight requests DROPPED rather than drained. ` +
            `TRIAGE — (1) heapUsed vs rss above: if heapUsed stays FLAT while rss climbs, the growth is ` +
            `NATIVE (allocator arenas), not JS objects, and no amount of JS-side queue bounding will fix ` +
            `it; (2) 'inFlight' on the [mem] lines. Note the two climbs measured so far DISAGREE about ` +
            `load: 2026-08-09 was described as load-driven, but the 2026-08-14 climb ran 0.80 -> 5.94 GB ` +
            `over 24 min with inFlight at 0 on almost every sample, so what drives it is NOT established ` +
            `— treat any single-cause explanation in older comments as unconfirmed. (3) A ` +
            `[pool:req]/[pool:ctl] SATURATED alert alongside this was shown on 2026-08-09 to be ` +
            `downstream of a stalled event loop, so do not start from the DB pool: that reading cost a ` +
            `full night of triage on 2026-08-08.`,
          { usedBytes: m.usedBytes, limitBytes: m.limitBytes, level,
            heapUsed: heap.heapUsed, heapTotal: heap.heapTotal, external: heap.external,
            inFlight: q.now, inFlightPeak: q.peak,
            // heapUsed close to rss = live objects (a real leak). heapUsed far
            // below rss = native memory the JS heap cannot see (the 2026-08-09
            // shape: 0.57 GB heap under a 5 GB rss).
            heapFractionOfRss: m.usedBytes ? +(heap.heapUsed / m.usedBytes).toFixed(3) : 0,
            growthMbPerMin: growthMbMin === null ? null : +growthMbMin.toFixed(1),
            etaToCap: etaText(m, growthMbMin) },
        );
      }
      prevLevel = level;

      // ── ACT ───────────────────────────────────────────────────────────────
      // Every bound lives in decideHandover, which is pure and tested. This
      // block does only the side effects, in an order chosen so that a crash at
      // any point cannot produce an unbounded retry: the attempt is BUDGETED AND
      // PERSISTED BEFORE it is launched. Recording after a successful launch
      // would be the more natural order and is wrong — the launch ends this
      // process, so a handover that succeeded but was never written down would
      // leave the successor with a fresh budget, which is precisely the loop the
      // per-day cap exists to prevent.
      const t = handoverTrigger(m.limitBytes);
      // SUSTAINED PRESSURE AS A DURATION, converted back to the sample count
      // decideHandover expects.
      //
      // SUSTAIN_SAMPLES is stated in selfHeal.ts in units of the 30-second
      // sample this loop used to take, so counting one-second samples would arm
      // a handover thirty times sooner than the number was chosen for — a
      // single-second spike would satisfy "two consecutive samples", which is
      // exactly what SUSTAIN_SAMPLES exists to refuse. Measuring how LONG the
      // pressure has held and dividing by the report interval reproduces the old
      // instants exactly: the first observation over the line is 1, and one
      // further 30 s of unbroken pressure is 2.
      const over = t.armed && m.usedBytes >= t.triggerBytes;
      if (!over) overSinceMs = null;
      else if (overSinceMs === null) overSinceMs = now;
      const consecutiveOver = overSinceMs === null
        ? 0
        : Math.floor((now - overSinceMs) / REPORT_INTERVAL_MS) + 1;
      // Ask casGC, not the database. Imported here rather than at module scope
      // so memoryWatch keeps booting on a control plane where the GC is off.
      const d = decideHandover({
        usedBytes: m.usedBytes,
        limitBytes: m.limitBytes,
        now: Date.now(),
        uptimeMs: process.uptime() * 1000,
        consecutiveOver,
        state,
        // A draining instance (its own handover client already terminated by
        // the unit stop) must never launch again — systemd would refuse the
        // duplicate and page cp.memory.handover_failed for nothing.
        inProgress: handoverInProgress || handoverTookUsDown(),
        sweepRunning,
        growthBytesPerMin: growthMbMin === null ? null : growthMbMin * 1024 ** 2,
      });
      if (d.handover) {
        handoverInProgress = true;
        state = recordAttempt(state, Date.now());
        await saveState(state);
        announceHandover({
          usedBytes: m.usedBytes,
          limitBytes: m.limitBytes,
          triggerBytes: d.triggerBytes,
          reason: d.reason,
          countLast24h: state.attempts.length,
          uptimeMs: process.uptime() * 1000,
        });
        const launched = await launchHandover(d.reason);
        // UNLATCH EITHER WAY, and let MIN_INTERVAL_MS be the real bound.
        //
        // Latching for the process lifetime looks safer and is not. The normal
        // case ends with this process stopped by the swap, so the latch never
        // matters. The case that DOES matter is the abort path: if the peer
        // fails its health gate, cp-swap.sh stops the peer and leaves us
        // serving — still climbing, now with a latch that would forbid another
        // attempt forever, so a transient gate failure (the peer's /health does
        // `select 1`, so a DB blip is enough) would silently commit us to the
        // OOM kill. The 15-minute minimum interval already prevents a second
        // launch during the ~2-minute swap window, and the per-24h budget still
        // caps total attempts, so nothing is unbounded by unlatching here.
        handoverInProgress = false;
        if (!launched) {
          // The transient unit never started, so NOTHING was touched: no peer
          // was brought up and this instance was never signalled. The attempt
          // is already counted against the budget, so a persistently broken
          // systemd-run costs at most MAX_PER_DAY attempts and then falls
          // through to the cgroup backstop.
          capabilityLost(
            'cp.memory.handover_failed',
            `the control plane could not LAUNCH its self-heal handover (systemd-run failed — see the ` +
              `[selfheal] line above for the exact error). Nothing was changed: this instance is still ` +
              `serving and no peer was started, so there is no outage. But the memory pressure is ` +
              `UNRELIEVED and the cgroup OOM kill at MemoryMax is now the only thing left below it, ` +
              `which drops in-flight requests instead of draining them. Check that ` +
              `/opt/platinum/infra/cp-handover.sh exists and is executable and that systemd-run is on ` +
              `PATH for this unit.`,
            { usedBytes: m.usedBytes, limitBytes: m.limitBytes, triggerBytes: d.triggerBytes,
              handoverCountLast24h: state.attempts.length },
          );
        }
      } else if (t.armed && m.usedBytes >= t.triggerBytes) {
        // Over the line but refused. Always say WHY: a self-heal that silently
        // declines is indistinguishable from one that is not wired up, and that
        // is the exact failure this whole change exists to correct.
        // On the REPORT cadence, not the sample cadence: this branch is reached
        // on every sample while the condition holds, and at one second that is
        // thirty identical lines a minute drowning the thing they describe.
        if (dueForReport) console.log(`[selfheal] over the line but not handing over: ${d.reason}`);
        // ...and the journal is not enough when the reason is EXHAUSTION.
        //
        // The other refusals here are transient and self-correcting — a handover
        // already running, the 15-minute minimum interval, the boot-loop floor —
        // and the next sample or two clears them. Budget exhaustion is not: it
        // holds for as long as it takes an attempt to age out of the 24h window,
        // and for that whole time the mitigation is off and the OOM kill is the
        // only thing underneath. decideHandover's own reason string says it must
        // be escalated; a console.log on a box nobody is tailing is not an
        // escalation. Prod 2026-09-02 reached exactly this state and the only
        // trace was six pages about the handovers that had worked.
        //
        // Rate-limited because the branch runs on every 30 s sample.
        const recentAttempts = attemptsInWindow(state, Date.now());
        if (recentAttempts.length >= MAX_PER_DAY
            && Date.now() - lastBudgetAlertAt >= BUDGET_ALERT_INTERVAL_MS) {
          lastBudgetAlertAt = Date.now();
          announceBudgetExhausted({
            usedBytes: m.usedBytes,
            limitBytes: m.limitBytes,
            triggerBytes: d.triggerBytes,
            reason: d.reason,
            countLast24h: recentAttempts.length,
          });
        }
      }
    }
  })();
}
