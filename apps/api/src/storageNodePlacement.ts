// Which storage node should serve this?
//
// One question, answered from usable bytes rather than from capacity. Capacity
// is what a node was enrolled with; usable is what is left after the headroom
// its enrollment plan reserved and the bytes it is already holding:
//
//     usable = capacity_bytes - reserved_bytes - used_bytes
//
// and admission then keeps a further floor free on top of that, from
// limits.storage_node_min_free_gib / _pct.
//
// FAILS CLOSED ON MISSING OR STALE TELEMETRY. This is the whole point of the
// module and it is copied deliberately from localVolumeQuota's host admission:
// a node whose last heartbeat is older than
// limits.storage_node_telemetry_max_age_seconds is not a worse candidate, it is
// NOT A CANDIDATE. Its used_bytes describes the box as it was, and admitting on
// numbers of unknown age is precisely how a node is filled past the floor it
// was given to protect it. The same rule refuses a node that never beat at all:
// a null heartbeat is not "probably fine", it is an enrollment that completed
// and an agent that may never have started.
//
// FAILURE DOMAINS ARE A SPREAD, NOT A FILTER. `avoidFailureDomains` demotes the
// domains a caller is already using rather than excluding them, so a fleet with
// one domain still places. Spread here is an AVAILABILITY property and never a
// durability one: a storage node is a disposable read accelerator (ADR-002) and
// object storage holds every byte it serves, so keeping copies off one rack
// buys warm reads through a rack failure, not the survival of any data. That is
// exactly why demotion beats exclusion — refusing to accelerate anything on a
// single-rack fleet would trade a real benefit for a guarantee nothing needs.
// A caller that genuinely wants distinct domains asks with `requireDistinct`
// and gets a refusal it can act on instead of a silent co-location.
//
// NOTHING PLACED HERE IS AUTHORITATIVE. This function chooses where a copy goes;
// it never chooses where the only copy goes, and no caller may treat it that way.

import { and, eq, gt, sql } from 'drizzle-orm';
import { db } from './db/client';
import { storageNodes } from './db/schema';
import { cfgBool, cfgNumber, K } from './config';
import { STORAGE_NODE_FRESH_MS } from './storageNodeTopology';

const GIB = 1024 ** 3;

export class StorageNodePlacementError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly status: 403 | 409 | 503 = 503,
  ) {
    super(message);
    this.name = 'StorageNodePlacementError';
  }
}

export type StorageNodeLimits = {
  minFreeGiB: number;
  minFreePct: number;
  telemetryMaxAgeS: number;
};

export function storageNodeLimits(): StorageNodeLimits {
  return {
    minFreeGiB: cfgNumber(K.STORAGE_NODE_MIN_FREE_GIB),
    minFreePct: cfgNumber(K.STORAGE_NODE_MIN_FREE_PCT),
    telemetryMaxAgeS: cfgNumber(K.STORAGE_NODE_TELEMETRY_MAX_AGE_SECONDS),
  };
}

/** The shape placement needs. A row from storage_nodes satisfies it. */
export type PlaceableNode = {
  id: string;
  region: string;
  zone: string | null;
  state: string;
  capacityBytes: number;
  reservedBytes: number;
  usedBytes: number;
  weight: number;
  serviceKind: string;
  failureDomain: string | null;
  lastHeartbeat: Date | null;
  metadata?: Record<string, unknown> | null;
};

/**
 * Bytes this node can still be asked to cache, before the fleet floor.
 *
 * Clamped at zero: a node whose reservation and usage together exceed its
 * capacity is over-committed (an agent over-reporting, a capacity lowered under
 * it), and the answer to "how much room is left" there is none, never a
 * negative number that arithmetic somewhere else will read as credit.
 */
export function storageNodeUsableBytes(node: Pick<PlaceableNode, 'capacityBytes' | 'reservedBytes' | 'usedBytes'>): number {
  return Math.max(0, node.capacityBytes - node.reservedBytes - node.usedBytes);
}

/** How full a node is, 0..1, from its own capacity. Used only to break ties. */
export function storageNodeLoad(node: Pick<PlaceableNode, 'capacityBytes' | 'usedBytes'>): number {
  if (node.capacityBytes <= 0) return 1;
  return Math.min(1, Math.max(0, node.usedBytes / node.capacityBytes));
}

/**
 * The bytes that must remain free on this node after any placement. The
 * stricter of the absolute floor and the proportional one, exactly as the
 * Local Volume host floors compose.
 */
