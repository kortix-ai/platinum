// The New browser panel (BrowsersTab.tsx NewBrowserPanel) as a POST /v1/browsers body.
// Pure: no React and no fetch, so test/browser-create.test.ts pins every option.
//
// The contract is the API's, on main: apps/api/src/api/browsers.ts CreateBody and
// FingerprintBody, apps/api/src/browsers/proxy.ts ProxyInput, and the PLATFORMS and
// SUPPORTED_COUNTRIES of apps/api/src/browsers/fingerprint.ts (copied below; the test reads that
// file and fails when the copies drift). A field the user left at its default is left out, so the
// body is the smallest one that asks for what the form shows, and the defaults stay the API's.

/** apps/api/src/browsers/fingerprint.ts PLATFORMS. linux is the default: the browser's real OS. */
export const PLATFORMS = ['linux', 'windows', 'mac'] as const;
export type Platform = (typeof PLATFORMS)[number];

/** apps/api/src/browsers/fingerprint.ts SUPPORTED_COUNTRIES, in its order. */
export const SUPPORTED_COUNTRIES = [
  'US', 'CA', 'GB', 'IE', 'AU', 'NZ', 'IN', 'SG', 'DE', 'AT', 'CH', 'FR', 'BE', 'NL', 'ES', 'PT', 'IT', 'PL',
  'SE', 'NO', 'DK', 'FI', 'BR', 'MX', 'AR', 'JP', 'KR', 'TW', 'HK', 'ZA', 'AE', 'IL', 'TR',
] as const;

/** CreateBody idle_timeout_minutes: 0 (never pause, the default) to 43200 (30 days). */
export const IDLE_MAX = 43200;
export const IDLE_PRESETS = ['5', '15', '60'] as const;

export type Display = 'headless' | 'headful';
export type Network = 'direct' | 'managed' | 'custom';
export type Identity = 'auto' | 'custom' | 'off';
export type Idle = 'never' | (typeof IDLE_PRESETS)[number] | 'custom';

/** What the panel holds. Every string is what the user typed; '' means "not set". */
export type CreateForm = {
  name: string;
  /** A saved profile id (bpf_…), or '' for none. */
  profileId: string;
  display: Display;
  network: Network;
  /** The managed proxy's exit country; '' lets the provider choose. */
  managedCountry: string;
  /** Your own proxy: scheme://host:port. */
  proxyServer: string;
  proxyUsername: string;
  proxyPassword: string;
  /** Your own proxy's country, for the timezone and languages; '' follows an exit-IP lookup. */
  proxyCountry: string;
  identity: Identity;
  /** One of SUPPORTED_COUNTRIES, or '' for the proxy's country, else US. */
  fpCountry: string;
  fpTimezone: string;
  fpLocale: string;
  fpPlatform: Platform;
  /** A region from GET /v1/regions, or '' to let the platform choose. */
  region: string;
  idle: Idle;
  /** Minutes, used when idle is 'custom'. */
  idleCustom: string;
  webBotAuth: boolean;
};

export const DEFAULT_FORM: Readonly<CreateForm> = Object.freeze({
  name: '',
  profileId: '',
  display: 'headless',
  network: 'direct',
  managedCountry: '',
  proxyServer: '',
  proxyUsername: '',
  proxyPassword: '',
  proxyCountry: '',
  identity: 'auto',
  fpCountry: '',
  fpTimezone: '',
  fpLocale: '',
  fpPlatform: 'linux',
  region: '',
  idle: 'never',
  idleCustom: '',
  webBotAuth: false,
});

export type FingerprintBody = false | { country?: string; timezone?: string; locale?: string; platform?: Platform };
export type ProxyBody =
  | { type: 'managed'; country?: string }
  | { type: 'custom'; server: string; username?: string; password?: string; country?: string };

