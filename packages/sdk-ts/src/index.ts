import { manifestFromWrangler, type WranglerConfig, type WorkerManifestInput } from './workers.js';
// @platinum-dev/sdk — typed TypeScript client.
//
// Pre-built template:
//   import { Platinum } from '@platinum-dev/sdk';
//   const dn = new Platinum({ token: process.env.PT_TOKEN! });
//   const sbx = await dn.sandboxes.create({
//     template: 'kortix-computer',
//     auto_stop_minutes: 15,
//     region:   'fr-par',
//     env:      { OPENAI_API_KEY: '…' },
//   });
//   await sbx.waitRunning();
//
// Inline declarative image — one call, build + boot (cache-hit on repeat):
//   import { Template, Platinum } from '@platinum-dev/sdk';
//   const image = Template.fromPythonImage('3.12-slim')
//     .pipInstall(['fastapi', 'uvicorn'])
//     .workdir('/app');
//   const sbx = await dn.sandboxes.create(
//     { image, env: { PORT: '8080' } },
//     { waitForRunning: true, waitTimeoutMs: 600_000 },
//   );
//   // sbx is already running here — no waitRunning() needed.
//
// Exec / files:
//   const r = await sbx.exec(['uname','-a']);
//   await sbx.runCode('print(2+2)', { lang: 'python' });
//   const twin = await sbx.fork();
//   await sbx.delete();

// ───────────────────────── types ─────────────────────────

import { fileNameSegment, portSegment, resourceIdSegment } from './resource-id.js';
import { pinnableOrigin } from './origin.js';
import {
  runnerCreateBody, toRunnerCaches, cacheTagSegment, checkTtlSeconds, checkIdempotencyKey, oidcExchangeBody,
  type RunnerCreateOptions, type RunnerInfo, type RunnerSize, type RunnerImage,
  type RunnerFinishResult, type RunnerCache, type OidcExchangeResult, type OidcExchangeOptions,
} from './runners.js';

/** The hosted control plane: what a client talks to when neither the options
 *  nor PLATINUM_API_URL / PT_API_URL name another one. */
export const DEFAULT_API_URL = 'https://api.platinum.dev';

export { KNOWN_REGIONAL_HOSTS } from './regional.js';

export interface PlatinumOptions {
  apiUrl?: string;       // default: PLATINUM_API_URL ?? PT_API_URL ?? 'https://api.platinum.dev'
  url?: string;          // alias for apiUrl — the form the README/quickstart/docs use
  token?: string;        // API key (pt_live_…) OR admin token; falls back to PT_TOKEN env
  fetch?: typeof fetch;  // override (for tests)
  timeoutMs?: number;    // per-request default; file I/O calls override per call
  /** Retries of a request the server refused or asked to be retried (its
   *  `Should-Retry` / `retryable` signal; else a 429 or 503, a 502/504 or a
   *  dropped connection on GET/HEAD/OPTIONS/DELETE, or a connection that never
   *  opened), with exponential backoff and jitter within the request's timeout.
   *  Default 3; 0 disables. A streamed body is sent once. */
  retries?: number;
  /** Send each call about a sandbox or browser straight to the API host of
   *  its region (e.g. `https://us-east.api.platinum.dev`), and a create that
   *  names a region to that region's host, instead of through the default
   *  host, which forwards them. A create that names no region goes to the
   *  default host until one such create has shown where they land (its
   *  answer's `region`); later ones go to that region's host with the region
   *  named, which is where the default host would have sent them. Before the
   *  first such create the client reads GET /v1/me once per token every 10
   *  minutes (`create_region`, `browser_create_region`), from every host of
   *  the region map at once, the first answer naming one releasing the creates
   *  and the default host's answer steering the creates after it (it waits at
   *  most 2 s, and not longer than the create's own timeout), so a first burst already
   *  goes there; without an answer it goes as described above
   *  (PLATINUM_REGIONAL_CREATES=0 turns this part off alone). Default: on for
   *  the hosted API (`https://api.platinum.dev`), off for any other `apiUrl`.
   *  `false` (or the environment variable PLATINUM_REGIONAL_ROUTING=0) keeps
   *  every call on `apiUrl`, except a sandbox handle's, which pins to the
   *  sandbox's `api_url` as before. A call the regional host cannot serve goes
   *  to the default host once; see `src/regional.ts`. */
  regionalRouting?: boolean;
}

/** Browser create and resume wait server-side for the sandbox (up to 120 s)
 *  and then for CDP (up to 90 s), inside the API's 255 s request cap. The
 *  client waits past that cap, or longer when its own timeout is longer. */
const BROWSER_WAIT_MS = 260_000;

/** @deprecated The API ignores `type`; set `auto_stop_minutes`,
 *  `auto_archive_days` and `auto_delete_days` instead. Removed in the next
 *  minor release. */

export type SandboxType = 'persistent' | 'ephemeral';
export type ExecLang    = 'python' | 'bash' | 'node' | 'sh';

/** Options for the low-level {@link Platinum.request}. */
export interface RequestOptions {
  timeoutMs?: number;
  rawBody?: Uint8Array | string | ArrayBuffer | Blob | ReadableStream<Uint8Array> | FormData;
  rawResponse?: boolean;
  query?: Record<string, string | number | boolean | undefined>;
  headers?: Record<string, string>;
  signal?: AbortSignal;
  /** Send no `authorization` header (routes that authenticate by their body,
   *  such as POST /v1/auth/oidc/exchange). */
  anonymous?: boolean;
  /** Fetch's redirect mode. `'error'` fails the request on any redirect instead
   *  of following it: a 307/308 to another origin would resend the body there. */
  redirect?: 'follow' | 'error' | 'manual';
}

/** Inline declarative image spec — alternative to `template`. Mirror of
 *  `POST /v1/templates/from-spec` body, minus `name`/`version` (Platinum
 *  derives `inline-<hash>` deterministically). Identical specs across any
 *  caller dedupe to one cached template. */
export interface SandboxImageSpec {
  base_image:        string;
  steps?:            Array<Record<string, unknown>>;
  entrypoint?:       string;
  ready_cmd?:        string;
  default_cpu?:      number;
  default_ram_mb?:   number;
  default_disk_gb?:  number;
  size_mb?:          number;
}

export interface SandboxSpec {
  /** Optional human-friendly label. If omitted, the sandbox id is used as the
   *  display name. Must be unique among your org's active sandboxes (reusable
   *  once a sandbox is destroyed); a clash returns 409. */
  name?:              string;
  /** Pre-built template — name or `tpl_<ULID>`. Mutually exclusive with `image`. */
  template?:          string;
  /** Inline image — either a `Template` builder instance OR a raw `SandboxImageSpec`.
   *  Platinum hashes the spec, cache-hits a prior build or materializes a new
   *  template on-demand, then boots the sandbox in one call. With
   *  `waitForRunning: true`, the create resolves when the VM is ready. */
  image?:             SandboxImageSpec | { toImageSpec(): Record<string, unknown> };
  /** @deprecated Ignored by the API and no longer sent. Set
   *  `auto_stop_minutes` / `auto_archive_days` / `auto_delete_days` instead.
   *  Removed in the next minor release. */
  type?:              SandboxType;
  /** Pin to a specific region (must have at least one ready host). */
  region?:            string;
  /** Execution backend — one of GET /v1/runtimes. Omit for microvm. See docs/runtimes.md. */
  runtime?:           string;
  /** A cell's Worker: its folder under the org's storage prefix (workers/<name>). Only with runtime 'cell'. */
  worker?:            string;
  /** Host pool to place on, e.g. `'fast'`. Omitted (or `'general'`) = the
   *  general fleet only — a dedicated pool is never used for a create that does
   *  not name it. A dedicated pool must be enabled for your organization
   *  (403 `pool_not_enabled` otherwise). Region still applies within the pool.
   *  The created sandbox reports where it actually landed as `placed_pool` /
   *  `placedPool`. */
  pool?:              string;
  /** What to do when `pool` has no room: `'any'` (default) places on the
   *  general fleet instead; `'none'` fails with the usual no-capacity 503.
   *  Only valid together with `pool`. Also governs later re-placements
   *  (resume relocation, failover) of this sandbox. */
  pool_fallback?:     'any' | 'none';
  cpu?:               number;      // default = template default
  ram_mb?:            number;
  disk_gb?:           number;
  /** Whole GPUs to attach, default 0. Only for organizations with GPU access
   *  (403 `gpu_not_enabled` otherwise); not generally available. Such a sandbox
   *  stops without its memory, and what needs a memory image (snapshot, restore,
   *  fork, clone) answers 409 `gpu_unsupported`. One with a `root_volume` can be
   *  forked and cloned: the copy gets its own GPUs. */
  gpus?:              number;
  /** Which model the GPUs are: a name such as `'h100'`, or a PCI id such as
   *  `'10de:2330'`. Kept for every later start. Omitted = any. Only with `gpus`. */
  gpu_type?:          string;
  /** Env vars — written to /etc/environment on boot AND set on the running guest. */
  env?:               Record<string, string>;
  /** Alias of `env` for E2B compatibility. Both are merged. */
  envVars?:           Record<string, string>;
  /** OpenSSH public keys, one per line — written to /root/.ssh/authorized_keys. */
  ssh_keys?:          string[];
  /** Default language for `runCode` calls. */
  language?:          ExecLang;
  /** Auto-lifecycle overrides — 0 = disabled. Omitted = the server defaults. */
  auto_stop_minutes?:  number;
  auto_archive_days?:  number;
  auto_delete_days?:   number;
  /** Whether an inbound request to an exposed port wakes the sandbox while it
   *  is stopped or archived. Default true. false = only `start()`/`resume()`
   *  bring it back — for callers that track the sandbox's state themselves. */
  auto_resume?:        boolean;
  /** Automatic recovery-backup interval in minutes. 0 disables; omitted = 60. */
  backup_interval_min?: number;
  /** Hard lifetime in seconds (60..86400): the sandbox is DELETED, not
   *  stopped, this long after the create, and billing ends there. The
   *  response carries the deadline as `expires_at`; `sandboxes.update(id,
   *  { ttl_seconds })` moves it. Omitted = no hard lifetime. */
  ttl_seconds?:        number;
  /** Parent sandbox. Omit for a top-level sandbox; set it and this sandbox is
   *  a child of that one, listable via `sandboxes.children(parentId)`. The
   *  parent must be live and in the same organization. */
  parent_id?:         string;
  /** Arbitrary metadata — surfaced on GET /v1/sandboxes/:id. */
  metadata?:          Record<string, unknown>;
  /** Inline expose: same as POST /v1/sandboxes/:id/expose but folded into
   *  the create response, saving one round-trip. With `waitForRunning`,
   *  the spawn → reachable URL is a single Atlantic RTT. Max 8 entries. */
  expose?:            Array<{ port: number; public?: boolean; ttl_seconds?: number; protocol?: 'http' | 'tcp'; proxy_protocol?: boolean; direct?: boolean }>;
  /** Outbound internet access. Default true. A falsy value is exactly
   *  `network: { denyOut: ['0.0.0.0/0'] }`. Applied to the VM's interface
   *  BEFORE it boots, so a sandbox created with `false` never had a route out. */
  allowInternetAccess?: boolean;
  /** Fine-grained egress: allow/deny lists and per-host request transforms. */
  network?:           NetworkConfig;
  /** Org secrets this sandbox may spend, attached before it boots. Max 16.
   *  A bare string is a secret id or name (`secrets: ['search-api']`).
   *
   *  The egress the credential needs is DERIVED: each secret's allowed
   *  hostnames and the header it lands in are added to this sandbox's policy
   *  and applied to the interface before first boot, so the box is never up
   *  with the destination reachable and the credential absent. An entry that
   *  cannot be resolved fails the create — a sandbox that exists but cannot
   *  spend what it was created with is the failure this exists to kill.
   *
   *  Nothing lands in the guest: no env var, no file, no placeholder. Read
   *  back what is attached with `sbx.secrets.list()`. */
  secrets?:           SecretAttach[];
  /** Volumes to mount before first boot, keyed by guest mount path (max 8):
   *
   *      volumes: { '/data': vol, '/home': vol.subdir(`/users/${uid}`), '/ref': 'shared-ref' }
   *
   *  A value is a `Volume`, a `vol.subdir(p).readOnly()` spec, or a volume
   *  name or id. The response's sandbox carries the mounts as `volume_mounts`. */
  volumes?:           Record<string, VolumeMountInput>;
}

/** `0.0.0.0/0` — every destination. Prefer the selector form
 *  (`denyOut: ({ allTraffic }) => [allTraffic]`), which reads better and cannot
 *  be typo'd; this constant stays for callers that want the literal. */
export const ALL_TRAFFIC = '0.0.0.0/0';

/** One per-host rule. `transform.headers` is injected into matching outbound
 *  HTTP/HTTPS requests by the egress proxy. */
export interface NetworkRule {
  transform?: { headers?: Record<string, string> };
}

/** Context handed to the selector callbacks. */
export interface NetworkSelectorCtx {
  allTraffic: typeof ALL_TRAFFIC;
  rules: Map<string, NetworkRule[]>;
}

type NetworkList = string[] | ((ctx: NetworkSelectorCtx) => string[]);

/**
 * Per-sandbox egress policy.
 *
 * Entries in `allowOut` may be IPs, CIDRs, hostnames or `*.wildcards`;
 * `denyOut` takes addresses only. **Allow always wins over deny.** Using a
 * hostname requires denying everything else, so a domain list cannot read like
 * a restriction while leaving egress open.
 *
 *   // only google.com is reachable
 *   { allowOut: ['google.com'], denyOut: ({ allTraffic }) => [allTraffic] }
 *
 *   // inject a header on calls to one host, everything else untouched
 *   { rules: { 'api.example.com': [{ transform: { headers: { 'X-H': 'v' } } }] } }
 *
 * Registering a rule grants no egress by itself — reference the host in
 * `allowOut` too (`allowOut: ({ rules }) => [...rules.keys()]`).
 *
 * `residentialProxy: true` sends the sandbox's web traffic (:80/:443) out
 * through a residential IP instead of the datacenter address. Each sandbox
 * keeps its exit IP while that residential device stays online, and moves to
 * another when it drops. Pass `{ country: 'us' }` to pick the exit country and
 * `bypass` for hosts that must dial directly (package registries already do).
 * UDP other than DNS is dropped while it is on, so HTTP/3 and WebRTC cannot
 * reveal the real address. Billed per GiB moved through the proxy.
 *
 * Domain matching reads the TLS SNI on :443 and the Host header on :80. Other
 * ports are filtered by address only. Header injection into HTTPS terminates
 * TLS at the host for THAT host alone, using a certificate authority generated
 * per sandbox and trusted only inside it; every other connection is passed
 * through untouched.
 */
export interface NetworkConfig {
  allowOut?: NetworkList;
  denyOut?:  NetworkList;
  rules?:    Record<string, NetworkRule[]> | Map<string, NetworkRule[]>;
  /** Also settable at the top level of the create options. */
  allowInternetAccess?: boolean;
  /** Exit through a residential IP. `false` or absent = off. */
  residentialProxy?: boolean | ResidentialProxyConfig;
}

export interface ResidentialProxyConfig {
  /** ISO 3166-1 alpha-2 exit country, e.g. `'us'`. Absent = any country. */
  country?: string;
  /** ISO 3166-2 exit state or region, e.g. `'US-CA'`. Targeting: off until the deployment turns it on. */
  state?: string;
  /** Exit city as commonly spelled in English, e.g. `'New York'`. Needs a country or a state. */
  city?: string;
  /** Autonomous system number of the exit's network, e.g. `7922` or `'AS7922'`. */
  asn?: number | string;
  /** `'residential'` (the default) or `'mobile'`. */
  network?: 'residential' | 'mobile';
  /** `true`: refuse an exit the lookup places outside the state or city (502 `proxy_exit_outside_target`). */
  strict_target?: boolean;
  /** Hosts dialed directly, exact or `*.wildcard`. Added to the defaults. */
  bypass?: string[];
}

/** Resolve the selector callbacks and Map form into the plain JSON the API
 *  takes. Exported for the SDK's own tests; callers never need it. */
export function serializeNetwork(net: NetworkConfig | undefined): Record<string, unknown> | undefined {
  if (!net) return undefined;
  const rules = net.rules instanceof Map ? Object.fromEntries(net.rules) : (net.rules ?? {});
  const ctx: NetworkSelectorCtx = { allTraffic: ALL_TRAFFIC, rules: new Map(Object.entries(rules)) };
  const list = (v: NetworkList | undefined) => (typeof v === 'function' ? v(ctx) : v);
  const out: Record<string, unknown> = {};
  const allowOut = list(net.allowOut);
  const denyOut  = list(net.denyOut);
  if (allowOut) out.allow_out = allowOut;
  if (denyOut)  out.deny_out  = denyOut;
  if (net.rules) out.rules = rules;
  if (net.allowInternetAccess !== undefined) out.allow_internet_access = net.allowInternetAccess;
  if (net.residentialProxy !== undefined) out.residential_proxy = net.residentialProxy;
  return out;
}

/** One denied egress destination, aggregated per (destination, port,
 *  protocol). Never carries a URL path, a header, a body or a query string. */
export interface BlockedConnection {
  /** The SNI/Host name the proxy refused, the DNS name the resolver refused, or
   *  the IPv4/IPv6 address the firewall dropped. */
  destination: string;
  /** 0 for a protocol without ports (ICMP). */
  port: number;
  protocol: 'tcp' | 'udp' | 'icmp' | 'icmpv6' | 'dns' | 'other';
  /** proxy: refused by name on :80/:443. firewall: dropped by address.
   *  dns: a name the policy does not allow. */
  via: 'proxy' | 'firewall' | 'dns';
  count: number;
  first_seen: string;
  last_seen: string;
}

/** GET /:id/network/blocked: the egress the policy denied, newest first. */
export interface BlockedConnections {
  sandbox_id: string;
  /** true when the running sandbox's host answered; false: see `reason`. */
  live: boolean;
  state: string;
  reason?: 'sandbox_not_running' | 'host_unsupported';
  /** Entries the host keeps per sandbox (the least recently seen is evicted). */
  capacity: number;
  evicted: number;
  /** false: the host cannot record firewall drops (still enforced). Optional
   *  only because a control plane older than this field omits it. */
  firewall_recording?: boolean;
  entries: BlockedConnection[];
}

/** Read-back shape of GET /:id/network.
 *
 *  The top level is the policy IN FORCE, which since org-secret bindings can
 *  include entries the control plane derived. `owned` and `managed` split it by
 *  author — see their own docs for why that split matters if you ever POST a
 *  policy back. */
export interface NetworkView {
  allow_internet_access: boolean;
  allow_out: string[];
  deny_out: string[];
  rules: Record<string, NetworkRule[]>;
  /** Present only while the residential proxy is on. `bypass` lists your own
   *  entries; the default registries are not repeated. */
  residential_proxy?: { country: string | null; bypass: string[] };
  proxy: boolean;
  /** When the host last confirmed this policy. `null` while it is pending. */
  applied_at?: string | null;
  /** true: stored while the sandbox was not running (stopped, archived,
   *  failed-start); its next start applies it before the guest's first packet.
   *  Optional only because a control plane older than this field omits it. */
  pending?: boolean;
  /** Your own policy — exactly what a POST to /:id/network replaces, in the
   *  vocabulary it accepts.
   *
   *  HYDRATE A FORM FROM THIS, NOT FROM THE TOP LEVEL. The top level carries
   *  the CP-derived hostnames and the `<org-secret>` marker standing in for a
   *  credential's header value; POSTing those back would freeze a derived
   *  destination into your own allowlist (so unbinding the secret would leave
   *  it reachable forever) and send a marker the API refuses. Round-tripping
   *  `owned` is a no-op by construction.
   *
   *  Optional only because a control plane older than this field omits it. */
  owned?: {
    allow_internet_access: boolean;
    allow_out: string[];
    deny_out: string[];
    rules: Record<string, NetworkRule[]>;
    residential_proxy?: { country: string | null; bypass: string[] };
  };
  /** What the control plane added on your behalf, so a UI can say "this host is
   *  reachable BECAUSE a secret is bound" instead of showing rules the user did
   *  not write and cannot delete. READ-ONLY: no endpoint accepts it. Change it
   *  by attaching or detaching a secret. */
  managed?: {
    allow_out: string[];
    rules: Record<string, NetworkRule[]>;
    reason: string;
    /** Distinct credentials the applied policy is carrying (not rule count). */
    bindings: number;
  };
  /** Present when the sandbox's host is too old to enforce hostname rules or
   *  transforms; the address part of the policy is in force and the rest is
   *  denied. */
  warning?: string;
}

// ───────────────────────── org secrets ─────────────────────────
//
// A secret is an org-scoped credential the sandbox NEVER holds. There is no
// env var, no file and no placeholder inside the guest. The host's egress
// proxy writes the value into the request headers named in `headers`, on
// HTTPS only, for the exact hostnames in `allow`, on its way out.
//
// Two consequences the types above cannot express, so read them here:
//   * `allow` IS the security boundary. A sandbox can spend the credential
//     against any host on that list without limit. A host it can write to and
//     read back from is equivalent to publishing the credential.
//   * The value is never returned by any endpoint at any scope. Nothing on
//     this client can hand it back — see toSecret().

/** What the proxy does when the credential's own bytes appear in a response
 *  on the way back to the guest. `block` (the default) kills the response;
 *  `redact` replaces the bytes, which leaks their length. Both are tripwires
 *  for an origin that echoes by accident, not defences against a hostile one. */
export type SecretOnEcho = 'block' | 'redact';

/** How a secret reaches a request.
 *
 *  `header` (the default): the egress proxy writes the stored value into one of
 *  `headers` on every request to an `allow` host. The sandbox holds nothing.
 *  Store the full header value, scheme included (`Bearer sk-…`).
 *
 *  `placeholder`: the sandbox's env holds a placeholder (`pt_secret_…`) under
 *  the binding's name, e.g. `OPENAI_API_KEY`. An unmodified client reads it and
 *  builds its own request; the proxy swaps the placeholder for the value inside
 *  the headers the client put it in (one of `headers`, Basic auth included), on
 *  `allow` hosts only. Store the bare credential, without a scheme. */
export type SecretMode = 'header' | 'placeholder';

export interface SecretSpec {
  /** Org-unique label: lowercase, starts with a letter, ≤64 chars. */
  name:         string;
  /** The credential. Sent once, on this call, and never returned by anything. */
  value:        string;
  description?: string;
  /** EXACT hostnames the value may be spent against. No wildcards — `*.x.com`
   *  is refused client-side and server-side. Required and non-empty: a secret
   *  with no destination can never be spent. */
  allow:        string[];
  /** Header mode: the request headers the proxy may write the value into (e.g.
   *  `authorization`). Placeholder mode: the headers a client may put the
   *  placeholder in. Required in header mode; placeholder mode defaults to
   *  `['authorization', 'x-api-key']`. Header names only — there is no body or
   *  query substitution in either mode. */
  headers?:     string[];
  on_echo?:     SecretOnEcho;
  /** `header` (default) or `placeholder`. Fixed at create. See SecretMode. */
  mode?:        SecretMode;
}

/** PATCH body. `value` is deliberately absent: a new value is a rotation
 *  (`rotate()`), which keeps the placeholder stable. */
export interface SecretPatch {
  /** Rename. Org-unique, same rules as `SecretSpec.name`. Metadata only — a
   *  rename does not reseal the value or bump the generation. */
  name?:        string;
  description?: string;
  allow?:       string[];
  headers?:     string[];
  on_echo?:     SecretOnEcho;
}

/** Metadata for one secret. There is no `value` field on this type, on the
 *  wire, or anywhere else. */
export interface Secret {
  id:           string;
  name:         string;
  description:  string | null;
  /** Version counter. A rotation or a routing edit bumps it; never reused. */
  current_gen:  number;
  allow:        string[];
  headers:      string[];
  on_echo:      SecretOnEcho;
  mode:         SecretMode;
  created_at:   string | null;
  created_by:   string | null;
  last_used_at: string | null;
}

/** GET /v1/secrets/:id — metadata plus this secret's live bindings. */
export interface SecretDetail extends Secret {
  bindings: SecretBinding[];
}

/** "This sandbox may spend this secret." The binding's placeholder is not
 *  part of this shape — the API never returns it and nothing outside the
 *  control plane and the host proxy has a use for it. */
export interface SecretBinding {
  id:         string;
  sandbox_id: string;
  secret_id:  string;
  /** The key this binding is addressed by — `detach(alias)` takes it. */
  alias:      string;
  /** The same value as `alias`, always. The spelling that shipped first; both
   *  are returned by every endpoint and neither is going away. */
  env_name:   string;
  /** Request header this binding lands in, once the derive has placed it.
   *  null when the host has not resolved one yet. */
  header:     string | null;
  created_at: string | null;
  revoked_at: string | null;
  /** Set by `unbind()` when the revoke SUCCEEDED but the host refused the
   *  updated egress policy. The credential is gone either way; the dead
   *  transform rule that stays behind makes every request from that sandbox to
   *  the allowed hostname fail CLOSED (503) until the policy is re-applied.
   *  Surface it — an unbind that returns this is not a clean success. */
  warning?:   string;
}

export interface SecretPage {
  items:  Secret[];
  /** Total live secrets in the org, when the API reports one. */
  total:  number | null;
  /** Pass back as `cursor` for the next page; null on the last page. */
  cursor: string | null;
}

export interface SecretDeleted {
  id: string;
  name: string;
  deleted: boolean;
  /** True when the ciphertext was erased, not merely flagged deleted. */
  value_erased: boolean;
}

// ─────────────────── secrets attached to one sandbox ───────────────────
//
// The other half of the question: not "what credentials does my org have"
// but "what can THIS box spend, and is it live yet". Attach at create
// (`SandboxSpec.secrets`), replace declaratively (`sbx.secrets.set`), read
// back (`sbx.secrets.list`).

/** One requested attachment. A bare string is the common case and means "this
 *  secret, under its own name, in whichever header it permits" — it is read as
 *  a secret id (`sec_…`) OR a secret name.
 *
 *  The object form exists for the two things that cannot be defaulted: a second
 *  key for the same secret (`alias`), and an explicit destination when two
 *  secrets compete for one header on one host (`header`). */
export type SecretAttach = string | {
  /** Secret id (`sec_…`) or name. */
  secret:  string;
  /** Key this binding is addressed by. Defaults to the secret's own name.
   *  `^[A-Za-z_][A-Za-z0-9_-]{0,63}$`. For a header-mode secret it is NOT an env
   *  var: nothing of this name exists in the guest. For a placeholder-mode
   *  secret it IS the env var (see `env`). */
  alias?:  string;
  /** Placeholder mode: the env var the guest reads the placeholder from, e.g.
   *  `OPENAI_API_KEY`. The same field as `alias`, spelled for what it is.
   *  Defaults to the secret's name in upper snake case. */
  env?:    string;
  /** Which of the secret's own `headers[]` the value is written into. Must be
   *  one of them; anything else is refused (the ciphertext does not authorize
   *  a header outside that list). */
  header?: string;
};

/** Is this credential in force on the datapath, on its way, or not going to be?
 *
 *  `armed`       the host has the credential and the sandbox is up. The only
 *                value that means "spend it".
 *  `arming`      consistent, but the datapath has not caught up (still booting,
 *                or the ~15 s lease cycle has not run). Retry; do not
 *                reconfigure.
 *  `unavailable` waiting will not help: the secret was deleted, the header it
 *                needs is taken, or this sandbox's egress policy cannot carry a
 *                credential at all. Something has to change first. */
export type SecretBindingState = 'armed' | 'arming' | 'unavailable';

/** One credential attached to one sandbox. No value, no placeholder, ever —
 *  not on this type, not on the wire. */
export interface AttachedSecret {
  binding_id:  string;
  secret_id:   string;
  /** null when the secret was deleted out from under the binding. */
  secret_name: string | null;
  alias:       string;
  /** Always equal to `alias` (see SecretBinding). */
  env_name:    string;
  /** Exact hostnames this credential may be spent against. */
  hosts:       string[];
  /** Header mode: the header the derive actually placed it in — the outcome,
   *  not the request. Placeholder mode: null (the client picks; see `headers`). */
  header:      string | null;
  mode:        SecretMode;
  /** Placeholder mode: the env var holding the placeholder. Absent otherwise. */
  env?:        string;
  /** Placeholder mode: the headers the placeholder may be swapped in. */
  headers?:    string[];
  on_echo:     SecretOnEcho | null;
  gen:         number | null;
  state:       SecretBindingState;
}