export function storageNodeFloorBytes(node: Pick<PlaceableNode, 'capacityBytes'>, limits: StorageNodeLimits): number {
  return Math.max(
    Math.floor(limits.minFreeGiB * GIB),
    Math.ceil(node.capacityBytes * limits.minFreePct / 100),
  );
}

export type AdmissionRefusal =
  | { code: 'storage_node_not_ready'; detail: string }
  | { code: 'storage_node_telemetry_stale'; detail: string }
  | { code: 'storage_node_depooled'; detail: string }
  | { code: 'storage_node_service_kind'; detail: string }
  | { code: 'storage_node_capacity'; detail: string };

/**
 * Why this node cannot take `requestedBytes`, or null.
 *
 * Pure and total — every refusal is a value, nothing throws — so the fleet-wide
 * selection below can enumerate candidates without exception control flow, and
 * so the fail-closed behaviour is testable without a database or a clock.
 */
export function storageNodeAdmissionRefusal(
  node: PlaceableNode,
  requestedBytes: number,
  limits: StorageNodeLimits,
  opts: { serviceKind?: string; now?: number } = {},
): AdmissionRefusal | null {
  const now = opts.now ?? Date.now();
  if (node.state !== 'ready') {
    return { code: 'storage_node_not_ready', detail: `node is ${node.state}, not ready` };
  }
  // Fail closed, twice over: no beat at all, and a beat older than the
  // configured ceiling, are the same answer. See the module header.
  if (!node.lastHeartbeat) {
    return { code: 'storage_node_telemetry_stale', detail: 'node has never heartbeated' };
  }
  const ageS = Math.max(0, (now - node.lastHeartbeat.getTime()) / 1000);
  if (ageS > limits.telemetryMaxAgeS) {
    return {
      code: 'storage_node_telemetry_stale',
      detail: `last heartbeat is ${Math.round(ageS)}s old, ceiling is ${limits.telemetryMaxAgeS}s`,
    };
  }
  // A node inside the freshness window but past the topology one is beating and
  // still should not take new bytes — the shorter window is the placement one.
  if (now - node.lastHeartbeat.getTime() >= STORAGE_NODE_FRESH_MS) {
    return {
      code: 'storage_node_telemetry_stale',
      detail: `last heartbeat is outside the ${STORAGE_NODE_FRESH_MS / 1000}s placement freshness window`,
    };
  }
  if ((node.metadata ?? {}).topology_depooled === true) {
    return {
      code: 'storage_node_depooled',
      detail: String((node.metadata ?? {}).depool_reason ?? 'node reported a fault'),
    };
  }
  if (opts.serviceKind && node.serviceKind !== opts.serviceKind) {
    return {
      code: 'storage_node_service_kind',
      detail: `node runs ${node.serviceKind}, not ${opts.serviceKind}`,
    };
  }
  const usable = storageNodeUsableBytes(node);
  const floor = storageNodeFloorBytes(node, limits);
  // The floor is measured against capacity, and usable has already had the
  // per-node reservation taken out of it, so the two are additive by
  // construction rather than by coincidence: reserved_bytes is this box's own
  // headroom, the floor is the fleet's.
  if (requestedBytes > usable - floor) {
    return {
      code: 'storage_node_capacity',
      detail: `needs ${requestedBytes} bytes; ${Math.max(0, usable - floor)} available above the floor`,
    };
  }
  return null;
}

export type PlacementRequest = {
  requestedBytes: number;
  region: string;
  serviceKind?: string;
  /** Domains a caller already placed a copy in. Demoted, not excluded. */
  avoidFailureDomains?: string[];
  /** Refuse rather than co-locate when every candidate is in an avoided domain. */
  requireDistinct?: boolean;
  limits?: StorageNodeLimits;
  now?: number;
};

export type PlacementChoice = {
  node: PlaceableNode;
  usableBytes: number;
  floorBytes: number;
  distinctFailureDomain: boolean;
};

/**
 * Rank the admissible candidates. Exported separately from the query so the
 * ordering — the part that decides whether a fleet fills evenly or piles onto
 * one box — is testable as a pure function.
 *
 * Order: distinct failure domain first, then most usable bytes, then least
 * loaded, then id. Weight scales usable bytes rather than acting as a separate
 * term, so an operator halving a node's weight halves the share of the fleet's
 * free space it appears to offer, which is what weight already means everywhere
 * else in this codebase.
 */
