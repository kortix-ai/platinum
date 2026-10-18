// Node share: the attach option `share: "node" | "private"` and the rule that
// decides what a mount actually runs (docs/internal/volume-node-share-plan.md).
//
// `share` is a request. "private" is today's mount: a copy-on-write block disk
// of its own in the guest. "node" asks to be served from the volume's one
// replica on the sandbox's compute node, so every sandbox there sees one real
// filesystem. The control plane records what it decided in
// volume_mounts.share_effective and, when it runs a "node" request private,
// why (share_fallback_reason). A fallback is silent: the attach succeeds.
//
// The runtime path (vol/nodeReplicas.ts: the host replica, the nodefs relay)
// ships with P1d, still behind the flag and the org override, both off by
// default. In P1 a volume has node share on at most one host at a time: a
// node request on any other host runs private (replica_elsewhere). P2
// (volNodeShareXnode, hosts at VOL_V_REPLICA_SYNC) lifts that: one replica per
// host, converging through the drive change log.

import { eq } from 'drizzle-orm';
import { db } from '../db/client';
import { templates } from '../db/schema';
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
