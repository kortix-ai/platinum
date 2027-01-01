// A browser's proxy: what a create may ask for, how it is kept, and the guest
// step that puts it in place before the browser is handed out.
//
//   { type: 'custom', server: 'socks5://host:1080', username, password, country? }
//     bring your own HTTP, HTTPS or SOCKS5 proxy; credentials may also ride in the URL.
//   { type: 'managed', country: 'US', state?: 'US-CA', city?: 'Los Angeles', asn?: 7922, network?: 'mobile', strict_target?: true }
//     the platform's residential proxy, the one sandboxes already have
//     (network.residential_proxy, residentialProxy.ts): the browser's sandbox is
//     created with it, so its :80/:443 leave through a residential exit from the
//     configured provider, UDP is dropped on the host, and the bytes are metered
//     and billed as for any sandbox. Its provider, payment gate and kill switch are
//     that module's: a deployment with no provider answers 400
//     residential_proxy_unavailable, an org that has not paid 402
//     residential_proxy_requires_payment, before any sandbox is made. A state, city, ASN or
//     the mobile pool is targeting (residentialTargeting.ts): refused with 400
//     residential_targeting_unsupported when no configured provider serves the combination;
//     a targeted state sets the browser's timezone, and the exit's city, region and AS number as
//     a lookup saw them are reported (exit_city, exit_region, exit_asn, exit_in_target), best
//     effort. An exit outside the ASN asked for fails the create with 502
//     proxy_exit_asn_mismatch; one outside the state or city with 502 proxy_exit_outside_target
//     when the request says strict_target.
//
// The credentials are a secret. They are held only sealed (secrets.ts AES-256-GCM,
// the AAD naming the org and the browser, as saved profiles are), never logged, and
// never read back: every read shows `proxyView`, which names the server and whether
// it signs in, nothing more. In the guest they sit in a file only the forwarder's
// user can read (proxyGuest.ts says why there is a forwarder at all).
//
// The step (applyProxy) runs once the sandbox is running and before Chromium is
// first asked: for a custom proxy it writes the forwarder's config and checks the
// proxy with one HTTPS lookup through it (the exit IP, and its country and
// timezone); a managed one is looked up the same way, straight out (the host
// re-originates it), in up to three rising tries (LOOKUP_TRIES_S), while its
// DNS-over-HTTPS resolvers are asked through the same exit (DOH_PROBE_URLS). Then
// Chromium restarts with the proxy, a WebRTC policy that never sends UDP around it,
// no QUIC, and a timezone and languages that match the exit (geo.ts); a managed one
// also with its DNS-over-HTTPS policy (image.ts DOH_POLICY). A managed one whose
// switches came with the create's env and are seen in the running Chromium is not
// restarted (service.ts quickProxy). A custom proxy that
// refuses the credentials fails the create with 400 proxy_auth_failed, one that
// cannot be reached with 500 proxy_unreachable. A managed one whose lookup and
// resolvers get no answer is asked once more through the same exit
// (EXIT_CHECK_URL): no answer there either is a dead exit, 500
// proxy_exit_unreachable; so is an exit that reaches neither resolver. The create then gives that exit
// up for one fresh session and runs this step once more (service.ts exitStep), not for a profile's. A managed one
// with a country serves only from an exit the lookup places in that country
// (GEO_FALLBACK_URL when the lookup names none): an exit a lookup places elsewhere is
// given up for a new residential session (browsers/exitSession.ts) up to EXIT_TRIES
// exits, then the create fails closed with 502 proxy_exit_country_mismatch; an exit
// no lookup places, asked twice, fails it with 503 proxy_exit_unverified (the lookups
// are down, not the exit). The provider targets the country with its own geo
// database, which can disagree with the one sites use (managedExit). The browser is
// cleaned up in every case.
//
// A managed proxy's sandbox carries web traffic alone (api/network.ts
// browserResidential): its host drops every other port and DNS to any resolver
// but the image's own, and dials no host directly but the platform's API.

import { z } from 'zod';
import { decryptWithAad, encryptWithAad } from '../secrets';
import { deletePath, execInvm, writeFile } from '../invmAgent';
import { BrowserError } from './service';
import { DOH_TEMPLATES, KILL_CHROMIUM, LAUNCH_DIR, PROXY_FORWARDER_JS_PATH, PROXY_FORWARDER_PORT, RESTART_NOW_FILE, writeDohPolicyCmd } from './image';
import { launchGeo, parseLookup, type Geo } from './geo';
import { hostingReason } from './exitQuality';
import { isoCountryProblem } from '../isoCountry';
import type { Fingerprint } from './fingerprint';
import { AD_HOSTS_MARK, adHostsLines } from './adHosts';
import { configuredResidentialProviders } from '../residentialProxy';
import { residentialTargetingEnabled } from '../residentialGrants';
import {
  exitInTarget, exitTargetRefusal, hasTargeting, normalizeTarget, ResidentialTargetInvalid, targetFields, targetingRefusal, targetOf, targetZone,
  type ResidentialTarget,
} from '../residentialTargeting';

// ── input ───────────────────────────────────────────────────────────────────

// Assigned codes only (isoCountry.ts): `uk` is refused with the code meant, never sent on.
const Country = z.string().superRefine((s, ctx) => {
  const why = /^[A-Za-z]{2}$/.test(s) ? isoCountryProblem(s) : 'an ISO 3166-1 alpha-2 country code, e.g. US';
  if (why) ctx.addIssue({ code: 'custom', message: why });
}).transform((s) => s.toUpperCase());
// RFC 1929 caps each at 255 bytes; the same cap holds for every scheme.
const Cred = z.string().max(255).refine((s) => Buffer.byteLength(s) <= 255 && !/[\u0000-\u001f\u007f]/.test(s), 'at most 255 bytes, no control characters');

const Custom = z.object({
  type: z.literal('custom'),
  server: z.string().min(1).max(1024),
  username: Cred.optional(),
  password: Cred.optional(),
  country: Country.optional(),
}).strict();
const Managed = z.object({
  type: z.literal('managed'),
  country: Country.optional(),
  // Targeting beyond the country (residentialTargeting.ts normalizeTarget checks each).
  state: z.string().max(16).optional(),
  city: z.string().max(200).optional(),
  asn: z.union([z.number(), z.string().max(16)]).optional(),
  network: z.enum(['residential', 'mobile']).optional(),
  strict_target: z.boolean().optional(),
}).strict();

/** The `proxy` field of POST /v1/browsers. A body with `server` and no `type` is a custom proxy. */
export const ProxyInput = z.preprocess(
  (v) => (v && typeof v === 'object' && !('type' in v) && 'server' in v ? { ...v, type: 'custom' } : v),
  z.discriminatedUnion('type', [Custom, Managed]),
);
export type ProxyRequest = z.infer<typeof ProxyInput>;

export type ProxyScheme = 'http' | 'https' | 'socks5';
export type Upstream = { scheme: ProxyScheme; host: string; port: number; username?: string; password?: string };
/** What a create carries once the request is resolved. */
export type ResolvedProxy =
  | { type: 'custom'; upstream: Upstream; country: string | null }
  | { type: 'managed'; country: string | null; target?: { state?: string; city?: string; asn?: number; network?: 'mobile' } };

