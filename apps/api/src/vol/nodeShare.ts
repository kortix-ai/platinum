// Node share: the attach option `share: "node" | "private"` and the rule that
// decides what a mount actually runs (docs/internal/volume-node-share-plan.md).
//
// `share` is a request. "private" is today's mount: a copy-on-write block disk
// of its own in the guest. "node" asks to be served from the volume's one
// replica on the sandbox's compute node, so every sandbox there sees one real
// filesystem. The control plane records what it decided in
// volume_mounts.share_effective and, when it runs a "node" request private,
// why (share_fallback_reason). Whether a "node" request may fall back at all
// is the caller's choice, `share_fallback: "refuse" | "private"`: refused, the
// attach answers 409 share_unavailable and writes nothing. Without the field a
// volume that is already node-shared somewhere refuses (a private copy beside
// a shared one diverges until a merge), any other volume falls back.
//
// The runtime path (vol/nodeReplicas.ts: the host replica, the nodefs relay)
// ships with P1d, still behind the flag and the org override, both off by
// default. In P1 a volume has node share on at most one host at a time: a
// node request on any other host runs private (replica_elsewhere). P2
// (volNodeShareXnode, hosts at VOL_V_REPLICA_SYNC) lifts that: one replica per
// host, converging through the drive change log.

import { and, eq, isNull, notInArray, sql } from 'drizzle-orm';
import { db } from '../db/client';
import { templates, volumeNodeReplicas } from '../db/schema';
import { VolConflict } from './commits';
import { volNodeShareDraining, volNodeShareEnabled } from '../config';
import { hostVolV } from './fastack';
import { VOL_V_NODE_REPLICA } from './meta';
import { GUEST_NODEFS_CAP } from './mounts';
import { VolPathError } from './paths';

type Tx = any;

export type ShareMode = 'node' | 'private';
export const SHARE_MODES: readonly ShareMode[] = ['node', 'private'];

export type ShareFallbackReason =
  | 'flag_off' | 'draining' | 'root' | 'not_drive' | 'host_too_old' | 'guest_lacks_nodefs'
  /** Everything else allows node, but the runtime path has not shipped. */
  | 'not_implemented'
  /**
   * The volume's node replica is on another host, and it may not have one
   * here too: P1, or P2 off for the org, or a host involved below
   * VOL_V_REPLICA_SYNC (vol/nodeReplicas.ts mayReplicateOn).
   */
  | 'replica_elsewhere'
  /** The volume's replica on this host is closing; a new attachment would race its final commit. */
  | 'replica_closing'
  /**
   * P4 spill: the volume's replica host serves vol.node_share_replica_cap
   * attachments, so placement sent this sandbox elsewhere. Until multi-host
   * replicas (P2) it runs private there.
   */
  | 'replica_host_full';

/** Whether a node attachment can actually be served (P1d: the replica and the nodefs relay exist). */
export const NODE_SHARE_RUNTIME = true;

/** An attach's `share` option: undefined when absent, else the mode; anything else is a 400. */
export function parseShare(raw: unknown, field = 'share'): ShareMode | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (raw !== 'node' && raw !== 'private') throw new VolPathError(`${field} must be "node" or "private"`);
  return raw;
}

/** What a "node" request does when node share cannot serve it. */
export type ShareFallback = 'refuse' | 'private';

/** A mount request's `share_fallback`: undefined when absent, else the policy; anything else is a 400. */
export function parseShareFallback(raw: unknown, field = 'share_fallback'): ShareFallback | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (raw !== 'refuse' && raw !== 'private') throw new VolPathError(`${field} must be "refuse" or "private"`);
  return raw;
}

/**
 * Reasons that switch node share off for every mount of the org at once: the
 * kill switch (flag_off), a drain (which converts every node attachment back
 * to private) and the unshipped runtime. Under them the shared copy is going
 * away, or never existed, so a private copy is what every mount gets; refusing
 * by default would turn an operator's kill switch into failed attaches and
 * creates. An explicit `refuse` still refuses.
 */
const PLATFORM_OFF: ReadonlySet<ShareFallbackReason> = new Set(['flag_off', 'draining', 'not_implemented']);

