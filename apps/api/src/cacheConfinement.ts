// Positive route confinement for storage-only cache machine credentials.
// New routes are denied by default: cache keys are not operator credentials,
// cannot use /v1, and can act only as their own cache-agent process.

const ALLOWED = [
  { method: 'POST', segments: ['internal', 'cache-nodes', 'register'] },
  { method: 'POST', segments: ['internal', 'cache-nodes', ':nodeId', 'heartbeat'] },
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