/** The POST /v1/browsers body (apps/api/src/api/browsers.ts CreateBody). */
export type CreateBody = {
  name?: string;
  idle_timeout_minutes?: number;
  region?: string;
  profile_id?: string;
  fingerprint?: FingerprintBody;
  proxy?: ProxyBody;
  headful?: boolean;
  web_bot_auth?: boolean;
};

/** A body, or the first problem: a sentence for the user and the form field it is about. */
export type BuildResult =
  | { body: CreateBody; error?: undefined; field?: undefined }
  | { body?: undefined; error: string; field: keyof CreateForm };

// proxy.ts Country: any ISO 3166-1 alpha-2 code.
const COUNTRY = /^[A-Za-z]{2}$/;
// The panel asks for scheme://host:port only: credentials go in their own fields, so they never sit
// in a plain text box. The API also takes socks5h://, socks://, a bare host and a default port.
const SERVER = /^(https?|socks5):\/\/(\[[0-9A-Fa-f:.]+\]|[A-Za-z0-9._-]+):(\d{1,5})\/?$/;
// fingerprint.ts validZone's charset and validLocale's shape.
const ZONE = /^[A-Za-z0-9_+/-]{1,64}$/;
const LOCALE = /^[a-z]{2,3}(-[A-Za-z0-9]{2,8})*$/;
const CONTROL = /[\u0000-\u001f\u007f]/;

const bytes = (s: string) => new TextEncoder().encode(s).length;
// proxy.ts Cred: RFC 1929 caps a SOCKS5 username and password at 255 bytes each.
const credOk = (s: string) => bytes(s) <= 255 && !CONTROL.test(s);

function zoneOk(z: string): boolean {
  if (!ZONE.test(z)) return false;
  try { new Intl.DateTimeFormat('en', { timeZone: z }); return true; } catch { return false; }
}

const fail = (field: keyof CreateForm, error: string): BuildResult => ({ error, field });

