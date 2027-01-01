import { z } from 'zod';
import { and, eq, inArray, isNull, sql as sqlExpr } from 'drizzle-orm';
import { egressCidr } from './egressCidr';
import { orgSecrets, sandboxSecretBindings } from '../orgSecrets/schema';
import { isPlaceholder } from '../orgSecrets/placeholder';
import {
  configuredResidentialProviders, RESIDENTIAL_DEFAULT_BYPASS, ResidentialProxyUnavailable, residentialProxyConfigured, ResidentialTargetingUnsupported,
} from '../residentialProxy';
import { normalizeTarget, ResidentialTargetInvalid, targetFields, targetingRefusal, targetOf } from '../residentialTargeting';
import { isoCountryProblem } from '../isoCountry';
import { publicApiUrl } from '../publicUrl';

// Per-sandbox network policy — the E2B-shaped surface (allow_out / deny_out /
// rules / allow_internet_access) normalized into ONE canonical wire shape the
// host-agent enforces.
//
// Everything in this file is a security boundary. A value that survives it
// reaches one of exactly two places, both dangerous:
//   1. `nft ... ip daddr <cidr> ...` in host-agent argv, as root (see
//      ./egressCidr for that half — reused here unchanged).
//   2. An HTTP request header the host's egress proxy writes onto the wire on
//      the tenant's behalf (transforms). A CR or LF there is request smuggling.
// So: strict allowlisted charsets, hard caps, and a denylist for the headers
// that control message framing.
//
// ── Model ───────────────────────────────────────────────────────────────────
// E2B's model has BOTH lists live at once and "allow rules always take
// precedence over deny rules". nft is first-match-wins, so that maps directly
// onto an ordered chain: allow-accepts first, then deny-drops, then fallthrough
// (accept). Absent any rule, egress is open — which is also E2B's default.
//
// Platinum's ORIGINAL surface (POST /:id/egress-policy {mode, cidrs}) is a
// strict subset and is translated here rather than kept as a second code path:
//   mode="allow", cidrs=[X]  →  deny=[X]                    (default-allow)
//   mode="deny",  cidrs=[X]  →  allow=[X], deny=["0.0.0.0/0"] (default-deny)
// Both directions are covered by tests in ./network.test.ts.

// ── Domains ─────────────────────────────────────────────────────────────────

/** Max labels/length per RFC 1035, ASCII only. IDN callers must pass punycode:
 *  a Unicode hostname can't be compared byte-wise against the SNI/Host value the
 *  proxy reads off the wire, so accepting one would silently never match. */
const LABEL = '[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?';
const DOMAIN_RE = new RegExp(`^${LABEL}(?:\\.${LABEL})*$`);

/** Looks like an IPv4 literal or CIDR (so it belongs in the CIDR half). */
const LOOKS_NUMERIC = /^[0-9./]+$/;

/** Validate + canonicalize one domain entry. Accepts an optional leading `*.`
 *  wildcard, which matches any single-or-multi-label subtree beneath the parent
 *  (`*.foo.com` matches `a.foo.com` and `a.b.foo.com`, NOT `foo.com` itself —
 *  same as the proxy's matcher in hosts/host-agent/internal/egresspolicy). */
export function normalizeDomain(raw: string): string {
  let d = raw.trim().toLowerCase();
  if (d.endsWith('.')) d = d.slice(0, -1); // strip the FQDN root dot
  let wildcard = false;
  if (d.startsWith('*.')) { wildcard = true; d = d.slice(2); }
  if (d === '') throw new Error(`empty domain: ${JSON.stringify(raw)}`);
  if (d.length > 253) throw new Error(`domain too long (253 max): ${JSON.stringify(raw)}`);
  if (!DOMAIN_RE.test(d)) {
    throw new Error(
      `invalid domain ${JSON.stringify(raw)} — ASCII letters, digits, '-' and '.' only, ` +
      `optional leading '*.' (IDN must be punycode; no scheme, port or path)`,
    );
  }
  if (LOOKS_NUMERIC.test(d)) {
    throw new Error(`${JSON.stringify(raw)} looks like an IP — pass it as a CIDR, not a domain`);
  }
  return wildcard ? `*.${d}` : d;
}

// ── Header transforms ───────────────────────────────────────────────────────

/** RFC 7230 token. */
const HEADER_NAME_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
/** Visible ASCII + SP/HTAB. Deliberately excludes CR and LF: those would let a
 *  tenant terminate the header block early and inject a second request into an
 *  upstream connection (request smuggling) via a header the PROXY writes. */
const HEADER_VALUE_RE = /^[\t\x20-\x7e]*$/;

/** Headers a transform may never set. Two classes:
 *   - framing (host / content-length / transfer-encoding / connection / upgrade
 *     / keep-alive / te / trailer / expect): overriding these desynchronizes the
 *     proxy↔origin stream, which is smuggling by another route.
 *   - proxy-hop auth: not the tenant's to speak for. */
const FORBIDDEN_HEADERS = new Set([
  'host', 'content-length', 'transfer-encoding', 'connection', 'upgrade',
  'keep-alive', 'te', 'trailer', 'expect', 'proxy-authenticate',
  'proxy-authorization', 'proxy-connection',
]);

/** Ceilings the HOST re-validates on apply (egresspolicy.Parse: maxHeadersPerHost,
 *  maxRuleHosts). A policy over either is rejected WHOLESALE, which fails every
 *  subsequent start of the sandbox — so anything that composes a policy has to
 *  check them against these exact numbers. Exported rather than re-declared next
 *  to each caller: a second copy is how the two drift apart. */
export const MAX_HEADERS_PER_HOST = 16;
export const MAX_RULE_HOSTS = 32;
/** `domains` is capped by the SAME `maxList` the host applies to allow_out /
 *  deny_out (egresspolicy.Parse). It matters here and not only in
 *  normalizeNetwork because the merge below ADDS domains the caller never wrote:
 *  a tenant sitting at 60 domains who binds five secrets on five hosts produces
 *  a 65-entry list the host rejects WHOLESALE, which fails every subsequent
 *  start of that sandbox rather than just the credential. Same number, named
 *  once. */
export const MAX_DOMAINS = 64;
const MAX_HEADER_NAME = 64;
const MAX_HEADER_VALUE = 1024;
const MAX_LIST = 64;
/** Whole-object ceiling, checked on the RAW body before anything is expanded. */
const MAX_NETWORK_BYTES = 8 * 1024;

/**
 * The host-managed trust bundle must win for a secret-carrying sandbox.
 *
 * These variables are written into the guest's platform environment so common
 * TLS clients trust the per-sandbox public CA. Letting a caller set one at the
 * same time makes the result runtime-dependent: `/exec` can overwrite the
 * platform value and the proxy then remains armed while that client rejects its
 * certificate. Refuse the combination up front rather than create a sandbox
 * whose credential works in some processes and mysteriously fails in others.
 */
const SECRET_TRUST_ENV_KEYS = Object.freeze([
  'NODE_EXTRA_CA_CERTS',
  'REQUESTS_CA_BUNDLE',
  'SSL_CERT_FILE',
  'CURL_CA_BUNDLE',
] as const);

export function secretTrustEnvConflicts(env: unknown): string[] {
  if (!env || typeof env !== 'object' || Array.isArray(env)) return [];
  const values = env as Record<string, unknown>;
  return SECRET_TRUST_ENV_KEYS.filter((key) => Object.prototype.hasOwnProperty.call(values, key));
}

/**
 * What a CP-derived transform header reads as on the way out of the API.
 *
 * Declared here rather than next to `publicHeaders` because the INPUT schema
 * below has to refuse it, and a zod refinement runs at module load.
 */
export const REDACTED_SECRET_HEADER = '<org-secret>';

/**
 * Is this header value one the CONTROL PLANE owns rather than the tenant?
 *
 * Two shapes, and neither is authorable by a caller:
 *   - a live placeholder (`pt_secret_…`), which is a bearer capability, and
 *   - the marker the read-back substitutes for one.
 *
 * The second is the one that bites. GET /:id/network reports the EFFECTIVE
 * policy, so a dashboard that reads the policy, lets the user edit a CIDR and
 * POSTs the whole object back — which is exactly what replace-semantics invites
 * — round-trips the marker into `rules` and stores the literal string
 * `<org-secret>` as a TENANT rule. It survives an unbind (nothing derived it, so
 * nothing removes it), and the proxy then writes those bytes into the header on
 * every request to that host: the origin sees `Authorization: <org-secret>`
 * forever. Refusing it here is what keeps "derived rules are not writable" true
 * of the round trip and not just of the derive.
 */
function isControlPlaneOwnedHeaderValue(v: string): boolean {
  return v === REDACTED_SECRET_HEADER || isPlaceholder(v);
}

const HeadersZ = z.record(z.string(), z.string()).superRefine((h, ctx) => {
  const names = Object.keys(h);
  if (names.length > MAX_HEADERS_PER_HOST) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: `too many headers (${MAX_HEADERS_PER_HOST} max per host)` });
  }
  for (const name of names) {
    if (name.length === 0 || name.length > MAX_HEADER_NAME || !HEADER_NAME_RE.test(name)) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: `invalid header name ${JSON.stringify(name)}` });
      continue;
    }
    if (FORBIDDEN_HEADERS.has(name.toLowerCase())) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `header ${JSON.stringify(name)} cannot be set by a transform (it controls message framing or proxy auth)`,
      });
    }
    const v = h[name];
    if (v.length > MAX_HEADER_VALUE) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: `header ${JSON.stringify(name)} value too long (${MAX_HEADER_VALUE} max)` });
    }
    if (!HEADER_VALUE_RE.test(v)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `header ${JSON.stringify(name)} value contains a control character (CR/LF are never allowed)`,
      });
    }
    if (isControlPlaneOwnedHeaderValue(v)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `header ${JSON.stringify(name)} carries a control-plane value (${JSON.stringify(v)}) that this endpoint does not accept. `
          + 'Transform rules for an org secret are derived from the sandbox\'s bindings on every push and are not part of the policy you own — '
          + 'drop the rule from your request and bind or unbind the secret instead.',
      });
    }
  }
});

