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
// WARNING: the growth is not instant (minutes, driven by work queueing behind a
// stalled database), so there is time to page a human while the CP is still
// serving, and time to see WHICH way it is climbing.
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
            `(${Math.round((m.usedBytes / m.limitBytes) * 100)}%). At the limit this process — and ` +
            `only this process — is killed and restarted in ~2s; the node is not at risk. Measured ` +
            `steady state is 4.2-4.3 GB and FLAT, so this is genuinely above normal. First check the ` +
            `DB pool ([pool:req]/[pool:ctl] SATURATED): every OOM of 2026-08-07/08 was work queueing ` +
            `behind a stalled database, and the growth there ran to ~15.8 GB.`,
          { usedBytes: m.usedBytes, limitBytes: m.limitBytes, level,
            heapUsed: heap.heapUsed, heapTotal: heap.heapTotal, external: heap.external,
            // heapUsed close to rss = live objects (a real leak). heapUsed far
            // below rss = freed pages the allocator has not returned.
            heapFractionOfRss: m.usedBytes ? +(heap.heapUsed / m.usedBytes).toFixed(3) : 0 },
        );
      }
      prevLevel = level;
    }
  })();
}