/** The form as a POST /v1/browsers body, or the first thing the API would refuse. */
export function buildCreateBody(form: Partial<CreateForm>): BuildResult {
  const f: CreateForm = { ...DEFAULT_FORM, ...form };
  const body: CreateBody = {};

  const name = f.name.trim();
  if (name.length > 64) return fail('name', 'Name: at most 64 characters.');
  if (name) body.name = name;

  const profile = f.profileId.trim();
  if (profile.length > 64) return fail('profileId', 'Profile: not a saved profile id.');
  if (profile) body.profile_id = profile;

  if (f.display === 'headful') body.headful = true;

  if (f.network === 'managed') {
    const country = f.managedCountry.trim();
    if (country && !COUNTRY.test(country)) return fail('managedCountry', 'Proxy country: a 2-letter country code, such as US.');
    body.proxy = { type: 'managed', ...(country ? { country: country.toUpperCase() } : {}) };
  } else if (f.network === 'custom') {
    const server = f.proxyServer.trim();
    if (!server) return fail('proxyServer', 'Proxy server: enter scheme://host:port, such as socks5://proxy.example.com:1080.');
    if (server.includes('@')) return fail('proxyServer', 'Proxy server: put the username and password in their own fields, not in the server.');
    const m = SERVER.exec(server);
    if (!m || server.length > 1024) return fail('proxyServer', 'Proxy server: use scheme://host:port with http, https or socks5, such as socks5://proxy.example.com:1080.');
    const port = Number(m[3]);
    if (port < 1 || port > 65535) return fail('proxyServer', 'Proxy server: the port is 1 to 65535.');
    const username = f.proxyUsername.trim();
    const password = f.proxyPassword;
    if (username && !credOk(username)) return fail('proxyUsername', 'Proxy username: at most 255 bytes, with no control characters.');
    if (password && !credOk(password)) return fail('proxyPassword', 'Proxy password: at most 255 bytes, with no control characters.');
    if (password && !username) return fail('proxyUsername', 'Proxy username: a password needs a username.');
    const country = f.proxyCountry.trim();
    if (country && !COUNTRY.test(country)) return fail('proxyCountry', 'Proxy country: a 2-letter country code, such as DE.');
    body.proxy = {
      type: 'custom', server,
      ...(username ? { username } : {}),
      ...(password ? { password } : {}),
      ...(country ? { country: country.toUpperCase() } : {}),
    };
  }

  if (f.identity === 'off') {
    body.fingerprint = false;
  } else if (f.identity === 'custom') {
    const fp: Exclude<FingerprintBody, false> = {};
    const country = f.fpCountry.trim().toUpperCase();
    if (country && !(SUPPORTED_COUNTRIES as readonly string[]).includes(country)) {
      return fail('fpCountry', `Identity country: one of ${SUPPORTED_COUNTRIES.join(', ')}.`);
    }
    if (country) fp.country = country;
    const timezone = f.fpTimezone.trim();
    if (timezone && !zoneOk(timezone)) return fail('fpTimezone', 'Timezone: an IANA timezone, such as Europe/Berlin.');
    if (timezone) fp.timezone = timezone;
    const locale = f.fpLocale.trim();
    if (locale && (locale.length > 35 || !LOCALE.test(locale))) return fail('fpLocale', 'Locale: a BCP 47 locale, such as de-DE.');
    if (locale) fp.locale = locale;
    if (!(PLATFORMS as readonly string[]).includes(f.fpPlatform)) return fail('fpPlatform', `Platform: one of ${PLATFORMS.join(', ')}.`);
    if (f.fpPlatform !== 'linux') fp.platform = f.fpPlatform;
    // Nothing set is the automatic fingerprint: the API draws the same one for {} as for no field.
    if (Object.keys(fp).length) body.fingerprint = fp;
  }

  const region = f.region.trim();
  if (region.length > 64) return fail('region', 'Region: not a known region.');
  if (region) body.region = region;

  if (f.idle === 'custom') {
    const raw = f.idleCustom.trim();
    const minutes = Number(raw);
    if (!/^\d+$/.test(raw) || minutes > IDLE_MAX) return fail('idleCustom', `Idle timeout: whole minutes from 0 to ${IDLE_MAX}.`);
    if (minutes > 0) body.idle_timeout_minutes = minutes;
  } else if (f.idle !== 'never') {
    body.idle_timeout_minutes = Number(f.idle);
  }

  if (f.webBotAuth) body.web_bot_auth = true;

  return { body };
}

/** How many of POST /v1/browsers' body fields a body sets. */
export const fieldCount = (body: CreateBody) => Object.keys(body).length;

// A stand-in for the proxy password: a control character can never be part of a valid one.
const PASSWORD_MARK = '\u0001password\u0001';
/** The environment variable a copied command reads the proxy password from. */
export const PASSWORD_ENV = 'PROXY_PASSWORD';

/**
 * The same create as a curl command, for "Copy as cURL". The password never lands in the
 * clipboard or the shell history: the command reads it from $PROXY_PASSWORD.
 */
export function curlFor(body: CreateBody): string {
  const proxy = body.proxy;
  const shown = proxy?.type === 'custom' && proxy.password !== undefined ? { ...body, proxy: { ...proxy, password: PASSWORD_MARK } } : body;
  const data = JSON.stringify(shown)
    .replace(/'/g, `'\\''`)
    .replace(JSON.stringify(PASSWORD_MARK), () => `"'"$${PASSWORD_ENV}"'"`);
  return [
    'curl -X POST "$PT_API_URL/v1/browsers" -H "Authorization: Bearer $PT_TOKEN" \\',
    '  -H "Content-Type: application/json" \\',
    `  -d '${data}'`,
  ].join('\n');
}

/** "DE · Germany" where the runtime knows the name, else the code. */
export function countryLabel(code: string): string {
  try {
    const name = new Intl.DisplayNames(['en'], { type: 'region' }).of(code);
    return name && name !== code ? `${code} · ${name}` : code;
  } catch { return code; }
}
