// A storage node that stops heartbeating tells nobody.
//
// The freshness window in storageNodeTopology already removes it from topology
// after thirty seconds, so nothing breaks: reads fall through to object
// storage, which is authoritative for every byte the node was serving (ADR-002)
// and simply slower. THAT IS EXACTLY THE PROBLEM. Nothing is lost and nothing
// errors, so a node can be down for days — failed to come back from a reboot,
// an array that did not reassemble, an agent that will not start — and the only
// trace is a hit rate lower than it used to be, which nobody watches per-node.
//
// The larger a node is, the longer that silence costs: a node holding a third
// of a region's working set disappearing is a third of the region's reads going
// to object storage, indefinitely, until somebody happens to open the panel.
//
// So: five minutes of silence from a node that is supposed to be serving
// escalates once, through the same path every other control-plane alert takes
// (Better Stack via observability.ts), and then suppresses for an hour so a
// node that stays down does not page every minute. Coming back clears the
// suppression, so the NEXT disappearance is a fresh alert rather than a silent
// one.
//
// `offline` is deliberately NOT watched. That state is an operator saying "I
// know, the box is gone" — paging about it is paging somebody about a fact they
// entered themselves.

import { inArray } from 'drizzle-orm';
import { db } from './db/client';
import { storageNodes } from './db/schema';
import { captureMessage } from './observability';

/**
 * Ten times the heartbeat interval and ten times the freshness window. Long
 * enough that an agent restart, a deploy roll or a brief partition passes
 * underneath it; short enough that a node which failed to come back from a
 * reboot is known about within the hour it happened rather than the week.
 */
export const STORAGE_NODE_STALE_AFTER_MS = 5 * 60_000;

/** One alert per node per hour while it stays down. */
export const STORAGE_NODE_STALE_SUPPRESSION_MS = 60 * 60_000;

const CHECK_INTERVAL_MS = 60_000;

/** The states a node is EXPECTED to be beating in. */
const WATCHED_STATES = ['joining', 'ready', 'degraded', 'draining'] as const;

/** node id -> when we last escalated for it. Cleared when the node returns. */
const escalated = new Map<string, number>();
let started = false;

export type StaleStorageNodeRow = {
  id: string;
  label: string;
  region: string;
  state: string;
  lastHeartbeat: Date | null;
};

/**
 * Decide which of the currently-silent nodes to escalate for, and record the
 * escalation. Pure apart from the module's suppression map, so the policy is
 * testable without a database or a live alerting backend.
 *
 * `silent` is every watched node past the staleness threshold. Any watched node
 * NOT in that list is beating again, so its suppression is dropped here rather
 * than expiring on a timer — a node that flaps down, up and down again deserves
 * the second alert.
 */
export function escalateStaleStorageNodes(
  silent: StaleStorageNodeRow[],
  allWatchedNodeIds: string[],
  now: number,
): StaleStorageNodeRow[] {
  const stillSilent = new Set(silent.map((n) => n.id));
  for (const id of allWatchedNodeIds) {
    if (!stillSilent.has(id)) escalated.delete(id);
  }
  // A node that left the watched states entirely (offline, disabled, removed,
  // deleted) should not hold a suppression entry forever either.
  const known = new Set(allWatchedNodeIds);
  for (const id of [...escalated.keys()]) {
    if (!known.has(id)) escalated.delete(id);
  }
  const fresh: StaleStorageNodeRow[] = [];
  for (const node of silent) {
    const last = escalated.get(node.id);
    if (last !== undefined && now - last < STORAGE_NODE_STALE_SUPPRESSION_MS) continue;
    escalated.set(node.id, now);
    fresh.push(node);
  }
  return fresh;
}

/** One pass. Exported so a test, or an operator, can run it on demand. */
export async function checkStaleStorageNodes(now = new Date()): Promise<StaleStorageNodeRow[]> {
  const cutoff = new Date(now.getTime() - STORAGE_NODE_STALE_AFTER_MS);
  const watched = await db.select({
    id: storageNodes.id, label: storageNodes.label, region: storageNodes.region,
    state: storageNodes.state, lastHeartbeat: storageNodes.lastHeartbeat,
  }).from(storageNodes).where(inArray(storageNodes.state, WATCHED_STATES as unknown as string[]));
  // A registered node that has NEVER beaten is silent too — that is precisely
  // an enrollment that completed and an agent that then failed to start, which
  // is the single most common way a new box is quietly useless.
  const silent = watched.filter((n) => n.lastHeartbeat === null || n.lastHeartbeat < cutoff);
  const toAlert = escalateStaleStorageNodes(silent, watched.map((n) => n.id), now.getTime());
  for (const node of toAlert) {
    const silentFor = node.lastHeartbeat === null
      ? 'has never heartbeated since it registered'
      : `has not heartbeated for ${Math.round((now.getTime() - node.lastHeartbeat.getTime()) / 60_000)} minutes`;
    captureMessage(
      `storage node ${node.label} (${node.region}, ${node.state}) ${silentFor}`,
      'error',
      { alertKey: `storage_node.stale.${node.id}`, nodeId: node.id, region: node.region, state: node.state },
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
export function startStorageNodeStaleWatch(isLeader: () => boolean): void {
  if (started) return;
  started = true;
  const tick = () => {
    if (!isLeader()) {
      // A follower keeps no suppression state, so the moment it is promoted it
      // starts from a clean slate rather than inheriting a stale silence.
      escalated.clear();
      return;
    }
    checkStaleStorageNodes().catch((e) => {
      // A failed check must never take the control plane with it, and must
      // never be silent either: "no storage alerts" would otherwise be
      // indistinguishable from "the checker has been throwing for a week".
      console.warn('[storage-node-watch] stale check failed:', e);
    });
  };
  const timer = setInterval(tick, CHECK_INTERVAL_MS);
  // Never hold the process open on this alone.
  if (typeof timer === 'object' && timer !== null && 'unref' in timer) (timer as any).unref();
}

export function resetStorageNodeStaleWatchForTest(): void {
  escalated.clear();
  started = false;
}