const SCHEMES: Record<string, ProxyScheme> = { 'http:': 'http', 'https:': 'https', 'socks5:': 'socks5', 'socks5h:': 'socks5', 'socks:': 'socks5' };
const DEFAULT_PORT: Record<ProxyScheme, number> = { http: 80, https: 443, socks5: 1080 };
const invalid = (why: string) => new BrowserError(400, 'proxy_invalid', `proxy: ${why}`);

/** scheme://[user:pass@]host[:port]. Errors never repeat the server: it may carry the password. */
export function parseServer(server: string): Upstream {
  let u: URL;
  try { u = new URL(server.includes('://') ? server : `http://${server}`); }
  catch { throw invalid('server must be a URL such as http://host:8080 or socks5://host:1080'); }
  const scheme = SCHEMES[u.protocol];
  if (!scheme) throw invalid('server scheme must be http, https or socks5');
  if (!u.hostname || /[\s\u0000-\u001f]/.test(u.hostname)) throw invalid('server has no host');
  if ((u.pathname && u.pathname !== '/') || u.search || u.hash) throw invalid('server must be scheme://host:port, with no path');
  const host = u.hostname.replace(/^\[|\]$/g, '');
  const out: Upstream = { scheme, host, port: u.port ? Number(u.port) : DEFAULT_PORT[scheme] };
  if (u.username) {
    try { out.username = decodeURIComponent(u.username); out.password = decodeURIComponent(u.password); }
    catch { throw invalid('the credentials in server are not valid percent-encoding'); }
    if (!Cred.safeParse(out.username).success || !Cred.safeParse(out.password).success) throw invalid('username and password are at most 255 bytes each, with no control characters');
  }
  return out;
}

// ── checking and resolving ──────────────────────────────────────────────────

/** A managed request's targeting, normalized; 400 proxy_invalid when a field is malformed, 400
 *  residential_targeting_unsupported when no configured provider serves it (with none configured,
 *  the sandbox create's residential_proxy_unavailable says so). */
function managedTarget(req: Extract<ProxyRequest, { type: 'managed' }>, orgId: string | null): ResidentialTarget {
  let t: ResidentialTarget;
  try { t = normalizeTarget({ country: req.country, state: req.state, city: req.city, asn: req.asn, network: req.network, strict_target: req.strict_target }); }
  catch (e) { if (e instanceof ResidentialTargetInvalid) throw invalid(e.message); throw e; }
  // Targeting waits for residential.targeting_enabled (or the org's own override): an older node
  // grants the country alone.
  if (hasTargeting(t) && !residentialTargetingEnabled(orgId)) {
    throw new BrowserError(400, 'residential_targeting_unsupported', 'proxy: targeting beyond the country (state, city, asn, network "mobile") is switched off on this deployment (residential.targeting_enabled)');
  }
  const refused = targetingRefusal(configuredResidentialProviders(), t);
  if (refused) throw new BrowserError(400, 'residential_targeting_unsupported', `proxy: ${refused}`);
  return t;
}

/** A managed proxy's whole target, country included (residentialTargeting.ts), for anything keyed
 *  by it: residentialGrants.ts profileSessionKeyFor (and #4034's profile exit record, see there). */
export function resolvedTarget(p: Extract<ResolvedProxy, { type: 'managed' }>): ResidentialTarget {
  return targetOf({ country: p.country?.toLowerCase(), ...p.target });
}

/** Checks a request before anything is made. A managed proxy's provider, kill switch and payment
 *  gate are checked by the sandbox create itself, before any sandbox exists; its targeting here. */
export function checkProxy(req: ProxyRequest, orgId: string | null = null): void {
  if (req.type === 'managed') { managedTarget(req, orgId); return; }
  if (req.type !== 'custom') return;
  const u = parseServer(req.server);
  if (u.username !== undefined && (req.username !== undefined || req.password !== undefined)) {
    throw invalid('give the credentials either in server or as username/password, not both');
  }
  if (req.password !== undefined && req.username === undefined) throw invalid('password needs a username');
}

/** The one upstream a browser uses (custom), or the residential proxy its sandbox is made with (managed). */
export function resolveProxy(req: ProxyRequest, orgId: string | null = null): ResolvedProxy {
  checkProxy(req, orgId);
  if (req.type === 'managed') {
    const t = managedTarget(req, orgId);
    const target = targetFields(t);
    return { type: 'managed', country: t.country?.toUpperCase() ?? null, ...(Object.keys(target).length ? { target } : {}) };
  }
  const u = parseServer(req.server);
  if (req.username !== undefined) { u.username = req.username; u.password = req.password ?? ''; }
  return { type: 'custom', upstream: u, country: req.country ?? null };
}

/** The sandbox create's `network` for a browser with this proxy. */
export function sandboxNetwork(p: ResolvedProxy | null): { network: { residential_proxy: true | { country?: string; state?: string; city?: string; asn?: number; network?: 'mobile'; strict_target?: true } } } | Record<string, never> {
  if (p?.type !== 'managed') return {};
  if (p.target) return { network: { residential_proxy: { ...(p.country ? { country: p.country.toLowerCase() } : {}), ...p.target } } };
  return { network: { residential_proxy: p.country ? { country: p.country.toLowerCase() } : true } };
}

// ── at rest ─────────────────────────────────────────────────────────────────

export const PROXY_AAD_DOMAIN = 'pt.browser_proxy.v1';

/** `uint32be(len) || utf8(field)` per field: the browser a ciphertext belongs to. */
export function proxyAad(orgId: string, browserId: string): Buffer {
  return Buffer.concat([PROXY_AAD_DOMAIN, 'AES-256-GCM', orgId, browserId].map((s) => {
    const body = Buffer.from(s, 'utf8');
    const len = Buffer.alloc(4);
    len.writeUInt32BE(body.length, 0);
    return Buffer.concat([len, body]);
  }));
}
export const sealUpstream = (u: Upstream, orgId: string, browserId: string) => encryptWithAad(JSON.stringify(u), proxyAad(orgId, browserId));
export const openUpstream = (enc: { n: string; c: string }, orgId: string, browserId: string): Upstream =>
  JSON.parse(decryptWithAad(enc, proxyAad(orgId, browserId)));

/** What every read shows of a browser's proxy. No username, no password. */
export type ProxyView = {
  type: 'custom' | 'managed';
  /** scheme://host:port, never with credentials. Null for a managed proxy. */
  server: string | null;
  /** Whether the proxy is signed in to (a username was given). */
  authenticated: boolean;
  /** The exit the check through the proxy saw at start; null when the lookup did not answer. */
  exit_ip: string | null;
  country: string | null;
  timezone: string | null;
  locale: string | null;
  // A managed proxy with targeting only (residentialTargeting.ts): what was asked, and where a
  // lookup through the exit placed it. Best effort: the lookup's geo database is not the provider's.
  state?: string | null;
  city?: string | null;
  asn?: number | null;
  network?: 'residential' | 'mobile';
  /** Present (true) only when the request asked for it. */
  strict_target?: true;
  exit_city?: string | null;
  exit_region?: string | null;
  exit_asn?: number | null;
  /** Every targeted state, city and ASN matched the lookup; false: one did not; null: the lookup did not say. */
  exit_in_target?: boolean | null;
};

/** Where a lookup through the exit placed it (geo.ts parseLookup), for a targeted managed proxy. */
export type ExitPlace = { city: string | null; region: string | null; asn?: number | null };