const RuleZ = z.object({
  transform: z.object({ headers: HeadersZ.default({}) }).default({ headers: {} }),
});

// `true`, or options. `false` (or absent) is off.
const ResidentialZ = z.union([
  z.boolean(),
  z.object({
    country: z.string().max(8).optional(),
    // Targeting beyond the country (residentialTargeting.ts): ISO 3166-2, a city name, an ASN,
    // the mobile pool. Refused when no configured provider serves the combination.
    state: z.string().max(16).optional(),
    city: z.string().max(200).optional(),
    asn: z.union([z.number(), z.string().max(16)]).optional(),
    network: z.enum(['residential', 'mobile']).optional(),
    // Refuse an exit the control plane's lookup places outside the state or city (residentialExit.ts).
    strict_target: z.boolean().optional(),
    bypass: z.array(z.string().max(300)).max(32).optional(),
    // Read-only: GET shows it for a managed-proxy browser's sandbox, whose policy keeps it
    // whatever a POST says (browserNetworkUpdate). Accepted so the read-back can be sent back;
    // it asks for nothing.
    web_only: z.boolean().optional(),
  }).strict(),
]);

// ── Request schema ──────────────────────────────────────────────────────────

const NetworkInputZ = z.object({
  // E2B `allowInternetAccess`. Falsy ≡ deny_out: ['0.0.0.0/0'] (their words).
  allow_internet_access: z.boolean().optional(),
  allowInternetAccess:   z.boolean().optional(),
  network: z.object({
    allow_out: z.array(z.string().max(300)).max(MAX_LIST).optional(),
    allowOut:  z.array(z.string().max(300)).max(MAX_LIST).optional(),
    deny_out:  z.array(z.string().max(300)).max(MAX_LIST).optional(),
    denyOut:   z.array(z.string().max(300)).max(MAX_LIST).optional(),
    rules:     z.record(z.string().max(300), z.array(RuleZ).max(8)).optional(),
    residential_proxy: ResidentialZ.optional(),
    residentialProxy:  ResidentialZ.optional(),
    // Accepted and ignored on update (create-only in E2B); see normalizeNetwork.
    allow_internet_access: z.boolean().optional(),
    allowInternetAccess:   z.boolean().optional(),
  }).optional(),
}).passthrough();

/** The canonical policy. This exact object is persisted to
 *  `sandboxes.metadata.network` AND shipped to the host-agent, so a replay on
 *  start/migrate is a byte-identical re-apply with no re-derivation. */
export interface NetworkPolicy {
  /** Wire version. Bump when the host-side enforcement contract changes. */
  v: 2;
  /** Accepted first, so allow beats deny (E2B's stated precedence). */
  allow: string[];
  /** Dropped after allow. '0.0.0.0/0' here = default-deny. */
  deny: string[];
  /** Hostnames the proxy admits on :80/:443. Only meaningful under default-deny. */
  domains: string[];
  /** Resolver CIDRs auto-allowed on port 53 ONLY (tighter than E2B's blanket
   *  8.8.8.8 allow, which also opens DoH on :443 to the same address). */
  allowDns: string[];
  /** Per-host request transforms, applied by the proxy. `substitute` is
   *  CP-DERIVED only (never accepted from a tenant): the header names in which
   *  the proxy may swap a placeholder the guest wrote, for a placeholder-mode
   *  org secret's exact hosts. Names only — no value, no placeholder. */
  rules: Array<{ host: string; headers: Record<string, string>; substitute?: string[] }>;
  /** Whether the host must redirect :80/:443 into the egress proxy. False keeps
   *  the pure-nft path: no proxy in the datapath, no added latency, no MITM. */
  proxy: boolean;
  /** Residential proxy (residentialProxy.ts). Absent = off. `bypass` is the
   *  complete list of hosts dialed directly: defaults plus the caller's. Holds
   *  no credential: the host fetches the proxy URL separately. `webOnly`: a
   *  browser's sandbox (browserResidential), never a caller's. */
  residential?: { country: string | null; bypass: string[]; webOnly?: true; state?: string; city?: string; asn?: number; network?: 'mobile'; strict_target?: true };
}

/** Resolvers baked into every Platinum guest image's /etc/resolv.conf
 *  (infra/scripts/template-from-docker.sh). Auto-allowed on :53 when domain
 *  filtering is on, otherwise a default-deny policy would break DNS and the
 *  domain allow-list could never resolve anything. A host at netPolicyV >= 4
 *  ignores this under default-deny: it redirects every :53 query to its own
 *  resolver, which answers allow-listed names only (host-agent egressdns.go).
 *  It is still sent for older hosts. */
export const GUEST_RESOLVERS = ['1.1.1.1/32', '8.8.8.8/32'];

export const ALL_TRAFFIC = '0.0.0.0/0';

// Legacy marker written by the first create-with-secrets implementation. New
// creates never write it: secret transforms are an overlay on the tenant's base
// network posture, including default-open. It remains readable so old rows can
// be recognized by compatibility projections while they age out.
export const SECRET_BOOTSTRAP_NETWORK_SOURCE = 'org-secrets-create-v1';

export function unrestrictedNetworkPolicy(): NetworkPolicy {
  return {
    v: 2,
    allow: [],
    deny: [],
    domains: [],
    allowDns: [],
    rules: [],
    proxy: false,
  };
}

export function isSecretBootstrapPolicy(
  sbx: { metadata?: unknown } | null | undefined,
): boolean {
  const n = ((sbx?.metadata ?? {}) as Record<string, any>).network;
  if (n?.source !== SECRET_BOOTSTRAP_NETWORK_SOURCE) return false;
  // The marker is necessary but not sufficient: a later edit that somehow
  // retained it must never cause a tenant policy to disappear on detach.
  return n.v === 2
    && Array.isArray(n.allow) && n.allow.length === 0
    && Array.isArray(n.deny) && n.deny.length === 1 && n.deny[0] === ALL_TRAFFIC
    && Array.isArray(n.domains) && n.domains.length === 0
    && Array.isArray(n.allowDns) && n.allowDns.length === 0
    && Array.isArray(n.rules) && n.rules.length === 0
    && n.proxy === false;
}

function parseEntry(raw: string, field: string): { cidr?: string; domain?: string } {
  const s = raw.trim();
  if (s === '') throw new Error(`${field}: empty entry`);
  // An entry made only of digits, dots and slashes is being offered as an
  // address — hand it to the CIDR validator so a typo like '1.1.1' fails loudly
  // instead of being silently accepted as a "domain" that never matches.
  if (LOOKS_NUMERIC.test(s)) {
    const r = egressCidr.safeParse(s);
    if (!r.success) throw new Error(`${field}: ${r.error.issues[0]?.message ?? `invalid CIDR ${JSON.stringify(s)}`}`);
    return { cidr: r.data };
  }
  return { domain: normalizeDomain(s) };
}

const uniq = (xs: string[]) => Array.from(new Set(xs));

/**
 * Normalize an E2B-shaped request into the canonical policy.
 *
 * Throws `Error` with a human message on anything invalid; callers map that to
 * a 400. Returns null when the caller expressed no policy at all (create with
 * no `network` and no `allowInternetAccess`) so create can skip the apply.
 */
export function normalizeNetwork(input: unknown): NetworkPolicy | null {
  const raw = NetworkInputZ.parse(input ?? {});
  const net = raw.network;
  const internet = raw.allow_internet_access ?? raw.allowInternetAccess
    ?? net?.allow_internet_access ?? net?.allowInternetAccess;

  if (net === undefined && internet === undefined) return null;

  if (JSON.stringify(net ?? {}).length > MAX_NETWORK_BYTES) {
    throw new Error(`network config too large (${MAX_NETWORK_BYTES} bytes max)`);
  }

  const allowRaw = net?.allow_out ?? net?.allowOut ?? [];
  const denyRaw  = net?.deny_out  ?? net?.denyOut  ?? [];

  const allow: string[] = [];
  const domains: string[] = [];
  for (const e of allowRaw) {
    const p = parseEntry(e, 'allow_out');
    if (p.cidr) allow.push(p.cidr); else domains.push(p.domain!);
  }

  const deny: string[] = [];
  for (const e of denyRaw) {
    const p = parseEntry(e, 'deny_out');
    if (p.domain) {
      // E2B: "Domains are not supported in the deny lists." Enforced rather than
      // ignored — silently dropping a deny entry is the worst possible outcome
      // for something whose only job is to block.
      throw new Error(
        `deny_out does not support domains (${JSON.stringify(e)}) — deny all traffic with '${ALL_TRAFFIC}' ` +
        `and put the hostnames you want reachable in allow_out`,
      );
    }
    deny.push(p.cidr!);
  }

  // allowInternetAccess:false ≡ denyOut ['0.0.0.0/0'] (E2B's own equivalence).
  if (internet === false) deny.push(ALL_TRAFFIC);

  const rules: NetworkPolicy['rules'] = [];
  const ruleEntries = Object.entries(net?.rules ?? {});
  if (ruleEntries.length > MAX_RULE_HOSTS) {
    throw new Error(`too many network rules (${MAX_RULE_HOSTS} hosts max)`);
  }
  for (const [hostRaw, list] of ruleEntries) {
    const host = normalizeDomain(hostRaw);
    // Multiple entries for one host merge in order; later wins. E2B models the
    // value as an array for future non-header transforms.
    const headers: Record<string, string> = {};
    for (const r of list) for (const [k, v] of Object.entries(r.transform.headers)) headers[k] = v;
    if (Object.keys(headers).length > MAX_HEADERS_PER_HOST) {
      throw new Error(`rule ${JSON.stringify(hostRaw)}: too many headers (${MAX_HEADERS_PER_HOST} max)`);
    }
    if (Object.keys(headers).length === 0) continue; // a no-op rule grants nothing
    rules.push({ host, headers });
  }

  const denyAll = deny.includes(ALL_TRAFFIC);

  // A domain allow-list under default-ALLOW is a trap: the caller believes they
  // restricted egress to google.com while everything is still reachable. E2B
  // documents deny-all as a requirement; we enforce it.
  if (domains.length > 0 && !denyAll) {
    throw new Error(
      `domain filtering requires denying everything else — add '${ALL_TRAFFIC}' to deny_out ` +
      `(or set allow_internet_access:false) alongside the domains in allow_out`,
    );
  }

  const residential = normalizeResidential(net?.residential_proxy ?? net?.residentialProxy);

  // Transforms deliberately do NOT require deny-all: "inject a header on calls
  // to api.example.com" is a valid ask on an otherwise open sandbox, and a rule
  // grants no egress by itself (E2B says the same).
  const proxy = domains.length > 0 || rules.length > 0 || !!residential;

  return {
    v: 2,
    allow: uniq(allow),
    deny: uniq(deny),
    domains: uniq(domains),
    allowDns: domains.length > 0 ? [...GUEST_RESOLVERS] : [],
    rules,
    proxy,
    ...(residential ? { residential } : {}),
  };
}