/** GET/PUT/DELETE `/v1/sandboxes/:id/secrets`, and the `secrets` block folded
 *  into a create that carried `secrets:`. */
export interface SandboxSecrets {
  sandbox_id:   string;
  /** What the control plane wants the host to carry. */
  epoch:        number;
  /** What the host last leased. `leased_epoch >= epoch` on a running box is
   *  what makes a binding `armed`. */
  leased_epoch: number;
  /** Worst case over `secrets[]`. No bindings is `armed`: the datapath carries
   *  exactly what it should, which is nothing. */
  state:        SecretBindingState;
  /** Present when this sandbox's egress policy cannot carry a credential at
   *  all — each entry names a rule the policy is missing. */
  policy_blocked?: string[];
  /** What the bindings ADD to this sandbox's egress. None of it is stored: it
   *  is recomputed from the bindings on every push, so a hostname reachable
   *  BECAUSE of a credential is visible as such. */
  implied_egress: {
    domains: string[];
    /** host → the header names written on requests to it. */
    rules:   Record<string, string[]>;
    proxy:   boolean;
  };
  secrets: AttachedSecret[];
  /** `detach()` only, and only when the revoke landed but the host refused the
   *  re-pushed egress policy — same meaning as `SecretBinding.warning`. */
  warning?: string;
}

/** Refuse a wildcard before it reaches the wire. The API refuses it too; doing
 *  it here means the error names the real problem at the call site. A wildcard
 *  hands the holder every subdomain, including ones an attacker can register
 *  or write to, which collapses the boundary the allowlist exists to draw. */
function checkAllow(allow: string[]): string[] {
  if (!Array.isArray(allow) || allow.length === 0) {
    throw new PlatinumError(0, undefined, 'secrets: allow must name at least one exact hostname', 'invalid_allow');
  }
  for (const entry of allow) {
    if (typeof entry === 'string' && entry.includes('*')) {
      throw new PlatinumError(0, undefined,
        `secrets: wildcard allow entry ${JSON.stringify(entry)} is not permitted — list exact hostnames`,
        'wildcard_allow_forbidden');
    }
  }
  return allow;
}

// Explicit projections, mirroring the API's own rule: a raw response body is
// never handed back to the caller. If a future server (or a proxy in the
// middle) ever put a `value` in a secrets response, it would stop here rather
// than land in a caller's log line. The cost is that a genuinely new metadata
// field needs an SDK bump to become visible.
const str = (v: unknown): string => (typeof v === 'string' ? v : '');
const strOrNull = (v: unknown): string | null => (typeof v === 'string' ? v : null);
const strList = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []);

function toSecret(raw: unknown): Secret {
  const r = (raw ?? {}) as Record<string, unknown>;
  return {
    id:           str(r.id),
    name:         str(r.name),
    description:  strOrNull(r.description),
    current_gen:  typeof r.current_gen === 'number' ? r.current_gen : 0,
    allow:        strList(r.allow),
    headers:      strList(r.headers),
    on_echo:      r.on_echo === 'redact' ? 'redact' : 'block',
    mode:         r.mode === 'placeholder' ? 'placeholder' : 'header',
    created_at:   strOrNull(r.created_at),
    created_by:   strOrNull(r.created_by),
    last_used_at: strOrNull(r.last_used_at),
  };
}

function toBinding(raw: unknown): SecretBinding {
  const r = (raw ?? {}) as Record<string, unknown>;
  // `alias` and `env_name` are one field with two spellings and the API returns
  // both. Each falls back to the other so this stays right against a control
  // plane that only knows one of them.
  const alias = str(r.alias) || str(r.env_name);
  return {
    id:         str(r.id),
    sandbox_id: str(r.sandbox_id),
    secret_id:  str(r.secret_id),
    alias,
    env_name:   alias,
    header:     strOrNull(r.header),
    created_at: strOrNull(r.created_at),
    revoked_at: strOrNull(r.revoked_at),
    // Carried through, not dropped: this is the ONLY signal that the datapath
    // was left failing closed. Absent on a clean call, so the key stays off the
    // object rather than becoming an empty string nobody checks.
    ...(typeof r.warning === 'string' && r.warning !== '' ? { warning: r.warning } : {}),
  };
}

/** Encode an id into one path segment. A malformed id then 404s instead of
 *  reaching a different route — and the scope gate refuses `%` outright, so a
 *  smuggled path can never be graded as a weaker scope than it deserves. */
function secretPath(id: string): string {
  const value = String(id ?? '');
  if (value === '.' || value === '..') {
    throw new ValidationError(0, { field: 'secret id' }, 'secret id cannot be a dot path segment', 'invalid_resource_id');
  }
  return encodeURIComponent(value);
}

/** Normalize one attach entry into the wire shape. A string passes straight
 *  through (the API reads it as an id or a name); an object is rebuilt key by
 *  key so a stray field cannot ride along into the request. */
export function serializeSecretAttach(entry: SecretAttach): unknown {
  if (typeof entry === 'string') return entry;
  const e = (entry ?? {}) as { secret?: string; alias?: string; env?: string; header?: string };
  const out: Record<string, unknown> = { secret: e.secret };
  if (e.alias !== undefined) out.alias = e.alias;
  if (e.env !== undefined) out.env = e.env;
  if (e.header !== undefined) out.header = e.header;
  return out;
}

const serializeAttachList = (list: readonly SecretAttach[] | undefined): unknown[] | undefined =>
  (list === undefined ? undefined : list.map(serializeSecretAttach));

function toAttachedSecret(raw: unknown): AttachedSecret {
  const r = (raw ?? {}) as Record<string, unknown>;
  const alias = str(r.alias) || str(r.env_name);
  const state = r.state === 'armed' || r.state === 'arming' ? r.state : 'unavailable';
  return {
    binding_id:  str(r.binding_id),
    secret_id:   str(r.secret_id),
    secret_name: strOrNull(r.secret_name),
    alias,
    env_name:    alias,
    hosts:       strList(r.hosts),
    header:      strOrNull(r.header),
    mode:        r.mode === 'placeholder' ? 'placeholder' : 'header',
    ...(typeof r.env === 'string' && r.env !== '' ? { env: r.env } : {}),
    ...(Array.isArray(r.headers) ? { headers: strList(r.headers) } : {}),
    on_echo:     r.on_echo === 'redact' ? 'redact' : (r.on_echo === 'block' ? 'block' : null),
    gen:         typeof r.gen === 'number' ? r.gen : null,
    state,
  };
}

/** Same explicit-projection rule as toSecret(): nothing the client did not ask
 *  for reaches the caller. There is no value and no placeholder in this
 *  response — that is a property of the endpoint, and this keeps it a property
 *  of the client too. */
export function toSandboxSecrets(raw: unknown): SandboxSecrets {
  const r = (raw ?? {}) as Record<string, unknown>;
  const eg = (r.implied_egress ?? {}) as Record<string, unknown>;
  const rules: Record<string, string[]> = {};
  if (eg.rules && typeof eg.rules === 'object') {
    for (const [host, names] of Object.entries(eg.rules as Record<string, unknown>)) {
      rules[host] = strList(names);
    }
  }
  const items = Array.isArray(r.secrets) ? r.secrets.map(toAttachedSecret) : [];
  const state = r.state === 'armed' || r.state === 'arming' ? r.state : 'unavailable';
  return {
    sandbox_id:   str(r.sandbox_id),
    epoch:        typeof r.epoch === 'number' ? r.epoch : 0,
    leased_epoch: typeof r.leased_epoch === 'number' ? r.leased_epoch : 0,
    state,
    ...(Array.isArray(r.policy_blocked) && r.policy_blocked.length
      ? { policy_blocked: strList(r.policy_blocked) } : {}),
    implied_egress: {
      domains: strList(eg.domains),
      rules,
      proxy:   eg.proxy === true,
    },
    secrets: items,
    // Carried through for the same reason unbind's is: it is the only signal
    // that the datapath was left failing closed.
    ...(typeof r.warning === 'string' && r.warning !== '' ? { warning: r.warning } : {}),
  };
}

function toSecretPage(raw: unknown): SecretPage {
  const r = (raw ?? {}) as Record<string, unknown>;
  // `items`/`total`/`cursor` is what the API answers and what the spec
  // documents. `rows`/`next_cursor` is accepted as a legacy alias so an older
  // control plane (or a rename on either side) is not an outage.
  const rows = Array.isArray(r.items) ? r.items : (Array.isArray(r.rows) ? r.rows : []);
  const cursor = r.cursor ?? r.next_cursor;
  return {
    items:  rows.map(toSecret),
    total:  typeof r.total === 'number' ? r.total : null,
    cursor: typeof cursor === 'string' && cursor !== '' ? cursor : null,
  };
}

/** PATCH /v1/sandboxes/:id body. Fields left out are unchanged. */
export interface SandboxUpdate {
  /** Display label; null or '' clears it. */
  name?: string | null;
  /** Whether an inbound request to an exposed port wakes the sandbox while stopped. */
  auto_resume?: boolean;
  /** A new hard lifetime, counted from now (60..86400 s): `expires_at`
   *  becomes now + ttl_seconds, which extends or shortens it. */
  ttl_seconds?: number;
}

/** An API key confined to one sandbox (`Sandbox.createKey()`). */
export interface SandboxKey {
  id: string; name: string; prefix: string; scopes: string[]; sandbox_id: string;
  /** The key that minted this one; null when a session did. */
  parent_key_id: string | null; created_at: string; expires_at: string;
}
/** createKey()'s answer: the key plus its token, returned only once. */
export interface SandboxKeyMinted extends SandboxKey { token: string }

export interface SandboxState {
  id: string;
  /** Display label, or null when none was set (fall back to `id`). */
  name: string | null;
  orgId: string;
  /** When a sandbox with a hard lifetime (`ttl_seconds`) is deleted; null or absent without one.
   *  Snake case, as the API sends it (the fields around it are camel case). */
  expires_at?: string | null;
  templateId: string;
  hostId: string | null;
  state: 'pending' | 'provisioning' | 'starting' | 'running' | 'stopping'
       | 'stopped' | 'resuming' | 'restoring' | 'migrating' | 'archiving' | 'archived' | 'unarchiving'
       | 'failed-provision' | 'failed-start' | 'lost' | 'deleted';
  /** @deprecated The API does not return `type`; this is always undefined.
   *  Removed in the next minor release. */
  type?: SandboxType;
  region: string | null;
  /** The API origin that owns this sandbox (its region's control plane), e.g.
   *  `https://us-east.api.platinum.dev`. Handles returned by `create()` and
   *  `connect()` pin themselves to it so a per-sandbox call never crosses regions.
   *  Absent or equal to the client's URL on a single-region deployment. */
  api_url?: string;
  /** Execution backend — one of GET /v1/runtimes. Every sandbox created before runtimes existed is 'microvm'. */
  runtime?: string;
  /** A cell's Worker folder under the org prefix; null/absent = the org root. */
  worker?: string | null;
  /** Host pool the create asked for (null = none: general fleet only). */
  pool?: string | null;
  /** The create's `pool_fallback` ('any' | 'none'); null without a pool. */
  poolFallback?: 'any' | 'none' | null;
  /** Host pool the sandbox actually landed in ('general' or e.g. 'fast').
   *  `pool: 'fast'` with `placedPool: 'general'` is a spillover. null on
   *  sandboxes placed before host pools existed (the general fleet). */
  placedPool?: string | null;
  cpu: number;
  ramMb: number;
  diskGb: number;
  vsockCid: number | null;
  internalIp: string | null;
  exposedPorts: number[];
  metadata: Record<string, unknown>;
  errorMessage: string | null;
  autoStopMinutes?: number;
  autoArchiveDays?: number;
  autoDeleteDays?:  number;
  /** Whether an inbound request to an exposed port wakes it while stopped. */
  autoResume?: boolean;
  backupIntervalMin?: number;
  lastActivityAt?:  string | null;
  createdAt: string;
  startedAt: string | null;
  stoppedAt: string | null;
  /** Whether the latest stop saved memory. false: it saved only the disk, so the
   *  next start cold-boots and every process is gone. null: unknown (not stopped
   *  since it last ran, or its host does not report it). */
  memory_saved?: boolean | null;
  deletedAt: string | null;
  /** Public region + datacenter labels the API derives per row. */
  datacenter?: string | null;
  /** True once the in-VM agent has answered on vsock (exec/files are usable). */
  agent_ready?: boolean;
  templateName?: string | null;
}

/** Result of exec/sh/runCode. stdout/stderr are ALWAYS strings — the in-VM
 *  agent omits empty fields on the wire and the SDK normalizes them back. */
/** One output of a context cell (`runCode(code, { context })`). */
export interface CellResult { type: string; data: string }
/** The exception a context cell raised. `ContextLost`: the interpreter exited during the cell. */
export interface CellException { name: string; value: string; traceback: string }

export class ExecResult {
  constructor(
    public readonly stdout: string,
    public readonly stderr: string,
    public readonly exit_code: number,
    public readonly error?: string,
    /** runCode only — wall time measured by the API. */
    public readonly duration_ms?: number,
    /** runCode only — the language that actually ran (after server-side fallback). */
    public readonly lang?: string,
    /** The deadline the API actually applied, in ms. Only sent when it differs
     *  from the one asked for; see `MAX_EXEC_TIMEOUT_MS`. */
    public readonly timeout_ms?: number,
    /** True when `timeout_ms` above is a clamped-down version of what this call
     *  asked for. Absent (undefined) whenever the request was honoured as sent. */
    public readonly timeout_ms_clamped?: boolean,
    /** runCode with `context` only: the cell's outputs (the last expression's value
     *  as text/plain, plus text/html, text/markdown or image/png when it offers
     *  them; matplotlib figures as image/png, base64). */
    public readonly results?: CellResult[],
    /** runCode with `context` only: the exception the cell raised, or null. */
    public readonly exception?: CellException | null,
    /** runCode with `context` only: this call started the context's interpreter,
     *  so state from earlier calls is gone (first use, `reset`, or a cold boot). */
    public readonly context_started?: boolean,
    /** runCode with `context` only: the cell was interrupted at the deadline. */
    public readonly timed_out?: boolean,
  ) {}

  /** Throw if exit_code != 0 (analogous to subprocess.check_output). */
  check(): this {
    if (this.exit_code !== 0) {
      throw new PlatinumError(0, this, `exec exit_code=${this.exit_code}: ${this.stderr || this.error || ''}`, 'exec_nonzero_exit');
    }
    return this;
  }
}

export interface ExposeResult {
  /** http: the preview URL. tcp: `tcp://<host>:<public_port>`. */
  url: string;
  port: number;
  sandbox_id: string;
  token?: string;   // present when public:false; undefined for public exposures
  public: boolean;
  protocol?: 'http' | 'tcp';
  /** tcp only: connect a raw TCP client to `host:public_port`. */
  host?: string;
  public_port?: number;
  /** tcp only: the guest receives a PROXY v1 line with the client address. */
  proxy_protocol?: boolean;
  /** tcp only: the port is also open on the host that runs the sandbox. */
  direct?: boolean;
  /** tcp + direct only: `tcp://<host ip>:<public_port>`, one hop with no control
   *  plane in the path. Present once the sandbox is placed; it follows the host,
   *  so re-read it after a migration. */
  direct_host?: string;
  direct_url?: string;
}

export interface SnapshotResult {
  id: string;
  /** Present on the synchronous path; a slow snapshot returns 202 with
   *  state:'in_progress' instead — poll listSnapshots() for the row. */
  size_bytes?: number;
  took_ms?: number;
  signed?: boolean;
  state?: 'in_progress';
  detail?: string;
}

export interface ForkResult {
  id: string;           // new sandbox id
  forked_from: string;  // source sandbox id
  snapshot_id: string;  // the snapshot the fork booted from
  state: string;        // 'resuming' — poll the new sandbox until 'running'
  snapshot_size_bytes?: number;
  snapshot_took_ms?: number;
}

export interface CloneResult {
  id: string;
  cloned_from: string;
  snapshot_id: string;
  state: string;
}

export interface SandboxSnapshotRow {
  id: string;
  sandboxId: string;
  sizeBytes?: number;
  createdAt?: string;
  /** Outlives its sandbox (the organization's durable snapshots setting when it was taken). */
  durable?: boolean;
  [k: string]: unknown;
}

/** One entry of a sandbox's event timeline. */
export interface SandboxEvent {
  /** Opaque; pass the last one of a page as `before` to read older events. */
  id: string;
  /** ISO 8601. */
  time: string;
  /** e.g. `start_failed`, `memory_not_restored`, `disk_pressure`. New types may appear. */
  type: string;
  severity: 'info' | 'warn' | 'error';
  message: string;
  /** Numeric facts for some types (`used_pct`, `disk_gb`, ...); empty otherwise. */
  detail: Record<string, number>;
}

export interface SandboxEventsPage {
  /** Newest first. */
  events: SandboxEvent[];
  /** Pass as `before` for the next (older) page; null at the end. */
  next_cursor: string | null;
}

export interface SandboxMetrics {
  ts: string;
  state: string;
  cpu_count: number;
  /** The sandbox's configured (guest) RAM. This is the SPEC value — it is the
   *  denominator for what you asked for, NOT for `mem_used_mb`. */
  mem_total_mb: number;
  disk_total_gb: number;
  gpus?: number;
  created_at: string;
  started_at: string | null;
  last_activity_at?: string | null;
  age_seconds: number;
  /** null until the first heartbeat sample lands (~30 s after start) or when stale. */
  cpu_pct: number | null;
  /** Host cgroup `memory.current` for the VM's scope, in MiB — the memory the
   *  hypervisor process is charged for, which INCLUDES host page cache from the
   *  guest's disk I/O. It is therefore routinely larger than what the guest
   *  reports for itself, and can exceed `mem_total_mb`.
   *
   *  Divide by `mem_limit_mb`, not by `mem_total_mb`: those two are the same
   *  accounting domain and the kernel guarantees the ratio stays ≤ 100%. */
  mem_used_mb: number | null;
  /** Host cgroup `memory.max` for the same scope, in MiB — the ceiling the
   *  kernel throttles and OOM-kills against. null when the sandbox's host agent
   *  predates this field. */
  mem_limit_mb: number | null;
  disk_used_mb: number | null;
}

/** One event from files.watch(). 'ready' fires once the server has armed the
 *  baseline (safe to create files from then on); 'change' carries the changed
 *  path; 'heartbeat' ticks every poll interval. */
export type WatchEvent =
  | { event: 'ready' | 'heartbeat'; data: string }
  | { event: 'change'; data: { ts: number; type: 'file' | 'dir' | 'link' | 'other'; path: string } };

/** Lifecycle state of a {@link Browser}. */
export type BrowserStatus = 'starting' | 'running' | 'unresponsive' | 'pausing' | 'paused' | 'resuming' | 'failed' | 'deleting' | 'deleted';

/** A browser: one headless Chromium with its own persistent profile, inside
 *  its own sandbox. Wire shape (snake_case). */
export interface Browser {
  id: string;
  name: string | null;
  status: BrowserStatus;
  sandbox_id: string | null;
  /** A real Chromium window on a virtual display (created with `headful: true`). */
  headful: boolean;
  region: string | null;
  /** 0 = never auto-pause. */
  idle_timeout_minutes: number;
  /** The longest it runs in one go, as created; null = no limit. */
  max_duration_minutes?: number | null;
  /** What happens at `expires_at`; null without `max_duration_minutes`. */
  on_expire?: 'pause' | 'delete' | null;
  /** When the running browser is paused (or deleted): the clock's start plus `max_duration_minutes`.
   *  The clock starts when the browser is ready, and again at a resume or a CDP client waking it;
   *  a host move, a restart or a failed pause does not restart it. null while it is not running. */
  expires_at?: string | null;
  /** On `get` only: what it has used and about what it has cost so far. null when the usage read
   *  failed or another region forwarded the request. */
  usage?: BrowserUsage | null;
  /** Whether the browser signs its requests (Web Bot Auth). */
  web_bot_auth: boolean;
  /** Whether the browser clicks Cloudflare Turnstile checkboxes itself (`solve_captchas` at create). Never changes. */
  solve_captchas?: boolean;
  /** The organization signing key it signs with (`web_bot_auth: { key_id }`); null for the platform key. */
  web_bot_auth_key_id?: string | null;
  /** The saved profile it was created from; null without one. */
  profile_id?: string | null;
  /** Created with `persist: true`: every stop saves it into `profile_id` first. */
  persist?: boolean;
  /** When the last save at a stop succeeded; null before the first. */
  last_persist_at?: string | null;
  /** Why the latest save at a stop failed (the stop happened anyway); null once one succeeds. */
  last_persist_error?: { code: string; message: string; at: string } | null;
  /** CAPTCHA solving: `{ solve: 'off' }`, or the mode and the caps in force. */
  captcha?: BrowserCaptcha;
  /** `'auto'` for a browser created with `mode: 'auto'`, else null. */
  mode?: 'auto' | null;
  /** `mode: 'auto'` only: its egress now (`residential` once a site moved it to the exit; `fixed` when
   *  created with `proxy`), the exit's country, the hosts it reaches directly while on the exit, and
   *  the egress changes it made. */
  auto?: { egress: 'direct' | 'residential' | 'fixed'; country: string; direct: string[]; changes: number } | null;
  /** The login credentials (`bcr_…`) it may sign in with (`browsers.login`). Ids only, never a value. */
  credential_ids?: string[];
  /** Set when `status` is `failed` or `unresponsive`. */
  last_error: string | null;
  /** The browser's proxy, or null. Never carries its username or password. */
  proxy?: BrowserProxyView | null;
  created_at: string;
  updated_at: string;
  /** How long the create took, in ms: from the request to the browser taking CDP connections.
   *  null while it starts, and for a browser that never became ready. */
  started_in_ms?: number | null;
  /** The tags the create gave (`{}` for none). List one end user's browsers with `list({ metadata })`. */
  metadata: Record<string, string>;
  /** The Chrome extensions it was created with; absent when none. */
  extensions?: Array<{ id: string; name: string; version: string; chrome_id: string }>;
  /** Created with `record: true`: its running periods are recorded (`browsers.recordings`). */
  record?: boolean;
  /** The page viewport the create asked for; null: the window its fingerprint drew. */
  viewport?: BrowserViewport | null;
}

/** A headless browser's page viewport (`window.innerWidth` x `innerHeight`), in CSS pixels:
 *  width 500-1920, height 300-1080. */
export interface BrowserViewport {
  width: number;
  height: number;
}

/** An estimate of a browser's usage and cost since it was created (`browsers.get`). Running time
 *  and compute come from the same billed usage as the sandbox's `/usage`; bytes from the egress
 *  meter at the current per-GiB prices. The newest minute or two is not in it yet. */
export interface BrowserUsage {
  estimate: true;
  since: string;
  /** Billed running time, in seconds. */
  running_seconds: number;
  egress_bytes: number;
  /** Bytes through the residential (managed) proxy, billed on top of egress. */
  residential_bytes: number;
  estimated_cost_usd: number;
  breakdown_usd: { compute: number; storage: number; requests: number; egress: number; residential: number };
  /** With the organization's browserAccounts grant: true once a deleted browser's usage no longer
   *  changes (2 minutes or more after the delete, compute closed out, proxy meter quiet). */
  final?: boolean;
}

/** `browsers.limits()`: the organization's running browsers against how many its pool fits, in this region. */
export interface BrowserLimits {
  running: number;
  /** Browsers the pool fits with nothing else running: the organization's ceiling, not a promise of room. */
  max_running: number;
  /** Browsers a create would start now: the pool's room beside everything else the organization runs,
   *  and no more than the region's machines can take, each browser whole on one machine. */
  available: number;
  browser_size: { cpu: number; ram_mb: number; disk_gb: number };
  pool: Record<'cpu' | 'ram_mb' | 'disk_gb', { used: number; cap: number }>;
  /** What a create that names no `idle_timeout_minutes` gets (0 = never). */
  default_idle_timeout_minutes: number;
  /** The platform a create's fingerprint presents when neither it nor its profile names one. */
  default_platform: 'linux' | 'windows' | 'mac';
  max_duration_minutes_max: number;
  /** Dollars per GiB, as billed now: through the managed (residential) proxy, both directions, on
   *  top of egress for bytes sent. */
  prices: { residential_gib_usd: number; egress_gib_usd: number };
}

/** Bring your own proxy. Credentials go beside `server` or inside it
 *  (`http://user:pass@host:port`), not both. Platinum seals them at rest and never returns them. */
export interface BrowserCustomProxy {
  type?: 'custom';
  /** `http://`, `https://` or `socks5://` host:port. */
  server: string;
  username?: string;
  password?: string;
  /** ISO 3166-1 alpha-2. The timezone and languages follow it; omitted, they follow the
   *  country an exit-IP lookup through the proxy reports. */
  country?: string;
}
/** Platinum's residential proxy (the sandbox `network.residential_proxy`): billed per GiB,
 *  available once the organization has bought credits. */
export interface BrowserManagedProxy {
  type: 'managed';
  /** ISO 3166-1 alpha-2, e.g. `US`. Omitted: any country (or the state's). */
  country?: string;
  /** ISO 3166-2 state or region, e.g. `US-CA` (or `CA` with country `US`). Sets the browser's
   *  timezone where the state names one (US, CA, AU). */
  state?: string;
  /** City as commonly spelled in English, e.g. `New York`. Needs a country or a state; the
   *  fingerprint follows the exit the lookup finds. */
  city?: string;
  /** Autonomous system number of the exit's network, e.g. `7922` or `"AS7922"`. */
  asn?: number | string;
  /** `residential` (the default) or `mobile`: exits on mobile carriers. */
  network?: 'residential' | 'mobile';
  /** `true`: fail the create (502 `proxy_exit_outside_target`) when the exit lookup places the
   *  exit outside the `state` or `city`, instead of reporting it. Needs a state or a city. */
  strict_target?: boolean;
  // A combination no residential provider of the deployment serves is refused with
  // 400 residential_targeting_unsupported, naming each provider's limit. An exit in another
  // network than `asn` fails the create with 502 proxy_exit_asn_mismatch.
}
export type BrowserProxy = BrowserCustomProxy | BrowserManagedProxy;

/** What reads show of a browser's proxy. */
export interface BrowserProxyView {
  type: 'custom' | 'managed';
  /** `scheme://host:port`, never with credentials; null for a managed proxy. */
  server: string | null;
  /** Whether a username was given. */
  authenticated: boolean;
  /** The exit IP the check through the proxy saw at start; null when the lookup did not answer. */
  exit_ip: string | null;
  country: string | null;
  /** IANA zone the browser runs in, e.g. `Europe/Berlin`. */
  timezone: string | null;
  /** BCP 47 locale the browser runs in, e.g. `de-DE`. */
  locale: string | null;
  /** A managed proxy with targeting only: what was asked for. */
  state?: string | null;
  city?: string | null;
  asn?: number | null;
  network?: 'residential' | 'mobile';
  /** Present (true) only when the create asked for it. */
  strict_target?: true;
  /** A managed proxy with targeting only: where an exit-IP lookup placed the exit. */
  exit_city?: string | null;
  exit_region?: string | null;
  /** The autonomous system number of the exit's network, as the lookup named it. */
  exit_asn?: number | null;
  /** True when the lookup placed the exit in the state, city and ASN asked for, false when not,
   *  null when it did not say. An ASN outside fails the create; a state or city outside only
   *  with `strict_target`. */
  exit_in_target?: boolean | null;
}

/** A live link: the browser's screen for someone who must not hold its CDP URL. The control
 *  plane enforces the scope: `view` watches; `control` also sends mouse, keys and text; `drive`
 *  also opens, closes and moves tabs on the public web (an address, back, forward, stop). None
 *  can run script in the browser's existing pages or read cookies, storage or network traffic. */