export function proxyView(p: ResolvedProxy, applied?: { exitIp: string | null; geo: Geo; place?: ExitPlace | null }): ProxyView {
  const u = p.type === 'custom' ? p.upstream : null;
  const h = u && (u.host.includes(':') ? `[${u.host}]` : u.host);
  return {
    type: p.type,
    server: u ? `${u.scheme}://${h}:${u.port}` : null,
    authenticated: u ? u.username !== undefined : false,
    exit_ip: applied?.exitIp ?? null,
    country: applied?.geo.country ?? p.country,
    timezone: applied?.geo.timezone ?? null,
    locale: applied?.geo.locale ?? null,
    ...(p.type === 'managed' && p.target ? targetView(p, applied?.place) : {}),
  };
}

function targetView(p: Extract<ResolvedProxy, { type: 'managed' }>, place: ExitPlace | null | undefined) {
  const t = resolvedTarget(p);
  return {
    state: t.state ?? null, city: t.city ?? null, asn: t.asn ?? null, network: t.network ?? 'residential' as const,
    ...(t.strict_target ? { strict_target: true as const } : {}),
    exit_city: place?.city ?? null, exit_region: place?.region ?? null, exit_asn: place?.asn ?? null, exit_in_target: exitInTarget(t, place),
  };
}

/** The lookup launchGeo is given for a managed proxy with a targeted state: the lookup itself
 *  when it placed the exit in the country with a zone of its own, else the state's zone (a US
 *  browser in US-CA runs in America/Los_Angeles, not the country's main zone). */
export function geoLookupFor(p: ResolvedProxy, lookup: { country: string | null; timezone: string | null } | null) {
  const zone = p.type === 'managed' ? targetZone(p.target) : null;
  if (!zone || (lookup?.timezone && lookup.country === p.country?.toUpperCase())) return lookup;
  return { country: p.country?.toUpperCase() ?? null, timezone: zone };
}

// ── the guest step ──────────────────────────────────────────────────────────

/** The HTTPS lookup the check makes through the proxy: the exit IP, its country and timezone.
 *  A lookup that does not answer still passes a custom proxy's check (the tunnel was made); only
 *  the geo falls back to the caller's country, or the defaults. A managed proxy shows the guest
 *  no tunnel, so a lookup with no answer is followed by EXIT_CHECK_URL. */
export const GEO_LOOKUP_URL = 'https://ipinfo.io/json';
/**
 * A managed proxy's second request, made only when neither the lookup nor a DNS-over-HTTPS
 * resolver (DOH_PROBE_URLS, asked beside it) got an HTTP answer at all.
 *
 * The guest dials straight out; the host takes every :80/:443 connection, reads the name, and
 * re-originates it through the residential exit (host-agent egressproxy.go handleTLS, upstream.go
 * dialForEntry), failing closed. The guest's connect is accepted by the host either way, so a dead
 * exit only shows as a TLS session that never completes: the probe's ok with status 0. That alone
 * cannot tell a dead exit from ipinfo.io being down, slow, or dropping residential addresses.
 *
 * This request decides. It goes to another operator than the lookup, and a browser's sandbox
 * dials no host directly but the platform's API (api/network.ts browserResidential), so
 * policy.go ViaUpstream sends it through the same exit. Any HTTP status proves the exit carries
 * traffic, since TLS to the real origin completed through it. No answer from either fails the
 * create: every page load would fail the same way.
 */
export const EXIT_CHECK_URL = 'https://www.cloudflare.com/cdn-cgi/trace';
/**
 * A managed proxy with a country is handed out only from an exit the lookup locates in that
 * country. When GEO_LOOKUP_URL names no country (rate limited, an error page, no answer), this
 * one is asked through the same exit: another operator and another geo database, JSON like the
 * first (the probe reads JSON only), on no residential bypass entry. Run beside EXIT_CHECK_URL
 * when the first lookup got no answer at all, so it costs no extra time there.
 */
export const GEO_FALLBACK_URL = 'https://get.geojs.io/v1/ip/geo.json';
/**
 * How many exits a managed create with a country tries. Seen on Dev 2026-12-04: one managed US
 * create in 12 left through an exit ipinfo.io places in Lisbon (23.147.168.75; ipapi.co,
 * ip-api.com and ipapi.is place it in Kansas City, and so, it seems, did the provider). At that
 * rate, and with exits drawn independently, three tries fail about one create in 1,700 closed.
 */
export const EXIT_TRIES = 3;
/**
 * The whole exit check of a managed proxy with a country ends within this: every lookup's exec is
 * cut to what is left, and nothing new starts without the time it needs. The first exit's own
 * check (a lookup, then the second lookup and the exit check side by side) is at most two probe
 * timeouts, 15 s each (proxyGuest.ts STEP_MS), so it always fits, as before.
 */
export const EXIT_CHECK_DEADLINE_MS = 40_000;
/**
 * A create's whole exit acquisition through a managed proxy (applyProxy): every lookup and its
 * tries, the second lookup, the exit check, the moves to another exit and the DNS-over-HTTPS
 * probes, ends within this, or the create fails with 500 proxy_exit_unreachable. It is the
 * managedExit deadline a create runs with. Main's check could take two 15 s probes (a managed
 * create with country BA took 29.8 s on Prod, 2026-12-05, all of it the exit); a settings object
 * so a test can shorten it.
 */
export const EXIT_ACQUIRE = { capMs: 10_000 };
/** A move to another exit starts only with this much of the deadline left: the move (a policy
 *  push, exitSession.ts: at most ~5 s with its retries) and the next exit's lookup. */
export const EXIT_MOVE_MIN_LEFT_MS = 8_000;
/** An exit no lookup placed is asked once more only with this much of the deadline left. */
export const EXIT_REASK_MIN_LEFT_MS = 3_000;
/** proxy_exit_unverified's Retry-After: the lookups are failing for now. Without one, an SDK that
 *  retries a 503 (sdk-ts retry.ts) would send the whole create again within a second, three times. */
export const EXIT_UNVERIFIED_RETRY_AFTER_S = 30;
/**
 * A managed proxy's lookup is tried up to three times, cut off in the guest after 4, 6 and then
 * 8 s, before the exit check. One try used to wait out the forwarder's own 15 s: 6 of 46 managed
 * creates on Dev (2026-12-03) came back with no exit IP after 18 to 85 s, while the same lookup
 * run by hand in those guests afterwards answered in 1.2 s, 3 of 3. From the restore to the
 * launch files written (the lookup and the steps around it) took 1.3 to 5.7 s, 11 of 12 under
 * 3 s (Dev, 12 managed creates timed in the guest). So a stalled first connection through a new
 * exit is cut off after 4 s and a new one made, and each later try waits longer, so a slow exit
 * that does work still answers one. At most 18 s of lookups, then the exit check as before.
 */
export const LOOKUP_TRIES_S = [4, 6, 8] as const;
/**
 * A managed proxy's Chromium resolves names only through its DNS-over-HTTPS resolvers (image.ts
 * DOH_TEMPLATES, secure mode, no fallback), and the create's own checks resolve with the guest's
 * resolver, so they alone cannot see an exit that reaches neither. One query to each (RFC 8484's
 * own example, www.example.com A, as a GET) is made through the exit while the lookup runs, with
 * the lookup's tries: no round trip is added. One that answers with any HTTP status proves that
 * resolver reachable through the exit, and also proves the exit, so the exit check is then not
 * needed. An exit that reaches neither fails the create.
 */