function normalizeResidential(raw: z.infer<typeof ResidentialZ> | undefined): NetworkPolicy['residential'] | undefined {
  if (raw === undefined || raw === false) return undefined;
  if (!residentialProxyConfigured()) throw new ResidentialProxyUnavailable();
  const opts = raw === true ? {} : raw;
  const country = opts.country?.trim().toLowerCase() || null;
  if (country !== null && !/^[a-z]{2}$/.test(country)) {
    throw new Error(`residential_proxy.country must be an ISO 3166-1 alpha-2 code such as "us" (got ${JSON.stringify(opts.country)})`);
  }
  // Two letters is not a country: `uk` would reach the provider, which targets by ISO code.
  const notIso = country === null ? null : isoCountryProblem(opts.country!.trim());
  if (notIso) throw new Error(`residential_proxy.country: ${notIso}`);
  // A state, city, ASN or the mobile pool: normalized, then refused unless a configured
  // provider serves the combination (a state may also give the country).
  let target;
  try { target = normalizeTarget({ country, state: opts.state, city: opts.city, asn: opts.asn, network: opts.network, strict_target: opts.strict_target }); }
  catch (e) { if (e instanceof ResidentialTargetInvalid) throw new Error(`residential_proxy.${e.message}`); throw e; }
  const refused = targetingRefusal(configuredResidentialProviders(), target);
  if (refused) throw new ResidentialTargetingUnsupported(`residential_proxy: ${refused}`);
  const bypass = uniq([...RESIDENTIAL_DEFAULT_BYPASS, ...(opts.bypass ?? []).map(normalizeDomain)]);
  if (bypass.length > MAX_LIST) throw new Error(`residential_proxy.bypass: too many hosts (${MAX_LIST - RESIDENTIAL_DEFAULT_BYPASS.length} max)`);
  return { country: target.country, bypass, ...targetFields(target) };
}

/**
 * The residential proxy of a managed-proxy browser's sandbox: the browsers service's create
 * (sandboxes.ts serviceMetadataOf; browsers/proxy.ts sandboxNetwork), never a caller's, so a
 * plain sandbox's residential proxy keeps its documented shape. Measured on Dev 2026-12-03, a
 * managed browser with the plain shape loaded http://portquiz.net:8080 from the datacenter
 * address while :443 left residential, held Google's GCM connection on :5228 from it in 4 of 4
 * browsers, resolved over 1.1.1.1/8.8.8.8 from it, and dialed github.com directly. So:
 *
 * - `webOnly` (host egresspolicy.Wire.WebOnly, netPolicyV 5): the guest sends nothing past the
 *   egress proxy (TCP :80/:443, through the exit) but DNS to the image's own resolvers. An
 *   older host ignores the field and enforces the rest; placement does not wait for it.
 * - those resolvers in `allowDns`, which webOnly leaves open. Chromium resolves over HTTPS
 *   through the exit (image.ts DOH_POLICY); the guest's plain DNS stays because the exit check
 *   (browsers/proxy.ts), the request signer and Chromium's one lookup of its DoH server use it.
 * - no bypass but the platform's own API (platformApiHost): every name a page loads goes
 *   through the exit, also the package hosts and *.platinum.dev (any tenant serves pages from a
 *   preview URL there) a plain sandbox dials directly. The API host serves no tenant content, so
 *   a page learns nothing from reaching it, and the request signer (browsers/webBotAuthGuest.ts)
 *   holds a site's first request while it asks the API: through the exit that wait grew.
 *
 * A caller's address allow is refused: the host refuses webOnly beside one (an allowed address
 * on every port is what webOnly closes), so it would fail the apply instead.
 *
 * `direct`: hosts an auto browser (browsers/auto.ts) keeps on the datacenter address while on the
 * exit, because they block residential exits (Google search) or already loaded directly. Only the
 * control plane's own decision puts a host here; POST /:id/network never does (browserNetworkUpdate
 * passes none), so a caller still cannot open a bypass on a managed browser.
 */
export function browserResidential(p: NetworkPolicy, apiHost: string | null = platformApiHost(), direct: readonly string[] = []): NetworkPolicy {
  if (!p.residential) return p;
  if (p.allow.length) {
    throw new Error('a managed-proxy browser\'s sandbox takes no address in allow_out: its traffic leaves through the residential exit, on ports 80 and 443 only');
  }
  return {
    ...p,
    allowDns: uniq([...p.allowDns, ...GUEST_RESOLVERS]),
    // Its targeting (a state, city, ASN, the mobile pool) rides along: the sandbox's exit is the one asked for.
    residential: { country: p.residential.country, ...targetFields(targetOf(p.residential)), bypass: uniq([...(apiHost ? [apiHost] : []), ...direct.map(normalizeDomain)]), webOnly: true },
  };
}

/** The platform API's host (publicUrl.ts publicApiUrl, where the browser's request signer
 *  asks), the one host a managed-proxy browser's sandbox dials directly; null when that URL
 *  names no domain (an address, or no URL at all). */
export function platformApiHost(): string | null {
  try { return normalizeDomain(new URL(publicApiUrl()).hostname); } catch { return null; }
}

/**
 * POST /:id/network on a browser's sandbox (its metadata.browser_id, which only the browsers
 * service sets). A residential proxy in the request gets the browser's shape whatever the
 * request says of it (browserResidential), so re-sending GET's `owned` block keeps webOnly and
 * the bypass. A request without one, on a sandbox that has the managed proxy, is refused: it
 * would move the browser's traffic to the datacenter address. `direct`: the hosts an auto browser
 * on the exit keeps on the datacenter address (browsers/auto.ts autoDirectFor), kept in the bypass.
 */
export function browserNetworkUpdate(next: NetworkPolicy, stored: NetworkPolicy | null, direct: readonly string[] = []): { policy: NetworkPolicy } | { refused: string } {
  if (next.residential) return { policy: browserResidential(next, platformApiHost(), direct) };
  if (stored?.residential?.webOnly) {
    return { refused: 'this sandbox is a browser\'s with the managed residential proxy, which its network policy keeps: '
      + 'send residential_proxy with the rest of the policy, or create a browser without a managed proxy' };
  }
  return { policy: next };
}

/** The legacy {mode, cidrs} surface, expressed in the canonical model. */
export function policyFromLegacy(mode: 'allow' | 'deny', cidrs: string[]): NetworkPolicy {
  return {
    v: 2,
    allow: mode === 'deny' ? uniq(cidrs) : [],
    deny:  mode === 'deny' ? [ALL_TRAFFIC] : uniq(cidrs),
    domains: [], allowDns: [], rules: [], proxy: false,
  };
}

/**
 * Closest {mode, cidrs} approximation, sent ALONGSIDE the v2 fields so a
 * host-agent that predates this feature still applies something sane during a
 * rolling deploy. The approximation is never LESS restrictive than the real
 * policy:
 *   - default-deny  → mode:"deny" with the allow-CIDRs. Domains are inexpressible
 *     in v1, so an old host denies them: fail CLOSED.
 *   - default-allow → mode:"allow" with the deny-CIDRs. Identical enforcement;
 *     only transforms (a feature, not a control) are missing.
 * The host echoes back the version it applied so the CP can tell the caller.
 */
export function legacyView(p: NetworkPolicy): { mode: 'allow' | 'deny'; cidrs: string[] } {
  return p.deny.includes(ALL_TRAFFIC)
    ? { mode: 'deny',  cidrs: p.allow }
    : { mode: 'allow', cidrs: p.deny };
}

/** Host-agent wire payload for `sandbox.egress_policy`. A host that predates
 *  `upstream` rejects proxy=true with no domains or rules, so it fails the
 *  apply closed instead of running the sandbox from its datacenter address.
 *  `webOnly` only when set, so every other payload is byte-identical to before. */