export interface BrowserLiveUrl {
  /** lvl_<ulid>: `browsers.revokeLiveUrl(id, link)` cuts it off. */
  id: string;
  mode: 'view' | 'control' | 'drive';
  /** The page to show, or embed in an iframe. The link rides in its fragment. */
  url: string;
  /** The same link as a CDP WebSocket URL, for a viewer of your own. */
  cdp_url: string;
  /** A headful browser's whole screen for the same link: RFB (VNC) in a WebSocket, subprotocol
   *  `binary`, for noVNC or any RFB 3.8 client, filtered to the link's mode by the control plane.
   *  null for a headless browser, whose view is the CDP screencast. */
  screen_url: string | null;
  /** New connections are refused after this; an open one stays until closed, revoked or rotated. */
  expires_at: string;
  /** Only on a link limited to origins: the origins as named, each written as its origin. */
  allowed_origins?: string[];
  /** Only on a link limited to origins: whether each origin's site and its subdomains are allowed. */
  allow_subdomains?: boolean;
  /** Only on a link limited to origins: what the browser enforces (`https://*.example.com`: the site and every host under it). */
  origin_rules?: string[];
}

export interface BrowserLiveUrlOptions {
  /** `view` (default), `control` or `drive`. */
  mode?: 'view' | 'control' | 'drive';
  /** 60..86400 seconds (server default 3600). */
  ttlSeconds?: number;
  /** `control` or `drive` only: while this link is connected, every top-level page in the browser stays on these
   *  http(s) origins (e.g. `https://www.linkedin.com`). Clicks, redirects, form posts, scripts, new tabs and the
   *  link's own address bar that would leave them are stopped in the browser. The agent's CDP connection is not limited. */
  allowedOrigins?: string[];
  /** With `allowedOrigins`: allow each origin's site and every host under it (sign-ins that hop between hosts of one site). */
  allowSubdomains?: boolean;
}

/** A person has, or had, the browser. While `active`, connections made with the browser's CDP URL
 *  (the agent's) lose what would race the person, answered with a CDP error. Live links are not held. */
export interface BrowserHandoff {
  id: string;
  status: 'active' | 'done' | 'failed' | 'timeout';
  /** `input`: Input, navigation, tab and dialog commands. `all`: everything but what keeps the browser responsive. */
  block: 'input' | 'all';
  instructions: string | null;
  started_at: string;
  expires_at: string;
  ended_at: string | null;
  note: string | null;
}

export interface BrowserHandoffOptions {
  /** What the person should do, shown on the live page (at most 2000 characters). */
  instructions?: string;
  /** 30..3600 seconds (server default 600); the handoff then ends as `timeout`. */
  timeoutSeconds?: number;
  /** What connections made with the browser's CDP URL (the agent's) lose meanwhile (default `input`). */
  block?: 'input' | 'all';
  /** The person's live link (default `control`). `drive`: they can also go to an address, and open and close tabs. */
  mode?: 'control' | 'drive';
}

/** A CDP URL is a credential: it carries a token and expires. */
export interface BrowserCdpUrl {
  cdp_url: string;
  expires_at: string;
}

/** What `create` and `resume` return: the browser plus a ready CDP URL. */
export interface BrowserWithCdp extends Browser {
  cdp_url: string;
  cdp_url_expires_at: string;
  /** On the create's answer: what a holder of a CDP URL may do. Never changes. */
  cdp_access?: 'full' | 'restricted';
  /** On the create's answer: whether CDP clients get the page's console calls and uncaught errors. Never changes. */
  console_events?: boolean;
}

/** A browser's CAPTCHA solving, as reads show it. */
export interface BrowserCaptcha {
  solve: 'auto' | 'manual' | 'off';
  max_solves?: number;
  max_spend_usd?: number;
  share_custom_proxy?: boolean;
}

/** `captcha` on create. */
export interface BrowserCaptchaOptions {
  /** `'auto'` (recommended): the browser solves the CAPTCHAs it meets by itself and puts the token in the page.
   *  `'manual'`: only when `browsers.captcha.solve(id)` asks. Each success is billed; failures are free. */
  solve: 'auto' | 'manual' | 'off';
  /** At most this many solves in the browser's life. */
  max_solves?: number;
  /** At most this much spent on solves in the browser's life, USD. */
  max_spend_usd?: number;
  /** With a custom proxy: let IP-bound CAPTCHAs be solved through it (the solver gets its address and credentials). */
  share_custom_proxy?: boolean;
}

/** One CAPTCHA a browser met. */
export interface BrowserCaptchaSolve {
  id: string;
  /** datadome: DataDome's "slide right" CAPTCHA, which the browser drags itself (free; never asked of the solver). */
  type: 'recaptcha_v2' | 'recaptcha_v3' | 'turnstile' | 'cloudflare_challenge' | 'aws_waf' | 'geetest' | 'datadome';
  host: string | null;
  mode?: 'auto' | 'manual';
  status: 'pending' | 'passed' | 'solved' | 'failed';
  method?: 'waited' | 'solver';
  code?: string | null;
  via_exit?: boolean;
  price_usd: number;
  latency_ms?: number | null;
  created_at: string;
  settled_at?: string | null;
}

/** GET /v1/browsers/:id/captcha. */
export interface BrowserCaptchaReport {
  settings: BrowserCaptcha;
  totals: { solved: number; passed: number; failed: number; pending: number; spend_usd: number; /** Times the exit moved (or a move was tried) because a site kept rejecting it. Free. */ exit_moves: number };
  solves: BrowserCaptchaSolve[];
}

/** POST /v1/browsers/:id/captcha/solve. */
export interface BrowserCaptchaPass {
  captchas: Array<{ type: string; url?: string; outcome: 'solved' | 'passed' | 'failed'; code?: string; ms?: number; solve_id?: string; token?: string }>;
}

export interface BrowserCreateOptions {
  name?: string;
  /** String tags returned on reads, such as your own user's id: `list({ metadata })` finds the
   *  browsers that carry them. At most 50 keys (1-64 of `A-Za-z0-9_.:-`), values up to 512 characters. */
  metadata?: Record<string, string>;
  /** Minutes idle before the browser pauses itself. 0 = never. */
  idle_timeout_minutes?: number;
  region?: string;
  /** Pause the browser once it has run this long in one go (1-10080). Its clock starts again at
   *  each resume. Omitted: no limit. */
  max_duration_minutes?: number;
  /** At `expires_at`: `'pause'` (default, the browser is kept) or `'delete'`. */
  on_expire?: 'pause' | 'delete';
  /** A saved profile (`bpf_…`) to start from: its cookies and localStorage are
   *  loaded before the browser is returned. */
  profile_id?: string;
  /** With `profile_id`: every stop (pause, delete, the idle timeout, `max_duration_minutes`) saves
   *  the browser into the profile first, and the browser holds the profile as `exclusive` does
   *  (without the grant) until it is deleted. */
  persist?: boolean;
  /** With `profile_id`: this browser holds the profile until it is deleted, and every other create
   *  from it answers 409 `profile_in_use` with the holder's `browser_id`. Needs the organization's
   *  browserAccounts grant (403 `browser_accounts_not_enabled` without it). */
  exclusive?: boolean;
  /** The desktop the browser presents, drawn from the profile (else the browser): the same
   *  machine every time for one profile. `country` picks languages and timezone (give your
   *  proxy's exit country). `platform` defaults to the profile's pinned one, else
   *  `limits().default_platform`; given, it wins for this browser only. `false`: Chromium as it
   *  is, for a client that brings its own. */
  fingerprint?: false | { country?: string; timezone?: string; locale?: string; platform?: 'linux' | 'windows' | 'mac' };
  /** Route the browser through a proxy. Its timezone and languages follow the proxy's `country`,
   *  else the exit's country, and WebRTC never sends UDP around it. A proxy that refuses the credentials fails the create
   *  (400 `proxy_auth_failed`); one that cannot be reached, 500 `proxy_unreachable`; a managed
   *  proxy whose exit answers nothing, 500 `proxy_exit_unreachable`. A managed proxy with a `country`
   *  serves only from an exit in it: one elsewhere is replaced, up to three, else 500
   *  `proxy_exit_country_mismatch`; one no lookup can place, 503 `proxy_exit_unverified` (temporary). */
  proxy?: BrowserProxy;
  /** Run Chromium headful: a real window on a virtual 1920x1080 display, with a desktop font
   *  set and WebGL, instead of headless. Default false. */
  headful?: boolean;
  /** An http(s) URL the start tab opens before `create` resolves (at most 4096 characters): the
   *  browser comes back already on that page, with no `connectOverCDP` + `goto` of your own. It
   *  resolves once the navigation committed (the response headers arrived and the tab holds the
   *  document); the page may still be loading. It opens after the proxy, the profile's cookies and
   *  the request signer are in. With `cdp_access: 'restricted'`, public web addresses only (400
   *  otherwise). A navigation that fails (net::ERR_...) or does not commit within 30 s fails the
   *  create with 422 `start_url_failed`. */
  start_url?: string;
  /** Sign every http(s) request the browser sends (Web Bot Auth, RFC 9421), so sites that verify
   *  signed agents recognise it. `true`: under the platform's key. `{ key_id }`: under one of your
   *  organization's own keys (`browsers.signingKeys`). Off by default. */
  web_bot_auth?: boolean | { key_id: string };
  /** Solve CAPTCHAs (granted per organization). `{ solve: 'auto' }` and the client never sees one. */
  captcha?: BrowserCaptchaOptions;
  /** `'auto'` (granted per organization), for a browser without `profile_id`: the browser chooses
   *  what you leave out. It starts on its datacenter address, moves to a checked residential exit in
   *  `fingerprint.country` (US when none) when a site blocks it, keeps hosts that load directly off the
   *  exit, goes back after clean loads, solves CAPTCHAs when your organization may, and remembers per
   *  host what worked. `proxy`, `captcha` and `headful` given beside it are kept as given. */
  mode?: 'auto';
  /** `restricted`: a CDP client can drive pages but cannot read cookies (httpOnly included),
   *  request bodies or the browser's files. Page scripts still read what the page can. Default `full`. */
  cdp_access?: 'full' | 'restricted';
  /** Record every running period as an H.264 MP4: the pixels of the tab the agent is on, taken
   *  outside every page, so no page can detect it (`browsers.recordings`). Default false. */
  record?: boolean;
  /** The page viewport of a headless browser (`window.innerWidth` x `innerHeight`). The window is
   *  sized around it, nothing is emulated, and every tab opens at it. Default: the fingerprint's. */
  viewport?: BrowserViewport;
  /** `true`: CDP clients (Playwright, Puppeteer) get the page's console calls and uncaught errors,
   *  and pages can tell a client is attached. Off by default: pages cannot tell, `page.on('pageerror')`
   *  never fires and `page.on('console')` hears only Chrome's own log entries. Fixed at create. */
  console_events?: boolean;
  /** The browser clicks the checkbox of a Cloudflare Turnstile widget or challenge page itself, for
   *  any client. Not reCAPTCHA, hCaptcha or GeeTest. 400 with `web_bot_auth` or `fingerprint: false`;
   *  429 `solve_captchas_rate_limited` past the organization's hourly limit of such browsers. Default false. */
  solve_captchas?: boolean;
  /** Chrome extensions from your store (`browsers.extensions.upload`), at most 5, loaded when
   *  Chromium starts. A restricted or sealed-profile browser takes only extensions whose
   *  permissions are all on its allowlist and whose content scripts all run in the page's own world
   *  (`"world": "MAIN"`): 400 `extension_not_allowed`; `restricted_blockers` says why. */
  extensions?: string[];
  /** Login credentials (names or `bcr_` ids, `browsers.credentials.create`) the browser may sign in
   *  with (`browsers.login`). Needs restricted CDP: left out, `cdp_access` is `restricted`. */
  credentials?: string[];
  /** Sent as the `Idempotency-Key` header (8-255 chars). A replay returns the same browser. */
  idempotencyKey?: string;
  signal?: AbortSignal;
}

/** One running period of a browser created with `record: true`, as an MP4. */
export interface BrowserRecording {
  id: string;
  browser_id: string;
  /** `recording` while its browser runs (the MP4 holds what is stored so far); `ready` once it ended. */
  status: 'recording' | 'ready';
  started_at: string;
  ended_at: string | null;
  /** Why it ended: a pause, the browser's delete, a handoff with block "all", its maximum length
   *  or size (the next one starts at once), or a recorder failure. null while recording. */
  end_reason: 'paused' | 'deleted' | 'handoff' | 'limit' | 'error' | null;
  duration_ms: number;
  size_bytes: number;
  width: number | null;
  height: number | null;
  content_type: 'video/mp4';
  /** When it is erased (its retention after it ended); null while recording. */
  expires_at: string | null;
}

export interface BrowserRecordingWithUrl extends BrowserRecording {
  /** The MP4, playable without a credential until `url_expires_at` (a `<video>` src, a download);
   *  byte ranges are served. null until anything of it is stored. */
  url: string | null;
  url_expires_at: string | null;
}

export interface BrowserListOptions {
  limit?: number;
  offset?: number;
  /** Only rows whose metadata has every pair given, each value exactly (at most 5 keys). */
  metadata?: Record<string, string>;
}

export interface BrowserProfileCreateOptions {
  /** `'full'` keeps the whole Chromium profile directory (IndexedDB, service workers, saved
   *  passwords): fill it with `saveProfile(id, profileId, { format: 'full' })` or `uploadArchive`.
   *  Default `'state'`: cookies and localStorage. */
  format?: 'state' | 'full';
  /** `false` makes a sealed profile: it loads into browsers and takes saves and uploads, but
   *  `download` is refused (403 `profile_sealed`) for every key. A sealed profile stays sealed. */
  exportable?: boolean;
  /** String tags returned on reads; `profiles.list({ metadata })` finds the profiles that carry them. */
  metadata?: Record<string, string>;
  /** Your own id for the profile (your user's account id), unique in the organization. When the
   *  organization already has a profile with it, that profile is answered as it is (`created: false`)
   *  and nothing else is applied, so a retried create never makes a second one. Needs the
   *  organization's browserAccounts grant (403 `browser_accounts_not_enabled` without it). */
  external_id?: string;
}

export interface BrowserProfileUpdate {
  /** `false` seals the profile for good; `true` on a sealed profile is refused (409 `profile_sealed`). */
  exportable?: boolean;
  /** Replaces the profile's metadata whole. */
  metadata?: Record<string, string>;
  /** Set or (`null`) clear your own id for the profile. One another profile has: 409 `external_id_taken`. */
  external_id?: string | null;
}

export interface BrowserProfileListOptions extends BrowserListOptions {
  /** Only the profile with this external_id. */
  external_id?: string;
}

/** `{ owner: 'u1' }` as the `metadata[owner]=u1` query a browser list filters on. An empty value
 *  throws: the query drops empty values, and a filter dropped on the way lists every row. */
const metadataQuery = (m?: Record<string, string>): Record<string, string> =>
  Object.fromEntries(Object.entries(m ?? {}).map(([k, v]) => {
    if (typeof v !== 'string' || v === '') throw new TypeError(`metadata filter ${k}: give a non-empty string value`);
    return [`metadata[${k}]`, v];
  }));

/** A saved profile: a browser's cookies and localStorage (format `state`), or its whole
 *  Chromium profile directory (format `full`), under a name. Reads carry counts, origins and
 *  sizes, never the values. */
export interface BrowserProfile {
  id: string;
  name: string;
  format: 'state' | 'full';
  /** A full profile's current version; null for a state profile or before the first save. */
  archive: BrowserProfileArchive | null;
  cookie_count: number;
  /** Origins whose localStorage the profile holds. */
  origins: string[];
  /** Size of the stored state JSON. */
  state_bytes: number;
  /** Last save or upload; null until the first. */
  saved_at: string | null;
  created_at: string;
  updated_at: string;
  /** `false`: a sealed profile, whose state is never downloaded. */
  exportable: boolean;
  /** The profile's tags (`{}` for none). */
  metadata: Record<string, string>;
  /** Your own id for the profile; null when none was given. */
  external_id: string | null;
  /** The browser holding the profile (created with `persist: true` or `exclusive: true`); null when none. */
  exclusive_browser_id: string | null;
  /** Only on a create that named an external_id: whether this create made the profile. */
  created?: boolean;
  /** The machine the profile is pinned to: the first browser saved into it sets it, and browsers
   *  started from it present it. `null` until then. */
  fingerprint: { platform: 'linux' | 'windows' | 'mac' } | null;
}

/** One kept version of a full profile. */
export interface BrowserProfileArchive {
  version: number;
  /** The tar.zst, as `downloadArchive` returns it. */
  bytes: number;
  unpacked_bytes: number;
  files: number;
  /** The Chromium that wrote it. It never loads into an older one (409 `profile_chromium_newer`). */
  chromium_version: string;
  sha256: string;
  source: 'capture' | 'upload';
  browser_id: string | null;
  saved_at: string;
}

export interface BrowserSaveProfileOptions {
  /** The profile's own format when left out. `'full'` closes and restarts the browser's Chromium
   *  to copy its profile directory consistently: open tabs close and CDP connections drop. */
  format?: 'state' | 'full';
  /** Full only: keep the Cache API storage of service workers (left out by default). */
  serviceWorkerCache?: boolean;
  /** A guarded save (a cookie save, not `'full'`): http(s) origins (`https://github.com`) the jar must hold
   *  cookies for: cookies the browser would send there (domain, Secure only over https, not expired). 1-20 origins. */
  requireOrigins?: string[];
  /** With `requireOrigins`: the cookies each origin needs (default 1). Alone: the cookies the whole jar needs.
   *  A site that keeps a preference cookie after sign-out needs its signed-in count. */
  minCookies?: number;
}

/** One file of a browser: a page's download, or an upload. */
export interface BrowserFile {
  name: string;
  size: number;
  /** The type the name's extension says; application/octet-stream when none. */
  mime: string;
  created_at: string;
  /** Of the bytes, hex. */
  sha256: string;
}
/** An upload, with its place in the browser: give `path` to `browsers.setFileInput` or DOM.setFileInputFiles. */
export interface BrowserUpload extends BrowserFile {
  path: string;
}
export interface BrowserDownloads {
  /** Newest first. */
  downloads: BrowserFile[];
  /** Still running: they count toward the caps, one without progress for 3 minutes is cancelled, and
   *  `downloads.delete` of one's name cancels it. */
  running: Array<{ name: string; received_bytes: number; total_bytes: number; started_at: string | null }>;
  total_bytes: number;
  /** A download over it is cancelled and not kept. */
  max_file_bytes: number;
  /** A download that would take the total over it, running ones counted, is cancelled and not kept. */
  max_total_bytes: number;
  /** Files kept in all; one more is cancelled and not kept. */
  max_files: number;
  /** More than 1000 files: the newest 1000 are listed. */
  truncated: boolean;
}
export interface BrowserUploads {
  uploads: BrowserUpload[];
  total_bytes: number;
  max_file_bytes: number;
  max_total_bytes: number;
  truncated: boolean;
}
/** GET /v1/browsers/profiles/:id/usage: what the browsers started from a saved profile sent (browser
 *  profile accounts). This region's browsers, deleted ones included; network only (a browser's compute
 *  is on its own `usage`). An estimate: the newest minute or two is not in it. */
export interface BrowserProfileUsage {
  profile_id: string;
  estimate: true;
  /** This region's browsers started from the profile, deleted ones included. */
  browsers: number;
  /** Bytes those browsers sent out, the residential proxy's included. */
  egress_bytes: number;
  /** Bytes through the residential (managed) proxy, both directions: the profile's exit. */
  residential_bytes: number;
  estimated_cost_usd: number;
  breakdown_usd: { egress: number; residential: number };
}

/** A CDP session on a page that you hold: Playwright's `page.context().newCDPSession(page)`,
 *  Puppeteer's `page.createCDPSession()`. */
export interface CdpSessionLike {
  send(method: any, params?: any): Promise<any>;
}

/** Playwright's storageState JSON: what `context.storageState()` writes and
 *  `browser.newContext({ storageState })` reads. Cookies and localStorage only. */
export interface BrowserStorageState {
  cookies: Array<{
    name: string; value: string; domain: string; path?: string;
    /** Unix seconds; -1 = a session cookie. */
    expires?: number;
    httpOnly?: boolean; secure?: boolean; sameSite?: 'Strict' | 'Lax' | 'None';
  }>;
  origins: Array<{ origin: string; localStorage: Array<{ name: string; value: string }> }>;
}

export interface BrowserCdpUrlOptions {
  /** Lifetime of the URL, 60..86400 seconds (server default 3600). */
  ttlSeconds?: number;
  /** Invalidate every earlier CDP URL for this browser. Needs a running browser. */
  rotate?: boolean;
}

/** An organization's own Web Bot Auth signing key. Reads show the public key only. */
/** A Chrome extension in your organization's store. */
export interface BrowserExtension {
  /** `bex_…`: what `browsers.create({ extensions })` takes. */
  id: string;
  name: string;
  version: string;
  description: string | null;
  /** The ID Chromium gives it (`chrome-extension://<chrome_id>/`): its manifest key's (a CRX's key
   *  is kept, so a Web Store extension keeps its store ID), else one fixed per stored extension. */
  chrome_id: string;
  /** API permissions, optional ones included. */
  permissions: string[];
  /** Host patterns, optional ones and content script matches included. */
  host_permissions: string[];
  /** The dangerous permissions you allowed it at upload. */
  allowed_permissions: string[];
  /** Why a restricted or sealed-profile browser refuses it; empty: every browser takes it. */
  restricted_blockers: string[];
  size_bytes: number;
  unpacked_bytes: number;
  files: number;
  sha256: string;
  created_at: string;
}

export interface BrowserExtensionUploadOptions {
  /** A name of your own; default: the manifest's. */
  name?: string;
  /** Dangerous permissions you allow it: `debugger`, `nativeMessaging`, `proxy`, `privacy`.
   *  Asked for and not allowed, the upload is refused (400 `extension_permission_refused`). */
  allow_permissions?: string[];
  signal?: AbortSignal;
}

/** A login your browsers sign in with. Reads never show the username, the password or the TOTP secret. */
export interface BrowserCredential {
  id: string;
  name: string;
  /** Exact https origins the password may be typed on. */
  origins: string[];
  login_url: string | null;
  has_totp: boolean;
  last_used_at: string | null;
  /** The last login's status, or `error:<code>`. */
  last_outcome: string | null;
  created_at: string;
  updated_at: string;
}

/** A TOTP secret: base32 (as shown beside the QR code), an `otpauth://totp/` URI, or an object. */
export type BrowserCredentialTotp = string | { secret: string; digits?: number; period?: number; algorithm?: 'SHA1' | 'SHA256' | 'SHA512' };

export interface BrowserCredentialCreateOptions {
  /** Unique in the organization. */
  name: string;
  /** Exact https origins (`https://host[:port]`): no wildcard, no path. */
  origins: string[];
  /** Where a login starts by default; on one of the origins. */
  login_url?: string;
  /** Write-only. */
  username: string;
  /** Write-only. */
  password: string;
  /** Write-only. The browser is sent only the codes of the windows around a login. */
  totp_secret?: BrowserCredentialTotp;
}

export interface BrowserCredentialUpdateOptions {
  name?: string;
  origins?: string[];
  /** null removes it. */
  login_url?: string | null;
  username?: string;
  password?: string;
  /** null removes it. */
  totp_secret?: BrowserCredentialTotp | null;
}

export interface BrowserLoginResult {
  /** `logged_in`, `no_login_form` (already signed in, or the form needs a click), `login_failed` (the
   *  same form came back; never retried), `needs_code` (no TOTP secret: hand off), `other_origin`
   *  (an origin the login does not name, before or after a step: not signed in; nothing typed there), `insecure` (the page or one of its responses is not secure https),
   *  `unexpected_form` (a form out of order: nothing more typed), `cross_origin_form`. */
  status: 'logged_in' | 'no_login_form' | 'login_failed' | 'needs_code' | 'other_origin' | 'insecure' | 'unexpected_form' | 'cross_origin_form';
  credential_id: string;
  credential: string;
  origin: string | null;
  typed: { username: boolean; password: boolean; totp: boolean };
  steps: number;
  cookies: number;
  duration_ms: number;
}

export interface BrowserSigningKey {
  /** The key's JWK thumbprint: the `keyid` sites see, and the `key_id` for `browsers.create`. */
  id: string;
  name: string | null;
  public_key: { kty: 'OKP'; crv: 'Ed25519'; x: string; kid: string };
  source: 'generated' | 'uploaded';
  /** The Signature-Agent its signatures carry. */
  signature_agent: string;
  /** Where Platinum serves this key's signed directory. */
  directory_url: string;
  /** `retiring`: rotated, still published and signing until `retires_at`. */
  status: 'active' | 'retiring' | 'retired';
  replaces: string | null;
  replaced_by: string | null;
  retires_at: string | null;
  created_at: string;
}

/** An Ed25519 private key to upload: PKCS#8 PEM text, or a JWK with `kty: 'OKP'`, `crv: 'Ed25519'` and `d`. */
export type BrowserSigningKeyPrivateKey = string | { kty: 'OKP'; crv: 'Ed25519'; d: string; x?: string };

export interface BrowserSigningKeyCreateOptions {
  name?: string;
  /** Your own directory URL. Omitted: Platinum hosts a directory for your organization. */
  signature_agent?: string;
  /** Upload your own key. Omitted: Platinum generates one. Never returned. */
  private_key?: BrowserSigningKeyPrivateKey;
}

export interface BrowserSigningKeyRotateOptions {
  /** How long the old key stays published and signing (0..2592000 s, server default 86400). */
  overlap_seconds?: number;
  /** The new key, as for create. Omitted: Platinum generates one. */
  private_key?: BrowserSigningKeyPrivateKey;
}

export interface RegionInfo {
  region: string;
  label?: string;
  /** True if the region has GPU capacity. Host/DC counts are not exposed. */
  gpuAvailable?: boolean;
  /** The API host that serves this region, e.g. `https://us-east.api.platinum.dev`
   *  (the default host for a region without one of its own). Regional routing
   *  reads it; absent from servers that predate it. */
  api_url?: string;
}

/** A browser lifecycle event name; also the webhook event name. */
export type BrowserEventType = 'browser.created' | 'browser.ready' | 'browser.failed' | 'browser.paused' | 'browser.resumed' | 'browser.deleted';

/** One browser lifecycle event. A `browser.*` webhook delivery carries the same object as its `data`. */
export interface BrowserEvent {
  /** bev_… The same id in the list and in the webhook delivery: dedupe on it. */
  id: string;
  type: BrowserEventType;
  browser_id: string;
  org_id: string;
  /** The browser's status when the event was recorded. */
  status: BrowserStatus;
  sandbox_id: string | null;
  region: string | null;
  /** 1, 2, 3… per browser. Deliveries can arrive out of order: sort by seq. A gap means a missed event. */
  seq: number;
  occurred_at: string;
  /** Why the browser failed (`browser.failed` only). */
  reason?: string;
}

/** One page of events, oldest first. */
export interface BrowserEventPage { rows: BrowserEvent[]; has_more: boolean; next_cursor: string | null; retention_days: number }

export interface BrowserEventListOptions {
  /** 1..200, default 50. */
  limit?: number;
  /** `next_cursor` from the previous page. */
  cursor?: string;
  /** Only events at or after this time (never older than 7 days). */
  since?: string | Date;
}

function browserEventQuery(opts?: BrowserEventListOptions): Record<string, string | number | undefined> {
  const since = opts?.since instanceof Date ? opts.since.toISOString() : opts?.since;
  return { limit: opts?.limit, cursor: opts?.cursor, since };
}

// Typed error hierarchy lives in ./errors — PlatinumError remains the base
// class of everything the SDK throws.
import {
  PlatinumError, ValidationError, PlatinumTimeoutError, PlatinumConnectionError,
  AtomicReplaceUnsupportedError, NotFoundError, ConflictError, errorFromResponse,
} from './errors.js';
export {
  PlatinumError, ValidationError, AuthenticationError, ForbiddenError,
  NotFoundError, ConflictError, RateLimitError, ServerError,
  PlatinumTimeoutError, PlatinumConnectionError,
  AtomicReplaceUnsupportedError,
  VolumeNotFoundError, VolumeExistsError, VolumeBusyError, QuotaExceededError,
  ReadOnlyMountError, CommitFailedError, VolumeLockedError,
} from './errors.js';
export type { VolumeHolder } from './errors.js';

