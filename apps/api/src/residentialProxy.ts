// Residential proxy: a sandbox opts in with `network.residential_proxy` and its
// web traffic (:80/:443) leaves through a residential IP instead of the host's
// datacenter address. The host-agent re-originates each connection through an
// HTTP CONNECT proxy (hosts/host-agent/cmd/host-agent/upstream.go); this module
// owns the provider half: which providers are configured, in which order, and
// which proxy URL a sandbox gets from one of them.
//
// The URL carries Platinum's provider credential. It is built on demand for the
// host that asks (POST /internal/hosts/:id/residential-proxy) and is never
// persisted: not in sandboxes.metadata, not in host_commands, not in a log, not
// in an error message.
//
// ── Providers ───────────────────────────────────────────────────────────────
// A provider is handed a provider-neutral ResidentialSession (a sticky session
// key, a country, and any state, city, ASN or mobile pool: residentialTargeting.ts)
// and maps it into its own syntax. Adding a provider is
// adding one entry to PROVIDERS; the host does not change, because every
// provider here is an HTTP CONNECT proxy with Basic credentials, which is all
// upstream.go speaks (it refuses any other scheme).
//
// A deployment lists the providers it uses, in order of preference:
// RESIDENTIAL_PROXY_PROVIDERS=brightdata,iproyal. RESIDENTIAL_PROXY_PROVIDER
// (one name) is the older spelling of a list of one; with neither set the list
// is `iproyal`. A listed provider whose env keys are not all set is not
// configured and is skipped; so is a name this file does not know.
//
// Which configured provider serves one sandbox (health, stickiness, a per-org
// override) is chooseResidentialProvider below, fed by residentialGrants.ts.

// Pure on purpose: no config, no db. api/network.ts imports it, and network.ts is
// imported by modules whose tests mock the db client; a transitive config import
// would load the real client first. The kill switch is read in residentialGrants.ts.
import { createHash } from 'node:crypto';
import { PROVIDER_TARGETING, providerTargetingProblem, describeTarget, type ResidentialTarget } from './residentialTargeting';

interface ResidentialOptions {
  /** ISO 3166-1 alpha-2, lowercase. null = the provider's pool, any country. */
  country: string | null;
  /** The saved browser profile the sandbox's browser was started from, and the
   *  sandbox's org (residentialGrants.ts browserProfileOf). null or absent: the
   *  sandbox is its own session. */
  profile?: { orgId: string; profileId: string } | null;
  /** Which of the session's exits (residentialGrants.ts residentialSessionOf): 0 or
   *  absent is the session's first; each rotation is a new session, so a new exit. */
  session?: number;
}

/** What a provider is given, in no provider's syntax. */
export interface ResidentialSession {
  /** The sticky session key (residentialSessionKey): 16 lowercase hex characters.
   *  The same key asks the provider for the same exit IP. */
  key: string;
  /** ISO 3166-1 alpha-2, lowercase. null = any country. */
  country: string | null;
  /** A state, city, ASN or the mobile pool (residentialTargeting.ts), in no provider's
   *  syntax; its country is `country` above. Absent: the country alone. */
  target?: ResidentialTarget;
}

/** The session's targeting, country included, as residentialTargeting.ts reads it. */
const targetOfSession = (s: ResidentialSession): ResidentialTarget => ({ ...s.target, country: s.country });

export interface ResidentialProvider {
  /** Every env key the provider needs is set (and not blank). */
  configured: () => boolean;
  /** The HTTP CONNECT proxy URL, http://user:pass@host:port, both parts
   *  percent-encoded. Carries the credential: never log it, never put it in an
   *  error. Called only when configured() is true. */
  proxyUrl: (s: ResidentialSession) => string;
}

/**
 * The sticky session key: the provider keeps one exit IP for it while that
 * residential device stays online, which a browser session needs (a login that
 * changes IP mid-flow is a bot signal), and moves it to another when the device
 * drops (measured 2026-10-30: one change within ~10 min of a session). 16 hex
 * characters, the first 16 of one SHA-256; each provider takes what its own
 * session rule allows (IPRoyal: exactly 8 alphanumerics, the first 8).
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
 *
 * `session` above 0 is a rotated session: the managed browser's exit check found
 * the exit outside the country asked for (browsers/proxy.ts applyProxy), and a
 * new key asks the provider for another exit. 0 adds nothing to the seed, so
 * every session that was never rotated keeps its key.
 */
export function residentialSessionKey(sandboxId: string, opts: ResidentialOptions): string {
  const n = opts.session && Number.isSafeInteger(opts.session) && opts.session > 0 ? opts.session : 0;
  const seed = opts.profile
    ? `pt-resi-profile:${JSON.stringify([opts.profile.orgId, opts.profile.profileId, opts.country ?? '', ...(n ? [n] : [])])}`
    : `pt-resi:${sandboxId}${n ? `#${n}` : ''}`;
  return createHash('sha256').update(seed).digest('hex').slice(0, 16);
}