export function toHostPayload(sandboxId: string, p: NetworkPolicy) {
  return {
    sandboxId, ...legacyView(p), ...p, upstream: !!p.residential, bypass: p.residential?.bypass ?? [],
    ...(p.residential?.webOnly ? { webOnly: true as const } : {}),
  };
}

/**
 * One rule's headers, with any org-secret placeholder replaced by a marker.
 *
 * A placeholder is a BEARER CAPABILITY for its sandbox (orgSecrets/placeholder.ts):
 * whatever can put bytes on that sandbox's egress can spend the credential it
 * stands for. Every other surface already withholds it — `publicBinding` omits
 * it because there is "no legitimate consumer", and orgSecrets/lease.ts refuses
 * to put one in an audit row — but the read-back path rendered `r.headers`
 * verbatim, so a `sandboxes:read` key could ask GET /:id/network for it. That
 * includes the `sandbox:<id>`-scoped key handed to the agent INSIDE the box,
 * which is the one principal the whole transform-only design exists to keep the
 * credential away from.
 *
 * The host and the header NAME stay visible. The rule genuinely is in force, and
 * a read-back that hid it would report a policy the sandbox is not running —
 * which is the failure the derived rules were added to the read path to avoid.
 * What is withheld is only the token itself, which no caller can author, replay
 * or usefully hold.
 *
 * Returns the SAME object when nothing needed redacting, so the overwhelmingly
 * common case (a sandbox with no binding) allocates nothing.
 */
function publicHeaders(headers: Record<string, string>): Record<string, string> {
  let out: Record<string, string> | null = null;
  for (const [name, value] of Object.entries(headers)) {
    if (!isPlaceholder(value)) continue;
    if (!out) out = { ...headers };
    out[name] = REDACTED_SECRET_HEADER;
  }
  return out ?? headers;
}

/** E2B-shaped `rules` from the canonical list, with CP-owned values redacted. */
function rulesView(rules: NetworkPolicy['rules']): Record<string, unknown> {
  return Object.fromEntries(rules.map((r) => [r.host, [{
    transform: { headers: publicHeaders(r.headers) },
    // Header NAMES only: which headers a placeholder-mode secret may be swapped
    // into on this host. Shown so a read-back reports the policy in force.
    ...(r.substitute?.length ? { substitute: r.substitute } : {}),
  }]]));
}

/**
 * The tenant's own policy, in exactly the vocabulary POST /:id/network accepts.
 *
 * THIS IS A ROUND-TRIP CONTRACT, not a convenience projection. The read-back's
 * top-level fields report what is IN FORCE, which now includes CP-derived
 * domains and CP-derived transform headers — and a dashboard that hydrates its
 * form from those and POSTs them back would store the derived parts as TENANT
 * state. Two concrete breakages, both permanent:
 *   * the `<org-secret>` marker round-trips into `rules` as a literal header
 *     value nothing derived and nothing removes (the input schema now refuses
 *     it, which turns the silent corruption into a 400 the user cannot fix from
 *     the UI), and
 *   * the derived hostnames get frozen into the tenant's `allow_out`, so
 *     unbinding the secret leaves its destination reachable forever.
 * So `owned` is emitted with every CP-owned header STRIPPED (not redacted — a
 * redaction marker is exactly what must not survive a round trip) and with only
 * the tenant's own domains, which makes "hydrate from `owned`, POST it back" a
 * no-op by construction.
 *
 * `proxy` is omitted on purpose: it is computed, never accepted, so listing it
 * among the writable fields would misrepresent what a POST does with it.
 */
function ownedView(t: NetworkPolicy) {
  const rules: NetworkPolicy['rules'] = [];
  for (const r of t.rules) {
    const headers = Object.fromEntries(
      Object.entries(r.headers).filter(([, v]) => !isControlPlaneOwnedHeaderValue(v)),
    );
    if (Object.keys(headers).length > 0) rules.push({ host: r.host, headers });
  }
  return {
    allow_internet_access: !t.deny.includes(ALL_TRAFFIC),
    allow_out: [...t.allow, ...t.domains],
    deny_out: t.deny,
    rules: rulesView(rules),
    ...residentialView(t),
  };
}

/** The tenant's own bypass entries (defaults are re-added on every write, so
 *  echoing them would round-trip them into the caller's list). `web_only` only
 *  for a managed-proxy browser's sandbox (browserResidential); the input takes
 *  it back and asks nothing by it, so the round trip holds. */
function residentialView(p: NetworkPolicy): { residential_proxy?: { country: string | null; bypass: string[]; web_only?: true; state?: string; city?: string; asn?: number; network?: 'mobile'; strict_target?: true } } {
  if (!p.residential) return {};
  const defaults = new Set(RESIDENTIAL_DEFAULT_BYPASS);
  return { residential_proxy: {
    country: p.residential.country, ...targetFields(targetOf(p.residential)), bypass: p.residential.bypass.filter((d) => !defaults.has(d)),
    ...(p.residential.webOnly ? { web_only: true as const } : {}),
  } };
}

/**
 * The delta the control plane added on the tenant's behalf, so a UI can render
 * "these entries are here because a secret is bound" instead of showing the user
 * rules they did not write and cannot delete.
 *
 * Computed from the two policies rather than from the binding rows, so this stays
 * a pure function of what is actually being enforced: a header is CP-owned iff
 * its value is a placeholder, and a domain is CP-owned iff the tenant's policy
 * does not carry it. `bindings` counts DISTINCT placeholders, which is the number
 * of credentials the applied policy is carrying — not the number of rules, since
 * one binding lands on every hostname its secret allows.
 */
function managedView(t: NetworkPolicy, eff: NetworkPolicy) {
  const tenantDomains = new Set(t.domains.map((d) => d.toLowerCase()));
  const rules: NetworkPolicy['rules'] = [];
  const credentials = new Set<string>();
  for (const r of eff.rules) {
    const headers: Record<string, string> = {};
    for (const [name, v] of Object.entries(r.headers)) {
      if (!isPlaceholder(v)) continue;
      credentials.add(v);
      headers[name] = v;
    }
    // A substitution grant is CP-owned by construction (the tenant schema has
    // no field for it), and it is a credential destination.
    const substitute = r.substitute?.length ? r.substitute : undefined;
    if (Object.keys(headers).length > 0 || substitute) rules.push({ host: r.host, headers, ...(substitute ? { substitute } : {}) });
  }
  return {
    allow_out: eff.domains.filter((d) => !tenantDomains.has(d.toLowerCase())),
    // Transform destinations are useful even when they add no reachability. In
    // default-open mode the wire deliberately carries rule-only overlays and
    // leaves `domains` empty, so presenting only allow_out would make an active
    // credential invisible in the ownership split.
    destinations: rules.map((r) => r.host),
    rules: rulesView(rules),
    reason: 'derived from this sandbox\'s live org-secret bindings — bind or unbind to change it',
    bindings: credentials.size,
  };
}

/** Read-back shape for GET /:id/network — E2B's vocabulary, not nft's.
 *
 *  THE redaction point for CP-derived header values: both /:id/network call
 *  sites (the GET, including its over-cap warning branch, and the POST's
 *  answer-with-what-was-applied) go through here, so a third reader cannot be
 *  added that forgets.
 *
 *  The top level is the policy IN FORCE (unchanged, so no existing client
 *  breaks). `owned` and `managed` split it into who authored which half —
 *  see ownedView for why that split is load-bearing rather than cosmetic.
 *  `managed` is READ-ONLY: no endpoint accepts it, and the input schema refuses
 *  the values it contains. */
export function toPublicView(p: NetworkPolicy, appliedAt?: string | null, owned?: NetworkPolicy | null) {
  // Omitted ⇒ the caller has no separate tenant policy to show, which means the
  // policy IS the tenant's (the no-binding case, and the over-cap read-back that
  // reports the stored policy alone). Defaulting to `p` keeps `owned` present and
  // correct on every response instead of sometimes-absent, which is the one thing
  // a hydrate-from-`owned` client cannot handle.
  // `undefined` means the caller did not provide an ownership split. `null` is
  // different: it is the tenant's real base policy (the default-open absence of
  // a stored policy) while `p` may still carry a secret-managed overlay.
  const tenant = owned === undefined ? p : (owned ?? unrestrictedNetworkPolicy());
  return {
    allow_internet_access: !p.deny.includes(ALL_TRAFFIC),
    allow_out: [...p.allow, ...p.domains],
    deny_out: p.deny,
    rules: rulesView(p.rules),
    ...residentialView(p),
    proxy: p.proxy,
    applied_at: appliedAt,
    owned: ownedView(tenant),
    managed: managedView(tenant, p),
  };
}


/**
 * The network policy stored on a sandbox row, in canonical form.
 *
 * Reads BOTH shapes: `metadata.network` (this model) and the original
 * `metadata.egress` {mode, cidrs} that pre-dates it, so rows written before
 * this feature keep being enforced with no migration and no re-derivation.
 */
export function storedPolicy(sbx: { metadata?: unknown } | null | undefined): NetworkPolicy | null {
  const m = (sbx?.metadata ?? {}) as Record<string, any>;
  // Rows created by the pre-v2 secrets flow may still carry its synthetic
  // default-deny marker. It was never tenant-owned policy. Treat it as the
  // absent/default-open base it represented so upgrade immediately decouples
  // their network posture without a risky fleet-wide metadata migration.
  if (isSecretBootstrapPolicy(sbx)) return null;
  if (m.network && m.network.v === 2) return healStoredRules(m.network as NetworkPolicy);
  if (m.egress?.mode === 'allow' || m.egress?.mode === 'deny') {
    return policyFromLegacy(m.egress.mode, m.egress.cidrs ?? []);
  }
  return null;
}

