// Custom domains for apps: a hostname of the customer's own that serves an app,
// next to its <slug>.<apps domain> URL.
//
// A domain is added as pending with a random token. It is verified when its DNS
// carries the token in a TXT record at _platinum-verify.<hostname> AND the name
// points at us: a CNAME to the app's own hostname, or, where there is no CNAME
// (an apex), addresses that are the app hostname's own. The TXT proves the caller controls the name's DNS; the pointer proves traffic for
// it can reach us. Only a verified (or active) row routes or gets a certificate
// (sandboxProxy.ts, tlsAsk.ts), and the database holds at most one such row per
// hostname (app_custom_domains_verified_hostname_uniq), so a pending claim on a
// name never blocks the org that proves it. The proof is looked at again for as
// long as the domain serves (apps/domainChecks.ts).
//
// Bounded growth: MAX_CUSTOM_DOMAINS_PER_APP rows per app, deleted with the app.

import { randomBytes } from 'node:crypto';
import { Resolver } from 'node:dns/promises';
import { isIP } from 'node:net';
import { domainToASCII, domainToUnicode } from 'node:url';
import { getDomain } from 'tldts';
import { appHost, appsDomain } from '../appDomain';
import { isBlockedIp, v6Hextets } from '../net/publicEgress';
import { regionalApiOrigins } from '../regions';

/** Hard cap per app. Each row is one hostname; nothing else grows with it. */
export const MAX_CUSTOM_DOMAINS_PER_APP = 10;

/** The TXT record's name is this label under the hostname. */
export const VERIFY_LABEL = '_platinum-verify';
const VERIFY_PREFIX = 'pt-verify=';
/** The TXT record's own name must fit DNS's 253 characters too. */
export const MAX_HOSTNAME_LENGTH = 253 - `${VERIFY_LABEL}.`.length;

export const newVerificationToken = (): string => randomBytes(18).toString('base64url');

const LABEL = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?$/;

type Env = Record<string, string | undefined>;

/** The hostname a setting names, whether it is written as a URL, `host:port`, `.domain` or a bare name. */
const hostOf = (raw: string | undefined): string | null => {
  const v = (raw ?? '').trim().replace(/^\.+/, '');
  if (!v) return null;
  try { return new URL(v.includes('://') ? v : `https://${v}`).hostname.replace(/\.+$/, '') || null; }
  catch { return null; }
};

const OWN_DOMAIN_ENV = ['PT_APPS_DOMAIN', 'PT_SBX_DOMAIN', 'PT_E2B_DOMAIN', 'PT_DIRECT_SUFFIX', 'PT_COOKIE_DOMAIN', 'PT_API_HOST',
  'PT_PUBLIC_API_URL', 'PT_API_URL', 'PT_AUTH_BASE_URL', 'PT_PUBLIC_APP_ORIGIN', 'PT_CP_PEER_ORIGINS',
  'PT_AUTH_TRUSTED_ORIGINS', 'PT_DASHBOARD_ORIGINS'] as const;
// The proxy asks for every request to a custom domain, so the list is built once
// per distinct set of values, live region map included, not parsed per request.
let ownMemo: { key: string; list: string[] } | null = null;
/**
 * Domains this installation serves itself. A customer hostname at or under one
 * of them is refused: it would take over a name of ours, and under the session
 * cookie's domain it would receive every signed-in user's platform cookie.
 */
export function ownDomains(env: Env = process.env): string[] {
  const key = [...OWN_DOMAIN_ENV.map((k) => env[k] ?? ''), ...regionalApiOrigins()].join('\n');
  if (ownMemo?.key === key) return ownMemo.list;
  const list = buildOwnDomains(env);
  ownMemo = { key, list };
  return list;
}
function buildOwnDomains(env: Env): string[] {
  const peers = (env.PT_CP_PEER_ORIGINS ?? '').split(',').map((p) => p.split('=').slice(1).join('='));
  return [...new Set([
    'platinum.dev', appsDomain(env), env.PT_SBX_DOMAIN, env.PT_E2B_DOMAIN, env.PT_DIRECT_SUFFIX, env.PT_COOKIE_DOMAIN,
    env.PT_API_HOST, env.PT_PUBLIC_API_URL, env.PT_API_URL, env.PT_AUTH_BASE_URL, env.PT_PUBLIC_APP_ORIGIN, ...peers, ...regionalApiOrigins(),
    // The dashboards' origins. One written as a pattern names no host.
    ...[env.PT_AUTH_TRUSTED_ORIGINS, env.PT_DASHBOARD_ORIGINS].flatMap((v) => (v ?? '').split(',')).filter((o) => !o.includes('*')),
  ].map(hostOf).filter((d): d is string => !!d && !isIP(d)))];
}

/** Names no customer can hold in public DNS. */
const SPECIAL = ['localhost', 'local', 'internal', 'invalid', 'test', 'example', 'onion', 'home.arpa', 'ts.net'];

const atOrUnder = (host: string, domain: string) => host === domain || host.endsWith(`.${domain}`);

