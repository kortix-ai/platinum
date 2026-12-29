// API-key permission scopes — the SINGLE source of truth for what a `pt_live_`
// key is allowed to do. Sessions (cookie), the bare ADMIN_TOKEN, and host keys
// are unscoped (full access); only user-minted API keys carry a scope set.
//
// Scope grammar (stored as a jsonb string[] on api_keys.scopes):
//   '*'              — full access to everything (the default; every legacy key)
//   '<resource>'     — every action the resource declares (alias of '<resource>:*')
//   '<resource>:*'   — every action the resource declares
//   '<resource>:read'  — read-only  (GET/HEAD)
//   '<resource>:write' — write (implies read)
//   '<resource>:use'   — exercise the resource's value without reading or
//                        editing it. Declared ONLY by `secrets`, and implied by
//                        NOTHING except '*' and 'secrets:*' (see ACTION_SATISFIED_BY).
//
// A resource maps 1:1 to a top-level /v1 route group. Only these groups are
// scope-gated; account-level routes (auth, billing, org, admin, audit) require
// full access ('*'). Enforcement lives in server.ts via scopeAllows()/requiredScope().

type ScopeAction = 'read' | 'write' | 'use';

// Which scope-action TOKENS satisfy a required action. This is the whole
// implication lattice and the only place it exists.
//
//   read  ← read, write     (write ⊇ read — unchanged, every existing key relies on it)
//   write ← write
//   use   ← use             (write does NOT imply use)
//
// `secrets:write` must not confer `secrets:use`: write edits the secret's
// metadata, use ships the plaintext onto an outbound request. They are
// different capabilities held by different principals. Before this table the
// check was `if (scopes.includes(`${resource}:write`)) return true` with no
// reference to `action` at all — a comment saying "write implies read" over
// code that implied everything, which would have handed `secrets:use` to every
// write holder on day one.
const ACTION_SATISFIED_BY: Record<ScopeAction, readonly ScopeAction[]> = {
  read: ['read', 'write'],
  write: ['write'],
  use: ['use'],
};

// The scopeable resources — each is a mounted /v1/<resource> route group.
// Keep in lockstep with server.ts route mounts. `label`/`blurb` feed the UI so
// the create-key drawer never hardcodes copy that can drift from the backend.
//
// `actions` is the resource's grammar: a token naming an action the resource
// does not declare is REJECTED at mint (`sandboxes:use` is not a thing) and can
// never be satisfied at check time. `presetable: false` keeps a resource out of
// the auto-derived one-click presets below — see SCOPE_PRESETS.
export const SCOPE_RESOURCES = [
  { key: 'sandboxes', label: 'Sandboxes', blurb: 'Spin up and drive microVMs.',  actions: ['read', 'write'],        presetable: true },
  { key: 'templates', label: 'Templates', blurb: 'Build and version images.',    actions: ['read', 'write'],        presetable: true },
  { key: 'volumes',   label: 'Volumes',   blurb: 'Persistent disks to mount.',   actions: ['read', 'write'],        presetable: true },
  { key: 'apps',      label: 'Apps',      blurb: 'Long-running deployments.',    actions: ['read', 'write'],        presetable: true },
  { key: 'inference', label: 'Inference', blurb: 'Run model inference.',          actions: ['read', 'write'],        presetable: true },
  { key: 'browsers',  label: 'Browsers',  blurb: 'Headless browsers over CDP.',   actions: ['read', 'write'],        presetable: true },
  // Platinum Agents (/v1/agents and /v1/sessions, api/agents.ts). Not a
  // one-click preset while the feature is experimental and flag-gated.
  { key: 'agents',    label: 'Agents',    blurb: 'Hosted PI agents and their sessions.', actions: ['read', 'write'], presetable: false },
  // Volume caches (/v1/caches, volcache/service.ts). `read` lists entries and
  // restores one (POST /v1/caches/restore is graded read below; the restore's
  // new volume also needs volumes:write, checked in the handler). `write`
  // saves and deletes entries: the capability that decides what every later
  // restore starts from, so a key that only restores never holds it. Not a
  // one-click preset while the feature is granted per organization.
  { key: 'caches',    label: 'Caches',    blurb: 'Saved directories a sandbox starts from.', actions: ['read', 'write'], presetable: false },
  // Organization secrets. `use` = bind a secret to a sandbox, i.e. authorize the
  // egress proxy to write the plaintext onto that sandbox's outbound requests.
  // It is deliberately NOT reachable from `secrets:write`, and deliberately not
  // offered as a one-click preset: it is the only scope whose misuse discloses a
  // credential, and the disclosure is not recoverable by revoking the key.
  { key: 'secrets',   label: 'Secrets',   blurb: 'Org credentials the proxy injects.', actions: ['read', 'write', 'use'], presetable: false },
] as const;