/**
 * One candidate session of a browser's exit race (browsers/exitRace.ts): the `index`-th of
 * the sessions raced for browser `browserId`, in the same 16-hex shape as
 * residentialSessionKey, so each provider takes it as it takes any session. Seeded by the
 * browser, which exists before its sandbox does: the race starts before the sandbox create.
 * The winner is recorded on the sandbox (residentialGrants.ts RESIDENTIAL_EXIT_KEY) and
 * replaces the sandbox's own key in every grant of it.
 */
export function exitRaceSessionKey(browserId: string, index: number): string {
  return createHash('sha256').update(`pt-resi-race:${browserId}#${index}`).digest('hex').slice(0, 16);
}

/** IPRoyal's form of the session key: its first 8 characters, the session every
 *  running IPRoyal sandbox already has. */
export function residentialSessionId(sandboxId: string, opts: ResidentialOptions): string {
  return residentialSessionKey(sandboxId, opts).slice(0, 8);
}

const env = (k: string): string => process.env[k] ?? '';
const allSet = (...keys: string[]) => keys.every((k) => env(k).trim() !== '');
const enc = encodeURIComponent;

export const PROVIDERS: Readonly<Record<string, ResidentialProvider>> = {
  // https://docs.iproyal.com/proxies/residential/proxy: HTTP CONNECT on
  // geo.iproyal.com:12321; targeting goes in the password as `_key-value`
  // pairs. Session: exactly 8 alphanumerics; lifetime: one unit, 1s..7d.
  iproyal: {
    configured: () => allSet('IPROYAL_PROXY_USERNAME', 'IPROYAL_PROXY_PASSWORD'),
    proxyUrl: (s) => {
      const pass = env('IPROYAL_PROXY_PASSWORD')
        + PROVIDER_TARGETING.iproyal!.options(targetOfSession(s))
        + `_session-${s.key.slice(0, 8)}_lifetime-7d`;
      return `http://${enc(env('IPROYAL_PROXY_USERNAME'))}:${enc(pass)}@geo.iproyal.com:12321`;
    },
  },
  // Bright Data residential, read 2026-12-02:
  // - brd.superproxy.io:44445, HTTP CONNECT. 44445 is the port of Bright Data's
  //   current certificate; the certificates of 22225 and 33335 expired
  //   2026-09-25 (https://docs.brightdata.com/general/account/ssl-certificate,
  //   https://docs.brightdata.com/proxy-networks/residential/send-your-first-request).
  // - Username brd-customer-<customer id>-zone-<zone>[-<option>...], password the
  //   zone password (https://docs.brightdata.com/proxy-networks/config-options).
  // - -country-xx, two letters, lowercase only
  //   (https://docs.brightdata.com/api-reference/proxy/geolocation-targeting).
  // - -session-<id>, alphanumerics only; a session idle for 5 minutes gets a
  //   new peer (https://docs.brightdata.com/api-reference/proxy/rotate_ips).
  // - The glob_ prefix makes a session ignore the client's source IP, which
  //   Bright Data otherwise keys the session with
  //   (https://docs.brightdata.com/proxy-networks/faqs). Without it a sandbox
  //   moved to another host, or two browsers of one profile on two hosts, would
  //   leave from different IPs under one key.
  brightdata: {
    configured: () => allSet('BRIGHTDATA_CUSTOMER_ID', 'BRIGHTDATA_ZONE', 'BRIGHTDATA_ZONE_PASSWORD'),
    proxyUrl: (s) => {
      const user = `brd-customer-${env('BRIGHTDATA_CUSTOMER_ID')}-zone-${env('BRIGHTDATA_ZONE')}`
        + PROVIDER_TARGETING.brightdata!.options(targetOfSession(s))
        + `-session-glob_${s.key}`;
      return `http://${enc(user)}:${enc(env('BRIGHTDATA_ZONE_PASSWORD'))}@brd.superproxy.io:44445`;
    },
  },
  // Massive (Massive Network), read 2026-12-02:
  // - network.joinmassive.com:65534 is HTTP CONNECT (65535 is the TLS proxy
  //   port, which upstream.go does not speak); username PROXY_USERNAME,
  //   password the API key (https://docs.joinmassive.com/residential/authentication.md).
  // - Routing options are `-key-value` appended to the username, in any order
  //   (https://docs.joinmassive.com/residential/routing.md); -country-XX, case
  //   insensitive, upper case in every example
  //   (https://docs.joinmassive.com/residential/geotargeting.md).
  // - -session-<id> (up to 255 characters); -sessionttl-<minutes>, 15 by
  //   default, at most 1440, counted from the session's start and never
  //   extended; -sessionmode-flex keeps the node through up to 15 consecutive
  //   errors instead of rotating on the first (strict, the default), and still
  //   rotates when the node goes offline
  //   (https://docs.joinmassive.com/residential/sticky-sessions.md).
  massive: {
    configured: () => allSet('MASSIVE_PROXY_USERNAME', 'MASSIVE_API_KEY'),
    proxyUrl: (s) => {
      const user = env('MASSIVE_PROXY_USERNAME')
        + PROVIDER_TARGETING.massive!.options(targetOfSession(s))
        + `-session-${s.key}-sessionttl-1440-sessionmode-flex`;
      return `http://${enc(user)}:${enc(env('MASSIVE_API_KEY'))}@network.joinmassive.com:65534`;
    },
  },
};

