// API-key permission scopes — the SINGLE source of truth for what a `pt_live_`
// key is allowed to do. Sessions (cookie), the bare ADMIN_TOKEN, and host keys
// are unscoped (full access); only user-minted API keys carry a scope set.
//
// Scope grammar (stored as a jsonb string[] on api_keys.scopes):
//   '*'              — full access to everything (the default; every legacy key)
//   '<resource>'     — full read+write on one resource (alias of '<resource>:*')
//   '<resource>:*'   — full read+write on one resource
//   '<resource>:read'  — read-only  (GET/HEAD)
//   '<resource>:write' — write (implies read)
//
// A resource maps 1:1 to a top-level /v1 route group. Only these groups are
// scope-gated; account-level routes (auth, billing, org, admin, audit) require
// full access ('*'). Enforcement lives in server.ts via scopeAllows()/requiredScope().

export type ScopeAction = 'read' | 'write';

// The scopeable resources — each is a mounted /v1/<resource> route group.
// Keep in lockstep with server.ts route mounts. `label`/`blurb` feed the UI so
// the create-key drawer never hardcodes copy that can drift from the backend.
export const SCOPE_RESOURCES = [
  { key: 'sandboxes', label: 'Sandboxes', blurb: 'Spin up and drive microVMs.' },
  { key: 'templates', label: 'Templates', blurb: 'Build and version images.' },
  { key: 'volumes',   label: 'Volumes',   blurb: 'Persistent disks to mount.' },
  { key: 'apps',      label: 'Apps',      blurb: 'Long-running deployments.' },
] as const;

export type ResourceKey = (typeof SCOPE_RESOURCES)[number]['key'];
const RESOURCE_KEYS = new Set<string>(SCOPE_RESOURCES.map((r) => r.key));

// Permission PRESETS the UI offers. `Full Access` and per-resource presets emit
// a single-token scope set; `Restricted` is UI-only (the user assembles tokens).
export const SCOPE_PRESETS = [
  { key: 'full', label: 'Full access', scopes: ['*'], blurb: 'Read and write on everything.' },
  { key: 'read', label: 'Read-only', scopes: SCOPE_RESOURCES.map((r) => `${r.key}:read`), blurb: 'Read every resource, change nothing.' },
  ...SCOPE_RESOURCES.map((r) => ({
    key: r.key, label: r.label, scopes: [`${r.key}:*`], blurb: `Read and write ${r.label.toLowerCase()} only.`,
  })),
] as const;

// Validate + canonicalize a requested scope set. Rejects unknown resources or
// malformed tokens (throws with a readable message the create route surfaces).
// Dedupes, and if '*' is present collapses to exactly ['*'].
export function normalizeScopes(input: string[]): string[] {
  const out = new Set<string>();
  for (const raw of input) {
    const s = String(raw).trim().toLowerCase();
    if (!s) continue;
    if (s === '*') return ['*'];
    // privileged host scopes are minted elsewhere (hosts.ts /register), never here
    if (s === 'host' || s === 'host:*') { out.add(s); continue; }
    const [res, act] = s.split(':');
    if (!RESOURCE_KEYS.has(res)) throw new Error(`unknown scope resource "${res}" (allowed: ${[...RESOURCE_KEYS].join(', ')})`);
    if (act === undefined || act === '*') { out.add(`${res}:*`); continue; }
    if (act === 'read' || act === 'write') { out.add(`${res}:${act}`); continue; }
    throw new Error(`invalid scope action "${act}" in "${s}" (allowed: read, write, *)`);
  }
  if (out.size === 0) return ['*'];
  return [...out];
}

// Map a request path to its scopeable resource, or null for account-level routes.
// e.g. /v1/sandboxes/abc → 'sandboxes', /v1/billing → null.
export function pathToResource(path: string): ResourceKey | null {
  const m = /^\/v1\/([a-z]+)(?:\/|$)/.exec(path);
  const seg = m?.[1];
  return seg && RESOURCE_KEYS.has(seg) ? (seg as ResourceKey) : null;
}

// The scope a request requires: read for GET/HEAD, write for anything mutating.
export function requiredScope(method: string, path: string): { resource: ResourceKey | null; action: ScopeAction } {
  const action: ScopeAction = method === 'GET' || method === 'HEAD' ? 'read' : 'write';
  return { resource: pathToResource(path), action };
}

// Does this scope set permit <resource>:<action>? '*' allows all; a write scope
// implies read. `resource === null` (account-level route) requires '*'.
export function scopeAllows(scopes: string[], resource: ResourceKey | null, action: ScopeAction): boolean {
  if (scopes.includes('*')) return true;
  if (!resource) return false;
  if (scopes.includes(resource) || scopes.includes(`${resource}:*`)) return true;
  if (scopes.includes(`${resource}:write`)) return true;     // write implies read
  if (action === 'read' && scopes.includes(`${resource}:read`)) return true;
  return false;
}
