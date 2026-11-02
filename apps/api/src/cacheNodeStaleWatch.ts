// A ready cache node that stops heartbeating tells nobody.
//
// Freshness already removes it from host topology after thirty seconds, so
// nothing breaks: hosts fall through to object storage and serve the same
// bytes more slowly. That is exactly the problem. A node can be down for days
// — failed to come back from a reboot, an array that did not reassemble, an
// agent that will not start — and the only trace is a hit rate that is lower
// than it used to be, which nobody is watching per-node.
//
// The larger a node is, the longer that silence costs. A node holding a third
// of a region's cache disappearing is a third of the region's fills going to
// object storage until somebody happens to open the admin panel.
//
// So: five minutes of silence from a node that is supposed to be ready
// escalates once, through the same path every other control-plane alert takes
// (Better Stack via observability.ts), and then suppresses for an hour so a
// node that stays down does not become a page every minute. Coming back
// clears the suppression, so the NEXT disappearance is a fresh alert rather
// than a silent one.
//
// The same watch pages on a node that is beating but starved by its own Go
// garbage collector. PROD 2026-10-15: both nodes sat at their GOMEMLIMIT and
// spent most of their cores in GC mark, slow enough that hosts timed out and
// sent ~55% of L2 reads to S3, while every heartbeat field read healthy.

import { eq } from 'drizzle-orm';
import { db } from './db/client';
import { cacheNodes } from './db/schema';
import { captureMessage } from './observability';

/**
 * Ten times the heartbeat interval and ten times the topology freshness
 * window. Long enough that an agent restart, a deploy roll, or a brief network
 * partition passes underneath it without paging anyone; short enough that a
 * node that failed to come back from a reboot is known about within the hour
 * it happened rather than the week.
 */
export const CACHE_NODE_STALE_AFTER_MS = 5 * 60_000;

/** One alert per node per hour while it stays down. */
export const CACHE_NODE_STALE_SUPPRESSION_MS = 60 * 60_000;

/**
 * Half of the node's CPU spent in GC since its previous beat. A healthy node
 * spends a few percent; the 2026-10-15 nodes spent most of the box.
 */
export const CACHE_NODE_GC_CPU_FRACTION_ALERT = 0.5;

/**
 * The live heap within a tenth of GOMEMLIMIT: the runtime is about to collect
 * continuously to stay under it. This is the warning before the CPU burn.
 */
export const CACHE_NODE_HEAP_LIMIT_ALERT = 0.9;

const CHECK_INTERVAL_MS = 60_000;

/** node id -> when we last escalated for it. Cleared when the node returns. */
const escalated = new Map<string, number>();
/** The same, for GC pressure. Cleared when the pressure goes away. */
const gcEscalated = new Map<string, number>();
let started = false;

export type StaleCacheNodeRow = {
  id: string;
  label: string;
  region: string;
  lastHeartbeat: Date | null;
};

/**
 * Decide which of the currently-silent nodes to escalate for, and record the
 * escalation. Pure apart from the module's suppression map, so the policy is
 * testable without a database or a live Sentry.
 *
 * `silent` is every ready node past the staleness threshold. Any node NOT in
 * that list is beating again, so its suppression is dropped here rather than
 * expiring on a timer — a node that flaps down, up, and down again deserves
 * the second alert.
 */
export function escalateStaleCacheNodes(
  silent: StaleCacheNodeRow[],
  allReadyNodeIds: string[],
  now: number,
): StaleCacheNodeRow[] {
  return escalateOnce(escalated, silent, allReadyNodeIds, now);
}

/** Same policy as escalateStaleCacheNodes, for nodes under GC pressure. */
export function escalateGcPressuredCacheNodes<T extends { id: string }>(
  pressured: T[],
  allReadyNodeIds: string[],
  now: number,
): T[] {
  return escalateOnce(gcEscalated, pressured, allReadyNodeIds, now);
}

function escalateOnce<T extends { id: string }>(
  state: Map<string, number>,
  flagged: T[],
  allReadyNodeIds: string[],
  now: number,
): T[] {
  const stillFlagged = new Set(flagged.map((n) => n.id));
  for (const id of allReadyNodeIds) {
    if (!stillFlagged.has(id)) state.delete(id);
  }
  // A node that left the ready state entirely (disabled, deleted) should not
  // hold a suppression entry forever either.
  const known = new Set(allReadyNodeIds);
  for (const id of [...state.keys()]) {
    if (!known.has(id)) state.delete(id);
  }
  const fresh: T[] = [];
  for (const node of flagged) {
    const last = state.get(node.id);
    if (last !== undefined && now - last < CACHE_NODE_STALE_SUPPRESSION_MS) continue;
    state.set(node.id, now);
    fresh.push(node);
  }
  return fresh;
}