export const DOH_PROBE_URLS = DOH_TEMPLATES.map((t) => `${t.replace(/\{\?dns\}$/, '')}?dns=AAABAAABAAAAAAAAA3d3dwdleGFtcGxlA2NvbQAAAQAB`);
const STEP_TIMEOUT_MS = 45_000;
/** Added to a try's guest cut-off for its exec timeout: the exec round trip itself. */
const TRY_EXEC_SLACK_MS = 5_000;
const UPSTREAM_FILE = `${LAUNCH_DIR}/upstream.json`;
const LANG_TOKEN = /^[A-Za-z]{2,3}(?:-[A-Za-z0-9]{2,8})*$/;

/**
 * The residential bytes saver (config.ts browserProxySaver): Chromium's own fetches that would
 * cross a managed proxy's residential exit, switched off. Measured on Dev (2026-12-05, NetLog of
 * every socket Chromium opened, Chrome for Testing 155): a fresh browser's first minute sent 45-55
 * KB of its own, and none of it was a page's:
 *
 * - the component updater asking update.googleapis.com about the one component it registers even
 *   with --disable-component-update (Optimization Guide On Device Models Manifest), at the start
 *   and again a minute later: about 14 KB. Its URL now points at a closed local port. What a page
 *   reads is the same: the built-in AI APIs answer the same availability() (LanguageDetector and
 *   Translator "downloadable", LanguageModel and Summarizer "unavailable"). The features that
 *   unregister the component (OptimizationGuideOnDeviceModel, OptimizationHints) turn
 *   LanguageDetector to "unavailable", a value a page can read, so they are not used;
 * - GCM, Chrome's push channel: a check-in and four registrations at android.clients.google.com
 *   (about 13 KB, with retries every 30-170 s after) and a connection held to mtalk.google.com:5228.
 *   Chrome for Testing has no Google API keys, so these registrations fail and retry on every
 *   browser already; pointed at a closed local port, they fail without leaving the guest;
 *
 * What stays: the Gaia account list (accounts.google.com/ListAccounts, about 9 KB at each start),
 * since accounts.google.com sees it with the profile's own Google cookies, as from any Chrome; and
 * the network time query (clients2.google.com/time, 1.5 KB), whose only off switch is a feature in
 * --disable-features. Chromium keeps only the LAST --disable-features of its command line, so a list
 * here would replace the template's own, and that list differs between templates (camouflage wave
 * 3, #4091, drops ThirdPartyStoragePartitioning from it): one list for all would turn page-visible
 * features back on. The saver adds no --disable-features at all (proxySaver.test.ts).
 * Nothing a page reads changes: no switch here is a Blink or renderer setting, and none is on the
 * camouflage report's list of page-visible switches.
 */
export const SAVER_SWITCHES: readonly string[] = [
  '--component-updater=url-source=http://127.0.0.1:9/',
  '--gcm-checkin-url=http://127.0.0.1:9/checkin',
  '--gcm-registration-url=http://127.0.0.1:9/register',
  '--gcm-mcs-endpoint=https://127.0.0.1:9',
];

/**
 * The saver's ad and tracker sub-flag (config.ts browserProxySaverAds): the guest's /etc/hosts gets
 * the list of adHosts.ts, each name on an address that never leaves the guest, in place of the
 * lines an earlier run wrote (one marked block, so a resume or a second call writes it once).
 * Chromium's resolver reads /etc/hosts before any DNS query and reloads it when it changes, so a
 * running Chromium follows it too. The names are plain hostnames (adHosts.test.ts), and the block
 * goes in by a quoted heredoc: nothing in it is expanded by the shell.
 */
export const adHostsCmd = (lines: readonly string[] = adHostsLines(), hostsFile = '/etc/hosts') => `set -e
h=${hostsFile}; t=${hostsFile}.pt-saver
grep -v ' ${AD_HOSTS_MARK}$' "$h" > "$t" || true
cat >> "$t" <<'PT_SAVER_ADS'
${lines.join('\n')}
PT_SAVER_ADS
chmod 644 "$t"; cat "$t" > "$h"; rm -f "$t"
grep -c ' ${AD_HOSTS_MARK}$' "$h"`;

/** The saver's switches (SAVER_SWITCHES): each one plain word, none a --disable-features. */
export const saverFlags = (): string[] => [...SAVER_SWITCHES];

/** The flags a browser with this geo (and proxy, when it has one) starts with. Each is one
 *  shell word: the supervisor splits the file on whitespace. `saver`: a managed proxy's browser
 *  also starts with the residential bytes saver (saverFlags); a custom proxy's never does. */
export function launchFlags(geo: Geo | null, proxy: 'custom' | 'managed' | null, saver = false): string[] {
  const langs = geo ? geo.languages.filter((l) => LANG_TOKEN.test(l)) : [];
  const flags = [
    ...(geo && LANG_TOKEN.test(geo.locale) ? [`--lang=${geo.locale}`] : []),
    ...(langs.length ? [`--accept-lang=${langs.join(',')}`] : []),
  ];
  if (proxy) {
    flags.unshift(
      ...(proxy === 'custom' ? [`--proxy-server=http://127.0.0.1:${PROXY_FORWARDER_PORT}`] : []),
      // WebRTC goes through the proxy or not at all: no STUN from the guest's own address.
      '--webrtc-ip-handling-policy=disable_non_proxied_udp',
      // HTTP/3 is UDP, which no proxy here carries (a managed proxy's host drops it).
      '--disable-quic',
    );
  }
  if (proxy === 'managed' && saver) flags.push(...saverFlags());
  return flags;
}

/** The forwarder's config as it lands in the guest. */
export const forwarderConfig = (u: Upstream) => JSON.stringify({
  s: u.scheme, h: u.host, p: u.port, l: PROXY_FORWARDER_PORT,
  ...(u.username !== undefined ? { u: u.username, w: u.password ?? '' } : {}),
});

/** The script's one-line answer. Its own error text never carries the credentials. */
function answerOf(r: { exit_code?: number; stdout?: string; error?: string }): any {
  const line = (r.stdout ?? '').trim().split('\n').pop() ?? '';
  try { const a = JSON.parse(line); if (a && typeof a.ok === 'boolean') return a; } catch { /* not the script's */ }
  return { ok: false, code: 'proxy_unreachable', error: r.error ? `the check could not run (${r.error})` : `the check exited ${r.exit_code ?? 'without a status'}` };
}

const sh = async (sandboxId: string, script: string, timeoutMs = 15_000) => {
  const r = await execInvm(sandboxId, ['sh', '-c', script], timeoutMs);
  if ((r.exit_code ?? 1) !== 0) throw new Error(`guest step exited ${r.exit_code ?? 'without a status'}`);
  return r;
};

/**
 * Whether the browser's main Chromium runs with the managed proxy's switches from the create's env
 * (image.ts LAUNCH_FLAGS_ENV). On a restore the host writes that env best-effort, so a guest can start
 * Chromium without it. Waits up to `waitS` for the main process (the restored path checks while
 * Chromium starts): exit 0 when it carries --disable-quic, 1 when it runs without it, 2 when none
 * started in time. Processes are told apart by comm, never by matching this script's own text.
 */
export const switchesInForceCmd = (waitS = 5, proc = '/proc') => `i=0; while [ $i -lt ${Math.round(waitS * 10)} ]; do
for d in ${proc}/[0-9]*; do n=; read -r n <"$d/comm" 2>/dev/null; [ "$n" = chromium ] || continue
c=$(tr '\\0' ' ' <"$d/cmdline" 2>/dev/null); case "$c" in ''|*--[t]ype=*) continue;; esac
case "$c" in *--disable-quic*) exit 0;; *) exit 1;; esac; done; i=$((i+1)); sleep 0.1; done; exit 2`;

