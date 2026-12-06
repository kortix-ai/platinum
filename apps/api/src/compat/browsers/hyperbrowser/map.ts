// Hyperbrowser ⇄ Platinum, both ways, with no I/O. The wire shapes are those of the official SDKs
// (@hyperbrowser/sdk on npm, hyperbrowser on PyPI) and the API reference at docs.hyperbrowser.ai.
//
// A Hyperbrowser session is a Platinum browser (id = brw_…); a Hyperbrowser profile is a Platinum
// browser profile (bpf_…), its Hyperbrowser name kept in the profile's metadata. wsEndpoint is
// the browser's CDP URL; liveUrl a Platinum live link (view-only with viewOnlyLiveView).

import { BrowserCompatError, badRequest, reasonPhrase, unsupported } from '../core/errors';
import {
  BOOK, PROFILE_BOOK, book, boolField, customProxy, durationMinutes, intField, managedProxy, nonEmpty, objectField,
  offOnly, onlyKnown, regionToNative, stringField, viewportField, viewportOf, withBook,
} from '../core/mapping';
import type { FieldNames } from '../core/session';
import type { NativeBrowser, NativeCreate, NativeFingerprint, NativeProfile } from '../core/types';

export const VENDOR = 'hyperbrowser';
export const LABEL = 'Hyperbrowser';

/** A session's timeout when timeoutMinutes is left out. Hyperbrowser uses the team's setting,
 *  which a Platinum organization does not have: 30 minutes, as Hyperbrowser's own default for a
 *  session bought without an account. */
export const DEFAULT_TIMEOUT_MIN = 30;

/** Hyperbrowser regions → the Platinum region nearest each. */
export const REGIONS: Record<string, string | null> = {
  us: 'us-east', 'us-east': 'us-east', 'us-central': 'us-east', 'us-west': 'us-east', 'us-dev': 'us-east',
  'europe-west': 'eu-west', 'asia-south': null,
};

export const FIELD_NAMES: FieldNames = {
  viewport: 'screen',
  record: 'enableVideoWebRecording',
  solve_captchas: 'solveCaptchas',
  persist: 'profile.persistChanges',
};

const OS: Record<string, 'windows' | 'mac' | 'linux'> = { windows: 'windows', macos: 'mac', linux: 'linux' };

const CREATE_KEYS = [
  'enableWebMcp', 'webBotAuth', 'proxyRoutes', 'useUltraStealth', 'useStealth', 'useProxy', 'proxyServer', 'proxyServerPassword',
  'proxyServerUsername', 'proxyCountry', 'proxyState', 'proxyCity', 'operatingSystems', 'device', 'platform', 'locales',
  'screen', 'solveCaptchas', 'solverType', 'adblock', 'trackers', 'annoyances', 'enableWebRecording', 'enableVideoWebRecording',
  'enableLogCapture', 'allowInternetAccess', 'allowOut', 'denyOut', 'profile', 'extensionIds', 'staticIpId', 'acceptCookies',
  'urlBlocklist', 'browserArgs', 'disabledExternalProtocols', 'saveDownloads', 'imageCaptchaParams', 'timeoutMinutes',
  'enableWebglFingerprinting', 'enableWindowManager', 'enableWindowManagerTaskbar', 'region', 'viewOnlyLiveView',
  'allowOnGeolocationPrompt', 'disablePasswordManager', 'enableAlwaysOpenPdfExternally', 'appendTimestampToDownloads',
  'showScrollbars', 'liveViewTtlSeconds', 'replaceNativeElements', 'disablePostQuantumKeyAgreement', 'disableSoftwareWebGL',
  'browserMemorySize', 'startFromSnapshot', 'credentials',
] as const;

