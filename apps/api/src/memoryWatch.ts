// Self-watch on the control plane's own memory.
//
// Between 2026-08-07 and 2026-08-08 this process was OOM-killed EIGHT times,
// every one at ~15.8 GB of a 16 GB node, and nobody was told. The kernel's
// global OOM killer took the whole box with it: sshd could not fork a session
// while the box still answered ping, so recovery needed a Scaleway power-cycle.
// The first anyone knew was a customer reporting a bricked session.
//
// Two things now stand between us and that. The systemd unit carries
// MemoryMax=6G, so the CGROUP killer takes this unit alone and systemd restarts
// it — the node survives regardless. That is containment. This file is the
// WARNING: the growth is not instant (minutes, driven by work queueing behind a
// stalled database), so there is time to page a human while the CP is still
// serving, and time to see WHICH way it is climbing.
//
// Reads the cgroup, not the heap. Bun's own heap statistics do not include the
// buffers, sockets and pending request bodies that actually made up the 15.8 GB,
// and it is the cgroup number that the kernel kills on.

import { capabilityLost } from './capabilityLoss';

const CGROUP_ROOT = '/sys/fs/cgroup';

/** Warn well before the wall: the climb takes minutes, so 70% is actionable. */
const WARN_FRACTION = 0.70;
/** By here it is going to be killed unless something changes. */
const CRITICAL_FRACTION = 0.85;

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
      console.log(`[mem] self-watch on: ${gb(first.usedBytes)} of ${gb(first.limitBytes)} limit`);
    }
    while (true) {
      await Bun.sleep(30_000);
      const m = await readOwnMemory();
      if (!m) continue;
      const { level, announce } = decideMemoryLevel({ ...m, prevLevel });
      if (announce) {
        capabilityLost(
          'cp.memory.pressure',
          `control plane memory at ${gb(m.usedBytes)} of its ${gb(m.limitBytes)} cgroup limit ` +
            `(${Math.round((m.usedBytes / m.limitBytes) * 100)}%). This process is killed at the ` +
            `limit and restarted. The known cause is work queueing behind a STALLED DATABASE — ` +
            `check the DB pool ([pool:req]/[pool:ctl] SATURATED) before suspecting a leak; steady-` +
            `state working set is ~283 MB.`,
          { usedBytes: m.usedBytes, limitBytes: m.limitBytes, level },
        );
      }
      prevLevel = level;
    }
  })();
}