/**
 * Drop control-plane-owned header values from a STORED tenant policy.
 *
 * The input schema refuses these now, but rows written before it did still hold
 * a literal `<org-secret>` that a read-modify-write of GET /:id/network stored
 * as a tenant rule. Reading it back unchanged would keep pushing a transform
 * that writes those bytes to the origin on every request, and unbinding cannot
 * clear it because nothing derived it. So the repair happens on READ: the row is
 * left alone, the next push writes the healed shape, and a sandbox that never
 * had a binding is untouched.
 *
 * A rule left with no headers at all is dropped entirely rather than pushed as
 * an empty transform, which the host would treat as a rule that matches and
 * changes nothing — a needless MITM of that host.
 */
function healStoredRules(p: NetworkPolicy): NetworkPolicy {
  if (!p.rules?.some((r) => Object.values(r.headers ?? {}).some(isControlPlaneOwnedHeaderValue))) return p;
  const rules = p.rules
    .map((r) => ({
      ...r,
      headers: Object.fromEntries(
        Object.entries(r.headers ?? {}).filter(([, v]) => !isControlPlaneOwnedHeaderValue(v)),
      ),
    }))
    .filter((r) => Object.keys(r.headers).length > 0);
  // `proxy` is RECOMPUTED, never carried through. egresspolicy.Parse enforces
  // `Proxy == (len(Domains) > 0 || len(Rules) > 0)` exactly and rejects the
  // WHOLE policy on a mismatch, which fails every later start, resume and
  // restore of that sandbox — not just the transform. Dropping the last rule
  // here while leaving `proxy` true is precisely that mismatch, so a repair
  // meant to unbrick a row would have bricked it instead.
  return { ...p, rules, proxy: p.domains.length > 0 || rules.length > 0 || !!p.residential };
}

// ── Org-secret transform rules: DERIVED, never stored ───────────────────────
//
// ── WHO OWNS WHICH FIELD ────────────────────────────────────────────────────
// TENANT-OWNED. Stored verbatim in `sandboxes.metadata.network`, and REPLACED
// wholesale by POST /v1/sandboxes/:id/network (that surface is documented as
// replace-not-merge, and it must stay that way — "lock this down" cannot depend
// on what was there before):
//     v, allow, deny, domains, allowDns, rules, proxy
// CP-DERIVED. Computed from `sandbox_secret_bindings ⋈ org_secrets` every time a
// policy is pushed, and stored NOWHERE:
//     the transform rule that carries each live binding's placeholder, the
//     DOMAIN entry that makes the secret's host reachable at all, the resolver
//     allowance that lets the guest resolve that host, and the `proxy` flag
//     those rules force on.
//
// ── WHY `domains` MOVED INTO THE DERIVED SET ────────────────────────────────
// It used to be purely tenant-owned, and binding a secret REFUSED unless the
// tenant had already written every one of that secret's hostnames into
// `allow_out` themselves. The reasoning was "reachability is the caller's to
// decide" — but it does not survive contact with what a bind actually means.
// Attaching a credential for api.stripe.com IS the instruction to let this
// sandbox reach api.stripe.com; there is no coherent state in which the
// credential is attached and the host is unreachable, because the host refuses
// to arm the binding in exactly that case and then drops the sandbox's WHOLE
// lease. So the old model could only ever produce a 409 telling the caller to go
// and type the hostname the control plane already knew. Deriving it makes "host
// not reachable" unconstructible rather than refused.
//
// What did NOT move is the DEFAULT VERDICT. Forcing `deny 0.0.0.0/0` onto a
// sandbox whose tenant policy is default-allow would cut egress nobody asked us
// to cut — a far worse failure than a refusal, and one the caller cannot undo
// without noticing it happened. Bind, PUT /v1/sandboxes/:id/secrets and
// create-with-secrets all still refuse that case with the same actionable body.
//
// The control plane used to WRITE its rules into `metadata.network.rules`, i.e.
// into the tenant's field, with no ownership marker and no merge discipline.
// Four defects fell straight out of that and all four are answered here by
// construction:
//   * a second bind cannot clobber the first — both rules come from rows, and a
//     genuine (host, header) collision is refused at bind time instead;
//   * unbind removes the row, so the rule disappears from the next push;
//   * a tenant policy edit cannot wipe what is not stored;
//   * the merged policy exists in ONE place, which is where the host parser's
//     per-host caps can be — and are — enforced.

/** One host's request transforms. Same shape as `NetworkPolicy['rules'][n]`. */
type TransformRule = { host: string; headers: Record<string, string>; substitute?: string[] };

/**
 * A merged policy the HOST would reject. Thrown rather than clamped: silently
 * dropping a rule to fit disarms a credential, and silently shipping the
 * oversized policy makes egresspolicy.Parse fail wholesale, which takes the
 * sandbox's whole nft chain — and every later start — with it.
 */
type PolicyCap = 'headers_per_host' | 'rule_hosts' | 'domains';

export class PolicyCapError extends Error {
  cap: PolicyCap;
  limit: number;
  host?: string;
  constructor(cap: PolicyCap, limit: number, message: string, host?: string) {
    super(message);
    this.name = 'PolicyCapError';
    this.cap = cap;
    this.limit = limit;
    this.host = host;
  }
}

/**
 * `default_allow` rides on this type rather than getting a class of its own, and
 * that is a deliberate blast-radius decision, not laziness.
 *
 * Every caller that composes a merged policy already catches PolicyCapError and
 * answers it as "this merge cannot be expressed" — bind, the routing edit, POST
 * /:id/network, and GET /:id/network's read-back-with-a-warning branch. A new
 * error class would sail past all four and surface as a 500 from a read, which
 * is the wrong answer for a state no API path can produce. The refusal code the
 * 4xx sites use is picked from `cap` instead.
 */
export function policyCapCode(_cap: PolicyCap): string {
  return 'policy_header_limit';
}

/**
 * THE merge. `pol` (tenant-owned) + `derived` (CP-owned) → the policy that goes
 * on the wire. One implementation, and hostCommandPolicy.freshtap.test.ts fails
 * if a second one appears.
 *
 * Three decisions worth stating:
 *
 *  - `derived.length === 0` returns `pol` UNCHANGED, by identity. The overwhelming
 *    majority of sandboxes have no binding, and their replay must stay
 *    byte-identical to what is stored (see NetworkPolicy).
 *  - A derived header WINS over a tenant header of the same name on the same
 *    host. They cannot both be Set, and the tenant asked for the binding: losing
 *    the placeholder means the host refuses to arm and drops the WHOLE lease,
 *    which is a worse answer to a conflict than overriding one header value.
 *  - `pol === null` means the tenant chose Platinum's default-open posture. A
 *    binding still needs a host policy so the proxy can carry the transform,
 *    therefore the WIRE composition starts from an internal unrestricted base.
 *    That base is never persisted: detach returns the datapath to default-open
 *    and the tenant continues to own no network policy at all.
 *
 * Matching is on the EXACT host string, so a derived rule for `api.stripe.com`
 * does not merge into a tenant rule for `*.stripe.com` — it becomes its own
 * entry. That is the right shape (a secret's allow-list is exact hostnames only,
 * never wildcards) with one consequence worth knowing: the host's RuleFor prefers
 * an exact rule over a wildcard one and returns only that map, so the wildcard's
 * other headers stop applying to that one host. The alternative — folding the
 * placeholder into the wildcard rule — would spray the credential across every
 * subdomain the wildcard covers, which is exactly what the no-wildcards rule on
 * allow[] exists to prevent.
 */