type ResourceKey = (typeof SCOPE_RESOURCES)[number]['key'];
const RESOURCE_KEYS = new Set<string>(SCOPE_RESOURCES.map((r) => r.key));
const RESOURCE_ACTIONS = new Map<string, readonly string[]>(
  SCOPE_RESOURCES.map((r) => [r.key, r.actions as readonly string[]]),
);

// Does this resource declare this action at all? Everything that could widen a
// token — `<resource>:*`, the `sandbox:<id>` short-circuit, a future route
// override — is filtered through this, so an action a resource never declared
// cannot be reached by any partial grant, however it is spelled.
function resourceDeclares(resource: string, action: ScopeAction): boolean {
  return RESOURCE_ACTIONS.get(resource)?.includes(action) ?? false;
}

// Permission PRESETS the UI offers. `Full Access` and per-resource presets emit
// a single-token scope set; `Restricted` is UI-only (the user assembles tokens).
//
// DELIBERATE: the per-resource and Read-only presets are derived from
// SCOPE_RESOURCES, so a new resource joins them by merely existing. That is the
// right default for CRUD resources and the wrong default for `secrets` — it
// would mint a one-click `secrets:*` button (which carries `use`, i.e. credential
// disclosure) and quietly widen every "Read-only" key to the secret inventory.
// `presetable: false` opts a resource out of BOTH; secrets must be assembled
// deliberately in the Custom matrix. Adding a resource is still a decision:
// pick a value for `presetable` and this list follows it.
const PRESETABLE = SCOPE_RESOURCES.filter((r) => r.presetable);
export const SCOPE_PRESETS = [
  { key: 'full', label: 'Full access', scopes: ['*'], blurb: 'Read and write on everything.' },
  { key: 'read', label: 'Read-only', scopes: PRESETABLE.map((r) => `${r.key}:read`), blurb: 'Read every resource except secrets, change nothing.' },
  ...PRESETABLE.map((r) => ({
    key: r.key, label: r.label, scopes: [`${r.key}:*`], blurb: `Read and write ${r.label.toLowerCase()} only.`,
  })),
] as const;

