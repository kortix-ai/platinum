// Self-watch on the control plane's own memory.
//
// Between 2026-08-07 and 2026-08-08 this process was OOM-killed EIGHT times,
// every one at ~15.8 GB of a 16 GB node, and nobody was told. The kernel's
// global OOM killer took the whole box with it: sshd could not fork a session
// while the box still answered ping, so recovery needed a Scaleway power-cycle.
// The first anyone knew was a customer reporting a bricked session.
//
// Two things now stand between us and that. The systemd unit carries
// MemoryMax, so the CGROUP killer takes this unit alone and systemd restarts it
// — the node survives regardless. That is containment. This file is the
// WARNING: the growth is not instant (minutes), so there is time to page a
// human while the CP is still serving, and time to see WHICH way it is
// climbing. It does NOT act: an in-process recycler has to be calibrated
// against a steady state we cannot yet state honestly (see the threshold note
// below), and MemoryMax + Restart=always already bound the damage to ~2 s.
//
// WHAT DRIVES THE GROWTH — corrected 2026-08-09, measured, supersedes the
// earlier "work queueing behind a stalled database" reading:
// it is LOAD-driven and NATIVE. Watched live from 0.29 -> 5.03 GB in ~20 min
// (~4 MB/s) while heapUsed stayed FLAT at 0.57 GB; the growth sat in four
// [anon] arenas of exactly 1 GiB, re-sampled 58 s apart at the SAME addresses
// (one grew +177 MB in that window). Those are the native allocator's arenas,
// not the JS heap (that shows separately as [anon:WKFastMalloc], 211 MB).
// Idle, the same binary is flat at 0.17-0.24 GB for 15+ min.
// It is NOT the database: throughout the climb inFlight was 0-1 and
// pg_stat_activity showed ZERO application queries running — the pool reported
// a 69 s acquire against an IDLE server because the event loop was stalled, not
// because connections were scarce. Pool saturation is DOWNSTREAM of this.
//
// ALERTS on the cgroup, because that is the number the kernel kills on, and it
// counts the buffers, sockets and pending request bodies that made up the
// 15.8 GB. REPORTS the heap alongside it, because the cgroup alone cannot tell
// a leak from freed-but-unreturned pages — see readHeap().

import { capabilityLost } from './capabilityLoss';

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
 * These fractions are LEFT ALONE anyway, deliberately. They are alert-only and
 * erring high just costs lead time, whereas re-deriving them requires knowing
 * the real working set — and we do not, until the proxy is instrumented and the
 * native growth is attributed. Calibrating twice off a wrong number (283 MB,
 * then 4.2 GB) is enough; the third attempt should be driven by data, not by
 * another plausible-looking snapshot.
 *
 * DO NOT hang self-terminating behaviour off these numbers until that is done.
 * A recycler pinned below a contested "normal" is a scheduled restart loop.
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
 *   heapUsed ≈ rss   → live objects are genuinely retained: a real leak, hunt it
 *   heapUsed << rss  → freed-but-unreturned pages: the ceiling contains it and
 *                      the fix is allocation rate, not object lifetime
 *
 * One cheap call, reported on every sample. Without it, any conclusion about
 * "the CP leaks" is a guess — and the last guess (a 283 MB working set, taken
 * from a freshly-booted process) is what miscalibrated this file's thresholds.
 */
export function readHeap(): { heapUsed: number; heapTotal: number; external: number } {
  try {
    const m = process.memoryUsage();
    return { heapUsed: m.heapUsed ?? 0, heapTotal: m.heapTotal ?? 0, external: (m as any).external ?? 0 };
  } catch {
    return { heapUsed: 0, heapTotal: 0, external: 0 };
  }
}

const gb = (b: number) => (b / 1024 ** 3).toFixed(2) + ' GB';

let started = false;
let prevLevel: MemoryLevel = 'ok';
/** Test-only: reset the announce latch. */
export function __resetMemoryWatch(): void { prevLevel = 'ok'; }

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
    while (true) {
      await Bun.sleep(30_000);
      const m = await readOwnMemory();
      if (!m) continue;
      const { level, announce } = decideMemoryLevel({ ...m, prevLevel });
      const heap = readHeap();
      // Sampled on every tick, not just on alert: the SHAPE of the divergence
      // over time is the evidence, and it is worthless if only captured once
      // things are already bad.
      // Queue depth beside memory, on the same line: the growth and the reason
      // for it are the same event, and correlating them after the fact across
      // two log streams is how the cause stayed unidentified for eight OOMs.
      const q = inFlightProbe?.() ?? { now: -1, peak: -1 };
      console.log(`[mem] rss=${gb(m.usedBytes)} heapUsed=${gb(heap.heapUsed)} ` +
        `heapTotal=${gb(heap.heapTotal)} external=${gb(heap.external)} ` +
        `inFlight=${q.now} peak=${q.peak} level=${level}`);
      if (announce) {
        capabilityLost(
          'cp.memory.pressure',
          `control plane memory at ${gb(m.usedBytes)} of its ${gb(m.limitBytes)} cgroup limit ` +
            `(${Math.round((m.usedBytes / m.limitBytes) * 100)}%), heapUsed ${gb(heap.heapUsed)}. ` +
            `NOTHING RECOVERS THIS AUTOMATICALLY — an operator must act. This message used to ` +
            `promise a self-drain at 'critical'; that drain was removed and never replaced, and the ` +
            `promise outlived it (found 2026-08-13). 'critical' is computed and logged, and no code ` +
            `consumes it: grep "'critical'" in memoryWatch.ts returns the threshold and this string, ` +
            `nothing else. What actually happens is the cgroup OOM killer takes this unit at ` +
            `MemoryMax=6G and Restart=always brings it back (OOMPolicy=kill) — so the NODE is safe, ` +
            `but in-flight requests are DROPPED, not drained. A restart is what clears it: measured ` +
            `2026-08-13, rss 5.55 GB -> 0.12 GB. TRIAGE, in this order — (1) heapUsed vs rss on the [mem] lines: if heapUsed stays ` +
            `FLAT while rss climbs, the growth is NATIVE (allocator arenas), not JS objects, and no ` +
            `amount of JS-side queue bounding will fix it; (2) 'inFlight' on the same line: the ` +
            `2026-08-09 climb ran at inFlight=0-1 against a database with ZERO queries in ` +
            `pg_stat_activity, so a [pool:req]/[pool:ctl] SATURATED alert alongside this is a ` +
            `CONSEQUENCE of the stalled event loop, not the cause; (3) request volume — the growth is ` +
            `load-driven and stops dead when traffic drops. Do NOT start from the DB pool: that ` +
            `reading cost a full night of triage on 2026-08-08.`,
          { usedBytes: m.usedBytes, limitBytes: m.limitBytes, level,
            heapUsed: heap.heapUsed, heapTotal: heap.heapTotal, external: heap.external,
            inFlight: q.now, inFlightPeak: q.peak,
            // heapUsed close to rss = live objects (a real leak). heapUsed far
            // below rss = native memory the JS heap cannot see (the 2026-08-09
            // shape: 0.57 GB heap under a 5 GB rss).
            heapFractionOfRss: m.usedBytes ? +(heap.heapUsed / m.usedBytes).toFixed(3) : 0 },
        );
      }
      prevLevel = level;

    }
  })();
}
