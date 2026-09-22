// Positive route confinement for storage-node machine credentials.
//
// Default-deny, exactly like cacheConfinement: a `stok_` enrollment token or a
// minted `storage:*` node key is not an operator credential, cannot touch /v1
// at all, and may act only as its own storage-agent process. A route that is
// not on this list 403s — which means a NEW internal route ships dead until it
// is added here, and that is the intended failure direction. The reverse (a
// new route silently reachable by every node key in the fleet) is the one that
// cannot be undone after the fact.

const ALLOWED = [
  { method: 'POST', segments: ['internal', 'storage-nodes', 'register'] },
  { method: 'POST', segments: ['internal', 'storage-nodes', ':nodeId', 'heartbeat'] },
  // Managed onboarding. The same one-time stok_ used for /register also reports
  // inventory, polls for its plan, ticks install-progress stages and fetches
  // the agent binary — all BEFORE /register is ever called, so all four have to
  // be reachable by a credential that has not yet become a node.
  { method: 'POST', segments: ['internal', 'storage-nodes', 'enrollment', 'inventory'] },
  { method: 'GET', segments: ['internal', 'storage-nodes', 'enrollment', 'plan'] },
  { method: 'POST', segments: ['internal', 'storage-nodes', 'enrollment', 'stage'] },
  { method: 'GET', segments: ['internal', 'storage-nodes', 'enrollment', 'agent-binary'] },
] as const;

/**
 * Path shapes that must never be matched segment-by-segment.
 *
 * A percent-escape can encode a `/` that this splitter would not see, and a `.`
 * or `..` segment can walk out of the namespace the allow-list describes. Both
 * are refused before matching rather than normalised, because normalising is a
 * second parser that has to agree with the router's — and they never do.
 */
function suspicious(path: string): boolean {
  return path.includes('%') || path.split('/').some((s) => s === '.' || s === '..');
}

export function isStorageRouteAllowed(method: string, path: string): boolean {
  if (suspicious(path)) return false;
  const got = path.split('/').filter(Boolean);
  const m = method.toUpperCase();
  return ALLOWED.some((route) => route.method === m
    && route.segments.length === got.length
    && route.segments.every((want, i) => want.startsWith(':') ? got[i].length > 0 : want === got[i]));
}

export function storageConfinementDenial(
  auth: { role?: string | null; storageNodeId?: string | null } | undefined,
  method: string,
  path: string,
): string | null {
  if (auth?.role !== 'storage') return null;
  if (isStorageRouteAllowed(method, path)) return null;
  return `storage credential ${auth.storageNodeId ?? '(unbound)'} is confined to storage-agent endpoints and may not reach ${method} ${path}`;
}