export function withDerivedRules(
  pol: NetworkPolicy | null,
  derived: readonly TransformRule[],
  /** The hostnames the live bindings need REACHABLE — `boundSecretHosts(d)`.
   *  Defaults to the derived rules' own hosts, which is the same set except for
   *  a binding that found no free header (it contributes a host but no rule).
   *  Passed separately rather than read off `derived` so that case still opens
   *  the domain: the host will refuse to arm it, and "unarmable" is a far
   *  cheaper thing to debug than "unarmable AND unreachable". */
  hosts: readonly string[] = derived.map((r) => r.host),
): NetworkPolicy | null {
  if (!pol && derived.length === 0 && hosts.length === 0) return null;
  const base = pol ?? unrestrictedNetworkPolicy();
  if (derived.length === 0 && hosts.length === 0) return base;
  const rules: NetworkPolicy['rules'] = base.rules.map((r) => ({ host: r.host, headers: { ...r.headers } }));
  for (const d of derived) {
    let rule = rules.find((r) => r.host === d.host);
    // One entry per host, never two: the host's RuleFor returns the FIRST exact
    // match, so a duplicate host entry is a rule that is silently never applied.
    if (!rule) { rule = { host: d.host, headers: {} }; rules.push(rule); }
    for (const [name, value] of Object.entries(d.headers)) rule.headers[name] = value;
    if (d.substitute?.length) {
      // A substitution grant WINS over a tenant header of the same name, the
      // same way a derived header does: the proxy Sets a rule header over the
      // guest's, so a tenant value there would overwrite every placeholder the
      // guest wrote, and the host refuses to arm a binding in that state.
      const granted = new Set(d.substitute.map((n) => n.toLowerCase()));
      for (const name of Object.keys(rule.headers)) {
        if (granted.has(name.toLowerCase()) && !isPlaceholder(rule.headers[name])) delete rule.headers[name];
      }
      rule.substitute = [...new Set([...(rule.substitute ?? []), ...granted])].sort();
    }
  }
  if (rules.length > MAX_RULE_HOSTS) {
    throw new PolicyCapError('rule_hosts', MAX_RULE_HOSTS,
      `the merged egress policy would carry transform rules for ${rules.length} hosts, and a host enforces at most ${MAX_RULE_HOSTS}`);
  }
  for (const r of rules) {
    const n = Object.keys(r.headers).length;
    if (n > MAX_HEADERS_PER_HOST) {
      throw new PolicyCapError('headers_per_host', MAX_HEADERS_PER_HOST,
        `the merged egress policy would set ${n} headers on ${r.host}, and a host enforces at most ${MAX_HEADERS_PER_HOST} per host`,
        r.host);
    }
    // The host caps `substitute` at the same per-host number (egresspolicy
    // parseSubstitute) and refuses the WHOLE policy past it.
    const ns = r.substitute?.length ?? 0;
    if (ns > MAX_HEADERS_PER_HOST) {
      throw new PolicyCapError('headers_per_host', MAX_HEADERS_PER_HOST,
        `the merged egress policy would grant placeholder substitution in ${ns} headers on ${r.host}, and a host enforces at most ${MAX_HEADERS_PER_HOST} per host`,
        r.host);
    }
  }

  // ── the DOMAIN half of the derive ─────────────────────────────────────────
  const defaultDeny = base.deny.includes(ALL_TRAFFIC);
  const have = new Set(base.domains.map((d) => d.toLowerCase()));
  const domains = [...base.domains];
  // Under default-deny, a derived domain is the narrowly-scoped reachability
  // exception that makes the credential usable. Under default-allow it would be
  // redundant and, more importantly, older hosts reject domain allow-lists
  // without a catch-all deny. A rule-only proxy overlay is sufficient there:
  // ordinary traffic retains the base verdict and only the exact transform host
  // receives the credential.
  for (const h of defaultDeny ? hosts : []) {
    const host = h.toLowerCase();
    // An exact host already covered by a tenant WILDCARD (`*.stripe.com`) is
    // still added as its own entry. The host's matcher prefers the exact rule,
    // and adding the exact name is what makes the merged `domains` agree with
    // the merged `rules`, which are exact by construction (a secret's allow[]
    // never holds a wildcard). A duplicate is harmless; a disagreement is a
    // policy the host arms for one list and not the other.
    if (have.has(host)) continue;
    have.add(host);
    domains.push(host);
  }
  if (domains.length > MAX_DOMAINS) {
    throw new PolicyCapError('domains', MAX_DOMAINS,
      `the merged egress policy would allow ${domains.length} domains, and a host enforces at most ${MAX_DOMAINS}`);
  }
  // ── the RESOLVER half, and the silent failure it exists to prevent ────────
  // normalizeNetwork sets allowDns from domains.length, so a policy that had no
  // domains has an EMPTY allowDns — and a merge that adds domains without
  // touching it hands the host a default-deny chain with :53 closed. The guest
  // then cannot resolve api.stripe.com at all, and the symptom is indis-
  // tinguishable from "the credential does not work": the request never leaves,
  // the proxy never sees it, nothing logs a policy decision. Whenever the merged
  // policy carries domains, resolvers are non-empty.
  //
  // The tenant's own resolvers win when they set any — they may be running a
  // split-horizon resolver that is the ONLY thing that can answer for their
  // hosts, and overwriting it with the public pair would break the lookup it was
  // added to make work.
  const allowDns = domains.length > 0 && defaultDeny && base.allowDns.length === 0
    ? [...GUEST_RESOLVERS] : base.allowDns;

  // Substitution requires terminating TLS, which requires the proxy in the path.
  return { ...base, domains, allowDns, rules, proxy: true };
}

/** The two row shapes the derivation reads. Exactly the columns it needs.
 *  `headerName` is optional so the many literals in the tests (and any caller
 *  that predates the column) keep meaning "no explicit claim". */
type BindingRuleRow = { id: string; secretId: string; placeholder: string; headerName?: string | null };
type SecretRuleRow = { id: string; allow: string[] | null; headers: string[] | null; mode?: string | null };

/** Placeholder mode — the guest writes the placeholder, the proxy swaps it. */
const isPlaceholderMode = (s: SecretRuleRow | undefined): boolean => s?.mode === 'placeholder';

/**
 * Which header this binding lands in on `host`, or null when it has nowhere to
 * go.
 *
 * Without a `claim` this is the first of `headers` nothing has taken yet.
 * `headers` arrives canonically sorted (crypto.canonicalHeaders), so "first" is
 * lexicographic and stable — and it is the same one the host-agent's
 * substitution pass would pick, since that walks the rule's header names sorted.
 *
 * With a `claim` (the binding's `header_name`) it is that header or NOTHING.
 * Falling back to first-free would silently move the credential to a header the
 * caller did not ask for, which defeats the only reason the override exists: a
 * declarative set has to mean the same thing whichever order it is written in,
 * and first-free is decided by binding-id order. A claim naming a header the
 * secret does not permit is likewise nothing — the AAD authorizes a fixed header
 * list and a later routing edit can shrink it out from under a binding.
 */
export function freeHeaderFor(
  derived: readonly TransformRule[], host: string, headers: readonly string[],
  claim?: string | null,
): string | null {
  const rule = derived.find((r) => r.host === host.toLowerCase());
  const taken = rule?.headers ?? {};
  // A header a placeholder-mode binding may be swapped into on this host is
  // TAKEN for a header-mode binding: Setting it would overwrite the guest's
  // placeholder on every request.
  const granted = new Set(rule?.substitute ?? []);
  const free = (h: string) => taken[h] === undefined && !granted.has(h);
  if (claim) return headers.includes(claim) && free(claim) ? claim : null;
  return headers.find(free) ?? null;
}

/**
 * THE derivation, as a pure function of the rows: one sandbox's live bindings +
 * the secrets they point at → the transform rules they imply.
 *
 * ── EXACTLY ONE HEADER PER BINDING PER HOST ────────────────────────────────
 * A secret's `headers` is a PERMISSION list — the header names the proxy may Set
 * this value into — not an instruction to fill all of them. Filling all of them
 * is a live break: the host substitutes a binding's placeholder at most ONCE per
 * request (occurrencesPerBinding = 1, egresssecrets.go), counts every further
 * occurrence as unresolved, and REFUSES a request that still carries one. So a
 * two-header secret written into both headers 503s every HTTPS request to its own
 * allow-listed hosts. One header, chosen as the first free one, is also exactly
 * what the host's own pass would have resolved.
 *
 * A binding whose secret is missing (deleted) contributes nothing — the lease
 * chain drops it for the same reason (orgSecrets/lease.ts, bindingEntitled), so
 * the applied policy and the leased set agree about what exists.
 *
 * A binding with NO free header left on a host gets no rule there, and the host
 * then refuses to arm it. Bind and the routing edit both refuse that state up
 * front (secrets.ts, `header_already_bound`), so this is the tie-break of last
 * resort rather than a state the API can produce.
 */
export function deriveRules(
  bindings: readonly BindingRuleRow[], secrets: readonly SecretRuleRow[],
): TransformRule[] {
  const byId = new Map(secrets.map((s) => [s.id, s]));
  // Binding id order — ULIDs, so creation order. Deterministic on purpose: the
  // claim below is first-come, and a claim decided by whatever order the database
  // happened to return would make two pushes that are supposed to be identical
  // differ.
  const ordered = [...bindings].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const byHost = new Map<string, Record<string, string>>();
  // ── placeholder mode first ───────────────────────────────────────────────
  // A placeholder-mode binding claims no header; it GRANTS substitution in
  // every header its secret names, on every host it allows. Granted before the
  // header-mode pass so that pass sees the grants as taken (freeHeaderFor):
  // the result is the same whatever order the rows were created in, and bind
  // refuses a header-mode binding that would have needed one of them.
  const substByHost = new Map<string, Set<string>>();
  for (const b of ordered) {
    const s = byId.get(b.secretId);
    if (!s || !isPlaceholderMode(s)) continue;
    for (const rawHost of s.allow ?? []) {
      const host = rawHost.toLowerCase();
      let set = substByHost.get(host);
      if (!set) { set = new Set(); substByHost.set(host, set); }
      for (const h of s.headers ?? []) set.add(h.toLowerCase());
    }
  }
  for (const b of ordered) {
    const s = byId.get(b.secretId);
    if (!s || isPlaceholderMode(s)) continue;
    for (const rawHost of s.allow ?? []) {
      const host = rawHost.toLowerCase();
      let headers = byHost.get(host);
      if (!headers) { headers = {}; byHost.set(host, headers); }
      // An explicit `header_name` is a claim on THAT header or nothing — see
      // freeHeaderFor. Expressed through the same helper the bind-time collision
      // check uses, so the refusal and the derive can never disagree about which
      // header a binding would land in.
      const free = freeHeaderFor(
        [{ host, headers, substitute: [...(substByHost.get(host) ?? [])] }], host, s.headers ?? [], b.headerName ?? null,
      );
      if (free === null) continue;
      headers[free] = b.placeholder;
    }
  }
  const hosts = new Set([...byHost.keys(), ...substByHost.keys()]);
  return [...hosts]
    .map((host) => {
      const headers = byHost.get(host) ?? {};
      const substitute = [...(substByHost.get(host) ?? [])].sort();
      return { host, headers, ...(substitute.length ? { substitute } : {}) };
    })
    // A host every one of whose claimants was unplaceable leaves an empty map;
    // the host-agent drops a rule with neither headers nor a grant, so do not
    // emit one.
    .filter((r) => Object.keys(r.headers).length > 0 || (r.substitute?.length ?? 0) > 0)
    .sort((a, b) => (a.host < b.host ? -1 : a.host > b.host ? 1 : 0));
}