// Validate + canonicalize a requested scope set. Rejects unknown resources or
// malformed tokens (throws with a readable message the create route surfaces).
// Dedupes, and if '*' is present collapses to exactly ['*'].
export function normalizeScopes(input: string[]): string[] {
  const out = new Set<string>();
  const volumeConfined = input.some((raw) => /^volume:/i.test(String(raw).trim()));
  // `app:<id or slug>[:read]` (SINGULAR) binds the key to the app it names, and to nothing else (appScope.ts). Before
  // '*' below, which would drop it and make the key one for everything. The mint route turns a slug into the app's id,
  // and refuses more than one app (apps/keys.ts).
  const bound = input.map((raw) => String(raw).trim()).filter(Boolean);
  if (bound.some((s) => /^app:/i.test(s))) {
    for (const s of bound) {
      if (!/^app:/i.test(s)) throw new Error(`an app:<id> scope binds a key to that app and cannot be combined with "${s}"`);
      const [, ref, read] = APP_SCOPE_RE.exec(s) ?? [];
      if (!ref) throw new Error(`invalid app scope "${s}" — expected app:<app id or slug>, or app:<app id or slug>:read to only read it`);
      out.add(`app:${ref}${read ? ':read' : ''}`);
    }
    return [...out];
  }
  for (const raw of input) {
    const trimmed = String(raw).trim();
    // `volume:<id or name>` (SINGULAR) confines the key's volume access to the
    // volumes it names (volumeScope.ts). Matched before lowercasing: a volume id
    // is an uppercase ULID. The mint route turns a name into the volume's id.
    if (/^volume:/i.test(trimmed)) {
      const ref = trimmed.slice('volume:'.length);
      if (!VOLUME_REF_RE.test(ref)) {
        throw new Error(`invalid volume scope "${trimmed}" — expected volume:<volume id or name>`);
      }
      out.add(`volume:${ref}`);
      continue;
    }
    // '*' would silently drop the volume confinement below (it returns ['*']).
    if (volumeConfined && trimmed === '*') {
      throw new Error('a volume:<id> scope narrows volumes:read or volumes:write and cannot be combined with "*"');
    }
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
    const parts = s.split(':');
    // Refuse a third component rather than silently dropping it: 'secrets:use:x'
    // must not quietly normalize to 'secrets:use'. Nothing legitimate has two
    // colons — `sandbox:<id>` was already matched and returned above, and a
    // sandbox id cannot contain ':'.
    if (parts.length > 2) throw new Error(`invalid scope "${s}" — expected <resource> or <resource>:<action>`);
    const [res, act] = parts;
    if (!RESOURCE_KEYS.has(res)) throw new Error(`unknown scope resource "${res}" (allowed: ${[...RESOURCE_KEYS].join(', ')})`);
    if (act === undefined || act === '*') { out.add(`${res}:*`); continue; }
    // Per-resource grammar, not a global one: `secrets:use` is valid and
    // `sandboxes:use` is not. A key minted with an action its resource never
    // declared would be a token that reads as a capability and grants nothing —
    // or worse, one that a later resource silently starts honouring.
    const allowed = RESOURCE_ACTIONS.get(res)!;
    if (allowed.includes(act)) { out.add(`${res}:${act}`); continue; }
    throw new Error(`invalid scope action "${act}" for resource "${res}" (allowed: ${allowed.join(', ')}, *)`);
  }
  if (volumeConfined) {
    // A volume-confined key holds volume grants and nothing else: any other
    // resource (a sandbox mount, an app, a cache restore) could reach a volume
    // the key does not name without passing the per-volume check.
    const other = [...out].filter((s) => !s.startsWith('volume:') && !s.startsWith('volumes:'));
    if (other.length) {
      throw new Error(`a volume:<id> scope may be combined only with volumes:read, volumes:write or volumes:* (not ${other.join(', ')})`);
    }
    if (![...out].some((s) => s.startsWith('volumes:'))) {
      throw new Error('a volume:<id> scope narrows a volumes grant: add volumes:read, volumes:write or volumes:*');
    }
  }
  if (out.size === 0) return ['*'];
  return [...out];
}

// A volume id (vol_ + ULID) or a volume name, as a volume:<ref> scope names it.
const VOLUME_REF_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,119}$/;
const APP_SCOPE_RE = /^app:([A-Za-z0-9][A-Za-z0-9_-]{0,99})(:read)?$/i;

// Map a request path to its scopeable resource, or null for account-level routes.
// e.g. /v1/sandboxes/abc → 'sandboxes', /v1/billing → null.
export function pathToResource(path: string): ResourceKey | null {
  const m = /^\/v1\/([a-z]+)(?:\/|$)/.exec(path);
  const seg = m?.[1];
  // A session belongs to the agents resource: /v1/sessions is its other half.
  if (seg === 'sessions') return 'agents';
  return seg && RESOURCE_KEYS.has(seg) ? (seg as ResourceKey) : null;
}

