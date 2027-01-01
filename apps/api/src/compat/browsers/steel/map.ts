// Steel ⇄ Platinum, both ways, with no I/O. The wire shapes are those of the official SDKs
// (steel-sdk on npm and PyPI) and Steel's OpenAPI (https://api.steel.dev/sdk-openapi.json).
//
// A Steel session is a Platinum browser (same id, brw_…); a Steel profile is a Platinum browser
// profile (bpf_…). websocketUrl is the browser's CDP URL; debugUrl and sessionViewerUrl are
// Platinum live links.

import { BrowserCompatError, badRequest, reasonPhrase, unsupported } from '../core/errors';
import {
  BOOK, book, boolField, callerMetadata, checkCallerKey, checkMetadataValue, customProxy, durationMinutes,
  managedProxy, objectField, onlyKnown, regionFromNative, regionToNative, stringField, viewportField, withBook,
} from '../core/mapping';
import type { FieldNames } from '../core/session';
import type { NativeBrowser, NativeCreate, NativeProxyRequest } from '../core/types';

export const VENDOR = 'steel';
export const LABEL = 'Steel';

/** Steel's default session timeout, in milliseconds. */
export const DEFAULT_TIMEOUT_MS = 300_000;

/** Steel regions (and its legacy airport codes) → the Platinum region nearest each. */
export const REGIONS: Record<string, string | null> = {
  'us-east': 'us-east', 'us-central': 'us-east', 'us-west': 'us-east', iad: 'us-east', ord: 'us-east', lax: 'us-east',
  'eu-west': 'eu-west', 'eu-central': 'eu-west',
  'ap-northeast': null, 'ap-southeast': null, 'sa-east': null,
};

export const FIELD_NAMES: FieldNames = {
  viewport: 'dimensions',
  record: 'recording',
  solve_captchas: 'solveCaptcha',
  persist: 'persistProfile',
};

const CREATE_KEYS = [
  'blockAds', 'caCertificates', 'concurrency', 'credentials', 'debugConfig', 'deviceConfig', 'dimensions',
  'experimentalFeatures', 'extensionIds', 'fullscreen', 'headless', 'inactivityTimeout', 'isSelenium', 'metadata',
  'namespace', 'optimizeBandwidth', 'persistProfile', 'profileId', 'projectId', 'proxyUrl', 'recording', 'region',
  'sessionContext', 'sessionId', 'solveCaptcha', 'stealthConfig', 'timeout', 'useProxy', 'userAgent',
  // The create field's earlier name (Steel API v1 before `timeout`).
  'sessionTimeout',
] as const;

const nonEmptyList = (v: unknown) => Array.isArray(v) && v.length > 0;

function metadata(v: unknown): Record<string, string> {
  const o = objectField(v, 'metadata');
  if (!o) return {};
  const out: Record<string, string> = {};
  for (const [k, val] of Object.entries(o)) {
    checkCallerKey(k, 'metadata');
    // Steel stores numbers and booleans as their string form, and so does Platinum.
    if (typeof val !== 'string' && !(typeof val === 'number' && Number.isFinite(val)) && typeof val !== 'boolean') {
      throw badRequest(`metadata: the value of "${k}" must be a string, a finite number or a boolean`, 'metadata');
    }
    const s = String(val);
    checkMetadataValue(k, s, 'metadata');
    out[k] = s;
  }
  return out;
}