/** The live binding rows for a set of sandboxes, plus the secrets they name. */
async function bindingRows(dbOrTx: any, sandboxIds: readonly string[]): Promise<{
  bindings: Array<BindingRuleRow & { sandboxId: string }>; secrets: SecretRuleRow[];
}> {
  if (sandboxIds.length === 0) return { bindings: [], secrets: [] };
  const bindings: Array<BindingRuleRow & { sandboxId: string }> = await dbOrTx
    .select({
      id: sandboxSecretBindings.id,
      sandboxId: sandboxSecretBindings.sandboxId,
      secretId: sandboxSecretBindings.secretId,
      placeholder: sandboxSecretBindings.placeholder,
      headerName: sandboxSecretBindings.headerName,
    })
    .from(sandboxSecretBindings)
    .where(and(
      sandboxIds.length === 1
        ? eq(sandboxSecretBindings.sandboxId, sandboxIds[0])
        : inArray(sandboxSecretBindings.sandboxId, sandboxIds as string[]),
      isNull(sandboxSecretBindings.revokedAt),
    ));
  // inArray is never handed an empty list — an empty ANY() binding is a
  // version-dependent footgun (matches nothing, or errors).
  if (bindings.length === 0) return { bindings, secrets: [] };
  const secretIds = [...new Set(bindings.map((b) => b.secretId))];
  const secrets: SecretRuleRow[] = await dbOrTx
    .select({ id: orgSecrets.id, allow: orgSecrets.allow, headers: orgSecrets.headers, mode: orgSecrets.mode })
    .from(orgSecrets)
    .where(and(inArray(orgSecrets.id, secretIds), isNull(orgSecrets.deletedAt)));
  return { bindings, secrets };
}

/**
 * The transform rules one sandbox's LIVE bindings imply, read straight from the
 * rows. Two plain selects rather than a join: the org_secrets read is keyed on a
 * small id set, and staying inside the query builder keeps this exercisable
 * against the same fake the route tests already drive.
 *
 * Runs on the CALLER's handle, so a bind that inserted its row moments earlier
 * in the same transaction sees it.
 */
export async function derivedRulesFor(dbOrTx: any, sandboxId: string): Promise<TransformRule[]> {
  const { bindings, secrets } = await bindingRows(dbOrTx, [sandboxId]);
  return deriveRules(bindings, secrets);
}

/**
 * The same two reads, keeping the ROWS as well as the rules — which is what a
 * caller needs to ask for `boundSecretHosts` (the domain half of the derive) and
 * `unplacedBindings` (the arming half). Same cost as `derivedRulesFor`: the
 * bindings read short-circuits the secrets read when there is nothing bound, so
 * the overwhelmingly common no-binding sandbox still pays exactly one query.
 */
export async function derivedForSandbox(dbOrTx: any, sandboxId: string): Promise<DerivedForSandbox> {
  const { bindings, secrets } = await bindingRows(dbOrTx, [sandboxId]);
  return { rules: deriveRules(bindings, secrets), bindings, secrets };
}

/** One sandbox's derived rules, WITH the rows they came from — so a caller can
 *  also ask whether every binding actually got a place. */
export type DerivedForSandbox = {
  rules: TransformRule[];
  bindings: BindingRuleRow[];
  secrets: readonly SecretRuleRow[];
};

/**
 * Same derivation, for a SET of sandboxes, in a fixed two queries.
 *
 * Exists for the routing-edit path: changing a secret's allow[]/headers[] changes
 * the derived rules of every sandbox it is bound to at once, and that fan-out has
 * to be checked inside the same transaction as the rewrap. A per-sandbox loop
 * there would put two queries per bound sandbox inside one transaction.
 */
export async function derivedRulesForMany(
  dbOrTx: any, sandboxIds: readonly string[],
): Promise<Map<string, DerivedForSandbox>> {
  const { bindings, secrets } = await bindingRows(dbOrTx, sandboxIds);
  const bySandbox = new Map<string, Array<BindingRuleRow & { sandboxId: string }>>();
  for (const b of bindings) {
    const list = bySandbox.get(b.sandboxId);
    if (list) list.push(b); else bySandbox.set(b.sandboxId, [b]);
  }
  const out = new Map<string, DerivedForSandbox>();
  for (const id of sandboxIds) {
    const rows = bySandbox.get(id) ?? [];
    out.set(id, { rules: deriveRules(rows, secrets), bindings: rows, secrets });
  }
  return out;
}

/**
 * Which live bindings the derived rules left with no header of their own, and on
 * which host.
 *
 * This is the host's own arming condition (secretsPolicySupportsArming: for every
 * allowed host, SOME header this binding named must carry ITS placeholder), and it
 * is checked for EVERY binding on the sandbox rather than only the one being
 * edited — because the host's answer to one unarmable binding is to refuse the
 * sandbox's WHOLE lease, which takes every other credential on it down too. So a
 * routing edit that displaces a co-tenant is exactly as fatal as one that
 * displaces itself.
 */
export function unplacedBindings(d: DerivedForSandbox): Array<{ bindingId: string; host: string }> {
  const byId = new Map(d.secrets.map((s) => [s.id, s]));
  const out: Array<{ bindingId: string; host: string }> = [];
  for (const b of d.bindings) {
    const s = byId.get(b.secretId);
    if (!s) continue;                                    // deleted: the lease drops it too
    for (const rawHost of s.allow ?? []) {
      const host = rawHost.toLowerCase();
      const rule = d.rules.find((r) => r.host === host);
      const headers = rule?.headers ?? {};
      if (isPlaceholderMode(s)) {
        // The host's arming condition for this mode (placeholderBindingSupported):
        // every named header granted, none of them Set by the rule.
        const granted = new Set(rule?.substitute ?? []);
        const names = (s.headers ?? []).map((h) => h.toLowerCase());
        if (!names.every((h) => granted.has(h) && headers[h] === undefined)) out.push({ bindingId: b.id, host });
        continue;
      }
      if (!(s.headers ?? []).some((h) => headers[h] === b.placeholder)) {
        out.push({ bindingId: b.id, host });
      }
    }
  }
  return out;
}

/**
 * Every hostname the live bindings on this sandbox need the policy to reach.
 *
 * The union across bindings, not one list per binding: the policy has to carry
 * ALL of them, and the host's answer to one unreachable credential is to refuse
 * the sandbox's whole lease anyway. Deduped and lowercased so the caller's
 * message names each host once.
 */
export function boundSecretHosts(d: DerivedForSandbox): string[] {
  const bound = new Set(d.bindings.map((b) => b.secretId));
  const out = new Set<string>();
  for (const s of d.secrets) {
    if (!bound.has(s.id)) continue;
    for (const h of s.allow ?? []) out.add(h.toLowerCase());
  }
  return [...out];
}

/**
 * Serialize everything that computes and pushes one sandbox's egress policy.
 *
 * Take this FIRST in any transaction that will read the policy inputs
 * (`sandboxes.metadata` + the live bindings) and then hand the result to a host,
 * and hold it until that host has confirmed. Every such path is a
 * read-modify-write across a host round trip, and without a common serializer
 * they fail OPEN: POST /:id/network reads the old policy, pushes the new one,
 * waits ~15s for the host and only then writes the row — so any pusher that
 * read `metadata` inside that window (a bind's post-commit push, an unbind, the
 * arm-on-boot watcher, a routing-edit re-push) re-derives from the OLD policy
 * and hands the host the LOOSER one, after the new one was applied. The tenant
 * is told 200 {ok:true}, the row stores the lockdown, and the datapath is still
 * open. A row lock cannot close it, because the pushes that matter happen AFTER
 * their transaction has committed and released one.
 *
 * Advisory rather than a row lock on purpose: it blocks only the other policy
 * pushers for THIS sandbox. The heartbeat writer, the reconciler, billing and
 * every reader of the row are untouched, so holding it across the host's apply
 * costs one pooled connection per in-flight policy change and nothing else.
 * hashtext collides only across unrelated sandboxes, and a collision costs one
 * extra wait.
 */
export async function lockSandboxPolicy(tx: any, sandboxId: string): Promise<void> {
  // Bounded, because the holder waits on a host round trip before it commits.
  // Without a timeout a second pusher for the same sandbox blocks for as long
  // as that takes, holding its own connection the whole time — which is how a
  // slow host turns into pool pressure on an endpoint any tenant can call. A
  // caller that loses the race gets a clean error instead of an open-ended
  // wait. SET LOCAL, so it reverts with the transaction.
  await tx.execute(sqlExpr`set local lock_timeout = '20s'`);
  try {
    await tx.execute(sqlExpr`select pg_advisory_xact_lock(hashtext(${'sbx-policy:' + sandboxId}))`);
  } catch (e: any) {
    // 55P03 lock_not_available. The lock is held by another policy change for
    // this same sandbox that is still waiting on its host. That is a busy
    // resource, not a server fault, so it must not surface as a 500 — the
    // caller can simply try again once the other apply lands.
    if (String(e?.code ?? '') === '55P03' || /lock timeout/i.test(String(e?.message ?? ''))) {
      throw new PolicyLockBusyError(sandboxId);
    }
    throw e;
  }
}

/** Another policy change for this sandbox holds the serializer. Retryable. */
export class PolicyLockBusyError extends Error {
  constructor(public readonly sandboxId: string) {
    super('another network policy change for this sandbox is still being applied — retry shortly');
    this.name = 'PolicyLockBusyError';
  }
}

