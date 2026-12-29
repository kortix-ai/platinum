// Which paths a frozen or deleted org may still write to.
//
// Extracted from the /v1 middleware in server.ts so the policy can be asserted
// directly. Importing server.ts from a test boots the whole control plane
// (listeners, reconciler, samplers), so before this module existed the only
// coverage of these allowlists was end-to-end — which is exactly the kind of
// gap that lets a near-miss like `/v1/billingx/` or a stray trailing slash go
// unnoticed.
//
// Pure, no I/O: the decision to look an org up at all is the caller's.

// The only writes a soft-deleted org may still make: create a replacement org,
// and switch out of the dead one. Without these the member is stuck inside a
// tenant that refuses everything, with no way to move on. Leaving is on the
// list for the same reason — being unable to walk out of a dead org is its own
// trap.
//
// The /v1/orgs aliases are listed too. They 308 to the canonical paths, but the
// middleware runs BEFORE any route, so listing only the canonical spelling
// meant the documented alias — the one an SDK or a script is most likely to
// reach for — 410'd and stranded exactly the member this allowlist rescues.
export const TOMBSTONE_WRITE_ALLOW = new Set([
  '/v1/auth/orgs', '/v1/auth/orgs/switch', '/v1/auth/orgs/leave',
  '/v1/orgs', '/v1/orgs/switch', '/v1/orgs/leave',
]);

/**
 * The method a request is judged by. A shell in an app is asked for with GET, as every WebSocket is, and can do what a
 * command there can (POST …/exec): what refuses a write refuses it.
 */
export const gatedMethod = (method: string, pth: string): string =>
  method === 'GET' && /^\/v1\/apps\/[^/]+(?:\/vms\/[^/]+)?\/shell$/.test(normalizePath(pth)) ? 'POST' : method;

/** Trailing slash is equivalent for routing, so normalise rather than enumerate. */
export const normalizePath = (pth: string): string =>
  pth.length > 1 && pth.endsWith('/') ? pth.slice(0, -1) : pth;

export const tombstoneAllows = (pth: string): boolean =>
  TOMBSTONE_WRITE_ALLOW.has(normalizePath(pth));

/**
 * Suspension's allowlist is wider than the tombstone's: on top of the same
 * escape hatches, a frozen org keeps the whole billing surface so it can pay,
 * top up, or raise a limit and unblock itself. A deleted org has nothing to buy
 * its way back from; a suspended one usually does.
 *
 * The billing test is a PREFIX test on purpose, and the trailing slash in
 * '/v1/billing/' is load-bearing — without it '/v1/billingx/anything' would
 * match and a whole namespace would silently open.
 */
export const suspensionAllows = (pth: string): boolean =>
  tombstoneAllows(pth) || normalizePath(pth).startsWith('/v1/billing/');