// Managed processes (`sbx.process.*`) — a process that outlives the call that
// started it, with offset-addressed output that survives a dropped connection.
// The value import is one-way: process.ts imports Platinum as a TYPE only, so
// there is no runtime cycle to unwind here.
import { SandboxProcesses } from './process.js';
import { SandboxComputer } from './computer.js';
import { SandboxAgents } from './agent-runs.js';
import { resendable, retriesOption, retryDelayMs, retryRuntime, shouldRetry, withRetryHints } from './retry.js';
import { CREATE_REGION_READ_MS, RegionalRoutes, callerTag, createRegion, createRegionKind, createShape, isBareResource, landedTtlFor, learnedCreateFallback, regionalFallback, regionalRoutesFor, routedId } from './regional.js';
import { Volumes, SandboxVolumes, serializeVolumeMounts, type VolumeMountInput } from './volumes.js';
import { AppsClient } from './apps.js';
import { AgentSessions, HostedAgents } from './hosted-agents.js';
import { httpTransport, type HttpTransport } from './transport.js';
export {
  RUNNER_SIZES, RUNNER_IMAGES, RUNNER_DEFAULT_TTL_SECONDS, TTL_MIN_SECONDS, TTL_MAX_SECONDS,
  CACHE_TAG_PATTERN, MAX_CACHES_PER_RUNNER, CACHE_SIZE_GB_MAX, RUNNER_FINISH_OUTCOMES,
  runnerCreateBody, checkTtlSeconds, checkCacheTag,
} from './runners.js';
export type {
  RunnerCreateOptions, RunnerCacheMount, RunnerCacheInfo, RunnerInfo, RunnerSize, RunnerImage,
  RunnerFinishResult, RunnerFinishCache, RunnerFinishOutcome, RunnerCache, OidcExchangeResult, OidcExchangeOptions,
} from './runners.js';

/** `runners.create()`'s answer: the runner's id and deadline, the `runner`
 *  block of the create response, and a sandbox handle to run commands with
 *  (`runner.sandbox.process.start(...)`, `.exec`, `.sh`, the terminal). */
export interface Runner {
  id: string;
  state: string;
  /** When the runner is deleted if nothing finishes it first. */
  expires_at: string | null;
  runner: RunnerInfo;
  /** True when the API answered an earlier create with the same
   *  `idempotencyKey`: no second VM was made. */
  replayed: boolean;
  sandbox: Sandbox;
}

/** How `runners.create()` waits and retries. */
export interface RunnerCreateWait {
  waitForRunning?: boolean;
  waitTimeoutMs?: number;
  signal?: AbortSignal;
  /** Sent as `Idempotency-Key` (8-255 characters). A create resent with the
   *  same key and body (a CI step retried after a lost answer) gets the first
   *  create's runner back instead of a second VM. */
  idempotencyKey?: string;
}

export {
  Volume, Volumes, VolumeListing, VolumeMountSpec, VolumeUploader, SandboxVolume, SandboxVolumes,
  VOLUME_BLOCK_SIZE, VOLUME_MAX_PUT_BYTES, VOLUME_CONVERT_TARGETS,
} from './volumes.js';
export type {
  VolumeData, SyncMode, VolumeType, VolumeRetention, VolumeConvertRun, VolumeConvertCheck, VolumeConvertTarget, VolumeFileEntry, VolumeStat, VolumeOverwrite, VolumeSkip, CommitResult, VolumeCommit,
  VolumeMount, VolumeShareMode, VolumeShareFallback, VolumeDurability, VolumeTag, VolumeLimits, VolumeHealth, VolumeHealthReason, VolumePage, VolumeHistoryPage, VolumeWriteResult, VolumePublish, VolumeWaitResult,
  VolumeUploadResult, PullResult, VolumeMountInput, VolumeReadOptions, VolumeWriteOptions, UploadFileOptions,
  VolumeUploadOptions, VolumeUploadInfo, VolumeFilePage, VolumeWriteData,
  VolumeDiffSide, VolumeDiffChange, VolumeDiffPage, VolumeDiffOptions,
  VolumeOwnLimits, VolumeMountedFolder, VolumeTransfer, VolumeFolderUsage,
  VolumeSource, VolumeSourceInput, VolumeSourceProvider, VolumeSourceRun,
} from './volumes.js';
export { AppsClient, AppDeploymentNotLiveError, APP_STATES, APP_HEALTHS, APP_ACCESS_MODES } from './apps.js';
export type {
  AppState, AppHealth, AppAccessMode, AppDeploymentStatus, AppSource, AppSourceView, AppEnvValue, AppEnvEdit, AppEnvView,
  AppDeploymentRef, AppDeployment, AppInfo, AppDetail, AppMutation, AppCreateOptions, AppUpdateOptions, AppDeployOptions,
  AppRollbackOptions, AppWaitOptions, AppQueued, AppOpResult, AppExecOptions, AppExecResult, AppLogs, AppDeploymentLogPage,
  AppLogFilters, AppLogLevel, AppLogLine, AppLogsPage, AppLogsSearchOptions, AppLogsSummary, AppLogsSummaryOptions, AppLogsTail, AppLogsTailOptions,
  AppRequests, AppRequestsOptions, AppTelemetry, AppTrace, AppTraces, AppTracesOptions,
  AppMetrics, AppDeploymentStep, AppDeploymentStepName, AppDeploymentError, AppDeploymentWithApp, DeployCommit,
  GitConnection, GitConnectionList, GitRepository,
  AppCustomDomain, AppCustomDomainStatus, AppDomainDnsInstructions, AppVolumeMount, AppVolumeView, AppPreviews, AppPullRequest,
  AppAlert, AppAlertEvent, AppAlertKind, AppAlertOptions, AppAlerts,
  AppLogTarget, AppLogTargetCreateOptions, AppLogTargetUpdateOptions, AppLogTargetTest,
} from './apps.js';
export { SandboxProcesses, ProcessHandle, isManagedProcessesUnsupported } from './process.js';
export { SandboxComputer } from './computer.js';
export type { ComputerAction, ComputerActionName, ComputerResult, ComputerCallOptions } from './computer.js';
export { SandboxAgents, AgentRun } from './agent-runs.js';
export { HostedAgents, AgentSessions, AgentSession } from './hosted-agents.js';
export type {
  HostedAgent, HostedAgentBuiltinTool, HostedAgentCustomTool, HostedAgentDefinition, HostedAgentMcpServer, HostedAgentModel, HostedAgentPermission,
  HostedAgentToolset, HostedAgentUpdate, HostedAgentVersion,
  AgentSessionBlock, AgentSessionCall, AgentSessionContent, AgentSessionCreateOptions, AgentSessionDelta, AgentSessionEvent, AgentSessionFile,
  AgentSessionForkOptions, AgentSessionInfo, AgentSessionInput, AgentSessionMount, AgentSessionOverrides, AgentSessionPage, AgentSessionRunOptions,
  AgentSessionRunResult, AgentSessionStopReason, AgentSessionUpdate, AgentSessionUsage,
} from './hosted-agents.js';
export type {
  AgentName, AgentRunEvent, AgentRunEventsOptions, AgentRunInfo, AgentRunStartOptions, AgentRunStatus, AgentRunUsage,
} from './agent-runs.js';
export type {
  ManagedProcess, ProcessLogs, ProcessStreamEvent, ProcessSignal, ProcessSignalName,
  ProcessStartSpec, ProcessStartOptions, ProcessCallOptions, ProcessLogsOptions,
  ProcessStreamOptions, ProcessWaitOptions, ProcessStdinResult,
} from './process.js';

// ───────────────────────── client ─────────────────────────

export class Platinum {
  readonly apiUrl: string;
  readonly token: string;
  private readonly _fetch: typeof fetch;
  /** @internal Node.js: the process's connection pool with shared DNS answers
   *  (transport.ts); null with a `fetch` option, elsewhere, or when off. */
  private _transport: HttpTransport | null;
  readonly timeoutMs: number;
  readonly retries: number;

  /** @internal Where calls go when regional routing is on (null: off). Shared
   *  by every client of the same default host in this process, so a client
   *  made per call still routes a resource another client created. */
  readonly _routes: RegionalRoutes | null;
  /** @internal Who learned where creates land (a digest of the token), and
   *  whether region-less creates may follow it (PLATINUM_REGIONAL_CREATES). */
  private readonly _caller: string;
  private readonly _learnCreates: boolean;
  private readonly _landedTtl: number;

  /** `routes` is internal: forOrigin() passes its own to the pinned client. */
  constructor(opts: PlatinumOptions = {}, routes?: RegionalRoutes | null) {
    // Accept both `apiUrl` and `url` — every doc/quickstart uses `url`, so
    // honoring it stops a copy-pasted `new Platinum({url})` from silently
    // falling back to localhost and never reaching prod. `|| undefined`
    // guards runtimes without `process` (an empty string is not nullish, so
    // `??` alone left apiUrl === '').
    const envUrl = typeof process !== 'undefined'
      ? (process.env?.PLATINUM_API_URL || process.env?.PT_API_URL)
      : undefined;
    this.apiUrl = (opts.apiUrl ?? opts.url ?? (envUrl || undefined) ?? DEFAULT_API_URL).replace(/\/+$/, '');
    const token = opts.token
      ?? (typeof process !== 'undefined' ? process.env?.PT_TOKEN : undefined);
    if (!token) {
      throw new PlatinumError(0, undefined, 'Platinum: token required — pass { token } or set PT_TOKEN', 'missing_token');
    }
    this.token = token;
    this._fetch = opts.fetch ?? fetch;
    this._transport = opts.fetch ? null : httpTransport();
    this.timeoutMs = opts.timeoutMs ?? 60_000;
    this.retries = retriesOption(opts.retries);
    const routingEnv = typeof process !== 'undefined' ? process.env?.PLATINUM_REGIONAL_ROUTING : undefined;
    this._routes = routes !== undefined ? routes
      : regionalRoutesFor(this.apiUrl, DEFAULT_API_URL, opts.regionalRouting, routingEnv);
    this._caller = callerTag(token);
    this._landedTtl = landedTtlFor(token);
    const createsEnv = typeof process !== 'undefined' ? process.env?.PLATINUM_REGIONAL_CREATES : undefined;
    this._learnCreates = !/^(0|false|off|no)$/i.test((createsEnv ?? '').trim());
  }

  /**
   * This client, addressed at another API origin. Same token, same fetch, same
   * timeouts; only `apiUrl` differs. Sandbox handles use it to pin themselves to
   * the control plane that owns the sandbox (`api_url` on the sandbox object), so
   * every call made through the handle (lifecycle, exec, files, processes, the
   * terminal) goes straight to that region. Returns `this` unchanged for a
   * missing or identical origin, which is every single-region deployment — no
   * behaviour change there.
   *
   * A real client, not `Object.create(this)`: the namespaces (`sandboxes`,
   * `volumes`, `templates`, …) are fields whose functions are bound to the
   * client that built them, so a prototype view still sent refresh, waitState
   * and delete to the global endpoint. One client per origin, shared by every
   * handle in that region.
   *
   * The origin is server-supplied, and pinning hands it this client's token,
   * so it must pass pinnableOrigin() (https, no userinfo, under the configured
   * host's parent domain). An origin that fails returns `this`, which leaves
   * the handle on the endpoint the user configured (see origin.ts).
   */
  forOrigin(origin?: string | null): Platinum {
    const raw = (typeof origin === 'string' ? origin : '').trim().replace(/\/+$/, '');
    if (!raw || raw === this.apiUrl) return this;
    let o = pinnableOrigin(this.apiUrl, raw);
    if (!o) return this;
    // With regional routing on, a handle pins only to a host the region map
    // holds (seed or GET /v1/regions) or to the default host, never to some
    // other name under the default host's parent domain. Off, the 0.12 rule
    // above stands.
    const routes = this._routes;
    if (routes && o !== routes.home && !routes.holdsHost(o)) o = routes.home;
    if (o === this.apiUrl) return this;
    let pinned = this._origins.get(o);
    if (!pinned) {
      // The pinned client shares this one's routes: a call it cannot get
      // served there goes to the default host once (regional.ts).
      pinned = new Platinum({ apiUrl: o, token: this.token, fetch: this._fetch, timeoutMs: this.timeoutMs, retries: this.retries }, this._routes);
      pinned._transport = this._transport;
      this._origins.set(o, pinned);
    }
    return pinned;
  }
  private readonly _origins = new Map<string, Platinum>();

  // ──────────── low-level request ────────────
  async request<T = unknown>(
    method: string, path: string,
    body?: unknown,
    opts?: RequestOptions,
  ): Promise<T> {
    return this.call<T>(method, path, body, opts, this.retries);
  }

  /** @internal One attempt, never retried: for the SDK's own loops that
   *  already retry (volume uploads and commits, process streams), where the
   *  client's retries on top would multiply the waits. Not resent to the
   *  default host either; a failure still marks a regional host down, so the
   *  loop's next attempt goes there. */
  requestOnce<T = unknown>(method: string, path: string, body?: unknown, opts?: RequestOptions): Promise<T> {
    return this.call<T>(method, path, body, opts, 0, true);
  }

  private async call<T>(method: string, path: string, body: unknown, opts: RequestOptions | undefined, retries: number, single = false): Promise<T> {
    const once = single || !resendable(opts?.rawBody);
    if (once) retries = 0;
    // The waits between attempts stay inside the request's own timeout.
    let deadline = retryRuntime.now() + (opts?.timeoutMs ?? (this.timeoutMs || 60_000));
    const routes = this._routes;
    let origin = routes ? await this.originFor(routes, method, path, body) : this.apiUrl;
    // A create that names no region (regional.ts LEARNED CREATES): `landing` is
    // its (caller, shape) key; `learned`, while it goes to the region such a
    // create was seen landing in, with that region named in the body.
    const shape = routes && !once && this._learnCreates && this.apiUrl === routes.home && !opts?.rawResponse
      ? createShape(method, path, body, opts?.headers) : null;
    const landing = shape === null ? null : `${this._caller}\u0000${shape}`;
    let learned: { region: string; host: string } | null = null;
    const kind = shape === null ? null : createRegionKind(shape);
    if (landing !== null) {
      // Nothing learned for this create yet (regional.ts CREATE REGION LOOKUP):
      // GET /v1/me says where it lands, asked of every host of the region map at
      // once (the first answer releases the creates), once however many creates wait.
      // The wait is the read's own: the create's retries keep their whole budget.
      if (kind !== null && routes!.landedRegion(landing) === null && routes!.holdsRegionalHost()) {
        const waitFrom = retryRuntime.now();
        await routes!.readCreateRegions(this._caller,
          (host, signal) => this.send(host, 'GET', '/v1/me', undefined, { timeoutMs: CREATE_REGION_READ_MS, signal }),
          this._landedTtl, deadline - waitFrom, opts?.signal);
        deadline += retryRuntime.now() - waitFrom;
        routes!.landedFromCreateRegion(this._caller, kind, landing);
      }
      // A learned region the map holds no host for yet waits for GET /v1/regions
      // (already under way since the create that taught it), as a create naming it would.
      const region = routes!.landedRegion(landing);
      if (region !== null && routes!.hostOfRegion(region) === undefined && routes!.needsRegions(region)) {
        await routes!.readRegions(() => this.call('GET', '/v1/regions', undefined, { timeoutMs: 5_000 }, 0));
      }
      learned = routes!.learnedCreate(landing);
      if (learned) origin = learned.host;
    }
    for (let attempt = 0; ; ) {
      try {
        const sent = learned ? { ...(body as Record<string, unknown>), region: learned.region } : body;
        const answer = await this.send<T>(origin, method, path, sent, opts);
        if (routes && !opts?.rawResponse) routes.learn(method, path, answer);
        // The default host's answer to the caller's own region-less body: where
        // such creates land now.
        if (landing !== null && !learned && origin === routes!.home) this.landed(routes!, landing, answer);
        return answer;
      } catch (e: unknown) {
        // A regional host that could not serve the call: the default host
        // gets it once, within the deadline, before (and apart from) the
        // retries below. A learned create goes there as the caller wrote it.
        // A caller whose own signal fired (a raw read's deadline, a cancel) made
        // this failure: it says nothing about the host, and resending is moot.
        let stands = false;
        if (routes && origin !== routes.home && !opts?.signal?.aborted) {
          const verdict = learned ? learnedCreateFallback(e, retries > 0)
            : regionalFallback(e, method, { pinned: this.apiUrl !== routes.home, bare: isBareResource(path), routed: routedId(path) !== null });
          if (verdict) {
            routes.failed(origin, path, verdict);
            if (learned && verdict.forget) {
              routes.forgetLanding(landing!);
              if (kind !== null) routes.forgetCreateRegion(this._caller, kind);
            }
            if (verdict.resend && !once && retryRuntime.now() < deadline) {
              origin = routes.home;
              learned = null;
              continue;
            }
          }
          // A learned create's 5xx that learnedCreateFallback lets stand may have
          // made the sandbox or browser (a 503 tcp_ports_exhausted, unavailable,
          // browser_not_ready, a 500): the retries below would send it again to
          // the same host and make a second one.
          if (learned && !verdict?.resend && e instanceof PlatinumError && e.status >= 500) stands = true;
        }
        // A signal the caller already fired fails every resend at once: stop here.
        if (!stands && attempt < retries && !opts?.signal?.aborted && shouldRetry(e, method, path)) {
          const wait = retryDelayMs(e, attempt++);
          if (retryRuntime.now() + wait <= deadline && await retryRuntime.sleep(wait, opts?.signal)) continue;
        }
        // A failed call whose outcome may be unknown (lost response, timeout,
        // 5xx) is recovered by resending the SAME key. Keep it on the error so a
        // key the SDK minted is never lost with the response.
        const key = opts?.headers?.['idempotency-key'];
        if (key && e instanceof PlatinumError && e.idempotencyKey === undefined) e.idempotencyKey = key;
        throw e;
      }
    }
  }

  /** Remembers where a region-less create landed. A region the map holds no
   *  host for yet is looked up in GET /v1/regions in the background (at most
   *  once per REGIONS_TTL_MS), so the next create can use it. */
  private landed(routes: RegionalRoutes, landing: string, answer: unknown): void {
    routes.landed(landing, answer, this._landedTtl);
    const region = routes.landedRegion(landing);
    if (region !== null && routes.hostOfRegion(region) === undefined && routes.needsRegions(region)) {
      void routes.readRegions(() => this.call('GET', '/v1/regions', undefined, { timeoutMs: 5_000 }, 0));
    }
  }

  /** The origin a call starts on when regional routing is on. A pinned
   *  client stays on its own origin unless that host was unreachable. */
  private async originFor(routes: RegionalRoutes, method: string, path: string, body: unknown): Promise<string> {
    if (this.apiUrl !== routes.home) return routes.isDown(this.apiUrl) ? routes.home : this.apiUrl;
    const region = createRegion(method, path, body);
    if (region !== null && routes.needsRegions(region)) {
      await routes.readRegions(() => this.call('GET', '/v1/regions', undefined, { timeoutMs: 5_000 }, 0));
    }
    return routes.hostFor(method, path, body);
  }