/**
 * The policy actually in force for `sandboxId`: `pol` with its binding-derived
 * transform rules merged in.
 *
 * `pol` is passed in rather than read here because the two callers differ: a
 * push replays the STORED policy, while POST /:id/network has to merge onto the
 * policy the request is about to store, before it is stored.
 *
 * Throws PolicyCapError when the merge exceeds a host ceiling.
 */
export async function effectivePolicy(
  dbOrTx: any, sandboxId: string, pol: NetworkPolicy | null,
): Promise<NetworkPolicy | null> {
  const d = await derivedForSandbox(dbOrTx, sandboxId);
  return withDerivedRules(pol, d.rules, boundSecretHosts(d));
}

/**
 * The same composition for the path about to REPLACE the tenant policy. It is
 * separate from `effectivePolicy` because this path always has a concrete new
 * base, while ordinary reads and replays may have the absent/default-open base.
 * Binding-derived transforms survive either posture unchanged.
 *
 * Throws PolicyCapError when the merge exceeds a host ceiling.
 */
export async function effectivePolicyForApply(
  dbOrTx: any, sandboxId: string, pol: NetworkPolicy,
): Promise<{ ok: true; wire: NetworkPolicy }> {
  const derived = (await derivedRulesForMany(dbOrTx, [sandboxId])).get(sandboxId)!;
  const hosts = boundSecretHosts(derived);
  return { ok: true, wire: withDerivedRules(pol, derived.rules, hosts) ?? pol };
}

/**
 * The `egress` fragment to splice into a host command payload.
 *
 * EVERY transition that hands a sandbox a fresh TAP must carry this. The host's
 * teardownTAP deletes the per-sandbox nft chain, so a start / resume /
 * unarchive / migration that omits it returns a locked-down sandbox to fully
 * open egress — silently, while the control plane still reports the restrictive
 * policy. Carried inside the start command rather than sent after it, because
 * the host applies it before cloud-hypervisor runs and a follow-up command
 * would leave the guest unfiltered for the width of its own boot.
 *
 * It carries the EFFECTIVE policy (stored + derived binding rules), so a
 * sandbox that was bound while it was still provisioning comes up armed, and a
 * host recovering its fleet after a restart re-applies the same bytes a fresh
 * TAP would get. `dbOrTx` is required, not defaulted: the read has to run on the
 * caller's transaction when the enqueue is transactional.
 *
 * Call sites do NOT reach for this directly: `enqueueHostCommand` applies it to
 * every op classified fresh-TAP in hostCommandPolicy.ts, so a new fresh-TAP op
 * cannot be added without the replay.
 */
export async function egressPayload(
  sandboxId: string, sbx: { metadata?: unknown } | null | undefined, dbOrTx: any,
  opts: { /** The caller already proved the row has no live secret bindings. */ noLiveBindings?: boolean } = {},
): Promise<{ egress?: ReturnType<typeof toHostPayload> }> {
  // Derived rules come from the sandbox's live secret bindings and nowhere
  // else (derivedForSandbox → bindingRows). withEgressReplay reads an EXISTS
  // over those bindings in the same statement as the metadata; when it is
  // false the bindings read here can only return nothing, so it is skipped —
  // one round trip less on every create, start, fork and restore.
  const derived = opts.noLiveBindings
    ? { rules: [] as TransformRule[], bindings: [] as BindingRuleRow[], secrets: [] as SecretRuleRow[] }
    : await derivedForSandbox(dbOrTx, sandboxId);
  const stored = storedPolicy(sbx);
  const p = withDerivedRules(stored, derived.rules, boundSecretHosts(derived));
  return p ? { egress: toHostPayload(sandboxId, p) } : {};
}

/**
 * The `metadata` fragment a CHILD sandbox (clone / fork) must carry.
 *
 * A clone/fork mints a NEW sandbox row with its own metadata, so unlike every
 * other fresh-TAP transition there is no policy on the row to replay — it has
 * to be copied from the parent at insert time.
 *
 * DECISION: a child INHERITS its parent's egress policy.
 *   - A locked-down parent must not be able to produce an open child. The child
 *     boots from the parent's memory image: same processes, same credentials in
 *     RAM, same assumptions about what is reachable. "Snapshot it, clone it,
 *     now it can talk to the internet" is a one-request bypass of the control.
 *   - Inheritance is written to the ROW, not just spliced into the clone
 *     command, so the child is honest in both directions: GET /:id/network
 *     reports what is enforced, and every LATER transition of the child (its
 *     own stop→start, migration, restore) replays it from its own metadata via
 *     the normal path. Carrying it only on the wire would reproduce the exact
 *     bug this fixes, one generation down.
 *   - Copied verbatim rather than re-derived, so the replay stays byte-identical
 *     (see NetworkPolicy). A parent on the legacy {mode,cidrs} shape is
 *     normalized to the canonical v2 policy by storedPolicy on the way through.
 *   - It copies the TENANT's policy and nothing else, because that is all the row
 *     holds. Org-secret transform rules are derived per sandbox from its own
 *     bindings, and a clone has none — so a child cannot inherit its parent's
 *     placeholder. It must not: a placeholder is a bearer capability for ONE
 *     sandbox, and a rule carrying one with no binding behind it makes the host
 *     read every request to that host as "this would have carried a credential"
 *     and fail it closed, forever.
 * A child is never LESS restricted than its parent; loosening it is an explicit
 * POST /:id/network on the child.
 */
export function inheritedNetworkMetadata(
  parent: { metadata?: unknown } | null | undefined,
): { network: NetworkPolicy } | Record<string, never> {
  const p = storedPolicy(parent);
  if (!p) return {};
  // Ownership does not transfer with a clone. The child inherits the enforced
  // lockdown byte-for-byte, but it was not itself created by the atomic
  // `secrets:` synthesis and therefore must not auto-delete that policy after a
  // later attach/detach cycle.
  const { source: _source, ...network } = p as NetworkPolicy & { source?: string };
  return { network };
}

// ── Blocked connections (GET /v1/sandboxes/:id/network/blocked) ─────────────
//
// The host keeps, per sandbox and in memory, the egress its policy denied:
// proxy refusals by SNI / Host name, firewall drops by destination address,
// port and protocol (at most 10/s per deny rule, burst 20), and DNS refusals
// by name. The buffer is cleared when the sandbox's TAP is (re)created and
// lives in host-agent memory. Aggregated per
// (destination, port, protocol) with a count and first/last seen, at most
// BLOCKED_CAPACITY entries (the least recently seen is evicted). The host never
// sends a URL path, a header, a body or a query string; this projection still
// cuts every destination at the first character a hostname or address cannot
// hold, so nothing that slipped through could reach a caller.

/** Entries the host keeps per sandbox (egressblocked.go blockedCapacity). */
export const BLOCKED_CAPACITY = 200;
const BLOCKED_PROTOCOLS = new Set(['tcp', 'udp', 'icmp', 'icmpv6', 'dns', 'other']);
const BLOCKED_VIA = new Set(['proxy', 'firewall', 'dns']);

export interface BlockedConnection {
  destination: string;
  port: number;
  protocol: 'tcp' | 'udp' | 'icmp' | 'icmpv6' | 'dns' | 'other';
  via: 'proxy' | 'firewall' | 'dns';
  count: number;
  first_seen: string;
  last_seen: string;
}

const iso = (v: unknown): string | null => {
  if (typeof v !== 'string') return null;
  const t = Date.parse(v);
  return Number.isFinite(t) ? new Date(t).toISOString() : null;
};

/** A hostname or an IPv4/IPv6 literal, lowercased, cut at the first character
 *  neither can contain, at most 253 characters. Empty when nothing is left. */
export function blockedDestination(v: unknown): string {
  if (typeof v !== 'string') return '';
  const m = /^[a-z0-9._:*-]*/.exec(v.trim().toLowerCase());
  return (m?.[0] ?? '').slice(0, 253);
}

/** The host's `sandbox.egress_blocked` result, validated and clamped: unknown
 *  enum values and unparseable rows are dropped, newest first, capped. */
export function blockedView(raw: unknown): { capacity: number; evicted: number; firewall_recording: boolean; entries: BlockedConnection[] } {
  const r = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  const out: BlockedConnection[] = [];
  for (const e of Array.isArray(r.entries) ? r.entries : []) {
    if (!e || typeof e !== 'object') continue;
    const x = e as Record<string, unknown>;
    const destination = blockedDestination(x.destination);
    const protocol = String(x.protocol);
    const via = String(x.via);
    const first = iso(x.first_seen), last = iso(x.last_seen);
    if (!destination || !BLOCKED_PROTOCOLS.has(protocol) || !BLOCKED_VIA.has(via) || !first || !last) continue;
    const port = Number.isInteger(x.port) && (x.port as number) >= 0 && (x.port as number) <= 65535 ? x.port as number : 0;
    const count = Number.isInteger(x.count) && (x.count as number) >= 1 ? x.count as number : 1;
    out.push({ destination, port, protocol: protocol as BlockedConnection['protocol'], via: via as BlockedConnection['via'], count, first_seen: first, last_seen: last });
  }
  out.sort((a, b) => (a.last_seen < b.last_seen ? 1 : a.last_seen > b.last_seen ? -1 : 0));
  const evicted = Number.isInteger(r.evicted) && (r.evicted as number) >= 0 ? r.evicted as number : 0;
  // false: the host could not open its firewall log (NFLOG), so drops by
  // address are still enforced but not recorded. Proxy and DNS refusals are.
  const firewall_recording = r.firewall !== false;
  return { capacity: BLOCKED_CAPACITY, evicted, firewall_recording, entries: out.slice(0, BLOCKED_CAPACITY) };
}