const TOO_LONG = `hostname is longer than ${MAX_HOSTNAME_LENGTH} characters`;

export type NormalizedDomain = { ok: true; hostname: string } | { ok: false; error: string };

/** The canonical hostname (lowercase, no trailing dot, IDN as punycode), or why it cannot be a custom domain. */
export function normalizeCustomDomain(raw: unknown, env: Env = process.env): NormalizedDomain {
  const no = (error: string): NormalizedDomain => ({ ok: false, error });
  if (typeof raw !== 'string') return no('hostname must be a string');
  let h = raw.trim().toLowerCase();
  if (!h) return no('hostname is required');
  if (h.length > 1000) return no(TOO_LONG);
  if (/\s/.test(h)) return no('hostname cannot contain spaces');
  if (h.includes('://')) return no('give the hostname only, without http:// or https://');
  if (/[/?#@\\]/.test(h)) return no('give the hostname only, without a path, query or credentials');
  if (h.includes('*')) return no('wildcard domains are not supported; add each hostname');
  if (h.startsWith('[') || isIP(h)) return no('an IP address cannot be a custom domain; use a hostname');
  if (h.includes(':')) return no('give the hostname without a port');
  if (h.endsWith('.')) h = h.slice(0, -1);
  if (/[^\x00-\x7f]/.test(h)) h = domainToASCII(h) || h;
  if (h.includes('_')) return no('a hostname cannot contain underscores');
  if (h.length > MAX_HOSTNAME_LENGTH) return no(TOO_LONG);
  const labels = h.split('.');
  if (labels.length < 2) return no('use a fully qualified domain such as app.example.com');
  const bad = labels.find((l) => l.length < 1 || l.length > 63 || !LABEL.test(l));
  if (bad !== undefined) return no(bad ? `"${bad}" is not a valid DNS label` : 'hostname has an empty label');
  if (/^\d+$/.test(labels[labels.length - 1]!)) return no('the top-level domain cannot be numeric');
  // As a browser reads it: `127.0x1` and `0177.1` are addresses, not names.
  let asUrl = '';
  try { asUrl = new URL(`http://${h}`).hostname; } catch { /* not a host */ }
  if (isIP(asUrl)) return no('an IP address cannot be a custom domain; use a hostname');
  // An xn-- label must be the encoding of a real name, and its only one.
  const idn = labels.some((l) => l.startsWith('xn--'));
  if (asUrl !== h || (idn && domainToASCII(domainToUnicode(h)) !== h)) return no(`${h} is not a valid domain name`);
  if (SPECIAL.some((d) => atOrUnder(h, d))) return no(`${h} is not a public domain`);
  const ours = ownDomains(env).find((d) => atOrUnder(h, d));
  if (ours) return no(`${h} is under ${ours}, a domain of this platform`);
  return { ok: true, hostname: h };
}

export type DnsInstructions = {
  txt: { type: 'TXT'; host: string; value: string };
  cname: { type: 'CNAME'; host: string; target: string };
  is_apex: boolean;
  apex_note: string | null;
};

/** The records a customer adds. The CNAME target is the app's own hostname: a DNS name never carries a port. */
export function dnsInstructionsFor(hostname: string, token: string, appSlug: string): DnsInstructions {
  // Its registrable domain itself: example.com, and example.co.uk too.
  const isApex = (getDomain(hostname) ?? hostname) === hostname;
  return {
    txt: { type: 'TXT', host: `${VERIFY_LABEL}.${hostname}`, value: `${VERIFY_PREFIX}${token}` },
    cname: { type: 'CNAME', host: hostname, target: appHost(appSlug) },
    is_apex: isApex,
    apex_note: isApex
      ? 'An apex domain cannot hold a CNAME at most DNS providers. Use your provider\'s CNAME flattening or ALIAS/ANAME record to the target, or A/AAAA records to the same addresses the target resolves to.'
      : null,
  };
}

// ── DNS, injectable for tests ─────────────────────────────────────────────
export type DomainsDnsResolver = {
  resolveTxt(name: string): Promise<string[][]>;
  resolveCname(name: string): Promise<string[]>;
  resolve4(name: string): Promise<string[]>;
  resolve6(name: string): Promise<string[]>;
  /** Drops the lookups still waiting. */
  cancel?(): void;
};
let testResolver: DomainsDnsResolver | null = null;
export function __setDomainsDnsResolverForTests(r: DomainsDnsResolver | null): void { testResolver = r; }
let testServers: string[] | null = null;
/** The real resolver, asking these servers (`ip:port`) in place of the system's. */
export function __setDomainsDnsServersForTests(servers: string[] | null): void { testServers = servers; }

/**
 * A resolver for one check. A resolver caches what it was told, "no such
 * record" included, for up to the zone's TTL, and node:dns's own functions
 * share one for the life of the process: a customer who corrected a record
 * would be told for that long that it is still wrong.
 */
function newResolver(): DomainsDnsResolver {
  const r = new Resolver({ timeout: 1500, tries: 2 });
  if (testServers) r.setServers(testServers);
  return r;
}

/** How long one lookup may take before the check says DNS did not answer. */
const DNS_TIMEOUT_MS = 5000;

/** The records found ([] = DNS says there are none), or null: DNS did not answer, which says nothing. */
async function records<T>(lookup: Promise<T[]>): Promise<T[] | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([lookup, new Promise<null>((done) => { timer = setTimeout(() => done(null), DNS_TIMEOUT_MS); })]);
  } catch (e: any) {
    return e?.code === 'ENOTFOUND' || e?.code === 'ENODATA' ? [] : null;
  } finally { clearTimeout(timer); }
}
const dnsName = (s: string) => s.trim().toLowerCase().replace(/\.$/, '');
/** One spelling per address. */
const sameIp = (ip: string) => v6Hextets(ip.toLowerCase())?.join(':') ?? ip;

