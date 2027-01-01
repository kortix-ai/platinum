// The attach option `share: "node" | "private"`, kept for compatibility.
//
// A volume has two engines: block (ext4, a private disk per sandbox) and
// sharedfs (one shared file system, vol/sharedfs.ts). On a block volume
// `share` is accepted and ignored: every block mount is private, a "node"
// request included, and it counts against the private mount cap like any
// other. The row still records the request (share_requested) beside what
// runs (share_effective 'private', share_fallback_reason 'block_private').
// `share_fallback` is accepted and ignored the same way. A sharedfs mount is
// always shared.

import { VolPathError } from './paths';

export type ShareMode = 'node' | 'private';

/** Why a "node" request runs private: on a block volume, always. */
export type ShareFallbackReason = 'block_private';

/** An attach's `share` option: undefined when absent, else the mode; anything else is a 400. */
export function parseShare(raw: unknown, field = 'share'): ShareMode | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (raw !== 'node' && raw !== 'private') throw new VolPathError(`${field} must be "node" or "private"`);
  return raw;
}

/** A request's `share_fallback`. Accepted and ignored: a block "node" request always runs private. */
export type ShareFallback = 'refuse' | 'private';

/** A mount request's `share_fallback`: undefined when absent, else the policy; anything else is a 400. */
export function parseShareFallback(raw: unknown, field = 'share_fallback'): ShareFallback | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (raw !== 'refuse' && raw !== 'private') throw new VolPathError(`${field} must be "refuse" or "private"`);
  return raw;
}

/** The mode a request asked for, with an absent one reading as the default. */
export const requestedShare = (share: string | null | undefined): ShareMode => (share === 'node' ? 'node' : 'private');

export type ShareColumns = {
  shareRequested: ShareMode | null; shareEffective: ShareMode | null; shareFallbackReason: ShareFallbackReason | null;
};

/**
 * The volume_mounts share columns for a new block mount. A mount that did not
 * ask writes none of them (it reads as private everywhere); one that did
 * records its request and runs private.
 */
export function shareColumns(requested: ShareMode | undefined): ShareColumns {
  if (requested === undefined) return { shareRequested: null, shareEffective: null, shareFallbackReason: null };
  if (requested === 'private') return { shareRequested: 'private', shareEffective: 'private', shareFallbackReason: null };
  return { shareRequested: 'node', shareEffective: 'private', shareFallbackReason: 'block_private' };
}