/**
 * Why a node's latest beat says it is starved by GC, or null. Reads only what
 * the beat reported: a node too old to send these fields is never flagged.
 */
export function cacheNodeGcPressure(metadata: Record<string, unknown> | null): string | null {
  const m = metadata ?? {};
  const frac = typeof m.gc_cpu_fraction === 'number' ? m.gc_cpu_fraction : null;
  if (frac !== null && frac >= CACHE_NODE_GC_CPU_FRACTION_ALERT) {
    return `is spending ${Math.round(frac * 100)}% of its CPU in garbage collection`;
  }
  const live = typeof m.heap_live_bytes === 'number' ? m.heap_live_bytes : null;
  const limit = typeof m.go_memory_limit_bytes === 'number' ? m.go_memory_limit_bytes : null;
  if (live !== null && limit !== null && limit > 0 && live >= limit * CACHE_NODE_HEAP_LIMIT_ALERT) {
    const gb = (b: number) => (b / 1e9).toFixed(1);
    return `has a live heap of ${gb(live)} GB against a ${gb(limit)} GB GOMEMLIMIT`;
  }
  return null;
}

/** One pass. Exported so a test, or an operator, can run it on demand. */
export async function checkStaleCacheNodes(now = new Date()): Promise<StaleCacheNodeRow[]> {
  const cutoff = new Date(now.getTime() - CACHE_NODE_STALE_AFTER_MS);
  const ready = await db.select({
    id: cacheNodes.id, label: cacheNodes.label, region: cacheNodes.region,
    lastHeartbeat: cacheNodes.lastHeartbeat, metadata: cacheNodes.metadata,
  }).from(cacheNodes).where(eq(cacheNodes.state, 'ready'));
  // A registered node that has NEVER beaten is silent too — that is precisely
  // an enrollment that completed and an agent that then failed to start.
  const silent = ready.filter((n) => n.lastHeartbeat === null || n.lastHeartbeat < cutoff);
  const toAlert = escalateStaleCacheNodes(silent, ready.map((n) => n.id), now.getTime());
  for (const node of toAlert) {
    const silentFor = node.lastHeartbeat === null
      ? 'has never heartbeated since it registered'
      : `has not heartbeated for ${Math.round((now.getTime() - node.lastHeartbeat.getTime()) / 60_000)} minutes`;
    captureMessage(
      `regional cache node ${node.label} (${node.region}) ${silentFor}`,
      'error',
      { alertKey: `cache_node.stale.${node.id}`, nodeId: node.id, region: node.region },
    );
  }
  // GC pressure is judged only from a beat that is still fresh; a silent node
  // has already paged above, and its last reading says nothing about now.
  const pressured = ready
    .filter((n) => n.lastHeartbeat !== null && n.lastHeartbeat >= cutoff)
    .map((n) => ({ ...n, reason: cacheNodeGcPressure(n.metadata) }))
    .filter((n): n is typeof n & { reason: string } => n.reason !== null);
  for (const node of escalateGcPressuredCacheNodes(pressured, ready.map((n) => n.id), now.getTime())) {
    captureMessage(
      `regional cache node ${node.label} (${node.region}) ${node.reason}`,
      'error',
      { alertKey: `cache_node.gc_pressure.${node.id}`, nodeId: node.id, region: node.region },
    );
  }
  return toAlert;
}

/**
 * `isLeader` is required, not optional. Blue-green runs two control planes on
 * the same port and the same database; without the gate a single silent node
 * would page twice, and the suppression map is per-process so the second one
 * would not be deduplicated away.
 */
export function startCacheNodeStaleWatch(isLeader: () => boolean): void {
  if (started) return;
  started = true;
  const tick = () => {
    if (!isLeader()) {
      // A follower keeps no suppression state, so the moment it is promoted it
      // starts from a clean slate rather than inheriting a stale silence.
      escalated.clear();
      gcEscalated.clear();
      return;
    }
    checkStaleCacheNodes().catch((e) => {
      // A failed check must never take the control plane with it, and must
      // never be silent either: "no cache alerts" would otherwise be
      // indistinguishable from "the checker has been throwing for a week".
      console.warn('[cache-node-watch] stale check failed:', e);
    });
  };
  const timer = setInterval(tick, CHECK_INTERVAL_MS);
  // Never hold the process open on this alone.
  if (typeof timer === 'object' && timer !== null && 'unref' in timer) (timer as any).unref();
}

export function resetCacheNodeStaleWatchForTest(): void {
  escalated.clear();
  gcEscalated.clear();
  started = false;
}