export type DnsVerdict =
  | { ok: true }
  | {
    ok: false; code: 'txt_missing' | 'dns_not_pointed' | 'dns_timeout'; error: string;
    details: { txt_found: string[]; cname_found: string[]; addresses_found: string[] };
  };

/**
 * Whether the hostname's DNS carries the token and points at `target`: by a
 * CNAME to exactly it, or, with no CNAME, by addresses that are all public and
 * all `target`'s own. Anything else would verify a name that never reaches us.
 */
export async function verifyDomainDns(hostname: string, token: string, expectedTarget: string): Promise<DnsVerdict> {
  const resolver = testResolver ?? newResolver();
  try { return await judgeDns(resolver, hostname, token, expectedTarget); }
  finally { resolver.cancel?.(); }
}

async function judgeDns(resolver: DomainsDnsResolver, hostname: string, token: string, expectedTarget: string): Promise<DnsVerdict> {
  const want = `${VERIFY_PREFIX}${token}`, target = dnsName(expectedTarget);
  const [txt, cnames, a, aaaa] = await Promise.all([
    records(resolver.resolveTxt(`${VERIFY_LABEL}.${hostname}`)),
    records(resolver.resolveCname(hostname)),
    records(resolver.resolve4(hostname)),
    records(resolver.resolve6(hostname)),
  ]);
  // A TXT record longer than 255 bytes arrives as chunks of one string.
  const txtFound = (txt ?? []).map((chunks) => chunks.join(''));
  const cnameFound = (cnames ?? []).map(dnsName), addresses = [...a ?? [], ...aaaa ?? []];
  const no = (code: 'txt_missing' | 'dns_not_pointed' | 'dns_timeout', error: string): DnsVerdict => ({
    ok: false, code, error,
    details: { txt_found: txtFound.slice(0, 10), cname_found: cnameFound.slice(0, 10), addresses_found: addresses.slice(0, 10) },
  });
  const unanswered = () => no('dns_timeout', `DNS for ${hostname} did not answer. Nothing was decided; verify again in a moment.`);
  const elsewhere = (found: string) => no('dns_not_pointed',
    `${hostname} ${found}: add a CNAME record to ${target} (at an apex, an ALIAS or the addresses ${target} has; no proxy or CDN in front), wait for DNS to update, and verify again.`);

  if (!txt) return unanswered();
  if (!txtFound.includes(want)) {
    return no('txt_missing', `no TXT record "${want}" at ${VERIFY_LABEL}.${hostname} yet. Add it, wait for DNS to update, and verify again.`);
  }
  if (!cnames) return unanswered();
  if (cnameFound.length) return cnameFound.every((n) => n === target) ? { ok: true } : elsewhere(`is a CNAME to ${cnameFound[0]}`);
  if (addresses.some(isBlockedIp)) return elsewhere('has an address that is not public');
  if (!a || !aaaa) return unanswered();
  if (!addresses.length) return elsewhere('does not point here yet');
  const [t4, t6] = await Promise.all([records(resolver.resolve4(target)), records(resolver.resolve6(target))]);
  const ours = new Set([...t4 ?? [], ...t6 ?? []].filter((ip) => !isBlockedIp(ip)).map(sameIp));
  // Our own name not resolving says nothing about the customer's.
  if (!ours.size) return no('dns_timeout', `${target}, the app's own name, has no public address to compare with right now. Nothing was decided; verify again in a moment, or use a CNAME.`);
  if (addresses.every((ip) => ours.has(sameIp(ip)))) return { ok: true };
  return t4 && t6 ? elsewhere('has an address that is not ours') : unanswered();
}

// ── route cache eviction ──────────────────────────────────────────────────
// The proxy caches a custom domain's route, and holds sockets open on it. It
// registers here to be told, so nothing in this module imports the proxy.
let evictor: ((hostname: string, appId: string) => void) | null = null;
export function registerDomainRouteEvictor(fn: (hostname: string, appId: string) => void): void { evictor = fn; }
/** `appId`'s domain at this hostname changed, and it has committed. Another app may hold the hostname by now. */
export function evictDomainRoute(hostname: string, appId: string): void {
  try { evictor?.(hostname, appId); } catch (e: any) { console.warn(`[apps] evict domain route ${hostname}: ${e?.message ?? e}`); }
}