function proxy(input: Record<string, unknown>): NativeProxyRequest | undefined {
  // proxyUrl overrides useProxy, as in Steel.
  if (input.proxyUrl !== undefined && input.proxyUrl !== null) return customProxy(input.proxyUrl, 'proxyUrl');
  const u = input.useProxy;
  if (u === undefined || u === null || u === false) return undefined;
  if (u === true) return { type: 'managed' };
  const o = objectField(u, 'useProxy')!;
  if ('server' in o) {
    onlyKnown(o, ['server'], 'useProxy.', LABEL);
    return customProxy(o.server, 'useProxy.server');
  }
  if (o.type === 'fixed') throw unsupported('useProxy.type', 'fixed-IP proxies are not served; use geolocation, or proxyUrl for your own');
  if ('geolocation' in o) {
    onlyKnown(o, ['geolocation'], 'useProxy.', LABEL);
    const g = objectField(o.geolocation, 'useProxy.geolocation') ?? {};
    onlyKnown(g, ['country', 'city', 'state'], 'useProxy.geolocation.', LABEL);
    if (g.city !== undefined) throw unsupported('useProxy.geolocation.city', 'the managed proxy targets a country, not a city');
    if (g.state !== undefined) throw unsupported('useProxy.geolocation.state', 'the managed proxy targets a country, not a state');
    return managedProxy(g.country, 'useProxy.geolocation.country');
  }
  throw badRequest('useProxy must be true, false, {geolocation}, {server} or {type: "fixed"}', 'useProxy');
}

function bandwidth(v: unknown): void {
  if (v === undefined || v === null || v === false) return;
  if (v === true) throw unsupported('optimizeBandwidth', 'blocking images, media and stylesheets is not served');
  const o = objectField(v, 'optimizeBandwidth')!;
  onlyKnown(o, ['blockHosts', 'blockImages', 'blockMedia', 'blockStylesheets', 'blockUrlPatterns'], 'optimizeBandwidth.', LABEL);
  for (const [k, val] of Object.entries(o)) {
    if (val === true || nonEmptyList(val)) throw unsupported(`optimizeBandwidth.${k}`, 'blocking requests is not served');
  }
}