/** Every provider name this file knows. */
export const RESIDENTIAL_PROVIDER_NAMES: readonly string[] = Object.keys(PROVIDERS);

/** The providers this deployment lists, in order, deduplicated and lower-cased.
 *  Configured or not; see configuredResidentialProviders. */
export function residentialProviderOrder(): string[] {
  const raw = env('RESIDENTIAL_PROXY_PROVIDERS').trim() || env('RESIDENTIAL_PROXY_PROVIDER').trim() || 'iproyal';
  return [...new Set(raw.split(',').map((s) => s.trim().toLowerCase()).filter(Boolean))];
}

/** The listed providers that this file knows and whose env keys are all set, in the operator's order. */
export function configuredResidentialProviders(): string[] {
  return residentialProviderOrder().filter((n) => Object.hasOwn(PROVIDERS, n) && PROVIDERS[n]!.configured());
}

export interface ResidentialProviderChoice {
  /** The configured providers, in order (configuredResidentialProviders). */
  order: readonly string[];
  /** The provider the SESSION's grants come from (its record, residentialGrants.ts), if any. */
  current?: string | null;
  /** When the session last moved from one provider to another (epoch ms), if it ever did. */
  movedAt?: number | null;
  /** The operator's per-org choice (limits.org_overrides[orgId].residentialProvider).
   *  Read for a session's FIRST grant only. */
  preferred?: string | null;
  /** Not inside an unhealthy cooldown (residentialHealth.ts): where a new session may go. */
  healthy: (name: string) => boolean;
  /** Failing long enough to move a session off it (residentialHealth.ts down).
   *  Absent: not healthy. */
  down?: (name: string) => boolean;
  /** Out of traffic, which is a spend limit and not an outage (residentialHealth.ts
   *  exhausted: IPRoyal's sub-user empty because its refill is capped or the
   *  pool is empty). Absent: never. */
  exhausted?: (name: string) => boolean;
  /** residential.failover_past_cap: an exhausted provider is skipped like a down one. */
  failoverPastCap?: boolean;
  /** Epoch ms, for the move hold. */
  now?: number;
}

/** A session that moved stays where it went at least this long, whatever one
 *  node's view says: two nodes that disagree must not bounce it between two
 *  providers, which is two exit IPs. As long as an unhealthy cooldown. */
export const RESIDENTIAL_MOVE_HOLD_MS = 10 * 60_000;

/** The refusal codes a residential grant can carry (OPS.md 6c). The host is told
 *  nothing but "no grant"; the code is in the control plane's log and page, and
 *  the API answers it to a new request where it applies. */
export type ResidentialRefusalCode = 'residential_proxy_budget_exhausted' | 'residential_provider_exhausted' | 'residential_targeting_unsupported';

export type ResidentialProviderDecision =
  | { provider: string; moved: boolean }
  | { refused: 'residential_provider_exhausted'; provider: string };

/**
 * Which configured provider serves one residential SESSION (a profile's, or one
 * sandbox's: residentialSessionKey), or null when none is configured.
 *
 * A session that has a provider keeps it. A sticky session is an exit IP, and
 * another provider is another IP, so:
 *   - a grant refresh (every 5 minutes, upstream.go upstreamCredTTL) never moves it;
 *   - a provider that recovers, or the org's preferred one, never pulls it back;
 *   - it moves only when its provider is DOWN (failing for longer than one probe
 *     interval on this node, residentialHealth.ts), not merely in a cooldown,
 *     and not within RESIDENTIAL_MOVE_HOLD_MS of its last move;
 *   - it moves to the first provider in order that is healthy and not exhausted;
 *     with none, it stays: health only ever reorders.
 *
 * A session's FIRST grant takes the org's preferred provider, then the order:
 * the first healthy one, or with nothing healthy the first one.
 *
 * EXHAUSTED IS A REFUSAL, NOT A FAILOVER. A provider out of traffic has hit a
 * spend limit (IPRoyal: residential.monthly_cap_gb reached, or its auto top-up
 * failing). Moving its sessions to the next provider, which may be pay as you
 * go with no cap, would turn the limit into a switch. So a session on it, or a
 * new session whose turn lands on it, is refused (residential_provider_exhausted)
 * and the host fails its connections closed, unless the operator set
 * residential.failover_past_cap, which treats it like a down provider.
 */
