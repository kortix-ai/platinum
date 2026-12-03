// Residential proxy: a sandbox opts in with `network.residential_proxy` and its
// web traffic (:80/:443) leaves through a residential IP instead of the host's
// datacenter address. The host-agent re-originates each connection through an
// HTTP CONNECT proxy (hosts/host-agent/cmd/host-agent/upstream.go); this module
// owns the provider half: is it configured, and which proxy URL does a sandbox
// get.
//
// The URL carries Platinum's provider credential. It is built on demand for the
// host that asks (POST /internal/hosts/:id/residential-proxy) and is never
// persisted: not in sandboxes.metadata, not in host_commands, not in a log.
//
// A provider is one function from (session id, options) to a proxy URL. Adding a
// provider is adding one entry to PROVIDERS; the host does not change.

// Pure on purpose: no config, no db. api/network.ts imports it, and network.ts is
// imported by modules whose tests mock the db client; a transitive config import
// would load the real client first. The kill switch is read in residentialGrants.ts.
import { createHash } from 'node:crypto';

interface ResidentialOptions {
  /** ISO 3166-1 alpha-2, lowercase. null = the provider's pool, any country. */
  country: string | null;
  /** The saved browser profile the sandbox's browser was started from, and the
   *  sandbox's org (residentialGrants.ts browserProfileOf). null or absent: the
   *  sandbox is its own session. */
  profile?: { orgId: string; profileId: string } | null;
}

type Provider = {
  configured: () => boolean;
  proxyUrl: (session: string, opts: ResidentialOptions) => string;
};

/**
 * The sticky session id: the provider keeps one exit IP for it while that
 * residential device stays online, which a browser session needs (a login that
 * changes IP mid-flow is a bot signal), and moves it to another when the device
 * drops (measured 2026-10-30: one change within ~10 min of a session). Always
 * 8 hex characters: IPRoyal's session rule is exactly 8 alphanumerics.
 *
 * A browser started from a saved profile is keyed by (org, profile, country), so
 * every browser started from that profile leaves from the same IP. The profile
 * already makes them the same machine (browsers/fingerprint.ts, seeded by the
 * profile id) carrying the same cookies; arriving from a new IP on every run
 * read as a new location and drew challenges and logouts. The country is part of
 * the key so a profile reused with another country never asks the provider to
 * move one session across countries. Two such browsers running at once share
 * the IP.
 *
 * Anything else (a browser without a profile, a plain sandbox) is keyed by its
 * sandbox, exactly as before: the same input, so a running sandbox keeps its
 * session across this change.
 */
export function residentialSessionId(sandboxId: string, opts: ResidentialOptions): string {
  const seed = opts.profile
    ? `pt-resi-profile:${JSON.stringify([opts.profile.orgId, opts.profile.profileId, opts.country ?? ''])}`
    : `pt-resi:${sandboxId}`;
  return createHash('sha256').update(seed).digest('hex').slice(0, 8);
}

const PROVIDERS: Record<string, Provider> = {
  // https://docs.iproyal.com/proxies/residential/proxy: HTTP CONNECT on
  // geo.iproyal.com:12321; targeting goes in the password as `_key-value`
  // pairs. Session: exactly 8 alphanumerics; lifetime: one unit, 1s..7d.
  iproyal: {
    configured: () => !!process.env.IPROYAL_PROXY_USERNAME && !!process.env.IPROYAL_PROXY_PASSWORD,
    proxyUrl: (session, { country }) => {
      const user = encodeURIComponent(process.env.IPROYAL_PROXY_USERNAME!);
      const pass = encodeURIComponent(
        process.env.IPROYAL_PROXY_PASSWORD!
        + (country ? `_country-${country}` : '')
        + `_session-${session}_lifetime-7d`,
      );
      return `http://${user}:${pass}@geo.iproyal.com:12321`;
    },
  },
};

function provider(): Provider | null {
  return PROVIDERS[process.env.RESIDENTIAL_PROXY_PROVIDER || 'iproyal'] ?? null;
}

export class ResidentialProxyUnavailable extends Error {
  readonly code = 'residential_proxy_unavailable';
  constructor() { super('residential proxies are not available on this deployment'); }
}

/** The org has not paid real money yet (residentialGrants.ts residentialProxyPaidFor). Answered 402. */
export class ResidentialProxyRequiresPayment extends Error {
  readonly code = 'residential_proxy_requires_payment';
  constructor() {
    super('the residential proxy is available once your organization has bought credits; trial and promotional credit do not count. Buy credits on the billing page, then try again');
  }
}

/** A provider credential is configured for this deployment. */
export function residentialProxyConfigured(): boolean {
  return !!provider()?.configured();
}

export function residentialProxyUrl(sandboxId: string, opts: ResidentialOptions): string {
  const p = provider();
  if (!p?.configured()) throw new ResidentialProxyUnavailable();
  return p.proxyUrl(residentialSessionId(sandboxId, opts), opts);
}

/**
 * Hosts a residential sandbox reaches directly, before the caller's own bypass
 * list. Package installs and clones stay fast and are not billed as proxy
 * traffic; none of these blocks a datacenter address.
 */
export const RESIDENTIAL_DEFAULT_BYPASS: readonly string[] = [
  'registry.npmjs.org', 'registry.yarnpkg.com', 'bun.sh',
  'pypi.org', 'files.pythonhosted.org',
  'github.com', '*.github.com', '*.githubusercontent.com', 'ghcr.io',
  'registry-1.docker.io', 'auth.docker.io', 'production.cloudflare.docker.com',
  'proxy.golang.org', 'sum.golang.org', 'crates.io', 'index.crates.io', 'static.crates.io',
  'deb.debian.org', 'security.debian.org', 'archive.ubuntu.com', 'security.ubuntu.com',
  'dl-cdn.alpinelinux.org', 'repo.maven.apache.org', 'rubygems.org',
  '*.platinum.dev',
];