/** POST /v1/sessions as a native create, or the Steel 400 naming the field it cannot serve. */
export function createBody(input: Record<string, unknown>): { body: NativeCreate; timeoutMs: number } {
  onlyKnown(input, CREATE_KEYS, '', LABEL);
  // Account scoping with no Platinum counterpart: the organization is the scope.
  stringField(input.projectId, 'projectId');
  stringField(input.namespace, 'namespace');
  if (boolField(input.blockAds, 'blockAds')) throw unsupported('blockAds', 'ad blocking is not served (send blockAds: false, or leave it out)');
  if (nonEmptyList(input.caCertificates)) throw unsupported('caCertificates', 'custom CA certificates are not served');
  if (input.concurrency !== undefined && input.concurrency !== null && input.concurrency !== 1) throw unsupported('concurrency', 'one session per create');
  if (input.credentials !== undefined && input.credentials !== null) {
    const cr = objectField(input.credentials, 'credentials')!;
    if (cr.enabled !== false) throw unsupported('credentials', 'stored credentials are not served');
  }
  const dev = objectField(input.deviceConfig, 'deviceConfig');
  if (dev) {
    onlyKnown(dev, ['device'], 'deviceConfig.', LABEL);
    if (dev.device !== undefined && dev.device !== 'desktop') throw unsupported('deviceConfig.device', 'only desktop browsers are served');
  }
  if (nonEmptyList(input.experimentalFeatures)) throw unsupported('experimentalFeatures', 'no experimental features are served');
  if (nonEmptyList(input.extensionIds)) throw unsupported('extensionIds', 'browser extensions are not served');
  if (boolField(input.fullscreen, 'fullscreen')) throw unsupported('fullscreen', 'a fullscreen window is not served');
  if (input.inactivityTimeout !== undefined && input.inactivityTimeout !== null) {
    throw unsupported('inactivityTimeout', 'a session is released by its timeout or by release, not after inactivity');
  }
  if (boolField(input.isSelenium, 'isSelenium')) throw unsupported('isSelenium', 'Selenium is not served; connect over CDP');
  bandwidth(input.optimizeBandwidth);
  if (input.sessionContext !== undefined && input.sessionContext !== null) {
    throw unsupported('sessionContext', 'start from a saved profile instead (profileId; persistProfile saves one)');
  }
  if (input.sessionId !== undefined && input.sessionId !== null) {
    throw unsupported('sessionId', 'session ids are Platinum\'s own; put your id in metadata');
  }
  if (input.userAgent !== undefined && input.userAgent !== null) {
    throw unsupported('userAgent', 'the user agent follows the browser\'s fingerprint, which matches every other signal the browser gives');
  }

  const body: NativeCreate = { idle_timeout_minutes: 0, on_expire: 'delete' };
  const t = input.timeout ?? input.sessionTimeout;
  const timeoutMs = t === undefined || t === null ? DEFAULT_TIMEOUT_MS : (t as number);
  body.max_duration_minutes = durationMinutes(timeoutMs, 'ms', input.timeout !== undefined ? 'timeout' : 'sessionTimeout');
  const region = regionToNative(input.region, REGIONS, 'region');
  if (region) body.region = region;
  const p = proxy(input);
  if (p) body.proxy = p;
  // Steel's default is a headful browser; a Platinum browser is headless unless asked.
  if (boolField(input.headless, 'headless') === false) body.headful = true;
  const viewport = viewportField(input.dimensions, 'dimensions');
  if (viewport) body.viewport = viewport;
  if (boolField(input.recording, 'recording')) body.record = true;
  let captcha = boolField(input.solveCaptcha, 'solveCaptcha') ?? false;
  const stealth = objectField(input.stealthConfig, 'stealthConfig');
  if (stealth) {
    onlyKnown(stealth, ['autoCaptchaSolving', 'humanizeInteractions', 'skipFingerprintInjection'], 'stealthConfig.', LABEL);
    if (boolField(stealth.autoCaptchaSolving, 'stealthConfig.autoCaptchaSolving')) captcha = true;
    if (boolField(stealth.humanizeInteractions, 'stealthConfig.humanizeInteractions')) throw unsupported('stealthConfig.humanizeInteractions', 'input is sent as the client sends it');
    if (boolField(stealth.skipFingerprintInjection, 'stealthConfig.skipFingerprintInjection')) body.fingerprint = false;
  }
  if (captcha) body.solve_captchas = true;

  const dbg = objectField(input.debugConfig, 'debugConfig');
  let interactive = true;
  if (dbg) {
    onlyKnown(dbg, ['interactive', 'systemCursor'], 'debugConfig.', LABEL);
    interactive = boolField(dbg.interactive, 'debugConfig.interactive') ?? true;
    // systemCursor: how a WebRTC stream draws the cursor; the live view draws its own.
    boolField(dbg.systemCursor, 'debugConfig.systemCursor');
  }

  const profileId = stringField(input.profileId, 'profileId');
  if (profileId) body.profile_id = profileId;
  if (boolField(input.persistProfile, 'persistProfile')) body.persist = true;

  body.metadata = withBook(metadata(input.metadata), {
    [BOOK.vendor]: VENDOR,
    [BOOK.timeout]: String(timeoutMs),
    [BOOK.profile]: profileId,
    [BOOK.interactive]: interactive ? undefined : 'false',
    [BOOK.fingerprint]: body.fingerprint === false ? 'off' : undefined,
    [BOOK.viewport]: viewport ? `${viewport.width}x${viewport.height}` : undefined,
  }, 'metadata');
  return { body, timeoutMs };
}

// ── reads ───────────────────────────────────────────────────────────────────

export type SteelStatus = 'live' | 'released' | 'failed';

/** A browser's status as a Steel session's: everything that still exists is live. */
export function statusOf(b: Pick<NativeBrowser, 'status'>): SteelStatus {
  if (b.status === 'deleted') return 'released';
  if (b.status === 'failed') return 'failed';
  return 'live';
}

export function releaseReasonOf(b: Pick<NativeBrowser, 'status' | 'last_error'>): string | null {
  if (b.status === 'failed') return 'startup_failed';
  if (b.status !== 'deleted') return null;
  return /max_duration_minutes/.test(b.last_error ?? '') ? 'timeout' : 'user_requested';
}

export type SessionUrls = { websocketUrl: string; debugUrl: string; sessionViewerUrl: string };
export const NO_URLS: SessionUrls = { websocketUrl: '', debugUrl: '', sessionViewerUrl: '' };