export function rankStorageNodes(
  candidates: PlaceableNode[],
  req: PlacementRequest,
): PlacementChoice[] {
  const limits = req.limits ?? storageNodeLimits();
  const avoid = new Set(req.avoidFailureDomains ?? []);
  const admissible: PlacementChoice[] = [];
  for (const node of candidates) {
    if (storageNodeAdmissionRefusal(node, req.requestedBytes, limits, { serviceKind: req.serviceKind, now: req.now })) continue;
    admissible.push({
      node,
      usableBytes: storageNodeUsableBytes(node),
      floorBytes: storageNodeFloorBytes(node, limits),
      // A node with NO failure domain counts as distinct. It is unknown, not
      // known-colliding, and treating unknown as colliding would make every
      // node on a fleet that has not been labelled yet fail a requireDistinct
      // placement — a labelling gap turning into an outage.
      distinctFailureDomain: node.failureDomain === null || !avoid.has(node.failureDomain),
    });
  }
  return admissible.sort((a, b) => {
    if (a.distinctFailureDomain !== b.distinctFailureDomain) return a.distinctFailureDomain ? -1 : 1;
    const aw = a.usableBytes * Math.max(1, a.node.weight);
    const bw = b.usableBytes * Math.max(1, b.node.weight);
    if (aw !== bw) return bw - aw;
    const al = storageNodeLoad(a.node);
    const bl = storageNodeLoad(b.node);
    if (al !== bl) return al - bl;
    return a.node.id < b.node.id ? -1 : 1;
  });
}

/**
 * Candidate rows for a region, pre-filtered on the cheap predicates.
 *
 * The SQL is a narrowing, never the authorization: every row it returns still
 * goes through storageNodeAdmissionRefusal, which is where the floor, the
 * service kind and the telemetry ceiling are actually applied. Keeping the
 * decision in one pure function is what makes it testable and what stops the
 * two copies drifting.
 */
async function candidateRows(region: string, now: Date): Promise<PlaceableNode[]> {
  const rows = await db.select().from(storageNodes).where(and(
    eq(storageNodes.region, region),
    eq(storageNodes.state, 'ready'),
    gt(storageNodes.lastHeartbeat, new Date(now.getTime() - STORAGE_NODE_FRESH_MS)),
    sql`(${storageNodes.metadata} ->> 'topology_depooled') IS DISTINCT FROM 'true'`,
  ));
  return rows.map((r) => ({
    id: r.id,
    region: r.region,
    zone: r.zone,
    state: r.state,
    capacityBytes: Number(r.capacityBytes),
    reservedBytes: Number(r.reservedBytes),
    usedBytes: Number(r.usedBytes),
    weight: Number(r.weight),
    serviceKind: r.serviceKind,
    failureDomain: r.failureDomain,
    lastHeartbeat: r.lastHeartbeat,
    metadata: r.metadata,
  }));
}

/**
 * Choose a storage node, or throw a StorageNodePlacementError saying why not.
 *
 * Throws rather than returning null because every refusal here is a distinct,
 * actionable answer — the feature is off, no node is admissible, or spread
 * could not be honoured — and collapsing them to `null` hands the caller one
 * bit where it needs three.
 */
export async function selectStorageNode(req: PlacementRequest): Promise<PlacementChoice> {
  if (!cfgBool(K.STORAGE_NODES_ENABLED)) {
    throw new StorageNodePlacementError('storage_nodes_disabled', 'storage nodes are not enabled', 503);
  }
  if (!Number.isInteger(req.requestedBytes) || req.requestedBytes <= 0) {
    throw new StorageNodePlacementError('storage_node_bad_request', 'requestedBytes must be a positive integer', 409);
  }
  const now = req.now !== undefined ? new Date(req.now) : new Date();
  const candidates = await candidateRows(req.region, now);
  const ranked = rankStorageNodes(candidates, { ...req, now: now.getTime() });
  const best = ranked[0];
  if (!best) {
    throw new StorageNodePlacementError(
      'storage_node_capacity',
      `no storage node in ${req.region} has capacity for ${req.requestedBytes} bytes`,
      503,
    );
  }
  if (req.requireDistinct && !best.distinctFailureDomain) {
    throw new StorageNodePlacementError(
      'storage_node_failure_domain',
      `no storage node in ${req.region} is outside the failure domains already in use`,
      503,
    );
  }
  return best;
}