export function chooseResidentialProvider(c: ResidentialProviderChoice): ResidentialProviderDecision | null {
  const usable = (n: string | null | undefined): n is string => !!n && c.order.includes(n);
  const exhausted = c.exhausted ?? (() => false);
  const down = c.down ?? ((n: string) => !c.healthy(n));
  const pastCap = c.failoverPastCap === true;
  const now = c.now ?? Date.now();

  if (usable(c.current)) {
    const cur = c.current;
    if (exhausted(cur) && !pastCap) return { refused: 'residential_provider_exhausted', provider: cur };
    const held = c.movedAt != null && now - c.movedAt < RESIDENTIAL_MOVE_HOLD_MS;
    const mustMove = exhausted(cur) || (down(cur) && !held);
    if (!mustMove) return { provider: cur, moved: false };
    const to = c.order.find((n) => n !== cur && c.healthy(n) && !exhausted(n));
    if (to) return { provider: to, moved: true };
    if (exhausted(cur)) return { refused: 'residential_provider_exhausted', provider: cur };
    return { provider: cur, moved: false };
  }

  // First grant (or its provider is no longer configured here).
  const candidates = [...new Set([...(usable(c.preferred) ? [c.preferred] : []), ...c.order])];
  const eligible = pastCap ? candidates.filter((n) => !exhausted(n)) : candidates;
  const pick = eligible.find((n) => c.healthy(n)) ?? eligible[0];
  if (!pick) return candidates.length ? { refused: 'residential_provider_exhausted', provider: candidates[0]! } : null;
  if (exhausted(pick)) return { refused: 'residential_provider_exhausted', provider: pick };
  return { provider: pick, moved: false };
}

export class ResidentialProxyUnavailable extends Error {
  readonly code: string = 'residential_proxy_unavailable';
  constructor() { super('residential proxies are not available on this deployment'); }
}

/** The targeting asked for (a state, city, ASN, the mobile pool) is one no configured
 *  provider serves (residentialTargeting.ts targetingRefusal). Answered 400, like the
 *  proxy being unavailable, under its own code. The message names provider names and
 *  their documented limits, never a credential. */
export class ResidentialTargetingUnsupported extends ResidentialProxyUnavailable {
  override readonly code: string = 'residential_targeting_unsupported';
  constructor(message: string) { super(); this.message = message; }
}

/** The org has not paid real money yet (residentialGrants.ts residentialProxyPaidFor). Answered 402. */
export class ResidentialProxyRequiresPayment extends Error {
  readonly code = 'residential_proxy_requires_payment';
  constructor() {
    super('the residential proxy is available once your organization has bought credits; trial and promotional credit do not count. Buy credits on the billing page, then try again');
  }
}

/** This deployment moved residential.monthly_cap_gb this UTC month, every provider
 *  together (residentialBudget.ts). Answered 503: it is the deployment's limit, not
 *  the caller's. */
export class ResidentialProxyBudgetExhausted extends Error {
  readonly code = 'residential_proxy_budget_exhausted';
  constructor() {
    super('residential proxy traffic on this deployment has reached its monthly limit; try again next month or contact support');
  }
}

/** At least one listed provider is configured for this deployment. */
export function residentialProxyConfigured(): boolean {
  return configuredResidentialProviders().length > 0;
}

/** The proxy URL `provider` hands out for `session`. Throws ResidentialProxyUnavailable
 *  (whose message names nothing) when it is not a configured, listed provider. */
export function residentialProviderUrl(provider: string, session: ResidentialSession): string {
  if (!configuredResidentialProviders().includes(provider)) throw new ResidentialProxyUnavailable();
  // Fail closed: a URL without a filter the session asked for is an exit it did not ask for.
  const why = providerTargetingProblem(provider, targetOfSession(session));
  if (why) throw new ResidentialTargetingUnsupported(`residential provider ${provider} cannot target ${describeTarget(targetOfSession(session))}: ${why}`);
  return PROVIDERS[provider]!.proxyUrl(session);
}

/** The proxy URL for one sandbox, from `opts.provider` or else the first configured provider. */
export function residentialProxyUrl(sandboxId: string, opts: ResidentialOptions & { provider?: string }): string {
  const provider = opts.provider ?? configuredResidentialProviders()[0];
  if (!provider) throw new ResidentialProxyUnavailable();
  return residentialProviderUrl(provider, { key: residentialSessionKey(sandboxId, opts), country: opts.country });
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