/** Options served only off: each "true" asks for a Hyperbrowser feature Platinum does not have. */
const OFF_ONLY: Record<string, string> = {
  enableWebMcp: 'WebMCP tools are not served',
  useUltraStealth: 'one stealth level is served: every Platinum browser carries its own fingerprint',
  adblock: 'ad blocking is not served',
  trackers: 'tracker blocking is not served',
  annoyances: 'annoyance blocking is not served',
  enableLogCapture: 'console log capture is not served',
  acceptCookies: 'cookie banners are not answered for you',
  saveDownloads: 'downloads are not kept',
  enableWindowManager: 'a window manager is not served',
  enableWindowManagerTaskbar: 'a window manager is not served',
  allowOnGeolocationPrompt: 'geolocation prompts are not answered for you',
  disablePasswordManager: 'Chromium\'s password manager settings are its own',
  enableAlwaysOpenPdfExternally: 'Chromium\'s PDF viewer is always on',
  appendTimestampToDownloads: 'downloads are not kept',
  showScrollbars: 'scrollbars follow the browser\'s fingerprint',
  replaceNativeElements: 'native elements are not replaced',
  disablePostQuantumKeyAgreement: 'TLS key agreement is Chromium\'s own',
  disableSoftwareWebGL: 'WebGL is Chromium\'s own',
};

function list(v: unknown, param: string): string[] {
  if (v === undefined || v === null) return [];
  if (!Array.isArray(v) || !v.every((x) => typeof x === 'string')) throw badRequest(`${param} must be an array of strings`, param);
  return v as string[];
}

function fingerprintOf(input: Record<string, unknown>): NativeFingerprint | undefined {
  const out: Exclude<NativeFingerprint, false> = {};
  const oses = list(input.operatingSystems, 'operatingSystems');
  if (oses.length) {
    const bad = oses.find((o) => !OS[o]);
    if (bad) throw unsupported('operatingSystems', `"${bad}" is not served; one of windows, macos, linux`);
    out.platform = OS[oses[0]];
  }
  if (list(input.device, 'device').some((d) => d !== 'desktop')) throw unsupported('device', 'only desktop browsers are served');
  if (list(input.platform, 'platform').some((p) => p !== 'chrome')) throw unsupported('platform', 'every Platinum browser is Chromium; only "chrome" is served');
  const locales = list(input.locales, 'locales');
  if (locales.length) out.locale = locales[0];
  return Object.keys(out).length ? out : undefined;
}

