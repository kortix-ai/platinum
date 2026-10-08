// Positive route confinement for storage-only cache machine credentials.
// New routes are denied by default: cache keys are not operator credentials,
// cannot use /v1, and can act only as their own cache-agent process.

const ALLOWED = [
  { method: 'POST', segments: ['internal', 'cache-nodes', 'register'] },
  { method: 'POST', segments: ['internal', 'cache-nodes', ':nodeId', 'heartbeat'] },
  // The CAS sweep's live chunk list, which ranks this node's eviction.
  { method: 'GET', segments: ['internal', 'cache-nodes', ':nodeId', 'liveset'] },
  // Managed onboarding: the same one-time ctok used for /register may also
  // report inventory, poll for its plan, post install-progress stage ticks,
  // and fetch the agent binary — all BEFORE /register is ever called. Every
  // new route here has to be added or it 403s silently, which is exactly how
  // PR #581 shipped dead.
  { method: 'POST', segments: ['internal', 'cache-nodes', 'enrollment', 'inventory'] },
  { method: 'GET', segments: ['internal', 'cache-nodes', 'enrollment', 'plan'] },
  { method: 'POST', segments: ['internal', 'cache-nodes', 'enrollment', 'stage'] },
  { method: 'GET', segments: ['internal', 'cache-nodes', 'enrollment', 'agent-binary'] },
] as const;

function suspicious(path: string): boolean {
  return path.includes('%') || path.split('/').some((s) => s === '.' || s === '..');
}

export function isCacheRouteAllowed(method: string, path: string): boolean {
  if (suspicious(path)) return false;
  const got = path.split('/').filter(Boolean);
  const m = method.toUpperCase();
  return ALLOWED.some((route) => route.method === m
    && route.segments.length === got.length
    && route.segments.every((want, i) => want.startsWith(':') ? got[i].length > 0 : want === got[i]));
}

export function cacheConfinementDenial(
  auth: { role?: string | null; cacheNodeId?: string | null } | undefined,
  method: string,
  path: string,
): string | null {
  if (auth?.role !== 'cache') return null;
  if (isCacheRouteAllowed(method, path)) return null;
  return `cache credential ${auth.cacheNodeId ?? '(unbound)'} is confined to cache-agent endpoints and may not reach ${method} ${path}`;
}