/**
 * The policy for a request that names none: refuse on a volume that is
 * node-shared somewhere now (it has a live replica), so a private copy never
 * silently diverges beside the shared one; private anywhere else, which is
 * what an attach has always done, and whenever node share is off platform-wide
 * (PLATFORM_OFF). A volume has no "shared" mark of its own yet: its live
 * replica is the mark.
 */
export function defaultShareFallback(volume: { nodeShared: boolean }, reason?: ShareFallbackReason | null): ShareFallback {
  if (reason && PLATFORM_OFF.has(reason)) return 'private';
  return volume.nodeShared ? 'refuse' : 'private';
}

/**
 * Whether a volume is node-shared anywhere now: it has a replica that is not
 * closed or failed. Every running node attachment points at one; a node row
 * parked for lack of room (mounts.ts insertMountRows) has none and serves
 * nothing, so it does not count.
 */
export async function volumeNodeShared(volumeId: string, ex: Tx = db): Promise<boolean> {
  const [r] = await ex.select({ one: sql<number>`1` }).from(volumeNodeReplicas)
    .where(and(eq(volumeNodeReplicas.volumeId, volumeId), isNull(volumeNodeReplicas.closedAt),
      notInArray(volumeNodeReplicas.state, ['closed', 'fenced', 'failed']))).limit(1);
  return !!r;
}

/** The 409 for a "node" request that would run private under `refuse`. */
export function shareUnavailable(reason: ShareFallbackReason | null, volume: { id: string; name?: string | null }, explicit: boolean): VolConflict {
  const why = reason ?? 'unknown';
  const name = volume.name ?? volume.id;
  return new VolConflict(409, 'share_unavailable',
    `share "node" cannot be served here (${why}), and ${explicit ? 'share_fallback is "refuse"' : `volume ${name} is node-shared elsewhere, so it refuses by default`}; nothing was mounted. Pass share_fallback "private" to mount a private copy instead`,
    { reason: why, share_fallback: 'refuse', volume_id: volume.id });
}

/**
 * Apply the fallback policy to decided share columns. A request that runs
 * what it asked for, or that never asked for node, passes as it is. A node
 * request that runs private passes under `private` and throws
 * share_unavailable under `refuse`; with no policy given, the volume's
 * current sharing picks it (defaultShareFallback), read only on this path
 * and never while node share is off platform-wide.
 */
export async function enforceShareFallback<C extends Pick<ShareColumns, 'shareRequested' | 'shareEffective' | 'shareFallbackReason'>>(
  cols: C, fallback: ShareFallback | undefined, volume: { id: string; name?: string | null }, ex: Tx = db,
): Promise<C> {
  if (cols.shareRequested !== 'node' || cols.shareEffective === 'node') return cols;
  const policy = fallback
    ?? (cols.shareFallbackReason && PLATFORM_OFF.has(cols.shareFallbackReason) ? 'private' : defaultShareFallback({ nodeShared: await volumeNodeShared(volume.id, ex) }));
  if (policy === 'refuse') throw shareUnavailable(cols.shareFallbackReason, volume, fallback !== undefined);
  return cols;
}

/** The mode a request asked for, with an absent one reading as the default. */
export const requestedShare = (share: string | null | undefined): ShareMode => (share === 'node' ? 'node' : 'private');

export type ShareInputs = {
  requested: ShareMode | undefined;
  /** volNodeShareEnabled(org): the global flag or the org's override. */
  enabled: boolean;
  draining: boolean;
  /** The sandbox host's vol_v. */
  hostVolV: number;
  /** Whether the guest advertises GUEST_NODEFS_CAP; null when its caps are unknown. */
  guestNodefs: boolean | null;
  /** The volume's sync mode ('drive' | 'git'). */
  syncMode: string | null | undefined;
  mountPath: string;
};

export type ShareDecision = { effective: ShareMode; reason: ShareFallbackReason | null };

/**
 * The effective-mode rule, pure. A mount runs node-shared only when it asked
 * for it AND node share is on for the org AND not draining AND it is not the
 * root disk AND its volume syncs in drive mode AND its host speaks
 * VOL_V_NODE_REPLICA AND its guest advertises GUEST_NODEFS_CAP (unknown caps
 * count as lacking it). The first condition that fails names the reason.
 */