function proxyOf(input: Record<string, unknown>): NativeCreate['proxy'] {
  const server = stringField(input.proxyServer, 'proxyServer');
  if (server) {
    return customProxy(/^[a-z0-9+.-]+:\/\//i.test(server) ? server : `http://${server}`, 'proxyServer', input.proxyServerUsername, input.proxyServerPassword);
  }
  if (!boolField(input.useProxy, 'useProxy')) {
    if (input.proxyCountry !== undefined) throw badRequest('proxyCountry needs useProxy: true', 'proxyCountry');
    return undefined;
  }
  offOnly(input.proxyState, 'proxyState', 'the managed proxy targets a country, not a state');
  offOnly(input.proxyCity, 'proxyCity', 'the managed proxy targets a country, not a city');
  offOnly(input.proxyRoutes, 'proxyRoutes', 'a proxy applies to every request of the session', nonEmpty);
  return managedProxy(input.proxyCountry, 'proxyCountry');
}

/** POST /api/session as a native create, or Hyperbrowser's 400 naming the field it cannot serve. */
export function createBody(input: Record<string, unknown>): { body: NativeCreate; timeoutMin: number; liveTtlS?: number } {
  onlyKnown(input, CREATE_KEYS, '', LABEL);
  for (const [k, why] of Object.entries(OFF_ONLY)) offOnly(boolField(input[k], k), k, why);
  offOnly(input.allowOut, 'allowOut', 'egress rules are not served', nonEmpty);
  offOnly(input.denyOut, 'denyOut', 'egress rules are not served', nonEmpty);
  offOnly(boolField(input.allowInternetAccess, 'allowInternetAccess'), 'allowInternetAccess', 'a browser without internet access is not served', (v) => v === false);
  offOnly(input.extensionIds, 'extensionIds', 'browser extensions are not served', nonEmpty);
  offOnly(input.staticIpId, 'staticIpId', 'static IPs are not served');
  offOnly(input.urlBlocklist, 'urlBlocklist', 'a URL blocklist is not served', nonEmpty);
  offOnly(input.browserArgs, 'browserArgs', 'Chromium\'s flags are the image\'s own', nonEmpty);
  offOnly(input.disabledExternalProtocols, 'disabledExternalProtocols', 'external protocol handling is Chromium\'s own', nonEmpty);
  offOnly(input.imageCaptchaParams, 'imageCaptchaParams', 'custom CAPTCHA solving is not served', nonEmpty);
  offOnly(input.solverType, 'solverType', 'one CAPTCHA solver is served');
  offOnly(input.browserMemorySize, 'browserMemorySize', 'one browser size is served');
  offOnly(input.startFromSnapshot, 'startFromSnapshot', 'session snapshots are not served; start from a profile instead');
  offOnly(input.credentials, 'credentials', 'secrets for credential fills are not served', nonEmpty);
  offOnly(boolField(input.enableWebRecording, 'enableWebRecording'), 'enableWebRecording',
    'rrweb recordings are not served (enableVideoWebRecording asks for a video)');
  // Deprecated by Hyperbrowser and ignored by its server.
  boolField(input.enableWebglFingerprinting, 'enableWebglFingerprinting');
  // Every Platinum browser carries its stealth fingerprint.
  boolField(input.useStealth, 'useStealth');

  const t = intField(input.timeoutMinutes, 'timeoutMinutes', 1, 10_080);
  const timeoutMin = t ?? DEFAULT_TIMEOUT_MIN;
  const body: NativeCreate = { idle_timeout_minutes: 0, on_expire: 'delete', max_duration_minutes: durationMinutes(timeoutMin * 60, 's', 'timeoutMinutes') };
  const region = regionToNative(input.region, REGIONS, 'region');
  if (region) body.region = region;
  const proxy = proxyOf(input);
  if (proxy) body.proxy = proxy;
  const fp = fingerprintOf(input);
  if (fp) body.fingerprint = fp;
  const viewport = viewportField(input.screen, 'screen');
  if (viewport) body.viewport = viewport;
  if (boolField(input.solveCaptchas, 'solveCaptchas')) body.solve_captchas = true;
  if (boolField(input.enableVideoWebRecording, 'enableVideoWebRecording')) body.record = true;

  const wba = input.webBotAuth;
  if (wba === true) body.web_bot_auth = true;
  else if (wba !== undefined && wba !== null && wba !== false) {
    const o = objectField(wba, 'webBotAuth')!;
    onlyKnown(o, ['onlyDomains'], 'webBotAuth.', LABEL);
    offOnly(o.onlyDomains, 'webBotAuth.onlyDomains', 'a session signs every request it sends', nonEmpty);
    body.web_bot_auth = true;
  }

  const prof = objectField(input.profile, 'profile');
  if (prof) {
    onlyKnown(prof, ['id', 'persistChanges', 'persistNetworkCache'], 'profile.', LABEL);
    offOnly(boolField(prof.persistNetworkCache, 'profile.persistNetworkCache'), 'profile.persistNetworkCache', 'a profile keeps cookies and storage, not the network cache');
    const id = stringField(prof.id, 'profile.id');
    if (!id) throw badRequest('profile.id is required', 'profile.id');
    body.profile_id = id;
    if (boolField(prof.persistChanges, 'profile.persistChanges')) body.persist = true;
  }

  const liveTtlS = intField(input.liveViewTtlSeconds, 'liveViewTtlSeconds', 1, 86_400);
  const viewOnly = boolField(input.viewOnlyLiveView, 'viewOnlyLiveView') ?? false;
  body.metadata = withBook({}, {
    [BOOK.vendor]: VENDOR,
    [BOOK.timeout]: String(timeoutMin),
    [BOOK.profile]: body.profile_id,
    [BOOK.interactive]: viewOnly ? 'false' : undefined,
    [BOOK.viewport]: viewport ? `${viewport.width}x${viewport.height}` : undefined,
    [BOOK.liveTtl]: liveTtlS !== undefined ? String(liveTtlS) : undefined,
  }, 'profile');
  return { body, timeoutMin, liveTtlS };
}

// ── reads ───────────────────────────────────────────────────────────────────

export type HBStatus = 'active' | 'closed' | 'error';

export function statusOf(b: Pick<NativeBrowser, 'status'>): HBStatus {
  if (b.status === 'failed') return 'error';
  return b.status === 'deleted' ? 'closed' : 'active';
}

/** GET /api/sessions?status=: the native statuses listed, or null for closed ones (not listed). */
export function listedStatuses(status: string | undefined): Set<string> | null {
  switch (status) {
    case undefined: case '': return new Set(['starting', 'running', 'unresponsive', 'pausing', 'paused', 'resuming', 'failed']);
    case 'active': return new Set(['starting', 'running', 'unresponsive', 'pausing', 'paused', 'resuming']);
    case 'error': return new Set(['failed']);
    case 'closed': case 'close-error': return null;
    default: throw badRequest('status must be one of active, closed, error, close-error', 'status');
  }
}

export type SessionUrls = { wsEndpoint: string; liveUrl?: string };

/** The launch options a session reports back, read from the browser. */
function launchStateOf(b: NativeBrowser): Record<string, unknown> {
  const profileId = b.profile_id ?? book(b, BOOK.profile);
  const persist = book(b, BOOK.persist);
  const viewport = viewportOf(b);
  return {
    useStealth: true,
    useProxy: b.proxy?.type === 'managed',
    solveCaptchas: b.solve_captchas ?? false,
    adblock: false, trackers: false, annoyances: false, acceptCookies: false,
    enableWebRecording: false,
    enableVideoWebRecording: b.record ?? false,
    enableLogCapture: false,
    viewOnlyLiveView: book(b, BOOK.interactive) === 'false',
    ...(viewport ? { screen: viewport } : {}),
    ...(profileId ? { profile: { id: profileId, persistChanges: persist === 'native' || persist === 'release' } } : {}),
    ...(b.web_bot_auth ? { webBotAuth: { signatureAgent: 'platinum' } } : {}),
  };
}

/** A browser as a Hyperbrowser Session (and, with its URLs, a SessionDetail). */
export function sessionOf(b: NativeBrowser, orgId: string, urls?: SessionUrls): Record<string, unknown> {
  const start = Date.parse(b.created_at) + (b.started_in_ms ?? 0);
  const ended = b.status === 'deleted' || b.status === 'failed';
  const bytes = b.proxy?.type === 'managed' ? b.usage?.residential_bytes ?? 0 : b.proxy ? b.usage?.egress_bytes ?? 0 : 0;
  return {
    id: b.id,
    teamId: orgId,
    status: statusOf(b),
    startTime: start,
    ...(ended ? { endTime: Date.parse(b.updated_at) } : {}),
    createdAt: b.created_at,
    updatedAt: b.updated_at,
    // The session page: its view-only live link while it runs, else nothing.
    sessionUrl: urls?.liveUrl ?? '',
    launchState: launchStateOf(b),
    creditsUsed: null,
    creditBreakdown: { creditsUsed: null, browserTimeCreditsUsed: null, proxyDataCreditsUsed: null },
    duration: Math.max(0, (ended ? Date.parse(b.updated_at) : Date.now()) - start),
    proxyDataConsumed: String(bytes),
    ...(urls ? {
      wsEndpoint: urls.wsEndpoint,
      // A SessionDetail always carries liveUrl (the Python SDK requires it): empty when none was minted.
      liveUrl: urls.liveUrl ?? '',
      ...(urls.liveUrl ? { liveDomain: new URL(urls.liveUrl).host } : {}),
      // The CDP URL carries its own credential: no separate token.
      token: '',
    } : {}),
  };
}

// ── profiles ────────────────────────────────────────────────────────────────

export function profileName(p: NativeProfile): string | null {
  return p.metadata?.[PROFILE_BOOK.name] ?? p.name;
}

export function profileOf(p: NativeProfile, orgId: string): Record<string, unknown> {
  return { id: p.id, name: profileName(p), teamId: orgId, createdAt: p.created_at, updatedAt: p.updated_at };
}

// ── errors ──────────────────────────────────────────────────────────────────

/** Hyperbrowser's error body: message, its code (UPPER_SNAKE, as the API's own), the field, retryable. */
export function envelope(e: BrowserCompatError): Record<string, unknown> {
  return {
    message: e.message,
    error: reasonPhrase(e.status),
    code: e.code.toUpperCase(),
    ...(e.param ? { param: e.param } : {}),
    retryable: e.status === 429 || e.status === 503 || e.status === 504,
  };
}
