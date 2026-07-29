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
    const trimmed = String(raw).trim();
    // `sandbox:<id>` (SINGULAR) confines the key to one sandbox and its children
    // — see sandboxScope.ts. Matched BEFORE the lowercasing below, because a
    // sandbox id is an uppercase ULID (sbx_01KYCG…): lowercasing it would mint a
    // scope naming a sandbox that does not exist, and every request would 403
    // for a reason nobody could see. `sandbox:*` is rejected on purpose —
    // org-wide access is the plural `sandboxes` token, and a silent widening
    // here is the difference between "this box" and "every box you own".
    if (/^sandbox:/i.test(trimmed)) {
      const id = trimmed.slice('sandbox:'.length);
      if (!/^[A-Za-z0-9_-]{3,128}$/.test(id)) {
        throw new Error(`invalid sandbox scope "${trimmed}" — expected sandbox:<sandbox_id>`);
      }
      out.add(`sandbox:${id}`);
      continue;
    }
    const s = trimmed.toLowerCase();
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
// Per-route overrides handle non-CRUD verbs whose HTTP method understates the
// capability. The terminal WS upgrade is a GET but grants an interactive PTY
// shell — a write-class capability — so it must require write. This keeps the
// two enforcement points consistent: this table AND the WS upgrade guard in
// server.ts (which short-circuits before this middleware ever runs).
export function requiredScope(method: string, path: string): { resource: ResourceKey | null; action: ScopeAction } {
  const resource = pathToResource(path);
  if (resource === 'sandboxes' && /\/terminal$/.test(path)) return { resource, action: 'write' };
  const action: ScopeAction = method === 'GET' || method === 'HEAD' ? 'read' : 'write';
  return { resource, action };
}

// Decide whether an authenticated credential may open an interactive terminal
// (PTY) WebSocket. Mirrors the /v1/* scope gate: unscoped credentials (cookie
// sessions, ADMIN_TOKEN, host/system keys — auth.scopes undefined/null) and
// admin role bypass; otherwise a scoped org key must carry sandboxes:write, so
// a sandboxes:read key gets a 403 rather than a shell. Reuses scopeAllows for
// the '*' + write-implies-read logic (do not reimplement it). Kept pure so both
// the WS upgrade guard (server.ts) and unit tests share one decision.
export function terminalScopeAllowed(auth: { role?: string | null; scopes?: string[] | null }): boolean {
  // Host credentials never get a shell, regardless of scopes. Checked FIRST
  // because the "unscoped ⇒ full access" branch below is a falsy-bypass: it
  // would hand a PTY to any credential whose scopes happen to be absent.
  if (auth.role === 'host') return false;
  if (auth.role === 'admin') return true;
  if (!Array.isArray(auth.scopes)) return true;              // unscoped = full access
  return scopeAllows(auth.scopes, 'sandboxes', 'write');     // handles '*' and write⊇read
}

// Does this scope set permit <resource>:<action>? '*' allows all; a write scope
// implies read. `resource === null` (account-level route) requires '*'.
export function scopeAllows(scopes: string[], resource: ResourceKey | null, action: ScopeAction): boolean {
  if (scopes.includes('*')) return true;
  if (!resource) return false;
  // A `sandbox:<id>` key passes the sandboxes ROUTE gate, and is then confined
  // to its own sandbox + children by the object-level check in server.ts. Two
  // gates on purpose: this one is path-shaped and knows nothing about rows, so
  // it must never be the only thing standing between a scoped key and another
  // tenant's box. It grants NOTHING outside `sandboxes` — templates, volumes
  // and apps still require their own tokens.
  if (resource === 'sandboxes' && scopes.some((s) => s.startsWith('sandbox:'))) return true;
  if (scopes.includes(resource) || scopes.includes(`${resource}:*`)) return true;
  if (scopes.includes(`${resource}:write`)) return true;     // write implies read
  if (action === 'read' && scopes.includes(`${resource}:read`)) return true;
  return false;
}