export function shareRule(i: Omit<ShareInputs, 'requested'>): ShareDecision {
  if (!i.enabled) return { effective: 'private', reason: 'flag_off' };
  if (i.draining) return { effective: 'private', reason: 'draining' };
  if (i.mountPath === '/') return { effective: 'private', reason: 'root' };
  if (i.syncMode !== 'drive') return { effective: 'private', reason: 'not_drive' };
  if (!(i.hostVolV >= VOL_V_NODE_REPLICA)) return { effective: 'private', reason: 'host_too_old' };
  if (i.guestNodefs !== true) return { effective: 'private', reason: 'guest_lacks_nodefs' };
  return { effective: 'node', reason: null };
}

/** shareRule for a request, with the runtime gate applied. A private (or absent) request is never a fallback. */
export function decideShare(i: ShareInputs, runtime = NODE_SHARE_RUNTIME): ShareDecision {
  if (i.requested !== 'node') return { effective: 'private', reason: null };
  const d = shareRule(i);
  if (d.effective === 'node' && !runtime) return { effective: 'private', reason: 'not_implemented' };
  return d;
}

/** Does this template's guest advertise GUEST_NODEFS_CAP? null while its caps are unknown. */
export function nodefsFromCaps(caps: unknown): boolean | null {
  if (!Array.isArray(caps)) return null;
  return caps.includes(GUEST_NODEFS_CAP);
}

export type ShareColumns = {
  shareRequested: ShareMode | null; shareEffective: ShareMode | null; shareFallbackReason: ShareFallbackReason | null;
  /** A node attachment's volume_node_replicas row (vol/nodeReplicas.ts nodeShareColumns). */
  replicaId?: string | null;
};

/**
 * A node request's share columns while node share is off for the org (the
 * flag, or a platform drain): what shareColumns decides then, from config
 * alone, with no statement. null while node share is on: the host and the
 * template decide (shareColumns). enforceShareFallback on these columns runs
 * no statement either (PLATFORM_OFF), so a caller can skip the savepoint it
 * keeps for a node placement: one round trip inside every create per
 * optional node mount (prod 2026-11-03, Kortix's two drive mounts).
 */
export function platformOffShareColumns(orgId: string, requested: ShareMode | undefined): ShareColumns | null {
  if (requested !== 'node') return null;
  const enabled = volNodeShareEnabled(orgId);
  const draining = volNodeShareDraining();
  if (enabled && !draining) return null;
  const d = decideShare({ requested, enabled, draining, hostVolV: 0, guestNodefs: null, syncMode: null, mountPath: '' });
  return { shareRequested: 'node', shareEffective: d.effective, shareFallbackReason: d.reason };
}

/**
 * The volume_mounts share columns for a new mount. A mount that did not ask
 * writes none of them (it reads as private everywhere), so callers that never
 * pass `share` insert exactly the rows they did before. Only a "node" request
 * reads the host and template.
 */
export async function shareColumns(orgId: string, requested: ShareMode | undefined, ctx: {
  hostId: string | null | undefined; templateId: string | null | undefined; syncMode: string | null | undefined; mountPath: string;
}, ex: Tx = db): Promise<ShareColumns> {
  if (requested === undefined) return { shareRequested: null, shareEffective: null, shareFallbackReason: null };
  if (requested === 'private') return { shareRequested: 'private', shareEffective: 'private', shareFallbackReason: null };
  const enabled = volNodeShareEnabled(orgId);
  const draining = volNodeShareDraining();
  // The lookups only matter once the cheap conditions pass.
  let v = 0;
  let guestNodefs: boolean | null = null;
  if (enabled && !draining) {
    v = await hostVolV(ctx.hostId, ex);
    if (ctx.templateId) {
      const [t] = await ex.select({ caps: templates.guestCaps }).from(templates).where(eq(templates.id, ctx.templateId)).limit(1);
      guestNodefs = nodefsFromCaps(t?.caps);
    }
  }
  const d = decideShare({ requested, enabled, draining, hostVolV: v, guestNodefs, syncMode: ctx.syncMode, mountPath: ctx.mountPath });
  return { shareRequested: 'node', shareEffective: d.effective, shareFallbackReason: d.reason };
}