  private async send<T>(origin: string, method: string, path: string, body: unknown, opts: RequestOptions | undefined): Promise<T> {
    const q = opts?.query
      ? '?' + Object.entries(opts.query)
          .filter(([, v]) => v !== undefined && v !== '')
          .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(String(v))}`)
          .join('&')
      : '';
    const headers: Record<string, string> = {
      ...(opts?.anonymous ? {} : { authorization: `Bearer ${this.token}` }),
      ...(opts?.headers ?? {}),
    };
    // fetch accepts Uint8Array at runtime in every modern runtime (Bun/Node/Deno/
    // browsers); the lib.dom.d.ts BodyInit union doesn't include it cleanly across
    // versions, so cast through `any` once at the boundary instead of polluting
    // every call site.
    let payload: any;
    if (opts?.rawBody !== undefined) {
      payload = opts.rawBody;
    } else if (body !== undefined) {
      headers['content-type'] = 'application/json';
      payload = JSON.stringify(body);
    }
    const url = origin + path + q;
    // Node's fetch requires `duplex: 'half'` for a ReadableStream request body.
    // Browsers ignore the extension. `dispatcher` is the process's pool
    // (transport.ts), an extension only Node's fetch reads.
    const transport = this._transport?.current() ? this._transport : null;
    const requestInit = (signal?: AbortSignal) => ({
      method,
      headers,
      body: payload,
      ...(opts?.rawBody instanceof ReadableStream ? { duplex: 'half' as const } : {}),
      ...(opts?.redirect ? { redirect: opts.redirect } : {}),
      ...(signal ? { signal } : {}),
      ...(transport ? { dispatcher: transport.dispatcher } : {}),
    });
    // One event-loop turn first: a connection an answer just freed is back in
    // the pool then, so a call made as that answer arrives goes out on it.
    if (transport) await transport.turn();

    // Raw-response WITH a caller-owned signal: the caller owns the deadline, and
    // its timer must span reading the body — which happens AFTER we hand the
    // Response back. Skip our own controller/timer entirely; otherwise the
    // finally below would clear the timer the instant we return, before the body
    // is ever read (the stalled-body hang this fixes). Forward the caller's
    // signal to fetch verbatim; the caller maps a fired signal to
    // timeout-vs-cancel from its own flag.
    if (opts?.rawResponse && opts.signal) {
      try {
        const res = await this._fetch(url, requestInit(opts.signal) as RequestInit);
        if (!res.ok) {
          const raw = await res.text();
          throw withRetryHints(errorFromResponse(method, path, res.status, raw ? safeParse(raw) : null,
            res.headers.get('retry-after') ? Number(res.headers.get('retry-after')) : undefined), res.headers);
        }
        return res as unknown as T;
      } catch (e: unknown) {
        if (e instanceof PlatinumError) throw e;
        const msg = e instanceof Error ? e.message : String(e);
        throw new PlatinumConnectionError(undefined, `${method} ${path} failed: ${msg}`, e);
      }
    }

    const timeoutMs = opts?.timeoutMs ?? this.timeoutMs;
    const ctl = new AbortController();
    let timedOut = false;
    let abortedByCaller = false;
    const timer = setTimeout(() => { timedOut = true; ctl.abort(); }, timeoutMs);
    // A caller signal on the non-raw path is forwarded onto our internal
    // controller so a user abort cuts the in-flight request; the flag keeps a
    // user cancel from being mislabeled as a client-side timeout.
    const callerSignal = opts?.signal;
    const onCallerAbort = () => { abortedByCaller = true; ctl.abort(); };
    if (callerSignal) {
      if (callerSignal.aborted) onCallerAbort();
      else callerSignal.addEventListener('abort', onCallerAbort);
    }
    try {
      let res: Response;
      try {
        res = await this._fetch(url, requestInit(ctl.signal) as RequestInit);
      } catch (e: unknown) {
        // Transport never yields a Response: a caller abort, our own timer fired,
        // or the connection itself failed (DNS/refused/TLS). All become typed
        // errors so callers only ever deal with the PlatinumError family.
        if (abortedByCaller) throw new PlatinumConnectionError(undefined, `${method} ${path} aborted by caller`, e);
        if (timedOut) throw new PlatinumTimeoutError(undefined, `${method} ${path} timed out after ${timeoutMs}ms (client-side)`);
        const msg = e instanceof Error ? e.message : String(e);
        throw new PlatinumConnectionError(undefined, `${method} ${path} failed: ${msg}`, e);
      }
      if (opts?.rawResponse) {
        // A streaming download must still preserve the SDK's typed error
        // contract. Do this before returning the Response so a 404/403 never
        // masquerades as an empty readable stream.
        if (!res.ok) {
          const raw = await res.text();
          const parsed = raw ? safeParse(raw) : null;
          const ra = res.headers?.get?.('retry-after');
          throw withRetryHints(errorFromResponse(method, path, res.status, parsed, ra ? Number(ra) : undefined), res.headers);
        }
        return res as unknown as T;
      }
      let text: string;
      try {
        text = await res.text();
      } catch (e: unknown) {
        // The body read can also be cut by a caller abort, our own timer (server
        // sent headers, then stalled), or a dropped connection — keep the typed-
        // error contract on this path too.
        if (abortedByCaller) throw new PlatinumConnectionError(undefined, `${method} ${path} aborted by caller`, e);
        if (timedOut) throw new PlatinumTimeoutError(undefined, `${method} ${path} timed out after ${timeoutMs}ms while reading the response body`);
        const msg = e instanceof Error ? e.message : String(e);
        throw new PlatinumConnectionError(undefined, `${method} ${path} failed reading response body: ${msg}`, e);
      }
      const parsed = text ? safeParse(text) : null;
      if (!res.ok) {
        const ra = res.headers?.get?.('retry-after');
        const retryAfter = ra != null && /^\d+$/.test(ra) ? parseInt(ra, 10) : undefined;
        throw withRetryHints(errorFromResponse(method, path, res.status, parsed ?? text, retryAfter), res.headers);
      }
      return parsed as T;
    } finally {
      clearTimeout(timer);
      if (callerSignal) callerSignal.removeEventListener('abort', onCallerAbort);
    }
  }

  // ──────────── high-level: sandboxes ────────────
  /** Workers: deploy a built module to the folder cells created with `worker: <name>` boot from. No storage credentials. */
  readonly workers = {
    /** GET /v1/workers — every worker in the org with its active version and cell count. */
    list: async (): Promise<{ workers: Worker[] }> => this.request('GET', '/v1/workers'),
    /** GET /v1/workers/:name — the active version and the cells serving it. */
    get: async (name: string): Promise<Worker> => this.request('GET', `/v1/workers/${encodeURIComponent(name)}`),
    /** POST /v1/workers/:name/versions — upload a built module + manifest; the version is content-addressed. */
    deployVersion: async (name: string, input: { bundle: Uint8Array | Blob; manifest: WorkerManifestInput }): Promise<WorkerVersion> => {
      const fd = new FormData();
      fd.append('bundle', input.bundle instanceof Blob ? input.bundle : new Blob([input.bundle as any], { type: 'application/javascript' }), 'index.js');
      fd.append('manifest', JSON.stringify(input.manifest));
      return this.request('POST', `/v1/workers/${encodeURIComponent(name)}/versions`, undefined, { rawBody: fd });
    },
    /** DELETE /v1/workers/:name — the whole folder: versions and everything its cells wrote. 409 while any cell serves it. */
    delete: async (name: string): Promise<{ name: string; deleted_objects: number }> =>
      this.request('DELETE', `/v1/workers/${encodeURIComponent(name)}`),
    /** POST /v1/workers/:name/activate — point the worker at a version; running cells adopt it in place within 30 s. */
    activate: async (name: string, version: string): Promise<WorkerActivation> =>
      this.request('POST', `/v1/workers/${encodeURIComponent(name)}/activate`, { version }),
    /**
     * POST /v1/workers/:name/storage-credentials — a short-lived S3 credential
     * for this worker's folder, for stock celld tooling (`celld deploy`,
     * `celld r2`, `celld cell list`): `--bucket <bucket> --endpoint <endpoint>
     * --region <region>` with AWS_ACCESS_KEY_ID / AWS_SECRET_ACCESS_KEY.
     */
    storageCredentials: async (name: string, opts: { ttlSeconds?: number } = {}): Promise<WorkerStorageCredentials> =>
      this.request('POST', `/v1/workers/${encodeURIComponent(name)}/storage-credentials`, opts.ttlSeconds ? { ttl_seconds: opts.ttlSeconds } : {}),
    /** Build the manifest from wrangler config, upload, activate. */
    deploy: async (name: string, input: { wrangler: WranglerConfig; bundle: Uint8Array | Blob }): Promise<WorkerActivation> => {
      const v = await this.workers.deployVersion(name, { bundle: input.bundle, manifest: manifestFromWrangler(input.wrangler) });
      return this.workers.activate(name, v.version);
    },
  };

  readonly sandboxes = {
    /**
     * Create a sandbox. Pass `template` (pre-built name/id) or `image`
     * (inline spec — either a `Template` builder or raw `SandboxImageSpec`).
     *
     * With `waitForRunning: true` (or `waitTimeoutMs` set), the server holds
     * the POST open until the sandbox reaches `running` — single Atlantic
     * RTT, no client-side polling. Inline-image creates pay the build cost
     * the first time and cache-hit thereafter, so bump the timeout when you
     * expect a fresh build (default 60s; recommend 600000 for inline).
     * The server clamps its post-boot STATE hold to 60s, so when the POST
     * comes back before `running` the SDK keeps polling until `running` or
     * `waitTimeoutMs` (measured from the call) elapses. A waited create
     * therefore never resolves with a non-running sandbox: it throws
     * PlatinumTimeoutError on the deadline and PlatinumError
     * (`code: 'terminal_state'`) if the sandbox fails or is deleted.
     */
    create: async (
      spec: SandboxSpec,
      opts?: { waitForRunning?: boolean; waitTimeoutMs?: number; signal?: AbortSignal },
    ): Promise<Sandbox> => {
      if (spec.ttl_seconds !== undefined) checkTtlSeconds(spec.ttl_seconds);
      const body: Record<string, unknown> = { ...spec };
      // `type` is deprecated and ignored by the API; never put it on the wire.
      delete body.type;
      // Convert a Template builder into the wire shape Platinum expects.
      if (spec.image && typeof (spec.image as { toImageSpec?: unknown }).toImageSpec === 'function') {
        body.image = (spec.image as { toImageSpec(): Record<string, unknown> }).toImageSpec();
      }
      // Resolve the network selector callbacks / Map form into plain JSON. A
      // function or a Map would serialize to `{}` and the caller would get an
      // open sandbox while believing it was locked down, so this conversion is
      // never optional.
      if (spec.network) body.network = serializeNetwork(spec.network);
      // Rebuilt entry by entry rather than passed through, for the same reason
      // the network config is: the object form has exactly three keys and a
      // typo'd fourth silently attaching nothing is worse than a 400.
      if (spec.secrets) body.secrets = serializeAttachList(spec.secrets);
      if (spec.volumes) body.volumes = serializeVolumeMounts(spec.volumes);
      return (await this._createSandbox(body, opts)).sandbox;
    },
    get:    async (id: string): Promise<SandboxState> => this.request<SandboxState>('GET', `/v1/sandboxes/${resourceIdSegment(id, 'sandbox id')}`),
    /** Fetch an existing sandbox by id and return a hydrated handle (name,
     *  hostId populated; verifies the sandbox exists — 404 → NotFoundError). */
    connect: async (id: string): Promise<Sandbox> => {
      const s = await this.sandboxes.get(id);
      return new Sandbox(this.forOrigin(s.api_url), s.id, { state: s.state, name: s.name ?? null, hostId: s.hostId ?? null, placedPool: s.placedPool ?? null });
    },
    /**
     * A new sandbox from one of your organization's snapshots (POST
     * /v1/sandboxes/from-snapshot), on the host that holds it. With durable
     * snapshots on for the organization, this also works after the snapshot's
     * sandbox was deleted. Waits like create(): with `waitForRunning: true` (or
     * `waitTimeoutMs`) it resolves only once the sandbox is `running`, or throws.
     */
    fromSnapshot: async (
      snapshotId: string,
      opts?: { waitForRunning?: boolean; waitTimeoutMs?: number; signal?: AbortSignal },
    ): Promise<Sandbox> => {
      const wait = opts?.waitForRunning || opts?.waitTimeoutMs;
      const waitMs = opts?.waitTimeoutMs ?? 60_000;
      const startedAt = Date.now();
      const created = await this.request<{ id: string; state: string; snapshot_id: string; snapshot_of: string; api_url?: string }>(
        'POST', '/v1/sandboxes/from-snapshot', { snapshot_id: snapshotId }, {
          query: wait ? { wait_for_state: 'running', wait_timeout_ms: waitMs } : undefined,
          timeoutMs: wait ? waitMs + 30_000 : this.timeoutMs, signal: opts?.signal,
        },
      );
      const sbx = new Sandbox(this.forOrigin(created.api_url), created.id, { state: created.state });
      if (wait && created.state !== 'running') {
        await sbx._waitUntil('running', startedAt + waitMs, { intervalMs: WAIT_CONTINUE_INTERVAL_MS, signal: opts?.signal, last: created });
      }
      return sbx;
    },
    list:   async (opts?: { limit?: number; offset?: number; state?: string; runtime?: string; worker?: string; parent_id?: string; rootsOnly?: boolean }): Promise<{ rows: SandboxState[]; total: number; has_more: boolean }> => {
      return this.request('GET', '/v1/sandboxes', undefined, {
        query: {
          paginated: 'true', limit: opts?.limit ?? 50, offset: opts?.offset ?? 0, state: opts?.state, runtime: opts?.runtime, worker: opts?.worker,
          // 'none' is the server's sentinel for "no parent". rootsOnly wins so
          // passing both can't silently produce a contradictory filter.
          parent_id: opts?.rootsOnly ? 'none' : opts?.parent_id,
        },
      });
    },
    /** GET /v1/sandboxes/:id/children — the direct children of one sandbox.
     *  Throws NotFoundError(404) for a sandbox you don't own, rather than
     *  returning an empty list. */
    children: async (id: string): Promise<SandboxState[]> =>
      this.request('GET', `/v1/sandboxes/${resourceIdSegment(id, 'sandbox id')}/children`),
    delete: async (id: string): Promise<void> => { await this.request('DELETE', `/v1/sandboxes/${resourceIdSegment(id, 'sandbox id')}`); },
    /** Set or clear a sandbox's display label by id. Pass null/'' to clear it.
     *  Throws ConflictError(409) if another active sandbox already uses the name. */
    rename: async (id: string, name: string | null): Promise<SandboxState> =>
      this.request('PATCH', `/v1/sandboxes/${resourceIdSegment(id, 'sandbox id')}`, { name }),
    /** PATCH /v1/sandboxes/:id — change mutable fields by id. Fields left out
     *  are unchanged. `auto_resume: false` stops inbound requests from waking
     *  the sandbox while it is stopped; only start()/resume() bring it back. */
    update: async (id: string, patch: SandboxUpdate): Promise<SandboxState> => {
      if (patch?.ttl_seconds !== undefined) checkTtlSeconds(patch.ttl_seconds);
      return this.request('PATCH', `/v1/sandboxes/${resourceIdSegment(id, 'sandbox id')}`, patch);
    },
    /** Iterate ALL sandboxes (auto-pagination over list()):
     *    for await (const s of dn.sandboxes.iterate({ state: 'running' })) ...
     */
    iterate: (opts?: { state?: string; pageSize?: number }): AsyncGenerator<SandboxState, void, unknown> =>
      this._iterateSandboxes(opts),
  };

  /** @internal POST /v1/sandboxes with a body already on the wire shape, plus
   *  the running-wait. Returns the handle and the raw create answer, which
   *  carries fields the handle does not keep (a runner's `runner` block). */
  async _createSandbox(
    body: Record<string, unknown>,
    opts?: { waitForRunning?: boolean; waitTimeoutMs?: number; signal?: AbortSignal; headers?: Record<string, string> },
  ): Promise<{ sandbox: Sandbox; created: Record<string, unknown> & { id: string; state: string } }> {
    const wait = opts?.waitForRunning || opts?.waitTimeoutMs;
    const query = wait
      ? { wait_for_state: 'running', wait_timeout_ms: opts?.waitTimeoutMs ?? 60_000 }
      : undefined;
    // RPC timeout slightly above the server-side wait so the connection
    // outlives the hold. Inline-image builds can run minutes — caller
    // controls via waitTimeoutMs.
    const waitMs = opts?.waitTimeoutMs ?? 60_000;
    const startedAt = Date.now();
    const rpcMs = wait ? waitMs + 30_000 : this.timeoutMs;
    const created = await this.request<{
      id: string; name?: string | null; state: string; host_id: string;
      api_url?: string; placed_pool?: string | null;
      exposed?: Array<{ port: number; url: string; token?: string; public: boolean }>;
      [k: string]: unknown;
    }>(
      'POST', '/v1/sandboxes', body, { query, timeoutMs: rpcMs, signal: opts?.signal, headers: opts?.headers },
    );
    // The handle talks to the control plane that OWNS the sandbox (its region);
    // the client object itself keeps talking to the global endpoint.
    const sbx = new Sandbox(this.forOrigin(created.api_url), created.id, {
      state: created.state, name: created.name ?? null, hostId: created.host_id,
      placedPool: created.placed_pool ?? null,
      exposed: created.exposed,
    });
    if (wait && created.state !== 'running') {
      await sbx._waitUntil('running', startedAt + waitMs, {
        intervalMs: WAIT_CONTINUE_INTERVAL_MS, signal: opts?.signal, last: created,
      });
    }
    return { sandbox: sbx, created };
  }

  private async *_iterateSandboxes(opts?: { state?: string; pageSize?: number }): AsyncGenerator<SandboxState, void, unknown> {
    const limit = Math.min(opts?.pageSize ?? 100, 200);   // server caps limit at 200
    let offset = 0;
    for (;;) {
      const page = await this.sandboxes.list({ limit, offset, state: opts?.state });
      for (const row of page.rows) yield row;
      if (!page.has_more || page.rows.length === 0) return;
      offset += page.rows.length;
    }
  }

  /** Volumes: named, versioned filesystems you mount into sandboxes or reach
   *  directly with `vol.files.*`. See `Volume`. */
  readonly volumes = new Volumes(this);

  /** Apps: long-running services built from an image, a build context or a
   *  git repository, behind a stable URL. Each create, edit, deploy or rollback
   *  queues a release the API builds, boots, health-checks and switches to;
   *  `waitForLive` answers once that release has ended. See `AppsClient`. */
  readonly apps: AppsClient = new AppsClient(this);

  /** BETA, per organization. Hosted agents: a model, a prompt, tools and connectors, defined once. */
  readonly agents: HostedAgents = new HostedAgents(this);
  /** BETA, per organization. Conversations with a hosted agent, each with files of its own. See `AgentSession.run`. */
  readonly sessions: AgentSessions = new AgentSessions(this);

  /** Runners: sandboxes sized, imaged and placed for CI work by the API
   *  (`POST /v1/sandboxes { runner }`). Run commands on one with the sandbox
   *  handle (`runner.sandbox.process.start`, `.exec`, `.sh`), then `finish` it:
   *  that keeps (success) or drops (failure) its cache writes and deletes it. */
  readonly runners = {
    /** POST /v1/sandboxes `{ runner: { size, image?, caches?, ttl_seconds? } }`.
     *  `waitForRunning` / `waitTimeoutMs` as for `sandboxes.create`. */
    create: async (opts: RunnerCreateOptions, wait?: RunnerCreateWait): Promise<Runner> => {
      const body = runnerCreateBody(opts);
      const headers = wait?.idempotencyKey !== undefined
        ? { 'idempotency-key': checkIdempotencyKey(wait.idempotencyKey) }
        : undefined;
      const { sandbox, created } = await this._createSandbox(body, { ...wait, headers });
      const info = (created.runner ?? {}) as Partial<RunnerInfo>;
      const expiresAt = (typeof created.expires_at === 'string' ? created.expires_at : null) ?? info.expires_at ?? null;
      return {
        id: created.id,
        state: created.state,
        expires_at: expiresAt,
        runner: {
          size: (info.size ?? opts.size) as RunnerSize,
          image: (info.image ?? opts.image ?? 'ubuntu-2404') as RunnerImage,
          expires_at: info.expires_at ?? expiresAt,
          caches: Array.isArray(info.caches) ? info.caches : [],
        },
        replayed: created.replayed === true,
        sandbox,
      };
    },
    /** POST /v1/sandboxes/:id/runner/finish — stops the VM's writers, promotes
     *  its cache forks to the next version on `success: true` (last writer wins)
     *  or discards them on `false`, then deletes the VM. Read each cache's
     *  `outcome`: a `success: true` finish still discards a fork that did not
     *  stop cleanly. When only the delete failed (502 `delete_failed`), this
     *  returns the answer with `deleted: false` rather than throwing: the
     *  verdict on the caches is recorded and a second finish would not report
     *  it again. */
    finish: async (id: string, opts: { success: boolean }): Promise<RunnerFinishResult> => {
      if (typeof opts?.success !== 'boolean') throw new TypeError('runners.finish needs { success: boolean }');
      try {
        return await this.request<RunnerFinishResult>('POST', `/v1/sandboxes/${resourceIdSegment(id, 'runner id')}/runner/finish`,
          { success: opts.success }, { timeoutMs: Math.max(this.timeoutMs, 300_000) });
      } catch (e) {
        const b = e instanceof PlatinumError ? e.body as Partial<RunnerFinishResult> | null : null;
        if (e instanceof PlatinumError && e.status === 502 && b?.code === 'delete_failed' && Array.isArray(b.caches)) {
          return b as RunnerFinishResult;
        }
        throw e;
      }
    },
    /** DELETE /v1/sandboxes/:id — deletes the runner without a finish, which discards its cache forks. */
    delete: async (id: string): Promise<void> => {
      await this.request('DELETE', `/v1/sandboxes/${resourceIdSegment(id, 'runner id')}`);
    },
    /** The organization's named caches. */
    caches: {
      /** GET /v1/runners/caches — tag, size, last use and version count of each. */
      list: async (): Promise<RunnerCache[]> => toRunnerCaches(await this.request('GET', '/v1/runners/caches')),
      /** DELETE /v1/runners/caches/:tag — the cache and every version of it. */
      delete: async (tag: string): Promise<void> => {
        await this.request('DELETE', `/v1/runners/caches/${cacheTagSegment(tag)}`);
      },
    },
  };

  /** Authentication helpers. */
  readonly auth = {
    /** POST /v1/auth/oidc/exchange — trade a CI job's OIDC token (GitHub
     *  Actions, GitLab, Buildkite) for a short-lived API key scoped by the
     *  organization's matching trust. Sent without this client's key. Use
     *  `Platinum.fromOidc(jwt)` when there is no key to construct a client with.
     *  `org_id` picks the organization when the token matches trusts of more
     *  than one (409 `ambiguous_org` otherwise). */
    oidcExchange: async (token: string, opts?: OidcExchangeOptions): Promise<OidcExchangeResult> =>
      this.request('POST', '/v1/auth/oidc/exchange', oidcExchangeBody(token, opts), { anonymous: true }),
  };

  /** Exchange a CI job's OIDC token for a short-lived key and return a client
   *  that uses it — for CI jobs that hold no Platinum key at all. */
  static async fromOidc(token: string, opts: Omit<PlatinumOptions, 'token'> & OidcExchangeOptions = {}): Promise<Platinum> {
    const { org_id, ...clientOpts } = opts;
    const anon = new Platinum({ ...clientOpts, token: 'oidc-exchange' });
    const r = await anon.auth.oidcExchange(token, { org_id });
    return new Platinum({ ...clientOpts, token: r.api_key });
  }

  /**
   * Snapshots by their id alone. A durable snapshot (an organization setting)
   * outlives its sandbox; these find and delete it after the sandbox is gone.
   * Boot a new sandbox from one with sandboxes.fromSnapshot().
   */
  readonly snapshots = {
    /** GET /v1/sandboxes/snapshots/:id. `sandbox_deleted` says whether its sandbox is gone. */
    get: async (id: string): Promise<SandboxSnapshotRow & { sandbox_deleted: boolean }> =>
      this.request('GET', `/v1/sandboxes/snapshots/${resourceIdSegment(id, 'sandbox snapshot id')}`),
    /** DELETE /v1/sandboxes/snapshots/:id: its row, its bill and its disk on the host. */
    delete: async (id: string): Promise<{ id: string; deleted: boolean }> =>
      this.request('DELETE', `/v1/sandboxes/snapshots/${resourceIdSegment(id, 'sandbox snapshot id')}`),
  };

  /** Browsers: Chromium (headless, or headful with `headful: true`) with a persistent profile, driven over CDP
   *  (`chromium.connectOverCDP(cdpUrl)`). Off until the operator enables it;
   *  every call 404s while it is off. */
  readonly browsers = {
    /** POST /v1/browsers — returns once CDP is ready, with a `cdp_url`. */
    create: async (opts?: BrowserCreateOptions): Promise<BrowserWithCdp> => {
      const body: Record<string, unknown> = {};
      if (opts?.name !== undefined) body.name = opts.name;
      if (opts?.mode !== undefined) body.mode = opts.mode;
      if (opts?.idle_timeout_minutes !== undefined) body.idle_timeout_minutes = opts.idle_timeout_minutes;
      if (opts?.region !== undefined) body.region = opts.region;
      if (opts?.max_duration_minutes !== undefined) body.max_duration_minutes = opts.max_duration_minutes;
      if (opts?.on_expire !== undefined) body.on_expire = opts.on_expire;
      if (opts?.profile_id !== undefined) body.profile_id = opts.profile_id;
      if (opts?.persist !== undefined) body.persist = opts.persist;
      if (opts?.exclusive !== undefined) body.exclusive = opts.exclusive;
      if (opts?.fingerprint !== undefined) body.fingerprint = opts.fingerprint;
      if (opts?.proxy !== undefined) body.proxy = opts.proxy;
      if (opts?.headful !== undefined) body.headful = opts.headful;
      if (opts?.start_url !== undefined) body.start_url = opts.start_url;
      if (opts?.cdp_access !== undefined) body.cdp_access = opts.cdp_access;
      if (opts?.console_events !== undefined) body.console_events = opts.console_events;
      if (opts?.web_bot_auth !== undefined) body.web_bot_auth = opts.web_bot_auth;
      if (opts?.captcha !== undefined) body.captcha = opts.captcha;
      if (opts?.solve_captchas !== undefined) body.solve_captchas = opts.solve_captchas;
      if (opts?.metadata !== undefined) body.metadata = opts.metadata;
      if (opts?.record !== undefined) body.record = opts.record;
      if (opts?.viewport !== undefined) body.viewport = opts.viewport;
      if (opts?.extensions !== undefined) body.extensions = opts.extensions;
      if (opts?.credentials !== undefined) body.credentials = opts.credentials;
      return this.request<BrowserWithCdp>('POST', '/v1/browsers', body, {
        timeoutMs: Math.max(BROWSER_WAIT_MS, this.timeoutMs),
        signal: opts?.signal,
        headers: opts?.idempotencyKey ? { 'idempotency-key': opts.idempotencyKey } : undefined,
      });
    },
    /** GET /v1/browsers — one page; rows carry no `cdp_url`. `metadata` filters on tags. */
    list: async (opts?: BrowserListOptions): Promise<{ rows: Browser[]; total: number; has_more: boolean }> =>
      this.request('GET', '/v1/browsers', undefined, { query: { limit: opts?.limit, offset: opts?.offset, ...metadataQuery(opts?.metadata) } }),
    get: async (id: string): Promise<Browser> =>
      this.request('GET', `/v1/browsers/${resourceIdSegment(id, 'browser id')}`),
    /** GET /v1/browsers/:id/events — this browser's lifecycle events of the last 7 days, oldest first. */
    events: async (id: string, opts?: BrowserEventListOptions): Promise<BrowserEventPage> =>
      this.request('GET', `/v1/browsers/${resourceIdSegment(id, 'browser id')}/events`, undefined, { query: browserEventQuery(opts) }),
    /** GET /v1/browsers/events — every browser's lifecycle events of the last 7 days, oldest first. */
    allEvents: async (opts?: BrowserEventListOptions): Promise<BrowserEventPage> =>
      this.request('GET', '/v1/browsers/events', undefined, { query: browserEventQuery(opts) }),
    /** POST /v1/browsers/:id/pause — closes every CDP WebSocket. */
    pause: async (id: string): Promise<Browser> =>
      this.request('POST', `/v1/browsers/${resourceIdSegment(id, 'browser id')}/pause`, {}, { timeoutMs: Math.max(BROWSER_WAIT_MS, this.timeoutMs) }),
    /** GET /v1/browsers/limits — running browsers against how many the organization's pool fits. */
    limits: async (): Promise<BrowserLimits> =>
      this.request('GET', '/v1/browsers/limits'),
    /** POST /v1/browsers/:id/resume — returns once CDP is ready again, with a fresh `cdp_url`. */
    resume: async (id: string): Promise<BrowserWithCdp> =>
      this.request('POST', `/v1/browsers/${resourceIdSegment(id, 'browser id')}/resume`, {}, { timeoutMs: Math.max(BROWSER_WAIT_MS, this.timeoutMs) }),
    /** DELETE /v1/browsers/:id — deletes the profile permanently. A `persist` browser saves into its
     *  profile first. */
    delete: async (id: string): Promise<{ id: string; status: 'deleted' | 'deleting' }> =>
      this.request('DELETE', `/v1/browsers/${resourceIdSegment(id, 'browser id')}`, undefined, { timeoutMs: Math.max(BROWSER_WAIT_MS, this.timeoutMs) }),
    /** POST /v1/browsers/:id/live-url — a link to the browser's screen: `url` to show or embed,
     *  `cdp_url` for a viewer of your own. Rotating the CDP URL revokes every link. */
    liveUrl: async (id: string, opts?: BrowserLiveUrlOptions): Promise<BrowserLiveUrl> => {
      const body: Record<string, unknown> = {};
      if (opts?.mode !== undefined) body.mode = opts.mode;
      if (opts?.ttlSeconds !== undefined) body.ttl_seconds = opts.ttlSeconds;
      if (opts?.allowedOrigins !== undefined) body.allowed_origins = opts.allowedOrigins;
      if (opts?.allowSubdomains !== undefined) body.allow_subdomains = opts.allowSubdomains;
      return this.request('POST', `/v1/browsers/${resourceIdSegment(id, 'browser id')}/live-url`, body);
    },
    /** DELETE /v1/browsers/:id/live-url/:link — new connections are refused and open ones close. */
    revokeLiveUrl: async (id: string, linkId: string): Promise<{ id: string; revoked: true }> =>
      this.request('DELETE', `/v1/browsers/${resourceIdSegment(id, 'browser id')}/live-url/${resourceIdSegment(linkId, 'live link id')}`),
    /** A person takes the browser for a while (2FA, a CAPTCHA), then hands it back. */
    handoff: {
      /** POST /v1/browsers/:id/handoff — a live link for the person; the agent's CDP
       *  connections are held (`block`) until it ends. One at a time (409 handoff_active). */
      start: async (id: string, opts?: BrowserHandoffOptions): Promise<BrowserLiveUrl & { handoff: BrowserHandoff }> => {
        const body: Record<string, unknown> = {};
        if (opts?.instructions !== undefined) body.instructions = opts.instructions;
        if (opts?.timeoutSeconds !== undefined) body.timeout_seconds = opts.timeoutSeconds;
        if (opts?.block !== undefined) body.block = opts.block;
        if (opts?.mode !== undefined) body.mode = opts.mode;
        return this.request('POST', `/v1/browsers/${resourceIdSegment(id, 'browser id')}/handoff`, body);
      },
      /** The browser's `handoff` (GET /v1/browsers/:id): the active one, or the last to end; null when none. */
      get: async (id: string): Promise<{ handoff: BrowserHandoff | null }> => {
        const b = await this.request<{ handoff?: BrowserHandoff | null }>('GET', `/v1/browsers/${resourceIdSegment(id, 'browser id')}`);
        return { handoff: b.handoff ?? null };
      },
      /** POST /v1/browsers/:id/handoff/complete — ends it (409 no_active_handoff when none) and lets the agent go. */
      complete: async (id: string, opts?: { result?: 'done' | 'failed'; note?: string }): Promise<{ handoff: BrowserHandoff }> => {
        const body: Record<string, unknown> = {};
        if (opts?.result !== undefined) body.result = opts.result;
        if (opts?.note !== undefined) body.note = opts.note;
        return this.request('POST', `/v1/browsers/${resourceIdSegment(id, 'browser id')}/handoff/complete`, body);
      },
    },
    /** POST /v1/browsers/:id/cdp-url — mint a CDP URL. Works while paused
     *  (connecting then wakes the browser). */
    cdpUrl: async (id: string, opts?: BrowserCdpUrlOptions): Promise<BrowserCdpUrl> => {
      const body: Record<string, unknown> = {};
      if (opts?.ttlSeconds !== undefined) body.ttl_seconds = opts.ttlSeconds;
      if (opts?.rotate !== undefined) body.rotate = opts.rotate;
      return this.request('POST', `/v1/browsers/${resourceIdSegment(id, 'browser id')}/cdp-url`, body);
    },
    /** CAPTCHA solving for a browser created with `captcha`. */
    captcha: {
      /** POST /v1/browsers/:id/captcha/solve — solve what is open in the browser's pages now
       *  (`type` to pick one kind; `action` for reCAPTCHA v3, whose token is returned). Billed per success. */
      solve: async (id: string, opts?: { type?: BrowserCaptchaSolve['type']; action?: string }): Promise<BrowserCaptchaPass> => {
        const body: Record<string, unknown> = {};
        if (opts?.type !== undefined) body.type = opts.type;
        if (opts?.action !== undefined) body.action = opts.action;
        return this.request('POST', `/v1/browsers/${resourceIdSegment(id, 'browser id')}/captcha/solve`, body, { timeoutMs: Math.max(150_000, this.timeoutMs) });
      },
      /** GET /v1/browsers/:id/captcha — what it solved, passed and spent, newest first. */
      get: async (id: string, opts?: { limit?: number }): Promise<BrowserCaptchaReport> =>
        this.request('GET', `/v1/browsers/${resourceIdSegment(id, 'browser id')}/captcha`, undefined, { query: { limit: opts?.limit } }),
    },
    /** Session recordings of a browser created with `record: true`. */
    recordings: {
      /** GET /v1/browsers/:id/recordings — newest first; `before` (a `started_at`) pages back. */
      list: async (id: string, opts?: { limit?: number; before?: string }): Promise<{ rows: BrowserRecording[]; has_more: boolean }> =>
        this.request('GET', `/v1/browsers/${resourceIdSegment(id, 'browser id')}/recordings`, undefined, { query: { limit: opts?.limit, before: opts?.before } }),
      /** GET /v1/browsers/:id/recordings/:rid — with a `url` to the MP4 that plays without a credential until `url_expires_at`. */
      get: async (id: string, recordingId: string): Promise<BrowserRecordingWithUrl> =>
        this.request('GET', `/v1/browsers/${resourceIdSegment(id, 'browser id')}/recordings/${resourceIdSegment(recordingId, 'recording id')}`),
      /** DELETE /v1/browsers/:id/recordings/:rid — erases it now: its key, then its stored chunks. */
      delete: async (id: string, recordingId: string): Promise<{ id: string; deleted: true }> =>
        this.request('DELETE', `/v1/browsers/${resourceIdSegment(id, 'browser id')}/recordings/${resourceIdSegment(recordingId, 'recording id')}`),
    },
    /** POST /v1/browsers/:id/save-profile — save this running browser into the profile: its
     *  cookies and localStorage, or (format `full`) a new version of its whole profile directory,
     *  which restarts its Chromium (`chromium_restarted: true`). Answers with counts, not values.
     *  A guarded save (`requireOrigins`, `minCookies`, a cookie save) is refused with a `ConflictError`, code
     *  `profile_save_refused` (`missing_origins`, `cookie_count` on its `body`), when the jar is short of it, and the
     *  profile is left as it was: a signed-out browser cannot replace a good profile. */
    saveProfile: async (id: string, profileId: string, opts?: BrowserSaveProfileOptions): Promise<BrowserProfile & { chromium_restarted?: boolean }> => {
      const body: Record<string, unknown> = { profile_id: profileId };
      if (opts?.format !== undefined) body.format = opts.format;
      if (opts?.serviceWorkerCache !== undefined) body.service_worker_cache = opts.serviceWorkerCache;
      if (opts?.requireOrigins !== undefined) body.require_origins = opts.requireOrigins;
      if (opts?.minCookies !== undefined) body.min_cookies = opts.minCookies;
      return this.request('POST', `/v1/browsers/${resourceIdSegment(id, 'browser id')}/save-profile`, body,
        { timeoutMs: Math.max(BROWSER_WAIT_MS, this.timeoutMs) });
    },
    /** POST /v1/browsers/:id/load-profile — load a profile into this running browser, replacing what
     *  it stores: a state replaces its cookies and localStorage; a full profile its whole profile
     *  directory, which restarts its Chromium (`chromium_restarted: true`: open tabs close, CDP
     *  connections drop). A `persist` browser loads only its own profile. */
    loadProfile: async (id: string, profileId: string): Promise<BrowserProfile & { chromium_restarted: boolean }> =>
      this.request('POST', `/v1/browsers/${resourceIdSegment(id, 'browser id')}/load-profile`, { profile_id: profileId },
        { timeoutMs: Math.max(BROWSER_WAIT_MS, this.timeoutMs) }),
    /** What the browser's pages downloaded. The browser sets this up itself: every file a page
     *  downloads (a link, a form, script), whichever CDP client drives it, lands in its downloads
     *  directory and stays there through pause and resume until deleted. At most 256 MiB a file,
     *  and 1 GiB and 1000 files in all, are kept. Each call needs a running browser. */
    downloads: {
      /** GET /v1/browsers/:id/downloads — names, sizes, types, times and sha256, newest first. Needs browsers:write
       *  (a site picks the names). A browser started from a sealed profile with full CDP refuses it (403 profile_sealed). */
      list: async (id: string): Promise<BrowserDownloads> =>
        this.request('GET', `/v1/browsers/${resourceIdSegment(id, 'browser id')}/downloads`),
      /** GET /v1/browsers/:id/downloads/:name — the file's bytes, whole. Needs browsers:write. */
      read: async (id: string, name: string, opts?: { timeoutMs?: number; signal?: AbortSignal }): Promise<Uint8Array> => {
        const path = `/v1/browsers/${resourceIdSegment(id, 'browser id')}/downloads/${fileNameSegment(name)}`;
        // Own the timeout so it spans the body read too (as files.read does).
        const timeoutMs = opts?.timeoutMs ?? this.timeoutMs;
        const ctl = new AbortController();
        let timedOut = false;
        const timer = setTimeout(() => { timedOut = true; ctl.abort(); }, timeoutMs);
        const sig = opts?.signal;
        const onAbort = () => ctl.abort();
        if (sig) { if (sig.aborted) ctl.abort(); else sig.addEventListener('abort', onAbort); }
        try {
          const res = await this.request<Response>('GET', path, undefined, { rawResponse: true, signal: ctl.signal });
          if (!res.ok) {
            const text = await res.text();
            throw errorFromResponse('GET', path, res.status, safeParse(text) ?? text);
          }
          return new Uint8Array(await res.arrayBuffer());
        } catch (e) {
          if (timedOut) throw new PlatinumTimeoutError(undefined, `GET ${path} timed out after ${timeoutMs}ms while reading the response body`);
          if (e instanceof PlatinumError) throw e;
          throw new PlatinumConnectionError(undefined, `GET ${path} failed: ${e instanceof Error ? e.message : String(e)}`, e);
        } finally {
          clearTimeout(timer);
          if (sig) sig.removeEventListener('abort', onAbort);
        }
      },
      /** DELETE /v1/browsers/:id/downloads/:name — `{ deleted: true }`; with no file of that name, the running
       *  downloads of that name are cancelled: `{ cancelled: n }`. */
      delete: async (id: string, name: string): Promise<{ name: string; deleted?: true; cancelled?: number }> =>
        this.request('DELETE', `/v1/browsers/${resourceIdSegment(id, 'browser id')}/downloads/${fileNameSegment(name)}`),
    },
    /** Files put into the browser for a page to upload. `create` answers with `path`, the file's
     *  place in the browser: put it on a file input with `browsers.setFileInput` (or CDP
     *  DOM.setFileInputFiles, Puppeteer's `uploadFile(path)`). At most 100 MiB a file and 1 GiB in all. */
    uploads: {
      /** POST /v1/browsers/:id/uploads?name= — a file of the same name is replaced. */
      create: async (id: string, name: string, data: Uint8Array | string | ArrayBuffer | Blob, opts?: { timeoutMs?: number; signal?: AbortSignal }): Promise<BrowserUpload> => {
        fileNameSegment(name); // a name the server refuses is refused here, before the bytes are sent
        return this.request('POST', `/v1/browsers/${resourceIdSegment(id, 'browser id')}/uploads`, undefined, {
          query: { name }, rawBody: data, headers: { 'content-type': 'application/octet-stream' },
          timeoutMs: opts?.timeoutMs, signal: opts?.signal,
        });
      },
      /** GET /v1/browsers/:id/uploads — newest first, each with its `path`. */
      list: async (id: string): Promise<BrowserUploads> =>
        this.request('GET', `/v1/browsers/${resourceIdSegment(id, 'browser id')}/uploads`),
      /** DELETE /v1/browsers/:id/uploads/:name */
      delete: async (id: string, name: string): Promise<{ name: string; deleted: true }> =>
        this.request('DELETE', `/v1/browsers/${resourceIdSegment(id, 'browser id')}/uploads/${fileNameSegment(name)}`),
    },
    /** Put files the browser holds (`uploads.create`'s `path`) on the file input `selector` matches,
     *  over a CDP session you hold on the page: Playwright's `page.context().newCDPSession(page)`,
     *  Puppeteer's `page.createCDPSession()`. Sends DOM.setFileInputFiles, which a restricted
     *  browser takes for uploaded files only. The page sees them as if a person had chosen them. */
    setFileInput: async (cdp: CdpSessionLike, selector: string, paths: string | string[]): Promise<void> => {
      const files = Array.isArray(paths) ? paths : [paths];
      const doc = await cdp.send('DOM.getDocument', { depth: 0 });
      const found = await cdp.send('DOM.querySelector', { nodeId: doc.root.nodeId, selector });
      if (!found?.nodeId) throw new ValidationError(0, { field: 'selector' }, `no element matches ${selector}`, 'no_such_element');
      await cdp.send('DOM.setFileInputFiles', { nodeId: found.nodeId, files });
    },
    /** Saved profiles. A profile holds live session cookies: treat it as a credential. */
    profiles: {
      /** POST /v1/browsers/profiles — an empty profile; fill it with `saveProfile` or `upload`.
       *  `{ exportable: false }` makes it sealed: never downloaded. With `{ external_id }` the create is
       *  idempotent on your id, and `name` may be null (the profile is named after it). */
      create: async (name: string | null, opts?: BrowserProfileCreateOptions): Promise<BrowserProfile> => {
        const body: Record<string, unknown> = {};
        if (name !== null && name !== undefined) body.name = name;
        if (opts?.format !== undefined) body.format = opts.format;
        if (opts?.exportable !== undefined) body.exportable = opts.exportable;
        if (opts?.metadata !== undefined) body.metadata = opts.metadata;
        if (opts?.external_id !== undefined) body.external_id = opts.external_id;
        return this.request('POST', '/v1/browsers/profiles', body);
      },
      /** GET /v1/browsers/profiles — one page. `metadata` filters on tags; `external_id` finds one profile. */
      list: async (opts?: BrowserProfileListOptions): Promise<{ rows: BrowserProfile[]; total: number; has_more: boolean }> =>
        this.request('GET', '/v1/browsers/profiles', undefined, {
          query: { limit: opts?.limit, offset: opts?.offset, external_id: opts?.external_id, ...metadataQuery(opts?.metadata) },
        }),
      /** The profile with this external_id, or null: one `list({ external_id })` read. */
      findByExternalId: async (externalId: string): Promise<BrowserProfile | null> => {
        if (typeof externalId !== 'string' || externalId === '') throw new TypeError('findByExternalId: give a non-empty external_id');
        const page: { rows: BrowserProfile[] } = await this.request('GET', '/v1/browsers/profiles', undefined, { query: { external_id: externalId, limit: 1 } });
        return page.rows[0] ?? null;
      },
      get: async (id: string): Promise<BrowserProfile> =>
        this.request('GET', `/v1/browsers/profiles/${resourceIdSegment(id, 'profile id')}`),
      /** PUT /v1/browsers/profiles/:id/archive — a new version of a full profile from a tar.zst of
       *  a Chromium user-data-dir (`tar -C <dir> -cf - . | zstd`). Checked whole before it is kept. */
      uploadArchive: async (id: string, archive: Uint8Array | ArrayBuffer | Blob | ReadableStream<Uint8Array>): Promise<BrowserProfile> =>
        this.request('PUT', `/v1/browsers/profiles/${resourceIdSegment(id, 'profile id')}/archive`, undefined,
          { rawBody: archive, headers: { 'content-type': 'application/zstd' }, timeoutMs: Math.max(BROWSER_WAIT_MS, this.timeoutMs) }),
      /** GET /v1/browsers/profiles/:id/archive — the current version's tar.zst (a credential).
       *  A sealed profile refuses it (403 `profile_sealed`). */
      downloadArchive: async (id: string): Promise<Uint8Array> => {
        const res = await this.request<Response>('GET', `/v1/browsers/profiles/${resourceIdSegment(id, 'profile id')}/archive`, undefined,
          { rawResponse: true, timeoutMs: Math.max(BROWSER_WAIT_MS, this.timeoutMs) });
        return new Uint8Array(await res.arrayBuffer());
      },
      /** GET /v1/browsers/profiles/:id/versions — the kept versions of a full profile, newest first. */
      versions: async (id: string): Promise<{ id: string; format: 'state' | 'full'; current: number | null; versions: BrowserProfileArchive[] }> =>
        this.request('GET', `/v1/browsers/profiles/${resourceIdSegment(id, 'profile id')}/versions`),
      /** POST /v1/browsers/profiles/:id/rollback — make a kept version the one browsers load. */
      rollback: async (id: string, version: number): Promise<BrowserProfile> =>
        this.request('POST', `/v1/browsers/profiles/${resourceIdSegment(id, 'profile id')}/rollback`, { version }),
      /** DELETE /v1/browsers/profiles/:id/lease — take the profile back from the browser that holds it
       *  (`exclusive_browser_id`); that browser saves nothing more into it. */
      releaseLease: async (id: string): Promise<BrowserProfile> =>
        this.request('DELETE', `/v1/browsers/profiles/${resourceIdSegment(id, 'profile id')}/lease`),
      /** GET /v1/browsers/profiles/:id/usage — what the browsers started from it sent, through the residential
       *  proxy too: this region's, deleted ones included. Needs the organization's browserAccounts grant
       *  (403 `browser_accounts_not_enabled` without it). */
      usage: async (id: string): Promise<BrowserProfileUsage> =>
        this.request('GET', `/v1/browsers/profiles/${resourceIdSegment(id, 'profile id')}/usage`),
      /** PATCH /v1/browsers/profiles/:id — seal it (`{ exportable: false }`, for good), replace its metadata, or set or clear its external_id. */
      update: async (id: string, patch: BrowserProfileUpdate): Promise<BrowserProfile> =>
        this.request('PATCH', `/v1/browsers/profiles/${resourceIdSegment(id, 'profile id')}`, patch),
      /** DELETE /v1/browsers/profiles/:id — browsers started from it keep what they loaded. */
      delete: async (id: string): Promise<{ id: string; deleted: true }> =>
        this.request('DELETE', `/v1/browsers/profiles/${resourceIdSegment(id, 'profile id')}`),
      /** PUT /v1/browsers/profiles/:id/state — replace the state with a storageState (at most 4 MiB). */
      upload: async (id: string, state: BrowserStorageState): Promise<BrowserProfile> =>
        this.request('PUT', `/v1/browsers/profiles/${resourceIdSegment(id, 'profile id')}/state`, state),
      /** GET /v1/browsers/profiles/:id/state — the state, ready for `newContext({ storageState })`.
       *  A sealed profile refuses it (403 `profile_sealed`). */
      download: async (id: string): Promise<BrowserStorageState> =>
        this.request('GET', `/v1/browsers/profiles/${resourceIdSegment(id, 'profile id')}/state`),
    },
    /** Your organization's Chrome extensions. Load them into a browser: `create({ extensions: [id] })`. */
    extensions: {
      /** POST /v1/browsers/extensions — a CRX or a zip of an unpacked extension (manifest_version 3),
       *  at most 10 MiB. */
      upload: async (data: Uint8Array | ArrayBuffer | Blob, opts?: BrowserExtensionUploadOptions): Promise<BrowserExtension> =>
        this.request('POST', '/v1/browsers/extensions', undefined, {
          rawBody: data,
          headers: { 'content-type': 'application/octet-stream' },
          query: { name: opts?.name, allow_permissions: opts?.allow_permissions?.length ? opts.allow_permissions.join(',') : undefined },
          signal: opts?.signal,
        }),
      /** GET /v1/browsers/extensions — one page, newest first. */
      list: async (opts?: { limit?: number; offset?: number }): Promise<{ rows: BrowserExtension[]; total: number; has_more: boolean }> =>
        this.request('GET', '/v1/browsers/extensions', undefined, { query: { limit: opts?.limit, offset: opts?.offset } }),
      get: async (id: string): Promise<BrowserExtension> =>
        this.request('GET', `/v1/browsers/extensions/${resourceIdSegment(id, 'extension id')}`),
      /** DELETE /v1/browsers/extensions/:id — browsers created with it keep their copy. */
      delete: async (id: string): Promise<{ id: string; deleted: true }> =>
        this.request('DELETE', `/v1/browsers/extensions/${resourceIdSegment(id, 'extension id')}`),
    },
    /** POST /v1/browsers/:id/login — sign the browser in with one of its credentials. The browser
     *  types the username, the password and a TOTP code in a tab no CDP client can see (restricted
     *  CDP), starting at the credential's own login_url, on its exact origins only, and its cookies
     *  become the browser's. */
    login: async (id: string, opts: { credential: string }): Promise<BrowserLoginResult> =>
      this.request('POST', `/v1/browsers/${resourceIdSegment(id, 'browser id')}/login`, opts, { timeoutMs: Math.max(BROWSER_WAIT_MS, this.timeoutMs) }),
    /** POST /v1/browsers/:id/credentials — let a browser sign in with more credentials (names or ids). */
    attachCredentials: async (id: string, credentials: string[]): Promise<{ id: string; credential_ids: string[] }> =>
      this.request('POST', `/v1/browsers/${resourceIdSegment(id, 'browser id')}/credentials`, { credentials }),
    /** DELETE /v1/browsers/:id/credentials/:credential */
    detachCredential: async (id: string, credential: string): Promise<{ id: string; credential_ids: string[] }> =>
      this.request('DELETE', `/v1/browsers/${resourceIdSegment(id, 'browser id')}/credentials/${resourceIdSegment(credential, 'credential')}`),
    /** Logins your browsers sign in with: write-only usernames, passwords and TOTP secrets. */
    credentials: {
      /** POST /v1/browsers/credentials */
      create: async (opts: BrowserCredentialCreateOptions): Promise<BrowserCredential> =>
        this.request('POST', '/v1/browsers/credentials', opts),
      /** GET /v1/browsers/credentials — one page. */
      list: async (opts?: BrowserListOptions): Promise<{ rows: BrowserCredential[]; total: number; has_more: boolean }> =>
        this.request('GET', '/v1/browsers/credentials', undefined, { query: { limit: opts?.limit, offset: opts?.offset } }),
      /** GET /v1/browsers/credentials/:id — by id or name. */
      get: async (id: string): Promise<BrowserCredential> =>
        this.request('GET', `/v1/browsers/credentials/${resourceIdSegment(id, 'credential')}`),
      /** PATCH /v1/browsers/credentials/:id — any field; a new password also lifts the stop after refused logins. */
      update: async (id: string, opts: BrowserCredentialUpdateOptions): Promise<BrowserCredential> =>
        this.request('PATCH', `/v1/browsers/credentials/${resourceIdSegment(id, 'credential')}`, opts),
      /** DELETE /v1/browsers/credentials/:id */
      delete: async (id: string): Promise<{ id: string; deleted: true }> =>
        this.request('DELETE', `/v1/browsers/credentials/${resourceIdSegment(id, 'credential')}`),
    },
    /** Your organization's own Web Bot Auth keys. Sign with one: `create({ web_bot_auth: { key_id } })`. */
    signingKeys: {
      /** POST /v1/browsers/signing-keys — generate a key, or upload `private_key`. */
      create: async (opts?: BrowserSigningKeyCreateOptions): Promise<BrowserSigningKey> =>
        this.request('POST', '/v1/browsers/signing-keys', opts ?? {}),
      /** GET /v1/browsers/signing-keys — one page. */
      list: async (opts?: BrowserListOptions): Promise<{ rows: BrowserSigningKey[]; total: number; has_more: boolean }> =>
        this.request('GET', '/v1/browsers/signing-keys', undefined, { query: { limit: opts?.limit, offset: opts?.offset } }),
      get: async (id: string): Promise<BrowserSigningKey> =>
        this.request('GET', `/v1/browsers/signing-keys/${resourceIdSegment(id, 'signing key id')}`),
      /** POST /v1/browsers/signing-keys/:id/rotate — a new key beside this one; this one retires after the overlap. */
      rotate: async (id: string, opts?: BrowserSigningKeyRotateOptions): Promise<BrowserSigningKey> =>
        this.request('POST', `/v1/browsers/signing-keys/${resourceIdSegment(id, 'signing key id')}/rotate`, opts ?? {}),
      /** DELETE /v1/browsers/signing-keys/:id — browsers using it move to the newest key of its line, or stop signing. */
      delete: async (id: string): Promise<{ id: string; deleted: true }> =>
        this.request('DELETE', `/v1/browsers/signing-keys/${resourceIdSegment(id, 'signing key id')}`),
    },
  };

  readonly templates = {
    list: async (): Promise<Array<{ id: string; name: string; version: string; state: string; defaultCpu?: number; defaultRamMb?: number; defaultDiskGb?: number; region?: string | null }>> =>
      this.request('GET', '/v1/templates'),
    /** GET /v1/templates/:id — one template incl. state/build fields
     *  (build internals are stripped unless you own it). */
    get: async (id: string): Promise<Record<string, unknown>> =>
      this.request('GET', `/v1/templates/${resourceIdSegment(id, 'template id')}`),
    /** DELETE /v1/templates/:id — refuses while a build is in flight or a
     *  live sandbox still uses the template (409). */
    delete: async (id: string): Promise<void> => {
      await this.request('DELETE', `/v1/templates/${resourceIdSegment(id, 'template id')}`);
    },
  };

  /** Org webhooks — lifecycle events POSTed to your endpoint, HMAC-signed
   *  (x-pt-signature: sha256=<hex> over the JSON body). */
  readonly webhooks = {
    /** POST /v1/webhooks — subscribe a URL. `events` defaults to ['*'];
     *  `secret` is generated when omitted and returned ONCE. */
    create: async (spec: { url: string; secret?: string; events?: string[] }): Promise<{ id: string; url: string; events: string[]; secret_returned_once: string }> =>
      this.request('POST', '/v1/webhooks', spec),
    list: async (opts?: { limit?: number; offset?: number }): Promise<Array<Record<string, unknown>>> =>
      this.request('GET', '/v1/webhooks', undefined, { query: { limit: opts?.limit, offset: opts?.offset } }),
    /** PATCH /v1/webhooks/:id — pause/resume (enabled), change url or events. */
    update: async (id: string, patch: { enabled?: boolean; url?: string; events?: string[] }): Promise<Record<string, unknown>> =>
      this.request('PATCH', `/v1/webhooks/${resourceIdSegment(id, 'webhook id')}`, patch),
    delete: async (id: string): Promise<void> => {
      await this.request('DELETE', `/v1/webhooks/${resourceIdSegment(id, 'webhook id')}`);
    },
    /** POST /v1/webhooks/:id/test — synthetic `ping` through the real
     *  delivery path (HMAC + reachability). Poll deliveries() for the result. */
    test: async (id: string): Promise<{ delivery_id: string; status: string }> =>
      this.request('POST', `/v1/webhooks/${resourceIdSegment(id, 'webhook id')}/test`, {}),
    deliveries: async (id: string, opts?: { status?: 'pending' | 'success' | 'failed' | 'dead_letter'; limit?: number; offset?: number }): Promise<{ rows: Array<Record<string, unknown>>; total: number; has_more: boolean }> =>
      this.request('GET', `/v1/webhooks/${resourceIdSegment(id, 'webhook id')}/deliveries`, undefined, { query: { status: opts?.status, limit: opts?.limit, offset: opts?.offset } }),
    /** POST /v1/webhooks/:id/deliveries/:dlvId/retry — retry a failed or
     *  dead-lettered delivery now, with a fresh attempt budget. */
    retryDelivery: async (id: string, deliveryId: string): Promise<Record<string, unknown>> =>
      this.request('POST', `/v1/webhooks/${resourceIdSegment(id, 'webhook id')}/deliveries/${resourceIdSegment(deliveryId, 'delivery id')}/retry`, {}),
  };

  /**
   * Org secrets — a credential the sandbox can spend but never holds.
   *
   * The value goes in once and is never returned by any call at any scope.
   * The host's egress proxy writes it into the headers named in `headers`,
   * over HTTPS only, for the exact hostnames in `allow`. Plain HTTP is
   * refused, not passed through unarmed.
   *
   *     const s = await client.secrets.create({
   *       name: 'search-api', value: 'Bearer ' + process.env.SEARCH_API_KEY!,
   *       allow: ['api.example.com'], headers: ['authorization'],
   *     });
   *     // attach at create — the egress it needs is derived and applied
   *     // before the VM boots:
   *     const sbx = await client.sandboxes.create({ template: 'pt-base', secrets: [s.name] });
   *     // …or afterwards, declaratively:  await sbx.secrets.set([s.name]);
   *
   * Store the FINISHED header value, scheme prefix and all: the proxy writes
   * `value` into the header verbatim. `authorization` wants `Bearer sk_…`;
   * `x-api-key` wants the bare key.
   *
   * `allow` IS the security boundary: a sandbox can spend the credential
   * against any host on that list, so only list hosts that consume it. See
   * the secrets guide in the docs before widening one.
   *
   * Scopes: `secrets:read` on the reads, `secrets:write` on create/rotate/
   * delete, `secrets:use` on bind/unbind. Editing `allow`/`headers`/`on_echo`
   * needs write AND use — widening an allowlist is disclosure.
   */
  readonly secrets = {
    /** POST /v1/secrets — store a credential. Returns metadata, never the value. */
    create: async (spec: SecretSpec): Promise<Secret> => {
      const body: Record<string, unknown> = {
        name:    spec.name,
        value:   spec.value,
        allow:   checkAllow(spec.allow),
      };
      // Omitted rather than sent as undefined: placeholder mode has a server-side
      // default, and header mode's "headers required" refusal is the server's.
      if (spec.headers !== undefined) body.headers = spec.headers;
      if (spec.description !== undefined) body.description = spec.description;
      if (spec.on_echo !== undefined) body.on_echo = spec.on_echo;
      if (spec.mode !== undefined) body.mode = spec.mode;
      return toSecret(await this.request('POST', '/v1/secrets', body));
    },
    /** GET /v1/secrets — one cursor page. Pass the returned `cursor` back for
     *  the next one; a null cursor is the last page. */
    list: async (opts?: { limit?: number; cursor?: string }): Promise<SecretPage> =>
      toSecretPage(await this.request('GET', '/v1/secrets', undefined,
        { query: { limit: opts?.limit, cursor: opts?.cursor } })),
    /** GET /v1/secrets/:id — metadata plus this secret's live bindings. */
    get: async (id: string): Promise<SecretDetail> => {
      const raw = await this.request<Record<string, unknown>>('GET', `/v1/secrets/${secretPath(id)}`);
      const bindings = Array.isArray(raw?.bindings) ? raw.bindings.map(toBinding) : [];
      return { ...toSecret(raw), bindings };
    },
    /** PATCH /v1/secrets/:id — rename, edit the description, or change the
     *  routing decision. Editing `allow`/`headers`/`on_echo` reseals the value
     *  at a new generation and needs `secrets:use` on top of `secrets:write`;
     *  `name`/`description` are plain metadata and need neither. */
    update: async (id: string, patch: SecretPatch): Promise<Secret> => {
      const body: Record<string, unknown> = {};
      if (patch.name !== undefined) body.name = patch.name;
      if (patch.description !== undefined) body.description = patch.description;
      if (patch.allow !== undefined) body.allow = checkAllow(patch.allow);
      if (patch.headers !== undefined) body.headers = patch.headers;
      if (patch.on_echo !== undefined) body.on_echo = patch.on_echo;
      return toSecret(await this.request('PATCH', `/v1/secrets/${secretPath(id)}`, body));
    },
    /** POST /v1/secrets/:id/versions — store a new value at gen+1. Bindings and
     *  their placeholders are untouched, so every bound sandbox picks the new
     *  value up without being recreated. */
    rotate: async (id: string, value: string): Promise<Secret> =>
      toSecret(await this.request('POST', `/v1/secrets/${secretPath(id)}/versions`, { value })),
    /** DELETE /v1/secrets/:id — revoke every binding and erase the ciphertext. */
    delete: async (id: string): Promise<SecretDeleted> => {
      const r = await this.request<Record<string, unknown>>('DELETE', `/v1/secrets/${secretPath(id)}`);
      return {
        id: str(r?.id) || id, name: str(r?.name),
        deleted: r?.deleted !== false, value_erased: r?.value_erased === true,
      };
    },
    /** POST /v1/secrets/bindings — let one sandbox spend one secret. `secret`
     *  is the secret's id or its name. Needs `secrets:use`.
     *
     *  Imperative, and keyed on a binding id you then have to keep. For a set
     *  you can re-send — a deploy, a redeploy — prefer `sbx.secrets.set()`,
     *  which diffs against what is attached and leaves unchanged entries alone.
     *
     *      await client.secrets.bind({ sandbox_id: sbx.id, secret: 'search-api', alias: 'search-api' });
     */
    bind: async (spec: {
      sandbox_id: string;
      secret: string;
      /** Key this binding is addressed by. Give one of `alias` / `env_name`. */
      alias?: string;
      /** @deprecated The pre-`alias` spelling of the same field. Still accepted
       *  everywhere, permanently — but new code should say `alias`. */
      env_name?: string;
    }): Promise<SecretBinding> => {
      const alias = spec.alias ?? spec.env_name;
      if (alias === undefined || alias === '') {
        throw new PlatinumError(0, undefined,
          'secrets.bind: give an alias — the key this binding is addressed by (e.g. { alias: "search-api" })',
          'alias_required');
      }
      // Two spellings that DISAGREE is a mistake with two intentions in it, and
      // honouring one silently attaches the credential under a key the caller
      // will then fail to find. The API refuses it the same way.
      if (spec.alias !== undefined && spec.env_name !== undefined && spec.alias !== spec.env_name) {
        throw new PlatinumError(0, undefined,
          'secrets.bind: alias and env_name are the same field and were given different values — send one of them',
          'alias_conflict');
      }
      // BOTH spellings on the wire, always equal: the API reads either and
      // refuses only a disagreement, so this one body is understood by a
      // control plane that knows `alias` and by one that only knows `env_name`.
      return toBinding(await this.request('POST', '/v1/secrets/bindings', {
        sandbox_id: spec.sandbox_id, secret: spec.secret, alias, env_name: alias,
      }));
    },
    /** DELETE /v1/secrets/bindings/:id — revoke one binding. The host zeroizes
     *  the credential on its next lease.
     *
     *  CHECK `.warning` ON THE RESULT. It is set when the revoke landed but the
     *  host rejected the re-pushed egress policy: the sandbox's requests to the
     *  allowed hostname then fail closed until the policy is re-applied
     *  (`sandboxes.setEgressPolicy` / a restart). A truthy `warning` means the
     *  unbind was NOT a clean success. */
    unbind: async (bindingId: string): Promise<SecretBinding> =>
      toBinding(await this.request('DELETE', `/v1/secrets/bindings/${secretPath(bindingId)}`)),
  };

  readonly regions = {
    /** GET /v1/regions — regions with at least one ready host. */
    list: async (): Promise<RegionInfo[]> => this.request('GET', '/v1/regions'),
  };

  readonly health = {
    check: async (): Promise<{ status: string; ts: string; version?: string; commit?: string | null }> => this.request('GET', '/health'),
  };

  /** Identity + role of the current bearer, and where its creates that name no
   *  region land (`create_region`: a sandbox naming no template;
   *  `browser_create_region`: a browser; `image_create_region`: a sandbox from
   *  an image, while the API moves those), each when the API knows. */
  async me(): Promise<{ orgId: string; role: 'admin' | 'org'; userId?: string; orgRole?: 'owner' | 'admin' | 'member'; create_region?: string; browser_create_region?: string; image_create_region?: string }> {
    return this.request('GET', '/v1/me');
  }
}

// ───────────────────────── sandbox handle ─────────────────────────

export interface SandboxInit {
  state?: string;
  name?:  string | null;
  hostId?: string | null;
  /** Host pool it landed in (create's `placed_pool`). */
  placedPool?: string | null;
  /** Ports the create() call already exposed via the inline `expose:` field
   *  on the spawn request. Skips a follow-up POST /v1/sandboxes/:id/expose. */
  exposed?: Array<{ port: number; url: string; token?: string; public: boolean }>;
}

/**
 * The longest an `exec` / `sh` / `runCode` call can actually run.
 *
 * This is the EDGE's budget, not a product choice. The hosted API sits behind a
 * reverse proxy whose `response_header_timeout` is 90 s, itself under the CDN's
 * ~100 s origin ceiling. A request the origin has not answered by then has its
 * response replaced with an HTML error page, so a typed client gets markup and
 * no `code`. Measured against the hosted API: a 30 s command returned in 30.2 s,
 * a 110 s command died at 90.2 s with an HTML 504.
 *
 * A larger `timeoutMs` is not refused — the API accepts it and clamps the
 * command's deadline to this, then reports the clamp on the result
 * (`timeout_ms` / `timeout_ms_clamped`). Nothing that runs inside the budget
 * changes. Past it you get a normal timed-out `ExecResult` instead of an edge
 * error page.
 *
 * Work that genuinely needs longer belongs on `sbx.process.*` — a managed
 * process is started in one short request, outlives it, and is polled for
 * output.
 */
export const MAX_EXEC_TIMEOUT_MS = 85_000;

// `resume: true` on exec/runCode: the API starts a stopped sandbox before the
// call (docs/sandboxes.md#resume-on-call). The start waits up to 60 s on the
// server, so the client's deadline grows by that much.
const RESUME_SLACK_MS = 60_000;
const resumeQuery = (resume?: boolean) => (resume ? '?resume=true' : '');
const resumeSlackMs = (resume?: boolean) => (resume ? RESUME_SLACK_MS : 0);

export class Sandbox {
  public readonly id: string;
  /** Display label set at create (or via .rename()), or null if none. */
  name: string | null;
  /** Host that runs this sandbox — may change on cross-host resume. */
  hostId: string | null;
  /** Host pool the sandbox landed in ('general', or the requested pool e.g.
   *  'fast'). Seeded from create; refreshed by `.refresh()`. null when unknown
   *  (a handle from `connect()` before `.refresh()`). */
  placedPool: string | null;
  /** Ports currently exposed on this handle. Seeded from the create response's
   *  inline `expose:` and kept in sync as you call `.expose()` / `.unexpose()`. */
  private _exposed: Array<{ port: number; url: string; token?: string; public: boolean }>;
  get exposed(): ReadonlyArray<{ port: number; url: string; token?: string; public: boolean }> { return this._exposed; }

  /** Managed processes on this sandbox — start something that keeps running
   *  after the call returns, then read its output by absolute offset:
   *
   *      const p = await sbx.process.start({ cmd: ['npm','run','dev'], cwd: '/app' });
   *      for await (const ev of p.stream()) …
   *      await sbx.process.list();
   *      const again = await sbx.process.get(p.handle);   // reconnect later
   *
   *  Unlike `exec()`, nothing is killed when the RPC returns. Assigned in the
   *  constructor body rather than as a field initializer: parameter properties
   *  (`client`, `id`) are not assigned until the body runs, so an initializer
   *  would capture undefined for both. */
  readonly process: SandboxProcesses;
  /** EXPERIMENTAL: coding agents working in this sandbox. */
  readonly agents: SandboxAgents;

  /** Volumes mounted on this sandbox:
   *
   *      await sbx.volumes.attach('/data', vol);
   *      const r = await sbx.volumes.get('/data').commit();   // durable on return
   *      await sbx.volumes.get('/data').pull();               // take others' commits
   */
  readonly volumes: SandboxVolumes;

  /** The desktop of a sandbox made from the `pt-desktop` template: screenshot, mouse
   *  and keyboard, in the shape computer-use models call them:
   *
   *      const r = await sbx.computer.action({ action: 'left_click', coordinate: [640, 400] });
   *      r.screenshot?.data;   // PNG after the click, base64
   */
  readonly computer: SandboxComputer;

  constructor(public readonly client: Platinum, id: string, init: SandboxInit = {}) {
    this.id = resourceIdSegment(id, 'sandbox id');
    this.name = init.name ?? null;
    this.hostId = init.hostId ?? null;
    this.placedPool = init.placedPool ?? null;
    this._exposed = init.exposed ? [...init.exposed] : [];
    this.process = new SandboxProcesses(client, this.id);
    this.computer = new SandboxComputer(client, this.id);
    this.agents = new SandboxAgents(client, this.id);
    this.volumes = new SandboxVolumes(client, this.id);
  }

  /** Convenience: URL of an exposed port — whether from the inline `expose:` at
   *  create or a later `.expose()` call — or null if that port isn't exposed. */
  exposedUrl(port: number): string | null {
    return this.exposed.find((e) => e.port === port)?.url ?? null;
  }

  // ── lifecycle ──
  async refresh(): Promise<SandboxState> {
    const s = await this.client.sandboxes.get(this.id);
    this.hostId = s.hostId;
    this.name = s.name ?? null;
    if (s.placedPool !== undefined) this.placedPool = s.placedPool ?? null;
    return s;
  }

  /** Block until the sandbox reaches state='running'. */
  async waitRunning(opts?: { timeoutMs?: number; intervalMs?: number }): Promise<SandboxState> {
    return this.waitState('running', opts);
  }

  /** Block until the sandbox reaches `target` (e.g. 'stopped' after .stop()
   *  or .pause()). Throws PlatinumError on a terminal failure state, and when
   *  waiting for 'running' on a sandbox that is settled `stopped` or
   *  `archived` (it will not start on its own: call start() first), and
   *  PlatinumTimeoutError when the deadline expires. The whole wait — each
   *  poll's request included — is bounded by `timeoutMs`; an aborted `signal`
   *  rejects at once with PlatinumConnectionError. Always polls at least
   *  once, even with timeoutMs <= 0. */
  async waitState(
    target: SandboxState['state'] | 'paused',
    opts?: { timeoutMs?: number; intervalMs?: number; signal?: AbortSignal },
  ): Promise<SandboxState> {
    return this._waitUntil(target, Date.now() + (opts?.timeoutMs ?? 30_000), {
      intervalMs: opts?.intervalMs, signal: opts?.signal, pollPastDeadline: true, failFastSettled: true,
    });
  }

  /** The poll loop behind waitState and the waited lifecycle calls. Every GET
   *  is cut at `deadline` (its client timeout is the time left) and by
   *  `signal`, so neither a slow poll nor a caller abort lets the wait run on.
   *  `pollPastDeadline` keeps waitState's "polls at least once" contract; the
   *  lifecycle continuations pass false (the server already held the POST for
   *  the budget) and seed `last` with the POST's state.
   *  @internal */
  async _waitUntil(
    target: SandboxState['state'] | 'paused',
    deadline: number,
    opts: { intervalMs?: number; signal?: AbortSignal; pollPastDeadline?: boolean; last?: { state: string }; failFastSettled?: boolean },
  ): Promise<SandboxState> {
    // A paused sandbox is reported as `stopped` (pause is an alias for stop).
    if (target === 'paused') target = 'stopped';
    const intervalMs = opts.intervalMs ?? 250;
    const signal = opts.signal;
    let last: { state: string } | undefined = opts.last;
    const aborted = (cause?: unknown) =>
      new PlatinumConnectionError(undefined, `sandbox ${this.id}: wait for ${target} aborted by caller`, cause ?? signal?.reason);
    const timeout = () =>
      new PlatinumTimeoutError(last, `sandbox ${this.id}: timeout waiting for ${target} (last: ${last?.state ?? 'unknown'})`);
    let first = true;
    for (;;) {
      if (signal?.aborted) throw aborted();
      const left = deadline - Date.now();
      if (left <= 0 && !(first && opts.pollPastDeadline)) throw timeout();
      first = false;
      let s: SandboxState;
      try {
        // Raced, not just timed out: the request's own timer and the caller
        // signal abort fetch, but a transport that ignores its signal must
        // still not stretch the wait past `deadline` or an abort.
        s = await raceDeadline(
          this.client.request<SandboxState>('GET', `/v1/sandboxes/${resourceIdSegment(this.id, 'sandbox id')}`, undefined, {
            timeoutMs: left > 0 ? Math.min(left, this.client.timeoutMs) : this.client.timeoutMs,
            signal,
          }),
          left > 0 ? left : undefined,
          signal,
        );
      } catch (e) {
        if (signal?.aborted) throw aborted(e);
        // The poll was cut because the wait's budget ran out.
        if ((e === DEADLINE || e instanceof PlatinumTimeoutError) && Date.now() >= deadline) throw timeout();
        throw e;
      }
      this.hostId = s.hostId;
      this.name = s.name ?? null;
      last = s;
      if (s.state === target) return s;
      if (s.state.startsWith('failed') || s.state === 'lost' || s.state === 'deleted') {
        const detail = s.errorMessage ? `: ${s.errorMessage}` : '';
        throw new PlatinumError(0, s, `sandbox ${this.id} entered terminal state: ${s.state}${detail}`, 'terminal_state');
      }
      // A stopped or archived sandbox never becomes running by itself, so
      // polling on would only spin to the deadline.
      if (opts.failFastSettled && target === 'running' && (s.state === 'stopped' || s.state === 'archived')) {
        throw new PlatinumError(0, s, `sandbox ${this.id} is ${s.state}, not starting: call start() before waiting for running`, 'not_running');
      }
      if (Date.now() + intervalMs >= deadline) throw timeout();
      if (!(await abortableSleep(intervalMs, signal))) throw aborted();
    }
  }

  async delete(): Promise<void> { await this.client.sandboxes.delete(this.id); }

  /** Pause the sandbox (alias of stop(): memory and disk are kept) and return
   *  once it has settled. A paused sandbox reports state `stopped`; bring it
   *  back with resume() or start(). */
  async pause(opts?: { waitTimeoutMs?: number }): Promise<void> {
    const waitMs = opts?.waitTimeoutMs ?? 30_000;
    const r = await this.client.request<{ state?: string }>('POST', `/v1/sandboxes/${this.id}/pause`, {}, {
      query: { wait_for_state: 'stopped', wait_timeout_ms: waitMs },
      timeoutMs: waitMs + 30_000,
    });
    if (r?.state !== 'stopped') await this.waitState('stopped', { timeoutMs: waitMs });
  }
  /** Resume a paused sandbox (alias of start(): memory and disk come back) and
   *  return once it is `running`, as pause() returns once it is `stopped`. A
   *  command sent right after resume() reaches a running sandbox instead of a
   *  409 `sandbox_not_running`. One budget covers the server's hold and the
   *  polls after it, as in start(). Restoring an archived sandbox can take
   *  longer than the 30 s default: pass a larger `waitTimeoutMs`. */
  async resume(opts?: { waitTimeoutMs?: number }): Promise<void> {
    const waitMs = opts?.waitTimeoutMs ?? 30_000;
    const startedAt = Date.now();
    const r = await this.client.request<{ state: string }>('POST', `/v1/sandboxes/${this.id}/resume`, {}, {
      query: { wait_for_state: 'running', wait_timeout_ms: waitMs },
      timeoutMs: waitMs + 30_000,
    });
    if (r?.state === 'running') return;
    await this._waitUntil('running', startedAt + waitMs, { intervalMs: WAIT_CONTINUE_INTERVAL_MS, last: r });
  }
  async fork(): Promise<ForkResult> {
    return this.client.request('POST', `/v1/sandboxes/${this.id}/fork`, {});
  }
  /** Take a DISK snapshot. Optional scrub flags wipe secrets before the disk
   *  image is taken (useful when the snapshot will be shared).
   *
   *  Snapshots capture disk state only. RAM and running processes are NOT
   *  captured, so `clone()`/`restore()` cold-boot the snapshot disk and tmpfs
   *  paths like /tmp come back empty. Memory state is preserved only across
   *  `stop()`/`start()` (and their `pause()`/`resume()` aliases).
   *
   *  Even on that memory-preserving path, a nested hypervisor running inside
   *  the sandbox (qemu/KVM, an Android emulator) must be cold-restarted after
   *  a resume: its guest CPU state is not part of what gets restored, and
   *  process-bound transports such as ADB will not recover on their own. */
  async snapshot(opts?: { scrub_env?: string[]; clear_tmp?: boolean; clear_ssh_keys?: boolean }): Promise<SnapshotResult> {
    return this.client.request('POST', `/v1/sandboxes/${this.id}/snapshot`, opts ?? {});
  }
  async archive():  Promise<void> { await this.client.request('POST', `/v1/sandboxes/${this.id}/archive`, {}); }
  /** Set or clear this sandbox's display label. Pass null/'' to clear it (the
   *  id is shown again). Throws PlatinumError(409) if another active sandbox in
   *  the org already uses the name. Returns the updated sandbox state. */
  async rename(name: string | null): Promise<SandboxState> {
    const s = await this.client.request<SandboxState>('PATCH', `/v1/sandboxes/${this.id}`, { name });
    this.name = s.name ?? null;
    return s;
  }
  /** Merge environment variables into this sandbox. A null value REMOVES that
   *  key; keys you do not mention are left untouched.
   *
   *  New commands and processes (exec, processes, runCode) see the change at
   *  once, removals included. Processes already running, and anything started
   *  from the guest's boot environment (services started at boot, terminal
   *  shells), keep the old environment until the sandbox's next cold boot.
   *
   *  Use it to rotate a credential the sandbox holds. Without it a sandbox's
   *  environment was fixed at create for its whole life, so a rotated token
   *  could never reach the guest: every cold boot re-seeded /etc/pt-env from
   *  the create-time values and the guest came back on the old secret.
   *
   *  Values are never echoed back — the response carries key names only. */
  async setEnv(env: Record<string, string | null>): Promise<{ id: string; env_var_keys: string[]; applies: string; detail: string }> {
    return this.client.request('PATCH', `/v1/sandboxes/${this.id}/env`, { env });
  }
  /** Mint an API key confined to this sandbox (scope `sandbox:<id>`): it acts on
   *  this sandbox and its direct children, and creates sandboxes only as its
   *  children. Called with a key that is itself confined to a sandbox, it works
   *  only on that sandbox's direct children, so each level of an agent tree
   *  gets its own, narrower key. Expires in 24 h by default, at most 30 days,
   *  never after the calling key. `token` is returned only here. */
  async createKey(opts?: { name?: string; expiresAt?: string | Date }): Promise<SandboxKeyMinted> {
    const expires_at = opts?.expiresAt instanceof Date ? opts.expiresAt.toISOString() : opts?.expiresAt;
    return this.client.request('POST', `/v1/sandboxes/${this.id}/keys`,
      { ...(opts?.name ? { name: opts.name } : {}), ...(expires_at ? { expires_at } : {}) });
  }
  /** The live keys confined to this sandbox that createKey() minted. */
  async listKeys(): Promise<SandboxKey[]> {
    const r = await this.client.request<{ keys: SandboxKey[] }>('GET', `/v1/sandboxes/${this.id}/keys`);
    return r.keys ?? [];
  }
  /** Revoke one of this sandbox's keys, and every key minted from it. */
  async revokeKey(keyId: string): Promise<{ id: string; revoked: boolean }> {
    return this.client.request('DELETE', `/v1/sandboxes/${this.id}/keys/${encodeURIComponent(keyId)}`);
  }
  /** Whether an inbound request to an exposed port may wake this sandbox while
   *  it is stopped or archived. Off = only start()/resume() bring it back. */
  async setAutoResume(enabled: boolean): Promise<SandboxState> {
    return this.client.request<SandboxState>('PATCH', `/v1/sandboxes/${this.id}`, { auto_resume: enabled });
  }
  async backup():   Promise<{ id: string; backup_state: string }> {
    return this.client.request('POST', `/v1/sandboxes/${this.id}/backup`, {});
  }
  /** Alias of delete() — the name most sandbox users reach for first. */
  async kill(): Promise<void> { await this.delete(); }

  /** POST /:id/stop — stop the VM, keep identity + disk (restart later with
   *  .start()). `waitForStopped` holds the response server-side until the host
   *  confirms. The server caps that hold at 60 s; past it the SDK polls until
   *  `stopped` or `waitTimeoutMs`, then throws PlatinumTimeoutError.
   *  A waited stop carries `memory_saved`: false when the host could save only
   *  the disk (the next start cold-boots it), null when unknown.
   *  `memory: 'discard'` stops without a memory image: the next start
   *  cold-boots the kept disk, for a box whose memory is the problem. */
  async stop(opts?: { waitForStopped?: boolean; waitTimeoutMs?: number; memory?: 'keep' | 'discard' }): Promise<{ id: string; state: string; memory_saved?: boolean | null }> {
    const wait = opts?.waitForStopped || opts?.waitTimeoutMs !== undefined;
    const waitMs = opts?.waitTimeoutMs ?? 30_000;
    const startedAt = Date.now();
    const r = await this.client.request<{ id: string; state: string; memory_saved?: boolean | null }>('POST', `/v1/sandboxes/${this.id}/stop`, opts?.memory ? { memory: opts.memory } : {}, {
      query: wait ? { wait_for_state: 'stopped', wait_timeout_ms: waitMs } : undefined,
      timeoutMs: wait ? waitMs + 30_000 : undefined,
    });
    if (!wait || r?.state === 'stopped') return r;
    const s = await this._waitUntil('stopped', startedAt + waitMs, { intervalMs: WAIT_CONTINUE_INTERVAL_MS, last: r });
    return { ...r, id: s.id ?? this.id, state: s.state, ...(s.memory_saved !== undefined ? { memory_saved: s.memory_saved } : {}) };
  }

  /** POST /:id/start — start a stopped/archived sandbox (also retries a
   *  transiently failed resume). Idempotent: a start already in flight is
   *  joined (202), a running sandbox answers 200. Same wait semantics as
   *  .stop(): a waited start resolves only once `running`, or throws. */
  async start(opts?: { waitForRunning?: boolean; waitTimeoutMs?: number }): Promise<{ id: string; state: string; host_id?: string }> {
    const wait = opts?.waitForRunning || opts?.waitTimeoutMs !== undefined;
    const waitMs = opts?.waitTimeoutMs ?? 30_000;
    const startedAt = Date.now();
    const r = await this.client.request<{ id: string; state: string; host_id?: string }>('POST', `/v1/sandboxes/${this.id}/start`, {}, {
      query: wait ? { wait_for_state: 'running', wait_timeout_ms: waitMs } : undefined,
      timeoutMs: wait ? waitMs + 30_000 : undefined,
    });
    if (!wait || r?.state === 'running') return r;
    const s = await this._waitUntil('running', startedAt + waitMs, { intervalMs: WAIT_CONTINUE_INTERVAL_MS, last: r });
    return { ...r, id: s.id ?? this.id, state: s.state, host_id: s.hostId ?? r?.host_id };
  }

  /** POST /:id/resize — change cpu/ram_mb/disk_gb of a STOPPED sandbox and
   *  cold-boot it at the new size (disk survives; in-memory state does not), or
   *  grow disk_gb of a RUNNING sandbox in place. disk_gb can only grow. */
  async resize(spec: { cpu?: number; ram_mb?: number; disk_gb?: number }): Promise<{ id: string; state: string; cpu: number; ram_mb: number; disk_gb: number; host_id?: string }> {
    return this.client.request('POST', `/v1/sandboxes/${this.id}/resize`, spec);
  }

  /** POST /:id/clone — boot a NEW sandbox from one of this sandbox's
   *  snapshots (latest when snapshotId is omitted). The source keeps running. */
  async clone(opts?: { snapshotId?: string }): Promise<CloneResult> {
    return this.client.request('POST', `/v1/sandboxes/${this.id}/clone`,
      opts?.snapshotId ? { snapshot_id: opts.snapshotId } : {});
  }

  /** GET /:id/snapshots — snapshots taken of this sandbox (newest first). */
  async listSnapshots(): Promise<SandboxSnapshotRow[]> {
    return this.client.request('GET', `/v1/sandboxes/${this.id}/snapshots`);
  }

  /** DELETE /:id/snapshots/:snapId — free the snapshot row + on-host blob. */
  async deleteSnapshot(snapshotId: string): Promise<{ id: string; deleted: boolean }> {
    return this.client.request('DELETE', `/v1/sandboxes/${this.id}/snapshots/${resourceIdSegment(snapshotId, 'sandbox snapshot id')}`);
  }

  /** POST /:id/restore — roll THIS sandbox back to a snapshot (latest when
   *  omitted). Returns state:'resuming'; waitRunning() to block until up. */
  async restore(opts?: { snapshotId?: string }): Promise<{ id: string; snapshot_id: string; state: string }> {
    return this.client.request('POST', `/v1/sandboxes/${this.id}/restore`,
      opts?.snapshotId ? { snapshot_id: opts.snapshotId } : {});
  }

  /** POST /:id/restore-from-backup — rebuild this sandbox from its off-host
   *  backup (409 when no backup exists). */
  async restoreFromBackup(): Promise<{ id: string; state: string; host_id?: string; prev_host_id?: string | null }> {
    return this.client.request('POST', `/v1/sandboxes/${this.id}/restore-from-backup`, {});
  }

  /** One PUT of the whole body (files.write's single-request path). `stream`
   *  asks the API to write the bytes into the sandbox as they arrive (a part:
   *  a scratch file removed on failure; an API without it ignores it). */
  private async putFileOnce(path: string, body: FileBody, opts?: { atomic?: boolean; stream?: boolean; timeoutMs?: number; signal?: AbortSignal }): Promise<void> {
    const route = `/v1/sandboxes/${this.id}/files${opts?.atomic ? '/atomic' : ''}`;
    try {
      await this.client.request('PUT', route, undefined,
        { query: { path, stream: opts?.stream ? 'true' : undefined }, rawBody: body, timeoutMs: opts?.timeoutMs, signal: opts?.signal });
    } catch (e) {
      // The route itself is missing → an older control plane. A genuinely
      // missing sandbox is also a 404, but it carries `sandbox_not_found` and
      // keeps its NotFoundError. Neither may read as a successful write.
      if (opts?.atomic && e instanceof PlatinumError && e.status === 404 && e.code !== 'sandbox_not_found') {
        throw new AtomicReplaceUnsupportedError(e.status, e.body,
          `PUT ${route} → 404: this control plane has no atomic-replace endpoint — `
          + 'upgrade it, or call files.write() without `atomic` and accept an in-place write');
      }
      throw e;
    }
  }

  /**
   * files.write() for a body over one request's limit: each part goes to a
   * hidden file next to `path` (same directory, so the rename stays on one
   * filesystem), up to four at a time, then one exec joins them and removes the
   * parts. A plain write joins in place, so an existing file keeps its inode and
   * mode as a single write does (and, as with a single write, a join that fails
   * part way leaves the file partly written); `atomic` joins into a temp file,
   * flushes it and renames it over `path`, so a failure leaves the old file.
   * The first failed part stops the rest; the parts are removed after any
   * failure, once nothing is still uploading.
   */
  private async writeFileInParts(path: string, body: Exclude<FileBody, string>, size: number, partBytes: number,
    opts?: { atomic?: boolean; timeoutMs?: number; signal?: AbortSignal }, retried = false): Promise<void> {
    const count = Math.ceil(size / partBytes);
    if (count > FILE_WRITE_MAX_PARTS) {
      throw new PlatinumError(413, { code: 'payload_too_large', max_bytes: partBytes * FILE_WRITE_MAX_PARTS },
        `files.write(${path}): ${size} bytes would take ${count} parts of ${partBytes} bytes; the most is ${FILE_WRITE_MAX_PARTS}`,
        'payload_too_large');
    }
    const dir = path.slice(0, path.lastIndexOf('/') + 1);
    const tag = Array.from(globalThis.crypto.getRandomValues(new Uint8Array(6)), (b) => b.toString(16).padStart(2, '0')).join('');
    const parts = Array.from({ length: count }, (_, i) => `${dir}.pt-part-${tag}-${i}`);
    const joined = `${dir}.pt-part-${tag}-all`;
    const removeParts = async () => {
      await this.exec(['rm', '-f', '--', ...parts, joined], { timeoutMs: 60_000 }).catch(() => undefined);
    };
    let next = 0;
    let stop = false;
    let failure: unknown;
    let smallerLimit: number | null = null;
    const upload = async (): Promise<void> => {
      while (!stop && next < count) {
        const i = next++;
        const start = i * partBytes;
        try {
          // A part is a scratch file removed on any failure, so the API may write
          // it into the sandbox while it uploads instead of after (stream=true):
          // the part costs its upload's time, not the upload plus the copy.
          await this.putFileOnce(parts[i], fileBodySlice(body, start, Math.min(size, start + partBytes)),
            { stream: true, timeoutMs: opts?.timeoutMs, signal: opts?.signal });
        } catch (e) {
          if (stop) return;
          stop = true;
          const limit = writeLimitFrom(e);
          if (limit !== null && limit < partBytes && !retried) smallerLimit = limit;
          else failure = e;
          return;
        }
      }
    };
    // Every worker settles before anything is removed: a part still uploading
    // when the parts are removed would be left behind.
    await Promise.all(Array.from({ length: Math.min(FILE_WRITE_PARTS_IN_FLIGHT, count) }, upload));
    if (stop) {
      await removeParts();
      if (smallerLimit !== null) return this.writeFileInParts(path, body, size, smallerLimit, opts, true);
      throw failure;
    }
    const argv = opts?.atomic
      ? ['sh', '-c', JOIN_PARTS_ATOMIC_SH, 'sh', path, joined, ...parts]
      : ['sh', '-c', JOIN_PARTS_SH, 'sh', path, ...parts];
    let r: ExecResult;
    try {
      r = await this.exec(argv, { timeoutMs: MAX_EXEC_TIMEOUT_MS, signal: opts?.signal });
    } catch (e) {
      await removeParts();
      throw e;
    }
    if (r.exit_code !== 0) {
      await removeParts();
      throw new PlatinumError(500, { stderr: r.stderr, exit_code: r.exit_code },
        `files.write(${path}): joining ${count} parts failed (exit ${r.exit_code}): ${r.stderr.slice(0, 300)}`, 'file_write_join_failed');
    }
  }

  // ── exec / run-code ──
  /** Run a command. Pass argv (`['ls','-la']`, direct execve) or a plain
   *  string (`'echo hi && ls'`, wrapped in sh -c by the API). `resume: true`
   *  starts a stopped or archived sandbox first (`?resume=true`), instead of
   *  the API answering 409 sandbox_not_running. */
  async exec(cmd: string | string[], opts?: { timeoutMs?: number; signal?: AbortSignal; resume?: boolean }): Promise<ExecResult> {
    const timeoutMs = opts?.timeoutMs ?? 30_000;
    // Sent as asked. A `timeoutMs` above MAX_EXEC_TIMEOUT_MS is clamped by the
    // API, which says so on the response — refusing it here would break callers
    // whose commands finish well inside the budget anyway.
    const r = await this.client.request<{ result?: { stdout?: string; stderr?: string; exit_code?: number; error?: string }; error?: string; timeout_ms?: number; timeout_ms_clamped?: boolean }>(
      'POST', `/v1/sandboxes/${this.id}/exec${resumeQuery(opts?.resume)}`,
      { cmd, timeout_ms: timeoutMs },
      // Client deadline sits comfortably above the server's own guest timeout
      // + queued-path hold so the server always answers first. `signal` (if the
      // caller passed one) can cancel the wait independently of the timer.
      { timeoutMs: timeoutMs + 10_000 + resumeSlackMs(opts?.resume), signal: opts?.signal },
    );
    if (r.error) throw new PlatinumError(0, r, r.error, 'exec_failed');
    const rr = r.result ?? {};
    return new ExecResult(rr.stdout ?? '', rr.stderr ?? '', rr.exit_code ?? 0, rr.error,
      undefined, undefined, r.timeout_ms, r.timeout_ms_clamped);
  }
  /** Wrap a shell script — sugar for exec(['sh','-c', script]). */
  async sh(script: string, opts?: { timeoutMs?: number; signal?: AbortSignal; resume?: boolean }): Promise<ExecResult> {
    return this.exec(['sh', '-c', script], opts);
  }
  /** POST /v1/sandboxes/:id/run-code — run a snippet. When `lang` is omitted
   *  the sandbox's create-time `language` applies (server default: python). */
  /** With `context`, it runs in that named Python interpreter, which keeps
   *  variables, imports and loaded data from one call to the next, and the
   *  result carries `results` and `exception`. `reset` starts the context
   *  fresh first. */
  async runCode(code: string, opts?: { lang?: ExecLang; timeoutMs?: number; signal?: AbortSignal; resume?: boolean; context?: string; reset?: boolean }): Promise<ExecResult> {
    const timeoutMs = opts?.timeoutMs ?? 30_000;
    // Sent as asked; see exec() above for why an over-budget value is not
    // refused here.
    // `lang: undefined` is dropped by JSON.stringify → server-side fallback applies.
    const r = await this.client.request<{ stdout?: string; stderr?: string; exit_code?: number; error?: string; duration_ms?: number; lang?: string; timeout_ms?: number; timeout_ms_clamped?: boolean; results?: CellResult[]; exception?: CellException | null; context_started?: boolean; timed_out?: boolean }>(
      'POST', `/v1/sandboxes/${this.id}/run-code${resumeQuery(opts?.resume)}`,
      { code, lang: opts?.lang, timeout_ms: timeoutMs, context: opts?.context, ...(opts?.reset ? { reset: true } : {}) },
      { timeoutMs: timeoutMs + 10_000 + resumeSlackMs(opts?.resume), signal: opts?.signal },
    );
    return new ExecResult(r.stdout ?? '', r.stderr ?? '', r.exit_code ?? 0, r.error, r.duration_ms, r.lang,
      r.timeout_ms, r.timeout_ms_clamped, r.results, r.exception, r.context_started, r.timed_out);
  }

  // ── networking ──
  /** POST /:id/expose — publish a port through the edge proxy. Default is a
   *  private HMAC-token URL; `public: true` skips the token. `ttlSeconds`
   *  bounds how long the signed URL stays valid. `protocol: 'tcp'` publishes a
   *  raw TCP port (a game server, a database) at `host:public_port` instead;
   *  a tcp exposure is always public. `proxyProtocol: true` (tcp only) hands
   *  the guest a PROXY v1 line with the client address. `direct: true` (tcp
   *  only) also opens the port on the sandbox's host, returned as `direct_url`:
   *  one hop for latency-sensitive clients such as games. */
  async expose(port: number, opts?: { public?: boolean; ttlSeconds?: number; protocol?: 'http' | 'tcp'; proxyProtocol?: boolean; direct?: boolean }): Promise<ExposeResult> {
    const body: Record<string, unknown> = { port };
    if (opts?.public !== undefined) body.public = opts.public;
    if (opts?.ttlSeconds !== undefined) body.ttl_seconds = opts.ttlSeconds;
    if (opts?.protocol !== undefined) body.protocol = opts.protocol;
    if (opts?.proxyProtocol !== undefined) body.proxy_protocol = opts.proxyProtocol;
    if (opts?.direct !== undefined) body.direct = opts.direct;
    const res = await this.client.request<ExposeResult>('POST', `/v1/sandboxes/${this.id}/expose`, body);
    // keep the local cache (and exposedUrl()) in sync with this post-create expose
    const entry = { port, url: res.url, token: res.token, public: res.token === undefined };
    const i = this._exposed.findIndex((e) => e.port === port);
    if (i >= 0) this._exposed[i] = entry; else this._exposed.push(entry);
    return res;
  }
  async unexpose(port: number): Promise<void> {
    await this.client.request('DELETE', `/v1/sandboxes/${this.id}/expose/${portSegment(port)}`);
    this._exposed = this._exposed.filter((e) => e.port !== port);
  }
  /** POST /:id/expose/revoke — kill ONE leaked preview token without tearing
   *  down the port (other clients' tokens keep working). */
  async revokeExposeToken(token: string, reason?: string): Promise<{ ok: boolean }> {
    return this.client.request('POST', `/v1/sandboxes/${this.id}/expose/revoke`,
      reason !== undefined ? { token, reason } : { token });
  }
  /** POST /:id/egress-policy — outbound network policy (nftables on the host).
   *  mode names the LIST's role, not the default verdict:
   *  'allow' → listed CIDRs are BLOCKED, everything else allowed (deny-list);
   *  'deny'  → listed CIDRs are ALLOWED, everything else blocked (allow-list).
   *  Kill all egress: {mode:'deny', cidrs:[]} or {mode:'allow', cidrs:['0.0.0.0/0']}. */
  async setEgressPolicy(policy: { mode: 'allow' | 'deny'; cidrs: string[] }): Promise<{ ok: boolean; mode: string; cidrs: string[] }> {
    return this.client.request('POST', `/v1/sandboxes/${this.id}/egress-policy`, policy);
  }
  /** POST /:id/network — replace this sandbox's egress policy in place, no
   *  restart.
   *
   *  REPLACE, not merge: the argument is the complete new policy, and
   *  `updateNetwork({})` clears every rule. Merging would make "lock this down"
   *  depend on whatever was set before, which is the wrong default for a
   *  security control.
   *
   *      await sbx.updateNetwork({ allowInternetAccess: false });
   *      await sbx.updateNetwork({
   *        denyOut: ({ allTraffic }) => [allTraffic],
   *        allowOut: ['api.example.com'],
   *      });
   */
  async updateNetwork(net: NetworkConfig = {}): Promise<NetworkView & { ok: boolean }> {
    return this.client.request('POST', `/v1/sandboxes/${this.id}/network`, serializeNetwork(net) ?? {});
  }
  /** GET /:id/network — the policy currently in force (or `pending: true`:
   *  stored while stopped, applied at the next start). */
  async getNetwork(): Promise<NetworkView> {
    return this.client.request('GET', `/v1/sandboxes/${this.id}/network`);
  }
  /** GET /:id/network/blocked — the egress this sandbox's policy denied:
   *  proxy refusals by name, firewall drops by address, DNS refusals by name.
   *  Held in the host's memory, so a sandbox that is not running answers
   *  `live: false` with no entries. */
  async getBlockedConnections(): Promise<BlockedConnections> {
    return this.client.request('GET', `/v1/sandboxes/${this.id}/network/blocked`);
  }
  /** POST /:id/ssh-keys — replace /root/.ssh/authorized_keys with these keys. */
  async addSshKeys(keys: string[]): Promise<{ ok: boolean; count: number }> {
    return this.client.request('POST', `/v1/sandboxes/${this.id}/ssh-keys`, { keys });
  }

  // ── org secrets attached to THIS sandbox ──
  //
  // `client.secrets` is the org's credential inventory; this is the wiring on
  // one box. Both are live and neither replaces the other — bind()/unbind()
  // are keyed on a binding id, these are keyed on the alias you chose.
  readonly secrets = {
    /** GET /:id/secrets — what this box can spend, and whether it is live yet.
     *
     *  Descriptors only: no value, no placeholder, not even a redaction marker
     *  standing in for one. Readable with a `sandbox:<id>` key, so an agent
     *  INSIDE the box can find out whether its credential is armed and for
     *  which host — the alternative is debugging a 503 with no information.
     *
     *      const s = await sbx.secrets.list();
     *      if (s.state !== 'armed') …   // 'arming' → retry; 'unavailable' → fix something
     */
    list: async (): Promise<SandboxSecrets> =>
      toSandboxSecrets(await this.client.request('GET', `/v1/sandboxes/${this.id}/secrets`)),

    /** PUT /:id/secrets — make the attached set be EXACTLY this.
     *
     *  Declarative, so re-sending an unchanged set is genuinely a no-op: the
     *  diff is computed on (secret, alias, header) server-side, in one
     *  transaction, and an entry that did not change keeps its row rather than
     *  being re-minted — which would disarm and re-arm every credential on the
     *  box on every deploy. `set([])` detaches everything.
     *
     *      await sbx.secrets.set(['search-api', { secret: 'openai', header: 'authorization' }]);
     *
     *  Needs `secrets:use`; a `sandbox:<id>` key cannot do this, which is what
     *  stops a box arming itself. */
    set: async (secrets: readonly SecretAttach[]): Promise<SandboxSecrets> =>
      toSandboxSecrets(await this.client.request('PUT', `/v1/sandboxes/${this.id}/secrets`,
        { secrets: serializeAttachList(secrets) ?? [] })),

    /** DELETE /:id/secrets/:alias — drop one, by the key you gave it.
     *
     *  CHECK `.warning` ON THE RESULT, exactly as with `secrets.unbind()`: the
     *  revoke always lands, but a host that refuses the re-pushed egress policy
     *  leaves this sandbox's requests to that hostname failing CLOSED. */
    detach: async (alias: string): Promise<SandboxSecrets> =>
      toSandboxSecrets(await this.client.request(
        'DELETE', `/v1/sandboxes/${this.id}/secrets/${secretPath(alias)}`)),
  };

  // ── observability ──
  /** GET /:id/metrics — allocated resources + live cpu/mem/disk utilisation
   *  (live values are null until the first heartbeat sample, ~30 s after start). */
  async metrics(): Promise<SandboxMetrics> {
    return this.client.request('GET', `/v1/sandboxes/${this.id}/metrics`);
  }
  /** GET /:id/events — what happened to this sandbox (failed starts, retries,
   *  disk pressure, ...), newest first. `limit` defaults to 50 (max 200);
   *  `before` is the previous page's `next_cursor`. */
  async events(opts?: { limit?: number; before?: string }): Promise<SandboxEventsPage> {
    return this.client.request('GET', `/v1/sandboxes/${this.id}/events`, undefined,
      { query: { limit: opts?.limit, before: opts?.before } });
  }
  /** GET /:id/usage — cumulative billed usage (cpu-hours, ram-gb-hours, cost)
   *  plus live utilisation; `sinceMs` bounds the window (epoch millis). */
  async usage(opts?: { sinceMs?: number }): Promise<Record<string, unknown>> {
    return this.client.request('GET', `/v1/sandboxes/${this.id}/usage`, undefined,
      { query: { since_ms: opts?.sinceMs } });
  }

  // ── files (vsock — small reads/writes anywhere in the guest FS) ──
  readonly files = {
    read:  async (path: string, opts?: { timeoutMs?: number; signal?: AbortSignal }): Promise<Uint8Array> => {
      // Own the timeout here so it spans BOTH the fetch AND the arrayBuffer()
      // body read — request()'s own timer would be cleared the moment it handed
      // the Response back, leaving a stalled body to hang forever.
      const timeoutMs = opts?.timeoutMs ?? this.client.timeoutMs;
      const ctl = new AbortController();
      let timedOut = false;
      const timer = setTimeout(() => { timedOut = true; ctl.abort(); }, timeoutMs);
      const sig = opts?.signal;
      const onAbort = () => ctl.abort();
      if (sig) { if (sig.aborted) ctl.abort(); else sig.addEventListener('abort', onAbort); }
      try {
        const res = await this.client.request<Response>('GET', `/v1/sandboxes/${this.id}/files`, undefined,
          { query: { path }, rawResponse: true, signal: ctl.signal });
        if (!res.ok) {
          const text = await res.text();
          throw errorFromResponse('GET', `/v1/sandboxes/${this.id}/files?path=${path}`, res.status, safeParse(text) ?? text);
        }
        return new Uint8Array(await res.arrayBuffer());
      } catch (e) {
        if (timedOut) throw new PlatinumTimeoutError(undefined, `GET /v1/sandboxes/${this.id}/files timed out after ${timeoutMs}ms while reading the response body`);
        if (e instanceof PlatinumError) throw e;   // HTTP error or an already-typed transport error
        throw new PlatinumConnectionError(undefined, `GET /v1/sandboxes/${this.id}/files failed: ${e instanceof Error ? e.message : String(e)}`, e);
      } finally {
        clearTimeout(timer);
        if (sig) sig.removeEventListener('abort', onAbort);
      }
    },
    /** GET /:id/files (ranged) — read only the byte window [offset, offset+length)
     *  instead of the whole file. Returns the bytes, the file's total size, and
     *  whether the window reached EOF. `read()` (whole file) is unchanged; use this
     *  to page through large files without transferring them in full. */
    readRange: async (path: string, opts: { offset: number; length: number; timeoutMs?: number; signal?: AbortSignal }): Promise<{ data: Uint8Array; totalBytes: number; eof: boolean }> => {
      const res = await this.client.request<Response>('GET', `/v1/sandboxes/${this.id}/files`, undefined,
        { query: { path, offset: opts.offset, limit: opts.length }, rawResponse: true, timeoutMs: opts.timeoutMs, signal: opts.signal });
      if (!res.ok) {
        const text = await res.text();
        throw errorFromResponse('GET', `/v1/sandboxes/${this.id}/files?path=${path}`, res.status, safeParse(text) ?? text);
      }
      const data = new Uint8Array(await res.arrayBuffer());
      const totalHdr = res.headers?.get?.('x-total-bytes');
      const totalBytes = totalHdr != null && /^\d+$/.test(totalHdr) ? parseInt(totalHdr, 10) : opts.offset + data.byteLength;
      const eofHdr = res.headers?.get?.('x-pt-eof');
      const eof = eofHdr != null ? eofHdr === 'true' : opts.offset + data.byteLength >= totalBytes;
      return { data, totalBytes, eof };
    },
    /** PUT /:id/files — write `body` to `path`.
     *
     *  `atomic: true` goes to a DIFFERENT endpoint (`PUT /:id/files/atomic`),
     *  where the guest streams the bytes into a sibling temp file, fsyncs it and
     *  renames it over the destination. A concurrent reader then sees the whole
     *  old file or the whole new one, never the zero-length window a plain write
     *  opens, and two writers to one path cannot tear each other's bytes.
     *
     *  The separate endpoint IS the guarantee, not an implementation detail: a
     *  query flag would be ignored by a control plane that predates it, which
     *  would then do the in-place write and answer 200 — and nothing the caller
     *  checked afterwards could undo it. A missing route is a 404, surfaced here
     *  as `AtomicReplaceUnsupportedError`. A control plane that HAS the route
     *  but a sandbox whose in-VM agent predates the guest verb throws
     *  `ConflictError` with code `atomic_write_unsupported` — rebuild that
     *  template.
     *
     *  It is not the default because it swaps the inode: a symlink at `path`
     *  becomes a regular file, hard links keep the old bytes, and the old
     *  file's ownership and mode are not inherited.
     *
     *  Any size: a body over `FILE_WRITE_PART_BYTES` (64 MiB; the edge refuses a
     *  request over 100 MB), or over a control plane's own per-write limit (its
     *  413 states `max_bytes`), goes up in parts to hidden siblings of `path`
     *  and one exec joins them. `atomic` still holds: the parts are joined into
     *  a temp file that is flushed and renamed over `path`. */
    write: async (path: string, body: Uint8Array | string | ArrayBuffer | Blob, opts?: { atomic?: boolean; timeoutMs?: number; signal?: AbortSignal }): Promise<void> => {
      const sized = sizedFileBody(body);
      if (sized.size > FILE_WRITE_PART_BYTES) {
        return this.writeFileInParts(path, sized.body as Exclude<FileBody, string>, sized.size, FILE_WRITE_PART_BYTES, opts);
      }
      try {
        await this.putFileOnce(path, sized.body, opts);
      } catch (e) {
        // A control plane whose per-write limit is below this body says so: send it in parts of that size.
        const limit = writeLimitFrom(e);
        if (limit === null || limit >= sized.size) throw e;
        const bytes = typeof sized.body === 'string' ? new TextEncoder().encode(sized.body) : sized.body;
        const size = typeof sized.body === 'string' ? (bytes as Uint8Array).byteLength : sized.size;
        return this.writeFileInParts(path, bytes, size, limit, opts);
      }
    },
    /** `write(path, body, { atomic: true })`, named for what it guarantees.
     *
     *  Not to be confused with `replace(path, find, replace)` below, which is an
     *  in-place `sed -E` find/replace across many files. */
    replaceFile: async (path: string, body: Uint8Array | string | ArrayBuffer | Blob, opts?: { timeoutMs?: number; signal?: AbortSignal }): Promise<void> => {
      await this.files.write(path, body, { ...opts, atomic: true });
    },
    delete: async (path: string, opts?: { recurse?: boolean }): Promise<void> => {
      await this.client.request('DELETE', `/v1/sandboxes/${this.id}/files`, undefined,
        { query: { path, recurse: opts?.recurse ? 'true' : undefined } });
    },
    /** stat() that answers false instead of throwing NotFoundError. */
    exists: async (path: string): Promise<boolean> => {
      try {
        await this.client.request('GET', `/v1/sandboxes/${this.id}/files/stat`, undefined, { query: { path } });
        return true;
      } catch (e) {
        if (e instanceof PlatinumError && e.status === 404) return false;
        throw e;
      }
    },
    /** GET /:id/files/find — filenames under `path` matching a glob
     *  (whatever `find -name` accepts). Returns matched paths. */
    find: async (path: string, pattern: string, opts?: { max?: number }): Promise<string[]> => {
      const r = await this.client.request<{ ok: boolean; matches: string[]; error?: string }>(
        'GET', `/v1/sandboxes/${this.id}/files/find`, undefined,
        { query: { path, pattern, max: opts?.max } });
      return r.matches ?? [];
    },
    /** GET /:id/files/grep — recursive content search. Returns one
     *  `file:line:content` string per match. */
    grep: async (path: string, pattern: string, opts?: { max?: number }): Promise<string[]> => {
      const r = await this.client.request<{ ok: boolean; lines: string[]; error?: string }>(
        'GET', `/v1/sandboxes/${this.id}/files/grep`, undefined,
        { query: { path, pattern, max: opts?.max } });
      return r.lines ?? [];
    },
    /** POST /:id/files/replace — in-place sed -E find/replace across files
     *  under `path` (glob restricts which files, default '*'). */
    replace: async (path: string, find: string, replace: string, opts?: { glob?: string }): Promise<{ ok: boolean; stdout: string; stderr: string }> => {
      return this.client.request('POST', `/v1/sandboxes/${this.id}/files/replace`,
        { path, find, replace, glob: opts?.glob ?? '*' });
    },
    /** GET /:id/files/watch — stream file-change events under `path` as an
     *  async iterator. Yields {event, data} where event is
     *  'ready' | 'change' | 'heartbeat'; 'change' data is
     *  {ts, type: 'file'|'dir'|'link'|'other', path}. Ends after
     *  maxSeconds (default 300). Break out of the loop to stop early.
     *
     *    for await (const ev of sbx.files.watch('/workspace', { maxSeconds: 60 })) {
     *      if (ev.event === 'change') console.log(ev.data.path);
     *    }
     */
    watch: (path: string, opts?: { intervalMs?: number; maxSeconds?: number; signal?: AbortSignal }) =>
      this._watchFiles(path, opts),
    list:  async (path: string): Promise<Array<{ name: string; size: number; mode: number; is_dir: boolean }>> => {
      // The API returns { ok, entries } (entries omitted when the dir is empty),
      // NOT a bare array — unwrap it so callers can iterate the result directly.
      const r = await this.client.request<{ ok: boolean; entries?: Array<{ name: string; size: number; mode: number; is_dir: boolean }>; error?: string }>(
        'GET', `/v1/sandboxes/${this.id}/files/list`, undefined, { query: { path } });
      if (r && r.ok === false) throw new PlatinumError(0, r, (r as { error?: string }).error || `files.list ${path} failed`);
      return r?.entries ?? [];
    },
    stat:  async (path: string): Promise<{ size: number; mode: number; mtime?: number; is_dir?: boolean; ok?: boolean; exit_code?: number }> =>
      this.client.request('GET', `/v1/sandboxes/${this.id}/files/stat`, undefined, { query: { path } }),
    mkdir: async (path: string): Promise<void> => {
      await this.client.request('POST', `/v1/sandboxes/${this.id}/files/mkdir`, undefined, { query: { path } });
    },
  };

  /** SSE reader behind files.watch(). */
  private async *_watchFiles(path: string, opts?: { intervalMs?: number; maxSeconds?: number; signal?: AbortSignal }): AsyncGenerator<WatchEvent, void, unknown> {
    const maxSeconds = opts?.maxSeconds ?? 300;
    const watchPath = `/v1/sandboxes/${this.id}/files/watch`;
    // Own the deadline so it spans BOTH the fetch AND the whole reader loop —
    // request()'s timer would be cleared the moment it handed the Response back,
    // leaving a stalled stream to hang forever. A caller signal ends the
    // generator cleanly (return, not throw).
    const ctl = new AbortController();
    let timedOut = false;
    let abortedByCaller = false;
    const timer = setTimeout(() => { timedOut = true; ctl.abort(); }, (maxSeconds + 30) * 1000);
    const sig = opts?.signal;
    const onAbort = () => { abortedByCaller = true; ctl.abort(); };
    if (sig) { if (sig.aborted) onAbort(); else sig.addEventListener('abort', onAbort); }
    try {
      const res = await this.client.request<Response>('GET', watchPath, undefined, {
        query: { path, interval_ms: opts?.intervalMs, max_seconds: maxSeconds },
        rawResponse: true,
        signal: ctl.signal,
      });
      if (!res.ok) {
        const text = await res.text();
        throw errorFromResponse('GET', watchPath, res.status, safeParse(text) ?? text);
      }
      const reader = res.body?.getReader();
      if (!reader) throw new PlatinumError(0, undefined, 'files.watch: response has no body stream', 'no_stream');
      const decoder = new TextDecoder();
      let buf = '';
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          buf += decoder.decode(value, { stream: true });
          let idx: number;
          while ((idx = buf.indexOf('\n\n')) !== -1) {
            const chunk = buf.slice(0, idx);
            buf = buf.slice(idx + 2);
            let event = 'message';
            let data = '';
            for (const line of chunk.split('\n')) {
              if (line.startsWith('event:')) event = line.slice(6).trim();
              else if (line.startsWith('data:')) data += (data ? '\n' : '') + line.slice(5).trim();
            }
            if (event === 'error') throw new PlatinumError(0, data, `files.watch: ${data}`, 'watch_error');
            if (event === 'change') {
              let parsed: WatchEvent['data'];
              try { parsed = JSON.parse(data); } catch { continue; }
              yield { event: 'change', data: parsed as { ts: number; type: 'file' | 'dir' | 'link' | 'other'; path: string } };
            } else if (event === 'ready' || event === 'heartbeat') {
              yield { event, data };
            }
          }
        }
      } finally {
        reader.cancel().catch(() => {});
      }
    } catch (e) {
      // A caller abort ends the stream cleanly; our own timer surfaces as a
      // timeout; everything else propagates as-is.
      if (abortedByCaller) return;
      if (timedOut) throw new PlatinumTimeoutError(undefined, `files.watch timed out after ${(maxSeconds + 30)}s (client-side)`);
      throw e;
    } finally {
      clearTimeout(timer);
      if (sig) sig.removeEventListener('abort', onAbort);
    }
  }
}

// ───────────────────────── helpers ─────────────────────────

function sleep(ms: number) { return new Promise((r) => setTimeout(r, ms)); }

const DEADLINE = Symbol('deadline');

/** Settle with `p`, or reject with DEADLINE after `ms` (if given) or with the
 *  signal's reason once it aborts — whichever comes first. A late rejection of
 *  `p` is swallowed so it never surfaces as unhandled. */
function raceDeadline<T>(p: Promise<T>, ms: number | undefined, signal?: AbortSignal): Promise<T> {
  if (ms === undefined && !signal) return p;
  return new Promise<T>((resolve, reject) => {
    let t: ReturnType<typeof setTimeout> | undefined;
    const onAbort = () => { done(); reject(signal?.reason); };
    const done = () => { if (t) clearTimeout(t); signal?.removeEventListener('abort', onAbort); };
    p.then((v) => { done(); resolve(v); }, (e) => { done(); reject(e); });
    if (ms !== undefined) t = setTimeout(() => { done(); reject(DEADLINE); }, ms);
    if (signal) {
      if (signal.aborted) { onAbort(); return; }
      signal.addEventListener('abort', onAbort, { once: true });
    }
  });
}

/** Sleep `ms`, cut short by `signal`: resolves true after the full sleep,
 *  false as soon as the signal aborts. */
function abortableSleep(ms: number, signal?: AbortSignal): Promise<boolean> {
  if (!signal) return sleep(ms).then(() => true);
  if (signal.aborted) return Promise.resolve(false);
  return new Promise((resolve) => {
    const onAbort = () => { clearTimeout(t); resolve(false); };
    const t = setTimeout(() => { signal.removeEventListener('abort', onAbort); resolve(true); }, ms);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

// Poll cadence once a server-side wait (`?wait_for_state=`, capped at 60 s by
// the API) has returned before the target state. Polls GET rather than
// re-issuing the POST: a create cannot be re-sent, and re-sending /start after
// a failure would start the sandbox again.
const WAIT_CONTINUE_INTERVAL_MS = 1_000;

/**
 * The largest file body files.write() sends in one request. The edge in front
 * of the API refuses a request body over 100 MB with an HTML 413 that never
 * reaches the API, so a larger write goes up in parts of this size and the
 * guest joins them. A control plane whose per-write limit is lower answers 413
 * with `max_bytes`, and the write is redone in parts of that size.
 */
export const FILE_WRITE_PART_BYTES = 64 * 1024 * 1024;
const FILE_WRITE_PARTS_IN_FLIGHT = 4;
/** The most parts one files.write() sends: 16 GiB at 64 MiB each. */
const FILE_WRITE_MAX_PARTS = 256;

type FileBody = Uint8Array | string | ArrayBuffer | Blob;

/** The body's size in bytes, encoding a string only when it might exceed one part. */
function sizedFileBody(body: FileBody): { body: FileBody; size: number } {
  if (typeof body === 'string') {
    // UTF-8 is at most 3 bytes per UTF-16 unit: a short string fits one part unencoded.
    if (body.length * 3 <= FILE_WRITE_PART_BYTES) return { body, size: body.length * 3 };
    const bytes = new TextEncoder().encode(body);
    return { body: bytes, size: bytes.byteLength };
  }
  if (body instanceof Uint8Array) return { body, size: body.byteLength };
  if (body instanceof ArrayBuffer) return { body, size: body.byteLength };
  return { body, size: (body as Blob).size };
}

function fileBodySlice(body: Exclude<FileBody, string>, start: number, end: number): Uint8Array | Blob {
  if (body instanceof Uint8Array) return body.subarray(start, end);
  if (body instanceof ArrayBuffer) return new Uint8Array(body, start, end - start);
  return (body as Blob).slice(start, end);
}

/** The per-write limit a 413 from the API states (`max_bytes`), or null (the edge's HTML 413 states none). */
function writeLimitFrom(e: unknown): number | null {
  if (!(e instanceof PlatinumError) || e.status !== 413) return null;
  const max = (e.body as { max_bytes?: unknown } | null)?.max_bytes;
  return typeof max === 'number' && Number.isSafeInteger(max) && max > 0 ? max : null;
}

/** Joins the parts into the destination in place: an existing file keeps its inode and mode. Every
 *  part must exist first, so a join missing one never touches the destination. The parts are
 *  removed whatever happens. */
const JOIN_PARTS_SH = 'd=$1; shift; rc=0; for p in "$@"; do [ -f "$p" ] || { echo "missing part $p" >&2; rc=3; }; done; [ $rc = 0 ] && { cat -- "$@" > "$d"; rc=$?; }; rm -f -- "$@"; exit $rc';
/** Joins the parts into a sibling temp file, flushes it and renames it over the destination. */
const JOIN_PARTS_ATOMIC_SH = 'd=$1; t=$2; shift 2; rc=0; for p in "$@"; do [ -f "$p" ] || { echo "missing part $p" >&2; rc=3; }; done; [ $rc = 0 ] && { cat -- "$@" > "$t" && sync -- "$t" && mv -f -- "$t" "$d"; rc=$?; }; rm -f -- "$@" "$t"; exit $rc';
function safeParse(s: string) { try { return JSON.parse(s); } catch { return undefined; } }

// Declarative image / template builder (E2B Template parity).
export { Template } from './template.js';
export type { BuildStep, BuildOpts, BuildResult } from './template.js';

// Generated OpenAPI types, sourced from apps/api/openapi.json (regenerate with
// `bun run gen`). Import these for exact request/response shapes straight off
// the spec — e.g. `Schemas['SandboxState']`, `Schemas['ExecResult']`.
export type { components as Schemas, paths as ApiPaths, operations as ApiOperations } from './generated/schema.js';

export { manifestFromWrangler, parseJsonc } from './workers.js';
export type { WranglerConfig, WorkerManifestInput } from './workers.js';
export type Worker = { name: string; script_name: string | null; version: string | null; prefix?: string | null; cells: number | Array<{ id: string; state: string }> };
export type WorkerVersion = { name: string; script_name: string; version: string; prefix: string; bytes: number };
export type WorkerActivation = { name: string; script_name: string; version: string; cells: Array<{ id: string; state: string }>; restart_required: boolean };
export type WorkerStorageCredentials = { worker: string; access_key_id: string; secret_access_key: string; region: string; endpoint: string; bucket: string; expires_at: string };
