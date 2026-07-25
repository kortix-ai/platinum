import { z } from 'zod';
import { egressCidr } from './egressCidr';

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

const MAX_HEADERS_PER_HOST = 16;
const MAX_RULE_HOSTS = 32;
const MAX_HEADER_NAME = 64;
const MAX_HEADER_VALUE = 1024;
const MAX_LIST = 64;
/** Whole-object ceiling, checked on the RAW body before anything is expanded. */
const MAX_NETWORK_BYTES = 8 * 1024;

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
  }
});

const RuleZ = z.object({
  transform: z.object({ headers: HeadersZ.default({}) }).default({ headers: {} }),
});

// ── Request schema ──────────────────────────────────────────────────────────

export const NetworkInputZ = z.object({
  // E2B `allowInternetAccess`. Falsy ≡ deny_out: ['0.0.0.0/0'] (their words).
  allow_internet_access: z.boolean().optional(),
  allowInternetAccess:   z.boolean().optional(),
  network: z.object({
    allow_out: z.array(z.string().max(300)).max(MAX_LIST).optional(),
    allowOut:  z.array(z.string().max(300)).max(MAX_LIST).optional(),
    deny_out:  z.array(z.string().max(300)).max(MAX_LIST).optional(),
    denyOut:   z.array(z.string().max(300)).max(MAX_LIST).optional(),
    rules:     z.record(z.string().max(300), z.array(RuleZ).max(8)).optional(),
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
  /** Per-host request transforms, applied by the proxy. */
  rules: Array<{ host: string; headers: Record<string, string> }>;
  /** Whether the host must redirect :80/:443 into the egress proxy. False keeps
   *  the pure-nft path: no proxy in the datapath, no added latency, no MITM. */
  proxy: boolean;
}

/** Resolvers baked into every Platinum guest image's /etc/resolv.conf
 *  (infra/scripts/template-from-docker.sh). Auto-allowed on :53 when domain
 *  filtering is on, otherwise a default-deny policy would break DNS and the
 *  domain allow-list could never resolve anything. */
export const GUEST_RESOLVERS = ['1.1.1.1/32', '8.8.8.8/32'];

export const ALL_TRAFFIC = '0.0.0.0/0';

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

  // Transforms deliberately do NOT require deny-all: "inject a header on calls
  // to api.example.com" is a valid ask on an otherwise open sandbox, and a rule
  // grants no egress by itself (E2B says the same).
  const proxy = domains.length > 0 || rules.length > 0;

  return {
    v: 2,
    allow: uniq(allow),
    deny: uniq(deny),
    domains: uniq(domains),
    allowDns: domains.length > 0 ? [...GUEST_RESOLVERS] : [],
    rules,
    proxy,
  };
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

/** Host-agent wire payload for `sandbox.egress_policy`. */
export function toHostPayload(sandboxId: string, p: NetworkPolicy) {
  return { sandboxId, ...legacyView(p), ...p };
}

/** Read-back shape for GET /:id/network — E2B's vocabulary, not nft's. */
export function toPublicView(p: NetworkPolicy, appliedAt?: string) {
  return {
    allow_internet_access: !p.deny.includes(ALL_TRAFFIC),
    allow_out: [...p.allow, ...p.domains],
    deny_out: p.deny,
    rules: Object.fromEntries(p.rules.map((r) => [r.host, [{ transform: { headers: r.headers } }]])),
    proxy: p.proxy,
    applied_at: appliedAt,
  };
}

/** True when the two policies enforce the same thing (skip a redundant apply). */
export function samePolicy(a: NetworkPolicy | null, b: NetworkPolicy | null): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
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
  if (m.network && m.network.v === 2) return m.network as NetworkPolicy;
  if (m.egress?.mode === 'allow' || m.egress?.mode === 'deny') {
    return policyFromLegacy(m.egress.mode, m.egress.cidrs ?? []);
  }
  return null;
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
 */
export function egressPayload(sandboxId: string, sbx: { metadata?: unknown } | null | undefined) {
  const p = storedPolicy(sbx);
  return p ? { egress: toHostPayload(sandboxId, p) } : {};
}