function dimensionsOf(b: NativeBrowser): { width: number; height: number } {
  if (b.viewport) return b.viewport;
  const asked = /^(\d+)x(\d+)$/.exec(book(b, BOOK.viewport) ?? '');
  if (asked) return { width: Number(asked[1]), height: Number(asked[2]) };
  // A headful browser's window is its 1920x1080 display; a headless one's follows its fingerprint
  // and is not on the browser's record: 0 x 0 says so.
  return b.headful ? { width: 1920, height: 1080 } : { width: 0, height: 0 };
}

/** A browser as a Steel Session. */
export function sessionOf(b: NativeBrowser, urls: SessionUrls, now = Date.now()): Record<string, unknown> {
  const created = Date.parse(b.created_at);
  const ended = b.status === 'deleted' || b.status === 'failed' ? Date.parse(b.updated_at) : now;
  const timeoutMs = Number(book(b, BOOK.timeout) ?? (b.max_duration_minutes ? b.max_duration_minutes * 60_000 : DEFAULT_TIMEOUT_MS));
  const profileId = b.profile_id ?? book(b, BOOK.profile);
  const persist = book(b, BOOK.persist);
  return {
    id: b.id,
    browserMode: book(b, BOOK.fingerprint) === 'off' ? 'standard' : 'stealth',
    createdAt: b.created_at,
    creditsUsed: 0,
    debugUrl: urls.debugUrl,
    dimensions: dimensionsOf(b),
    duration: Math.max(0, ended - created),
    eventCount: 0,
    optimizeBandwidth: {},
    proxyBytesUsed: b.proxy?.type === 'managed' ? b.usage?.residential_bytes ?? 0 : b.proxy ? b.usage?.egress_bytes ?? 0 : 0,
    proxySource: b.proxy?.type === 'managed' ? 'steel' : b.proxy ? 'external' : null,
    sessionViewerUrl: urls.sessionViewerUrl,
    signals: [],
    status: statusOf(b),
    timeout: Number.isFinite(timeoutMs) ? timeoutMs : DEFAULT_TIMEOUT_MS,
    websocketUrl: urls.websocketUrl,
    debugConfig: { interactive: book(b, BOOK.interactive) !== 'false' },
    deviceConfig: { device: 'desktop' },
    fullscreen: false,
    headless: !b.headful,
    isSelenium: false,
    metadata: callerMetadata(b.metadata),
    persistProfile: persist === 'native' || persist === 'release',
    ...(profileId ? { profileId } : {}),
    projectId: null,
    region: regionFromNative(b.region, REGIONS, b.region ?? 'us-east'),
    releaseReason: releaseReasonOf(b),
    solveCaptcha: b.solve_captchas ?? false,
  };
}

/** GET /v1/sessions?status=: the native statuses it lists, or null when the native list cannot
 *  list them (an ended browser is not listed). */
export function nativeStatusesFor(status: string): Set<string> | null {
  switch (status) {
    case 'live': return new Set(['starting', 'running', 'unresponsive', 'pausing', 'paused', 'resuming']);
    case 'failed': return new Set(['failed']);
    case 'released': return null;
    default: throw badRequest('status must be one of live, released, failed', 'status');
  }
}

/** metadata[key]=value query pairs (Steel's list filter), exact match. */
export function metadataFilter(queries: Record<string, string[]>): Record<string, string> | undefined {
  const out: Record<string, string> = {};
  for (const [k, vs] of Object.entries(queries)) {
    const m = /^metadata\[(.+)\]$/.exec(k);
    if (!m) continue;
    checkCallerKey(m[1], 'metadata');
    if (vs.length !== 1) throw badRequest(`metadata[${m[1]}] may be given once`, 'metadata');
    out[m[1]] = vs[0];
  }
  return Object.keys(out).length ? out : undefined;
}

// ── errors ──────────────────────────────────────────────────────────────────

/** Steel's ErrorResponse: message (required), code, error, param, retryable, retryAfterSeconds. */
export function envelope(e: BrowserCompatError): Record<string, unknown> {
  return {
    message: e.message,
    code: e.code,
    error: reasonPhrase(e.status),
    ...(e.param ? { param: e.param } : {}),
    retryable: e.status === 429 || e.status === 503 || e.status === 504,
    ...(e.retryAfterS ? { retryAfterSeconds: Math.ceil(e.retryAfterS) } : {}),
  };
}