// Is this path unsafe to GRADE — i.e. could this middleware and Hono's router
// disagree about which route it names?
//
// They read different strings. The gate reads `new URL(c.req.url).pathname`
// (raw, but with dot segments resolved by the WHATWG URL parser); Hono's router
// reads its own `getPath`, which percent-DEcodes and does not resolve dot
// segments. Reproduced against hono 4.12: `/v1/sandboxes/sbx_A/%73ecrets` is
// routed to the `/secrets` handler while the gate's regex sees `%73ecrets`,
// misses, and grades the request as plain `sandboxes:write`. One percent-escape
// turns every per-route override — `/terminal`, and now every `secrets:*`
// override — into a suggestion.
//
// DECISION: reject outright rather than decode-then-match. Decoding makes this
// gate's correctness depend on reproducing another component's decoder exactly,
// forever: `%2F` is not decoded by Hono but IS a separator to some proxies,
// double-encoding (`%2573`) survives one pass, and the WHATWG parser re-encodes
// characters Hono would leave alone. Refusing `%` needs no such claim — with no
// `%` and no dot segment in the raw path, the gate's string and the router's
// string are identical by construction, which is the property we actually need.
// Mirrors hostConfinement.ts's `suspicious()`, which refuses `%` for exactly
// this reason. Nothing legitimate is lost: every /v1 path segment is an opaque
// id (`sbx_`/`tpl_`/`vol_` + ULID) or a fixed literal, and user-controlled text
// (file paths, names, globs) travels in the query string or the body.
//
// ONE exception, because it is a documented URL form: a volume mount addressed
// by its absolute guest path, URL-encoded as one segment
// (`/v1/sandboxes/<id>/volumes/%2Fdata[/commit|/pull]`). Refusing it made
// every mount-by-path call 400 for every scoped key. It is admitted only in
// exactly that shape, and it cannot split the gate from the router: the id
// and every literal segment carry no `%`; the encoded segment starts with
// `%2F`, which Hono's decodeURI pass leaves encoded, so the router matches
// the same segment count to the same `/:id/volumes/:mount` handler; a path
// ending in that segment (or /commit, /pull) matches no per-route override
// (`/terminal` needs a literal `/`); and a mount path may not itself contain
// `%` (validateGuestMountPath), so a second decoding layer is refused.
const MOUNT_BY_PATH = /^\/v1\/sandboxes\/[A-Za-z0-9_-]+\/volumes\/(%2[Ff][A-Za-z0-9._~!*'()%-]*)(?:\/(?:commit|pull))?$/;

function encodedMountPathOk(path: string): boolean {
  const m = MOUNT_BY_PATH.exec(path);
  if (!m) return false;
  let decoded: string;
  try { decoded = decodeURIComponent(m[1]!); } catch { return false; }
  return !decoded.includes('%') && !decoded.split('/').some((s) => s === '.' || s === '..');
}

export function suspiciousScopePath(path: string): boolean {
  if (encodedMountPathOk(path)) return false;
  return path.includes('%') || path.split('/').some((s) => s === '.' || s === '..');
}

// Placement metadata outside every resource group: what a sandbox create
// consults before it is sent. GET /v1/runtimes names the runtimes this
// organization may create (the create's `runtime`); GET /v1/capacity and
// GET /v1/gpu/capacity give the shape and GPU units the scheduler would place
// now (`cpu`, `ram_mb`, `disk_gb`, `gpus`). As account-level routes they needed
// '*', so a `sandboxes:*` key could create a sandbox but not ask which runtime
// or shape would place (docs run on prod, 2026-11-17; /v1/regions was the same
// gap, see regionListAllowed below). Each is graded read on the one resource
// whose create takes those fields: only a sandbox create takes `runtime` and
// `gpus`, so it is `sandboxes` for all three, and a `sandbox:<id>` key passes
// through it (its creates are children). None is public: the runtime list is
// per organization and capacity is the live fleet, so a key is still needed.
export const PLACEMENT_METADATA_ROUTES: ReadonlyMap<string, ResourceKey> = new Map<string, ResourceKey>([
  ['/v1/runtimes', 'sandboxes'],
  ['/v1/capacity', 'sandboxes'],
  ['/v1/gpu/capacity', 'sandboxes'],
]);

// The scope a request requires: read for GET/HEAD, write for anything mutating.
// Per-route overrides handle non-CRUD verbs whose HTTP method understates the
// capability. The terminal WS upgrade is a GET but grants an interactive PTY
// shell — a write-class capability — so it must require write. This keeps the
// two enforcement points consistent: this table AND the WS upgrade guard in
// server.ts (which short-circuits before this middleware ever runs).
//
// Every override here is only as strong as the caller refusing a path the
// router would read differently — see suspiciousScopePath above.
//
// This table answers with ONE action, so a route that needs two (per the design:
// editing a secret's `allow[]`/`headers[]` is disclosure, and requires
// `secrets:use` IN ADDITION to `secrets:write`) cannot be expressed here. The
// second check belongs in the handler, which is also the only place that can see
// which fields the body touches — call scopeAllows(scopes, 'secrets', 'use')
// there. Do not try to encode it as a path override.
export function requiredScope(method: string, path: string): { resource: ResourceKey | null; action: ScopeAction } {
  const resource = pathToResource(path);
  if (resource === null && (method === 'GET' || method === 'HEAD')) {
    const placed = PLACEMENT_METADATA_ROUTES.get(path);
    if (placed) return { resource: placed, action: 'read' };
  }
  if (resource === 'sandboxes' && /\/terminal$/.test(path)) return { resource, action: 'write' };
  // Named runner caches (api/runnerCaches.ts) are written only by runner VMs,
  // which are sandboxes: graded as sandboxes, so a key that creates runners can
  // list and drop their caches without '*'. So are the live runner counts
  // (GET /v1/runners/live), which another region's runner create asks with
  // the creating key itself (runners/runnerPeers.ts).
  if (resource === null && /^\/v1\/runners\/(?:caches(?:\/[^/]+)?|live)$/.test(path)) {
    return { resource: 'sandboxes', action: method === 'GET' || method === 'HEAD' ? 'read' : 'write' };
  }
  // Browser credentials (browsers/credentials.ts) are login secrets: storing, listing, changing and
  // deleting them is a secrets capability, never a browsers one. A browsers:write key attaches one
  // to a browser and signs in with it (/v1/browsers/:id/credentials, /v1/browsers/:id/login, graded
  // below as browsers:write); it cannot read, write or list them. Changing where a password may be
  // typed (origins, login_url) also needs secrets:use, checked in the handler as for org secrets.
  if (resource === 'browsers' && /^\/v1\/browsers\/credentials(?:\/|$)/.test(path)) {
    return { resource: 'secrets', action: method === 'GET' || method === 'HEAD' ? 'read' : 'write' };
  }
  // Binding a secret to a sandbox arms the egress proxy to write the plaintext
  // onto that sandbox's requests. It is a POST/DELETE, so the generic rule below
  // would grade it `secrets:write` — the exact conflation this scope exists to
  // prevent. Listing bindings (GET) stays a read.
  if (resource === 'secrets' && /^\/v1\/secrets\/bindings(?:\/|$)/.test(path)
      && (method === 'POST' || method === 'DELETE')) {
    return { resource, action: 'use' };
  }
  // An S3 credential acts as the key that asks for it, with that key's scopes:
  // a read key may ask for its own (read-only) one.
  if (resource === 'volumes' && method === 'POST' && path === '/v1/volumes/s3-credentials') return { resource, action: 'read' };
  // A restore reads an entry; it never changes one (the volume it makes is
  // checked against volumes:write in the handler, api/caches.ts).
  if (resource === 'caches' && method === 'POST' && path === '/v1/caches/restore') return { resource, action: 'read' };
  const action: ScopeAction = method === 'GET' || method === 'HEAD' ? 'read' : 'write';
  return { resource, action };
}

// GET /v1/regions lists the regions this organization may place things in. It
// is no resource group, so pathToResource gave null and it required '*', while
// a `sandboxes:*` key could create in every region it lists (docs run on prod,
// 2026-11-17). Any key that can place something in a region may read the list:
// read on a resource whose create takes `region`. A key confined to one
// sandbox passes through `sandboxes`, and its creates take `region` too.
export const REGION_PLACED_RESOURCES: readonly ResourceKey[] = ['sandboxes', 'templates', 'apps', 'browsers'];

export function regionListAllowed(scopes: string[], starExcept: readonly string[] = []): boolean {
  return REGION_PLACED_RESOURCES.some((r) => scopeAllows(scopes, r, 'read', starExcept));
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
  if (auth.role === 'host' || auth.role === 'cache') return false;
  if (auth.role === 'admin') return true;
  if (!Array.isArray(auth.scopes)) return true;              // unscoped = full access
  return scopeAllows(auth.scopes, 'sandboxes', 'write');     // handles '*' and write⊇read
}

// REACHING A WORKER NEEDS WHAT /v1/workers NEEDS: FULL ACCESS ('*').
//
// /v1/workers is account-level, so a scoped key cannot mint a Worker's storage
// credential. But a CELL of Worker W holds the gateway identity for W's whole
// folder (its code, every Durable Object's state, fleet/peer-auth.json), and a
// cell came from POST /v1/sandboxes — graded `sandboxes:write`. So did the
// runner every cell of the org boots (`pt-celld`, an org row first where no
// global runner exists): a `templates:write` key could plant one that the
// org's next cell create, recreate or host-loss recreate boots with W's
// identity (2026-11-15 abuse audit). Creating a cell, recreating one, and creating or editing a runner
// template are Worker access, whichever route they come through, and ask the
// same thing /v1/workers asks. Unscoped credentials (cookie sessions,
// ADMIN_TOKEN) and admins pass, as at the /v1/* gate; host keys never do.
// Every cell on prod and Dev to 2026-11-15 was created with a '*' key.
export function workerAccessAllowed(auth: { role?: string | null; scopes?: string[] | null }): boolean {
  if (auth.role === 'host' || auth.role === 'cache') return false;
  if (auth.role === 'admin') return true;
  if (!Array.isArray(auth.scopes)) return true;            // unscoped = full access
  return scopeAllows(auth.scopes, null, 'write');          // account-level: '*' only
}

/** The 403 the /v1/* gate gives an account-level route, for Worker access through another route. */
export function workerScopeRefusal(auth: { scopes?: string[] | null }, what: string) {
  return {
    error: `${what} reaches a Worker's storage, which needs a full-access key ('*') — this key's scopes are [${(auth.scopes ?? []).join(', ')}]`,
    code: 'insufficient_scope',
    required: '*',
  };
}

// Does this scope set permit <resource>:<action>? '*' allows all; the rest of
// the lattice is ACTION_SATISFIED_BY. `resource === null` (account-level route)
// requires '*'.
//
// `starExcept` names resources this credential's '*' does NOT reach. It is
// empty for every real API key and cookie session, so '*' stays total and no
// legacy key changes. It is passed as OAUTH_EXCLUDED_SCOPE_RESOURCES only for
// an OAuth-issued credential (server.ts gate, api/secrets.ts hasSecretsUse):
// an OAuth '*' grant is "full account access" the user consented to, but
// `secrets` and `inference` are never grantable over OAuth — NOT even under
// '*' — because OAuth client registration is anonymous and dynamic and the
// only barrier is a consent screen rendering raw scope strings (oauth.ts).
// A bare `*` phished through that screen must not hand an anonymous client
// secrets:use (irreversible credential disclosure) or inference spend. Kept a
// parameter, not an import of the OAuth list, so this file stays the pure
// mechanism and the policy stays in oauth.ts (which already imports this one).
export function scopeAllows(
  scopes: string[], resource: ResourceKey | null, action: ScopeAction,
  starExcept: readonly string[] = [],
): boolean {
  // '*' is full access — EXCEPT for a resource this credential's '*' is
  // narrowed away from. Such a resource falls through to the partial-grant
  // lattice below, where an OAuth '*' (its scopes are exactly ['*']; every
  // secrets/inference token was stripped at mint, platinumScopesFromOAuth)
  // matches no explicit grant and is denied.
  if (scopes.includes('*') && !(resource !== null && starExcept.includes(resource))) return true;
  if (!resource) return false;
  // Fail closed on an action this resource never declared. Placed above every
  // widening branch below, so `sandboxes:use` cannot be answered `true` by the
  // `sandbox:<id>` short-circuit or by `sandboxes:*`. ('*' stays total on
  // purpose: it is defined as full access to everything.)
  if (!resourceDeclares(resource, action)) return false;
  // A `sandbox:<id>` key passes the sandboxes ROUTE gate, and is then confined
  // to its own sandbox + children by the object-level check in server.ts. Two
  // gates on purpose: this one is path-shaped and knows nothing about rows, so
  // it must never be the only thing standing between a scoped key and another
  // tenant's box. It grants NOTHING outside `sandboxes` — templates, volumes,
  // apps and secrets still require their own tokens. In particular the agent
  // credential injected INTO a sandbox never gains `secrets:use` from being a
  // sandbox key, which is what keeps a box from arming itself.
  if (resource === 'sandboxes' && scopes.some((s) => s.startsWith('sandbox:'))) return true;
  // '<resource>' / '<resource>:*' grant every action the resource declares —
  // including `use`. That is why they are not offered as a preset for secrets.
  if (scopes.includes(resource) || scopes.includes(`${resource}:*`)) return true;
  return ACTION_SATISFIED_BY[action].some((granted) => scopes.includes(`${resource}:${granted}`));
}
