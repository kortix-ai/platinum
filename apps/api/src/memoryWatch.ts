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

export async function readOwnMemory(): Promise<{ usedBytes: number; limitBytes: number } | null> {
  const cg = await ownCgroupPath();
  if (!cg) return null;
  const [used, limit] = await Promise.all([
    readCgroupNumber(`${cg}/memory.current`),
    readCgroupNumber(`${cg}/memory.max`),
  ]);
  if (used === null || limit === null) return null;
  return { usedBytes: used, limitBytes: limit };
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
// reached FORCE_GC_EXTERNAL_BYTES, at most once a minute, and never while a
// CAS sweep holds its 1.6 GiB live set (a full mark over that every minute is
// a real pause for nothing — the sweep's memory is live). Bun.gc(true) is
// synchronous; the line it logs carries external and rss before and after and
// the pause in ms, so whether this works is on the [mem] lines within an hour
// of deploying it and not a matter of opinion. If external does NOT fall, the
// buffers are genuinely referenced and the hunt moves to who holds them; the
// handover stays underneath either way.
export const FORCE_GC_EXTERNAL_BYTES = 1 * 1024 ** 3;
export const FORCE_GC_MIN_INTERVAL_MS = 60_000;
export function shouldForceCollection(a: {
  externalBytes: number; now: number; lastAt: number; sweepRunning: boolean;
}): { force: boolean; reason: string } {
  if (a.externalBytes < FORCE_GC_EXTERNAL_BYTES) {
    return { force: false, reason: `external ${gb(a.externalBytes)} is under the ${gb(FORCE_GC_EXTERNAL_BYTES)} line` };
  }
  if (a.sweepRunning) {
    return { force: false, reason: 'a CAS sweep is running — its live set is real memory, not garbage' };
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
export const HEAP_SNAPSHOT_KEEP = 3;

function parseBytesEnv(name: string, dflt: number): number {
  const v = Number(process.env[name]);
  return Number.isFinite(v) && v > 0 ? Math.floor(v) : dflt;
}

export function shouldSnapshotHeap(a: { externalBytes: number; now: number; lastAt: number; enabled?: boolean }): boolean {
  if (a.enabled === false) return false;
  if (a.externalBytes < HEAP_SNAPSHOT_AT_BYTES) return false;
  return a.now - a.lastAt >= HEAP_SNAPSHOT_MIN_INTERVAL_MS;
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
/** Consecutive samples at or above the handover line — see SUSTAIN_SAMPLES. */
let consecutiveOver = 0;
/** Latched for the lifetime of a launched handover, so we never launch twice. */
let handoverInProgress = false;
/** Test-only: reset the announce latch. */
export function __resetMemoryWatch(): void {
  prevLevel = 'ok';
  consecutiveOver = 0;
  handoverInProgress = false;
}

export function startMemoryWatch(): void {
  if (started) return;
  started = true;
  (async () => {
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
    while (true) {
      await Bun.sleep(30_000);
      const m = await readOwnMemory();
      if (!m) continue;
      const { level, announce } = decideMemoryLevel({ ...m, prevLevel });
      const heap = readHeap();
      const sweepRunning = await sweepInProgressSafe();
      const fc = shouldForceCollection({ externalBytes: heap.external, now: Date.now(), lastAt: lastForcedGcAt, sweepRunning });
      if (fc.force) {
        lastForcedGcAt = Date.now();
        await forceCollection(fc.reason, { external: heap.external, rss: m.usedBytes });
      }
      if (shouldSnapshotHeap({ externalBytes: heap.external, now: Date.now(), lastAt: lastHeapSnapshotAt })) {
        lastHeapSnapshotAt = Date.now();
        await writeHeapSnapshot();
      }
      recent.push({ t: Date.now(), used: m.usedBytes });
      if (recent.length > SAMPLES_FOR_RATE) recent.shift();
      const growthMbMin = growthRateMbPerMin(recent);
      // Sampled on every tick, not just on alert: the SHAPE of the divergence
      // over time is the evidence, and it is worthless if only captured once
      // things are already bad.
      // Queue depth beside memory, on the same line: the growth and the reason
      // for it are the same event, and correlating them after the fact across
      // two log streams is how the cause stayed unidentified for eight OOMs.
      const q = inFlightProbe?.() ?? { now: -1, peak: -1 };
      const transport = responseStreamDiagnostics();
      // `rss=` is the cgroup reading (the key operators and alert-cron grep
      // for); `processRss=` is this process alone.
      console.log(`[mem] rss=${gb(m.usedBytes)} processRss=${gb(heap.rss)} heapUsed=${gb(heap.heapUsed)} ` +
        `heapTotal=${gb(heap.heapTotal)} external=${gb(heap.external)} ` +
        `inFlight=${q.now} peak=${q.peak} responseStreams=${transport.active} level=${level} ` +
        `growth=${growthMbMin === null ? '?' : growthMbMin.toFixed(0)}MB/min`);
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
      consecutiveOver = t.armed && m.usedBytes >= t.triggerBytes ? consecutiveOver + 1 : 0;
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
        console.log(`[selfheal] over the line but not handing over: ${d.reason}`);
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