/** Kill Chromium; the supervisor starts it again at once (RESTART_NOW_FILE: no pause for a
 *  restart that was asked for), reading the launch settings. */
export const RESTART_CHROMIUM = `: >${RESTART_NOW_FILE} 2>/dev/null; ${KILL_CHROMIUM}; true`;

/** The environment Chromium starts with for this geo: its timezone, and a LANG whose language
 *  Chromium takes as its UI locale (what Intl formats with; --lang alone leaves Intl at en-US). */
export function launchEnv(geo: Geo): string[] {
  const env: string[] = [];
  if (geo.timezone) env.push(`TZ=${geo.timezone}`);
  if (LANG_TOKEN.test(geo.locale)) env.push(`LANG=${geo.locale.replace('-', '_')}.UTF-8`);
  return env;
}

export const PLAIN_FLAG = /^--[a-z0-9-]+(=[^\s'"`$\\;&|<>()]*)?$/;
const PLAIN_ENV = /^(TZ|LANG)=[A-Za-z0-9_+\/.-]+$/;
const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;
/** The fingerprint a launch replaces the create's with (guest/cdp-proxy.cjs reads it first). */
export const LAUNCH_FP_FILE = `${LAUNCH_DIR}/fp`;

/** A fingerprint's timezone and languages as launch settings, so Chromium's own switches and
 *  env say what the fingerprint says: they come after the create's in the supervisor, so they win. */
export function fingerprintLaunch(fp: Fingerprint): { flags: string[]; env: string[]; fp: string } {
  const locale = fp.languages[0];
  return {
    flags: [
      ...(LANG_TOKEN.test(locale) ? [`--lang=${locale}`] : []),
      ...(fp.languages.every((l) => LANG_TOKEN.test(l)) ? [`--accept-lang=${fp.acceptLanguage}`] : []),
    ],
    env: [`TZ=${fp.timezone}`, ...(LANG_TOKEN.test(locale) ? [`LANG=${locale.replace('-', '_')}.UTF-8`] : [])],
    fp: Buffer.from(JSON.stringify(fp)).toString('base64'),
  };
}

/**
 * Write the launch settings a Chromium start reads (image.ts LAUNCH_DIR) and restart Chromium
 * on them. The hook for anything that shapes how the browser starts: each flag and each env
 * entry must be one plain word, since the supervisor splits the files on whitespace.
 */
export async function applyLaunch(sandboxId: string, launch: { flags: string[]; env: string[]; fp?: string }): Promise<void> {
  if (launch.flags.some((f) => !PLAIN_FLAG.test(f))) throw new Error('a launch flag is not one plain word');
  if (launch.env.some((e) => !PLAIN_ENV.test(e))) throw new Error('a launch env entry is not TZ= or LANG= with a plain value');
  if (launch.fp !== undefined && !BASE64.test(launch.fp)) throw new Error('a launch fingerprint is not base64');
  await writeFile(sandboxId, `${LAUNCH_DIR}/flags`, Buffer.from(launch.flags.join(' ') + '\n'), 0o644, 15_000);
  await writeFile(sandboxId, `${LAUNCH_DIR}/env`, Buffer.from(launch.env.join(' ') + '\n'), 0o644, 15_000);
  // The CDP proxy reads it when its session on Chromium opens again, after the restart below.
  if (launch.fp !== undefined) await writeFile(sandboxId, LAUNCH_FP_FILE, Buffer.from(launch.fp + '\n'), 0o644, 15_000);
  await sh(sandboxId, RESTART_CHROMIUM);
}

/** The forwarder's check, run as `nobody`: one HTTPS GET of `url` through `conf` (or straight out).
 *  `tryS`: killed after that many seconds (coreutils timeout, as the supervisor's watch uses),
 *  printing nothing, which reads as no answer. */
const probeCmd = (conf: string, url = GEO_LOOKUP_URL, tryS?: number) => ['sh', '-c',
  `exec ${tryS ? `timeout -k 1 ${tryS} ` : ''}setpriv --reuid=nobody --regid=nogroup --clear-groups -- node ${PROXY_FORWARDER_JS_PATH} probe ${conf} '${url}'`];

/** The probe got an HTTP answer from the far end, whatever its status or body. */
const answered = (a: any): boolean => a?.ok === true && typeof a.status === 'number' && a.status > 0;
/** What a probe's 2xx JSON answer says of the exit, or null. */
const lookupOf = (a: any) => (a?.ok === true && a.status >= 200 && a.status < 300 ? parseLookup(a.body) : null);

type Lookup = ReturnType<typeof parseLookup>;
/** An exit the race found (exitRace.ts ExitAnswer without its time). */
export type RacedExit = { ip: string; country: string | null; timezone?: string | null; city?: string; region?: string; asn?: number };
/** The raced exit as the lookup the guest would have made: what it knows, nothing it does not. */
const racedLookup = (e: RacedExit): Lookup => ({
  ip: e.ip, country: e.country, timezone: e.timezone ?? null,
  ...(e.city ? { city: e.city } : {}), ...(e.region ? { region: e.region } : {}), ...(e.asn != null ? { asn: e.asn } : {}),
});
/** One probe through the exit, given at most `timeoutMs` (its exec is cut there). */
type Probe = (url: string, timeoutMs: number) => Promise<any>;

/**
 * One managed exit's lookup. GEO_LOOKUP_URL decides when it names a country, or when no country
 * was asked for and it answered at all; that is the only request on the usual path. Otherwise
 * GEO_FALLBACK_URL locates the exit (a country was asked for), and EXIT_CHECK_URL tells a dead
 * exit from a lookup that did not answer (the first got no answer), side by side. No answer
 * from any of them is a dead exit: 502 proxy_exit_unreachable.
 */
async function lookUpManagedExit(run: Probe, want: string | null, left: () => number = () => STEP_TIMEOUT_MS): Promise<Lookup | null> {
  const budget = () => Math.max(1, Math.min(STEP_TIMEOUT_MS, left()));
  const first = await run(GEO_LOOKUP_URL, budget());
  const firstLookup = lookupOf(first);
  if (firstLookup?.country || (!want && answered(first))) return firstLookup;
  const [second, check] = await Promise.all([
    want ? run(GEO_FALLBACK_URL, budget()) : null,
    answered(first) ? null : run(EXIT_CHECK_URL, budget()),
  ]);
  if (!answered(first) && !answered(second) && !answered(check)) {
    const last = check ?? second;
    const why = last?.ok ? '' : ` (${String(last?.error ?? 'no answer').slice(0, 300)})`;
    const hosts = [GEO_LOOKUP_URL, ...(want ? [GEO_FALLBACK_URL] : []), EXIT_CHECK_URL].map((u) => new URL(u).host);
    const named = hosts.length === 2 ? `neither ${hosts[0]} nor ${hosts[1]}` : `none of ${hosts.slice(0, -1).join(', ')} and ${hosts.at(-1)}`;
    throw new BrowserError(500, 'proxy_exit_unreachable',
      `proxy: the residential exit carries no connection: ${named} answered through it${why}. Create the browser again for a new exit`);
  }
  const secondLookup = lookupOf(second);
  return secondLookup?.country ? secondLookup : firstLookup;
}

const LOOKUP_HOSTS = `${new URL(GEO_LOOKUP_URL).host}, else ${new URL(GEO_FALLBACK_URL).host}`;

/** A managed create whose exits a lookup placed outside the country asked for. `sticky`: the
 *  browser is a profile's, whose next browser starts past every exit tried here (exitSession.ts). */
function exitCountryRefused(want: string, elsewhere: string[], sticky: boolean, why = ''): BrowserError {
  const n = elsewhere.length;
  return new BrowserError(502, 'proxy_exit_country_mismatch',
    `proxy: no residential exit in ${want} was found after ${n} ${n === 1 ? 'try' : 'tries'} `
    + `(the exits' countries: ${elsewhere.join(', ')}, located by ${LOOKUP_HOSTS})${why}. Nothing was left behind; `
    + (sticky ? 'the profile\'s next browser starts on exits not tried here: create it again, or ask for another country'
      : 'create the browser again, or ask for another country'));
}

/** A managed create whose exit no lookup could place, asked twice: the lookups are failing, which
 *  passes; the exit is neither served nor given up at once (a profile keeps it until it happens
 *  again in a row, exitSession.ts). */
function exitUnverified(want: string, elsewhere: string[], why = ''): BrowserError {
  const before = elsewhere.length ? ` (the exits before it were in: ${elsewhere.join(', ')})` : '';
  return new BrowserError(503, 'proxy_exit_unverified',
    `proxy: the residential exit could not be confirmed to be in ${want}: neither ${new URL(GEO_LOOKUP_URL).host} `
    + `nor ${new URL(GEO_FALLBACK_URL).host} named its country${why}${before}. The lookups are failing for now, which passes; `
    + 'nothing was left behind. Create the browser again in a moment', EXIT_UNVERIFIED_RETRY_AFTER_S);
}

/**
 * A managed exit in the country asked for, or a refusal, within EXIT_CHECK_DEADLINE_MS.
 *  - An exit a lookup places in another country is given up for another (rotate: a new
 *    residential session, so a new exit; the host drops the old one's connections), up to
 *    EXIT_TRIES exits, and only with EXIT_MOVE_MIN_LEFT_MS left: else 502 proxy_exit_country_mismatch.
 *  - An exit no lookup places is asked once more; still unplaced, it is neither served nor moved
 *    from (a profile's exit is not given up over a lookup outage): 503 proxy_exit_unverified.
 * A managed proxy with no country takes any exit. opts.sticky: the browser is a profile's (the
 * refusal says what its next browser does); opts.now: the clock, for tests.
 */
export async function managedExit(
  run: Probe, want: string | null, rotate?: () => Promise<void>,
  opts: {
    sticky?: boolean; now?: () => number; deadlineMs?: number; accept?: (lookup: Lookup) => TargetMiss | null;
    /** A soft refusal (the exit quality filter, exitQuality.ts): why this exit is not wanted, else null. Another exit
     *  is taken only within the same tries (EXIT_TRIES) and deadline; past them this one is kept and logged. */
    prefer?: (lookup: Lookup) => string | null;
  } = {},
): Promise<Lookup | null> {
  const now = opts.now ?? Date.now;
  const deadline = now() + (opts.deadlineMs ?? EXIT_CHECK_DEADLINE_MS);
  const left = () => deadline - now();
  let lookup = await lookUpManagedExit(run, want, left);
  // Nothing asked of the exit: whatever the first lookup said stands.
  if (!want && !opts.accept && !opts.prefer) return lookup;
  const elsewhere: string[] = [];
  const missed: TargetMiss[] = [];
  const passed: string[] = []; // exits the soft refusal moved from
  const outOfTime = ', and the check ran out of time';
  // A lookup after the first exit's: one cut short by the deadline is no dead exit.
  const again = async (): Promise<Lookup | null> => {
    try { return await lookUpManagedExit(run, want, left); }
    catch (e) {
      if (left() > 0 || !(e instanceof BrowserError) || e.code !== 'proxy_exit_unreachable') throw e;
      throw elsewhere.length ? exitCountryRefused(want!, elsewhere, !!opts.sticky, outOfTime) : exitUnverified(want!, elsewhere, outOfTime);
    }
  };
  // The exit's target (an ASN, or with strict_target a state or city) as the lookup read it, asked only of an exit in
  // the country: it costs no lookup of its own, and a lookup that did not say leaves it unjudged.
  const tooMany = () => elsewhere.length + missed.length + passed.length >= EXIT_TRIES;
  let asked = 1;
  for (;;) {
    const wrongCountry = !!want && lookup?.country !== want;
    const miss = !wrongCountry && lookup && opts.accept ? opts.accept(lookup) : null;
    const soft = !wrongCountry && !miss && lookup && opts.prefer ? opts.prefer(lookup) : null;
    if (!wrongCountry && !miss && !soft) break;
    if (soft) {
      // Not wanted, but never a refusal: another exit while the tries (this one counted, as a refused one is)
      // and the time allow, else this one.
      passed.push(`${lookup?.ip ?? '?'} ${soft}`);
      if (!rotate || tooMany() || left() < EXIT_MOVE_MIN_LEFT_MS) {
        passed.pop();
        console.warn(`[browsers] managed exit kept: ${soft} (${lookup?.ip ?? 'no ip'}; ${passed.length} passed over, no try or time left for another)`);
        break;
      }
      try { await rotate(); }
      catch (e) { console.warn(`[browsers] managed exit kept: ${soft}; no other exit could be set up (${String((e as Error).message).slice(0, 200)})`); break; }
      asked = 1;
      lookup = await again();
      continue;
    }
    if (wrongCountry) {
      if (!lookup?.country) {
        if (asked < 2 && left() >= EXIT_REASK_MIN_LEFT_MS) { asked++; lookup = await again(); continue; }
        throw exitUnverified(want!, elsewhere, asked < 2 ? outOfTime : '');
      }
      elsewhere.push(lookup.country);
    } else {
      missed.push(miss!);
    }
    const refuse = (why = ''): BrowserError => (wrongCountry
      ? exitCountryRefused(want!, elsewhere, !!opts.sticky, why)
      : targetRefused(miss!, missed.length, why));
    if (!rotate || tooMany()) throw refuse();
    if (left() < EXIT_MOVE_MIN_LEFT_MS) throw refuse(outOfTime);
    try { await rotate(); }
    catch (e) { throw refuse(`, and no other exit could be set up (${String((e as Error).message).slice(0, 200)})`); }
    asked = 1;
    lookup = await again();
  }
  if (elsewhere.length || missed.length || passed.length) {
    console.warn(`[browsers] managed exit${want ? ` in ${want}` : ''} after ${elsewhere.length + missed.length + passed.length} exit(s) off the request (${[...elsewhere, ...missed.map((m) => m.code), ...passed].join(', ')})`);
  }
  return lookup;
}

/** An exit a lookup placed in the country asked for but outside the rest of the target (the
 *  residentialTargeting.ts exitTargetRefusal): the refusal it ends as, if no exit matches. */
export type TargetMiss = { code: 'proxy_exit_asn_mismatch' | 'proxy_exit_outside_target'; message: string };

/** A managed create whose exits a lookup placed outside the ASN, or with strict_target the state or
 *  city, asked for, after `n` exit(s) tried. */
function targetRefused(miss: TargetMiss, n: number, why = ''): BrowserError {
  return new BrowserError(502, miss.code, `proxy: ${miss.message}${n > 1 ? ` (${n} exits were tried${why})` : why}`);
}

/** What the exit-IP lookup through the proxy answered (geo.ts parseLookup); null when it did not
 *  answer with a 2xx. */
export type ExitLookup = ReturnType<typeof parseLookup> & {
  /** The zone is the targeted state's, because the lookup named none (geoLookupFor): not the exit's word. */
  zoneFromTarget?: true;
};
/** A fingerprint that named no place, drawn again for the exit: `geo` is where the browser is
 *  placed (launchGeo), `lookup` what the lookup said, so the caller can tell a zone the lookup
 *  found from a country's main zone. Null keeps the create's fingerprint. */
export type Follow = (geo: Geo, lookup: ExitLookup | null) => Fingerprint | null;

/**
 * Put the proxy in place in a running browser's guest, check it, and restart Chromium on it.
 * opts.geo false: something else (the fingerprint) owns the timezone and languages. opts.follow:
 * a fingerprint that named no place is drawn again for the exit (null when it is not), and the
 * browser's whole identity follows it: Chromium's switches and env and the CDP proxy's.
 * opts.launch false (with opts.geo false and no follow that applies): the switches are already in
 * Chromium's env, and the check alone runs. opts.saver: a launch file written here carries the
 * residential bytes saver's switches too (launchFlags), as the create's env did. opts.ads (a managed
 * proxy only): the ad and tracker hosts go into the guest's /etc/hosts (adHostsCmd) before the
 * browser is handed out.
 * opts.rotate: a managed proxy's next exit (managedExit), for an exit outside the country;
 * opts.sticky: the browser is a saved profile's.
 */
/**
 * A running managed browser's exit, looked at from its guest after a move made once the browser
 * runs (browsers/captcha.ts rotateCaptchaExit): the lookup through it (GEO_LOOKUP_URL) and every
 * DNS-over-HTTPS resolver side by side, each cut off in the guest after `tryS`. Chromium keeps
 * running as it is: nothing is written and nothing restarts. `doh` is whether any resolver
 * answered, which Chromium needs to resolve a name through this exit.
 */
export async function lookAtRunningExit(sandboxId: string, tryS = 6): Promise<{ lookup: Lookup | null; doh: boolean }> {
  const run = (url: string): Promise<any> => execInvm(sandboxId, probeCmd('direct', url, tryS), tryS * 1000 + TRY_EXEC_SLACK_MS)
    .then(answerOf).catch(() => ({ ok: false }));
  const [lookup, ...doh] = await Promise.all([run(GEO_LOOKUP_URL), ...DOH_PROBE_URLS.map(run)]);
  return { lookup: lookupOf(lookup), doh: doh.some(answered) };
}

/** How proxy_exit_unreachable ends. A browser from a saved profile shares the profile's exit
 *  (residentialProxy.ts residentialSessionId): creating it again from that profile gets the same
 *  exit until the provider replaces it, so it is told that instead (service.ts setUpProxy). */
export const EXIT_ADVICE = 'Create the browser again for a new exit';
export const PROFILE_EXIT_ADVICE = 'Browsers from one saved profile share its exit until the provider replaces it: '
  + 'create the browser again later, or without profile_id for an exit of its own';

export async function applyProxy(
  sandboxId: string, p: ResolvedProxy,
  opts: {
    geo?: boolean; follow?: Follow; launch?: boolean; rotate?: () => Promise<void>; sticky?: boolean; saver?: boolean; ads?: boolean;
    /** The exit quality filter (exitQuality.ts, exitHostingFilterEnabled): an exit from a hosting or proxy
     *  network is moved from within the exit check's own tries and deadline, never refused. */
    hosting?: boolean;
    /** A managed proxy's exit as the exit race found it (exitRace.ts), in the asked country (and, for
     *  a targeted proxy, inside its ASN and, with strict_target, its state or city), through the
     *  session the sandbox uses: it is the lookup, and none runs (the resolvers are still asked). A
     *  targeted race looked the exit up in full (city, region, AS number, zone); an untargeted one
     *  knows its IP and country. */
    exit?: RacedExit;
  } = {},
): Promise<{ exitIp: string | null; geo: Geo; place: ExitPlace | null; fingerprint?: Fingerprint }> {
  // The supervisor makes the launch directory and writes the forwarder at boot.
  await sh(sandboxId, `i=0; until [ -f ${PROXY_FORWARDER_JS_PATH} ] && [ -d ${LAUNCH_DIR} ]; do i=$((i+1)); [ $i -gt 100 ] && exit 3; sleep 0.1; done`);
  let answer: any;
  let lookup: Lookup | null = null;
  if (p.type === 'custom') {
    const tmp = `${UPSTREAM_FILE}.new`;
    await writeFile(sandboxId, tmp, Buffer.from(forwarderConfig(p.upstream)), 0o600, 15_000);
    try {
      await sh(sandboxId, `chown nobody:nogroup ${tmp} && mv -f ${tmp} ${UPSTREAM_FILE}`);
      answer = answerOf(await execInvm(sandboxId, probeCmd(UPSTREAM_FILE), STEP_TIMEOUT_MS));
    } catch (e) {
      answer = { ok: false, code: 'proxy_unreachable', error: `the check could not run (${(e as Error).message})` };
    }
    if (!answer.ok) {
      await deletePath(sandboxId, UPSTREAM_FILE).catch(() => {});
      await deletePath(sandboxId, tmp).catch(() => {});
      const why = String(answer.error ?? 'the proxy check failed').slice(0, 300);
      if (answer.code === 'proxy_auth_failed') throw new BrowserError(400, 'proxy_auth_failed', `proxy: ${why}`);
      throw new BrowserError(500, 'proxy_unreachable', `proxy: ${why}`);
    }
    lookup = lookupOf(answer);
  } else {
    // Before the exit check, so no request the browser sends after the create can miss it.
    if (opts.ads) await sh(sandboxId, adHostsCmd());
    // The host re-originates every request through the residential exit (EXIT_CHECK_URL says
    // why a second one decides a dead exit). With a country, the exit must be located in it
    // before Chromium is first asked (managedExit); with none, a lookup that fails only leaves
    // the geo unknown. The exit-IP lookup gets rising tries (LOOKUP_TRIES_S says why) within
    // what the check has left; beside the lookups, each DNS-over-HTTPS resolver gets the same
    // tries until one of them answers (DOH_PROBE_URLS).
    // All of it within EXIT_ACQUIRE.capMs (capEnd): no try starts past it, none is given more than
    // is left of it, and the whole step is refused once it passes.
    const capMs = EXIT_ACQUIRE.capMs;
    const capEnd = Date.now() + capMs;
    const capLeft = () => capEnd - Date.now();
    let capped = false;
    const failed = (e: unknown) => ({ ok: false, error: `the check could not run (${(e as Error).message})` });
    const runTry = (url: string, tryS: number): Promise<any> => execInvm(sandboxId, probeCmd('direct', url, tryS),
      Math.max(1, Math.min(tryS * 1000 + TRY_EXEC_SLACK_MS, capLeft()))).then(answerOf).catch(failed);
    const run = async (url: string, timeoutMs: number): Promise<any> => {
      if (url !== GEO_LOOKUP_URL) return execInvm(sandboxId, probeCmd('direct', url), timeoutMs).then(answerOf).catch(failed);
      const end = Date.now() + timeoutMs;
      let a: any = { ok: false, error: 'the check ran out of time' };
      for (const s of LOOKUP_TRIES_S) {
        const tryS = Math.min(s, Math.floor((end - Date.now()) / 1000));
        if (tryS < 1) break;
        a = await runTry(url, tryS);
        if (answered(a)) break;
      }
      return a;
    };
    const tries = async (url: string, stop: () => boolean): Promise<any> => {
      let a: any;
      for (const s of LOOKUP_TRIES_S) {
        const tryS = Math.min(s, Math.floor(capLeft() / 1000));
        if (stop() || capped || tryS < 1) break;
        a = await runTry(url, tryS);
        if (answered(a)) break;
      }
      return a;
    };
    // Settled at the first resolver that answers (the others stop before their next try), or once
    // every one has used its tries. `tries` never rejects: `runTry` answers a failed exec.
    const dohCheck = (): Promise<boolean> => new Promise<boolean>((resolve) => {
      let ok = false, left = DOH_PROBE_URLS.length;
      for (const u of DOH_PROBE_URLS) {
        void tries(u, () => ok).then((a) => {
          left--;
          if (answered(a)) ok = true;
          if (ok || left === 0) resolve(ok);
        });
      }
    });
    let moved = false;
    // Past the cap no exit is moved from: the create is failing.
    const rotate = opts.rotate ? async () => {
      if (capped) throw new Error(`the exit check ran past ${capMs / 1000} s`);
      moved = true; await opts.rotate!();
    } : undefined;
    let lookupErr = null as unknown;
    let dohOk = false as boolean;
    const acquire = (async () => {
      const doh = dohCheck();
      lookup = opts.exit ? racedLookup(opts.exit) : await managedExit(run, p.country?.toUpperCase() ?? null, rotate, {
        sticky: opts.sticky, deadlineMs: capMs,
        // A targeted exit is judged by the lookup that placed it, the one request the country needed: it costs no request
        // and no time of its own, and a move to another exit rides on the same cap (EXIT_ACQUIRE).
        ...(p.target ? { accept: (l: Lookup) => exitTargetRefusal(resolvedTarget(p), { city: l.city ?? null, region: l.region ?? null, asn: l.asn ?? null }) } : {}),
        // The exit quality filter: the same lookup's AS number, no request of its own.
        ...(opts.hosting ? { prefer: (l: Lookup) => hostingReason(l.asn) } : {}),
      })
        .catch((e) => { lookupErr = e; return null; });
      dohOk = await doh;
      // Moved to another exit: its resolvers are asked through the exit it settled on.
      if (moved && !lookupErr) dohOk = await dohCheck();
    })();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const done = await Promise.race([acquire.then(() => true), new Promise<false>((r) => { timer = setTimeout(() => r(false), Math.max(0, capLeft())); })]);
    clearTimeout(timer);
    if (!done) {
      capped = true;
      acquire.catch(() => {});
      throw new BrowserError(500, 'proxy_exit_unreachable',
        `proxy: no residential exit was confirmed within ${capMs / 1000} s (the exit lookups, the exit check and the DNS-over-HTTPS resolvers through it). ${EXIT_ADVICE}`);
    }
    // A dead exit (no lookup and no exit check answered) fails as one, unless a resolver answered
    // through it and no country was asked for: then it carries connections, and a lookup that found
    // nothing only leaves the geo unknown. An exit that carries traffic but reaches neither resolver
    // fails next: a browser on it would resolve no name. Then an exit elsewhere or unplaced.
    const deadExit = lookupErr instanceof BrowserError && lookupErr.code === 'proxy_exit_unreachable';
    if (deadExit && !(dohOk && !p.country)) throw lookupErr;
    if (!dohOk) {
      throw new BrowserError(500, 'proxy_exit_unreachable',
        `proxy: the residential exit reaches neither DNS-over-HTTPS resolver (${DOH_PROBE_URLS.map((u) => new URL(u).host).join(', ')}), and the browser resolves names only through them. ${EXIT_ADVICE}`);
    }
    if (lookupErr && !deadExit) throw lookupErr;
  }
  // A managed proxy's Chromium resolves over HTTPS through the exit. Chromium reads the policy
  // only when it starts (image.ts DOH_POLICY), so it goes in before each restart below. A Chromium
  // seen running with the proxy's switches from the create's env started after the supervisor
  // wrote the policy from that same env (image.ts DOH_ENV): it is not restarted, and its policy
  // file is left as it read it.
  const writeDoh = async () => {
    if (p.type !== 'managed') return;
    const w = await execInvm(sandboxId, writeDohPolicyCmd(), 15_000);
    if ((w?.exit_code ?? 1) !== 0) throw new Error('the DNS-over-HTTPS policy could not be written into the browser');
  };
  const geoLookup = geoLookupFor(p, lookup);
  const geo = launchGeo(p.country, geoLookup);
  // A targeted state's zone stands in for a lookup that named none: the fingerprint follows it, and
  // nothing remembers it as the exit's zone (service.ts follow).
  const followLookup: ExitLookup | null = lookup && geoLookup && geoLookup.timezone !== lookup.timezone
    ? { ...lookup, country: geoLookup.country ?? lookup.country, timezone: geoLookup.timezone, zoneFromTarget: true } : lookup;
  const place: ExitPlace | null = lookup ? { city: lookup.city ?? null, region: lookup.region ?? null, asn: lookup.asn ?? null } : null;
  // An exit outside the ASN asked for, or (strict_target) outside the state or city, is not handed
  // out. managedExit moved off such an exit (to another, up to EXIT_TRIES, inside the same cap) when
  // it could; what is left here is an exit it could not move from (no rotation, no time left), and
  // the browser is cleaned up like one whose exit is dead.
  if (p.type === 'managed' && p.target) {
    const refused = exitTargetRefusal(resolvedTarget(p), place);
    if (refused) throw new BrowserError(502, refused.code, `proxy: ${refused.message}`);
  }
  const followed = opts.follow?.(geo, followLookup) ?? null;
  if (followed) {
    await writeDoh();
    const id = fingerprintLaunch(followed);
    await applyLaunch(sandboxId, { flags: [...launchFlags(null, p.type, opts.saver), ...id.flags], env: id.env, fp: id.fp });
    return { exitIp: lookup?.ip ?? null, geo, place, fingerprint: followed };
  }
  const withGeo = opts.geo !== false;
  // opts.launch false: Chromium started with these switches (the create's env, image.ts
  // LAUNCH_FLAGS_ENV), so nothing is written and Chromium is not restarted, once the running
  // Chromium is seen to carry them. A guest whose env never arrived (a restore's best-effort env
  // write) gets them the old way: the launch file and a restart.
  if (opts.launch === false && !withGeo) {
    const seen = await execInvm(sandboxId, ['sh', '-c', switchesInForceCmd()], 10_000).catch(() => null);
    if ((seen?.exit_code ?? 1) === 0) return { exitIp: lookup?.ip ?? null, geo, place };
    console.warn(`[browsers] ${sandboxId}: Chromium runs without the managed proxy's switches (check exit ${seen?.exit_code ?? 'failed'}); restarting it with them`);
  }
  await writeDoh();
  await applyLaunch(sandboxId, {
    flags: launchFlags(withGeo ? geo : null, p.type, opts.saver),
    env: withGeo ? launchEnv(geo) : [],
  });
  return { exitIp: lookup?.ip ?? null, geo, place };
}
