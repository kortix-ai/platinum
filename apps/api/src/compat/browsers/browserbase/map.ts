// Browserbase ⇄ Platinum, both ways, with no I/O. The wire shapes are those of the official SDKs
// (@browserbasehq/sdk, browserbase on PyPI) and the API reference at docs.browserbase.com.
//
// A Browserbase session is a Platinum browser (same id, brw_…); a Browserbase context is a
// Platinum browser profile (bpf_…); a project is the caller's Platinum organization.

import { BrowserCompatError, badRequest, reasonPhrase, unsupported } from '../core/errors';
import {
  BOOK, book, boolField, callerMetadata, checkCallerKey, customProxy, durationMinutes, flattenStrings,
  managedProxy, objectField, onlyKnown, regionFromNative, regionToNative, stringField, viewportField, withBook,
} from '../core/mapping';
import type { FieldNames } from '../core/session';
import type { NativeBrowser, NativeCreate, NativeFingerprint, NativeProfile, NativeProxyRequest } from '../core/types';

export const VENDOR = 'browserbase';
export const LABEL = 'Browserbase';

/** Browserbase's default session timeout (a project's default), in seconds. */
export const DEFAULT_TIMEOUT_S = 300;

/** Browserbase regions → the Platinum region nearest each. */
export const REGIONS: Record<string, string | null> = {
  'us-east-1': 'us-east',
  'us-west-2': 'us-east',
  'eu-central-1': 'eu-west',
  'ap-southeast-1': null,
};

export const FIELD_NAMES: FieldNames = {
  viewport: 'browserSettings.viewport',
  record: 'browserSettings.recordSession',
  solve_captchas: 'browserSettings.solveCaptchas',
  persist: 'browserSettings.context.persist',
};

const CREATE_KEYS = ['browserSettings', 'extensionId', 'keepAlive', 'labels', 'projectId', 'proxies', 'proxySettings', 'region', 'timeout', 'userMetadata'] as const;
const SETTINGS_KEYS = [
  'advancedStealth', 'allowedDomains', 'blockAds', 'captchaImageSelector', 'captchaInputSelector', 'context', 'extensionId',
  'fingerprint', 'ignoreCertificateErrors', 'logSession', 'os', 'recordSession', 'riskPolicyId', 'size', 'solveCaptchas',
  'verified', 'viewport',
] as const;
const FINGERPRINT_KEYS = ['browsers', 'devices', 'httpVersion', 'locales', 'operatingSystems', 'screen'] as const;
const OS: Record<string, 'windows' | 'mac' | 'linux'> = { windows: 'windows', mac: 'mac', macos: 'mac', linux: 'linux' };

/** userMetadata as Browserbase takes it: any JSON object of at most 512 characters. */
export const USER_METADATA_MAX = 512;

function userMetadata(v: unknown): { caller: Record<string, string>; blob?: string } {
  const o = objectField(v, 'userMetadata');
  if (!o) return { caller: {} };
  const json = JSON.stringify(o);
  if (json.length > USER_METADATA_MAX) throw badRequest(`userMetadata must be at most ${USER_METADATA_MAX} characters of JSON`, 'userMetadata');
  const flat = Object.entries(o).every(([k, val]) => typeof val === 'string' && val.length >= 1);
  if (flat) {
    for (const k of Object.keys(o)) checkCallerKey(k, 'userMetadata');
    return { caller: o as Record<string, string> };
  }
  // Nested or non-string values: kept whole, and every string leaf filterable by its dotted path.
  return { caller: flattenStrings(o), blob: json };
}

function proxies(v: unknown): NativeProxyRequest | undefined {
  if (v === undefined || v === null || v === false) return undefined;
  if (v === true) return { type: 'managed' };
  if (!Array.isArray(v)) throw badRequest('proxies must be true, false or an array of proxy configurations', 'proxies');
  if (!v.length) return undefined;
  if (v.length > 1) throw unsupported('proxies', 'one proxy per session: routing different domains through different proxies is not served');
  const p = objectField(v[0], 'proxies[0]')!;
  if (p.domainPattern !== undefined && p.domainPattern !== null) {
    throw unsupported('proxies[0].domainPattern', 'a proxy applies to every request of the session');
  }
  switch (p.type) {
    case 'browserbase': {
      onlyKnown(p, ['type', 'domainPattern', 'geolocation', 'proxyId'], 'proxies[0].', LABEL);
      if (p.proxyId !== undefined) throw unsupported('proxies[0].proxyId', 'static proxies are not served; give geolocation.country');
      const g = objectField(p.geolocation, 'proxies[0].geolocation');
      if (!g) return { type: 'managed' };
      onlyKnown(g, ['country', 'city', 'state'], 'proxies[0].geolocation.', LABEL);
      if (g.city !== undefined) throw unsupported('proxies[0].geolocation.city', 'the managed proxy targets a country, not a city');
      if (g.state !== undefined) throw unsupported('proxies[0].geolocation.state', 'the managed proxy targets a country, not a state');
      return managedProxy(g.country, 'proxies[0].geolocation.country');
    }
    case 'external':
      onlyKnown(p, ['type', 'domainPattern', 'server', 'username', 'password'], 'proxies[0].', LABEL);
      return customProxy(p.server, 'proxies[0].server', p.username, p.password);
    case 'none':
      return undefined;
    default:
      throw badRequest('proxies[0].type must be browserbase, external or none', 'proxies[0].type');
  }
}

function fingerprint(settings: Record<string, unknown>): NativeFingerprint | undefined {
  const out: Exclude<NativeFingerprint, false> = {};
  const fp = objectField(settings.fingerprint, 'browserSettings.fingerprint');
  if (fp) {
    onlyKnown(fp, FINGERPRINT_KEYS, 'browserSettings.fingerprint.', LABEL);
    const list = (k: string) => {
      const v = fp[k];
      if (v === undefined || v === null) return [];
      if (!Array.isArray(v) || !v.every((x) => typeof x === 'string')) throw badRequest(`browserSettings.fingerprint.${k} must be an array of strings`, `browserSettings.fingerprint.${k}`);
      return v as string[];
    };
    if (list('browsers').some((b) => b !== 'chrome')) throw unsupported('browserSettings.fingerprint.browsers', 'every Platinum browser is Chromium; only "chrome" is served');
    if (list('devices').some((d) => d !== 'desktop')) throw unsupported('browserSettings.fingerprint.devices', 'only desktop fingerprints are served');
    const oses = list('operatingSystems');
    if (oses.length) {
      const bad = oses.find((o) => !OS[o]);
      if (bad) throw unsupported('browserSettings.fingerprint.operatingSystems', `"${bad}" is not served; one of windows, macos, linux`);
      out.platform = OS[oses[0]];
    }
    const locales = list('locales');
    if (locales.length) out.locale = locales[0];
    if (fp.screen !== undefined) throw unsupported('browserSettings.fingerprint.screen', 'the screen is drawn with the fingerprint; set browserSettings.viewport for the page size');
    if (fp.httpVersion !== undefined) throw unsupported('browserSettings.fingerprint.httpVersion', 'the HTTP version is Chromium\'s own');
  }
  const os = stringField(settings.os, 'browserSettings.os');
  if (os !== undefined) {
    if (os === 'mobile' || os === 'tablet') throw unsupported('browserSettings.os', `"${os}" is not served; one of windows, mac, linux`);
    if (!OS[os]) throw badRequest('browserSettings.os must be one of windows, mac, linux, mobile, tablet', 'browserSettings.os');
    out.platform = OS[os];
  }
  return Object.keys(out).length ? out : undefined;
}

/** POST /v1/sessions as a native create, or the Browserbase 400 naming the field it cannot serve. */
export function createBody(input: Record<string, unknown>): { body: NativeCreate; timeoutS: number } {
  onlyKnown(input, CREATE_KEYS, '', LABEL);
  // projectId: the project is the caller's organization, so any value names it.
  stringField(input.projectId, 'projectId');
  if (input.extensionId !== undefined && input.extensionId !== null) throw unsupported('extensionId', 'browser extensions are not served');
  if (input.labels !== undefined && input.labels !== null) {
    if (!Array.isArray(input.labels)) throw badRequest('labels must be an array of label names', 'labels');
    if (input.labels.length) throw unsupported('labels', 'session labels are not served; tag sessions with userMetadata, which GET /v1/sessions?q= filters on');
  }
  const ps = objectField(input.proxySettings, 'proxySettings');
  if (ps && Array.isArray(ps.caCertificates) && ps.caCertificates.length) throw unsupported('proxySettings.caCertificates', 'custom CA certificates are not served');

  const body: NativeCreate = { idle_timeout_minutes: 0, on_expire: 'delete' };
  const timeoutS = input.timeout === undefined || input.timeout === null ? DEFAULT_TIMEOUT_S : (input.timeout as number);
  body.max_duration_minutes = durationMinutes(timeoutS, 's', 'timeout');
  const region = regionToNative(input.region, REGIONS, 'region');
  if (region) body.region = region;
  const proxy = proxies(input.proxies);
  if (proxy) body.proxy = proxy;

  const s = objectField(input.browserSettings, 'browserSettings') ?? {};
  onlyKnown(s, SETTINGS_KEYS, 'browserSettings.', LABEL);
  if (s.extensionId !== undefined && s.extensionId !== null) throw unsupported('browserSettings.extensionId', 'browser extensions are not served');
  if (Array.isArray(s.allowedDomains) && s.allowedDomains.length) throw unsupported('browserSettings.allowedDomains', 'a navigation allowlist is not served');
  if (s.captchaImageSelector !== undefined) throw unsupported('browserSettings.captchaImageSelector', 'custom CAPTCHA solving is not served');
  if (s.captchaInputSelector !== undefined) throw unsupported('browserSettings.captchaInputSelector', 'custom CAPTCHA solving is not served');
  if (boolField(s.ignoreCertificateErrors, 'browserSettings.ignoreCertificateErrors')) throw unsupported('browserSettings.ignoreCertificateErrors', 'certificate errors are never ignored');
  if (s.riskPolicyId !== undefined && s.riskPolicyId !== null) throw unsupported('browserSettings.riskPolicyId', 'navigation policies are not served');
  if (s.size !== undefined && s.size !== null && s.size !== 'regular') throw unsupported('browserSettings.size', 'one browser size is served ("regular")');
  if (boolField(s.blockAds, 'browserSettings.blockAds')) throw unsupported('browserSettings.blockAds', 'ad blocking is not served');
  if (boolField(s.logSession, 'browserSettings.logSession')) throw unsupported('browserSettings.logSession', 'session logs are not kept; the audit log records each session\'s lifecycle');
  // advancedStealth: every Platinum browser already carries its stealth fingerprint.
  boolField(s.advancedStealth, 'browserSettings.advancedStealth');
  // Verified: Browserbase's signed-agent mode is Web Bot Auth, which Platinum signs with too.
  if (boolField(s.verified, 'browserSettings.verified')) body.web_bot_auth = true;
  if (boolField(s.solveCaptchas, 'browserSettings.solveCaptchas')) body.solve_captchas = true;
  if (boolField(s.recordSession, 'browserSettings.recordSession')) body.record = true;
  const viewport = viewportField(s.viewport, 'browserSettings.viewport');
  if (viewport) body.viewport = viewport;
  const fp = fingerprint(s);
  if (fp) body.fingerprint = fp;

  const ctx = objectField(s.context, 'browserSettings.context');
  let persist = false;
  if (ctx) {
    onlyKnown(ctx, ['id', 'persist'], 'browserSettings.context.', LABEL);
    const id = stringField(ctx.id, 'browserSettings.context.id');
    if (!id) throw badRequest('browserSettings.context.id is required', 'browserSettings.context.id');
    body.profile_id = id;
    persist = boolField(ctx.persist, 'browserSettings.context.persist') ?? false;
    if (persist) body.persist = true;
  }

  const keepAlive = boolField(input.keepAlive, 'keepAlive');
  const um = userMetadata(input.userMetadata);
  body.metadata = withBook(um.caller, {
    [BOOK.vendor]: VENDOR,
    [BOOK.timeout]: String(timeoutS),
    [BOOK.keepAlive]: keepAlive ? 'true' : undefined,
    [BOOK.profile]: body.profile_id,
    [BOOK.userMetadata]: um.blob,
    [BOOK.viewport]: viewport ? `${viewport.width}x${viewport.height}` : undefined,
  }, 'userMetadata');
  return { body, timeoutS };
}

// ── reads ───────────────────────────────────────────────────────────────────

export type BBStatus = 'PENDING' | 'RUNNING' | 'ERROR' | 'TIMED_OUT' | 'COMPLETED';

/** A browser's status as a Browserbase session's. A paused browser (paused through the native
 *  API; this layer never pauses one) still exists and holds its state: RUNNING. */
export function statusOf(b: Pick<NativeBrowser, 'status' | 'last_error'>): BBStatus {
  switch (b.status) {
    case 'starting': return 'PENDING';
    case 'failed': return 'ERROR';
    case 'deleted': return /max_duration_minutes/.test(b.last_error ?? '') ? 'TIMED_OUT' : 'COMPLETED';
    default: return 'RUNNING';
  }
}

/** The native statuses a Browserbase status filter lists, or null when the native list cannot
 *  list them (an ended browser is not listed). */
export function nativeStatusesFor(status: string): Set<string> | null {
  switch (status) {
    case 'PENDING': return new Set(['starting']);
    case 'RUNNING': return new Set(['running', 'unresponsive', 'pausing', 'paused', 'resuming']);
    case 'ERROR': return new Set(['failed']);
    case 'COMPLETED': case 'TIMED_OUT': return null;
    default: throw badRequest('status must be one of PENDING, RUNNING, ERROR, TIMED_OUT, COMPLETED', 'status');
  }
}

/**
 * `q` of GET /v1/sessions: `user_metadata['path']['to']['field']:'value'`, the one form
 * Browserbase documents (string equality on one field). As a native metadata filter on the
 * field's dotted path, which createBody stored for every string leaf.
 */
export function parseQuery(q: string): Record<string, string> {
  const m = /^\s*user_metadata((?:\[\s*'[^']*'\s*\])+)\s*:\s*'((?:[^'\\]|\\.)*)'\s*$/.exec(q);
  if (!m) {
    throw unsupported('q', `only user_metadata['field']:'value' queries are served (string equality on one field), got ${JSON.stringify(q.slice(0, 120))}`);
  }
  const path = [...m[1].matchAll(/'([^']*)'/g)].map((x) => x[1]).join('.');
  checkCallerKey(path, 'q');
  return { [path]: m[2].replace(/\\(.)/g, '$1') };
}

function userMetadataOf(b: NativeBrowser): Record<string, unknown> {
  const blob = book(b, BOOK.userMetadata);
  if (blob) {
    try { return JSON.parse(blob); } catch { /* not ours: fall back to the flat keys */ }
  }
  return callerMetadata(b.metadata);
}

/** A browser as a Browserbase Session. */
export function sessionOf(b: NativeBrowser, orgId: string): Record<string, unknown> {
  const created = Date.parse(b.created_at);
  const startedAt = new Date(created + (b.started_in_ms ?? 0)).toISOString();
  const timeoutS = Number(book(b, BOOK.timeout) ?? DEFAULT_TIMEOUT_S);
  const ended = b.status === 'deleted' || b.status === 'failed';
  const expiresAt = b.expires_at ?? new Date(Date.parse(startedAt) + (Number.isFinite(timeoutS) ? timeoutS : DEFAULT_TIMEOUT_S) * 1000).toISOString();
  const contextId = b.profile_id ?? book(b, BOOK.profile);
  return {
    id: b.id,
    createdAt: b.created_at,
    updatedAt: b.updated_at,
    projectId: orgId,
    startedAt,
    ...(ended ? { endedAt: b.updated_at } : {}),
    expiresAt,
    status: statusOf(b),
    proxyBytes: b.proxy?.type === 'managed' ? b.usage?.residential_bytes ?? 0 : b.proxy ? b.usage?.egress_bytes ?? 0 : 0,
    keepAlive: book(b, BOOK.keepAlive) === 'true',
    region: regionFromNative(b.region, REGIONS, b.region?.startsWith('eu') ? 'eu-central-1' : 'us-east-1'),
    ...(contextId ? { contextId } : {}),
    userMetadata: userMetadataOf(b),
    size: 'regular',
  };
}

/** The create's answer: the Session plus how to connect. Selenium is not served, so its URL and
 *  signing key are empty. */
export function createdOf(b: NativeBrowser, orgId: string, connectUrl: string): Record<string, unknown> {
  return { ...sessionOf(b, orgId), connectUrl, seleniumRemoteUrl: '', signingKey: '' };
}

// ── contexts ────────────────────────────────────────────────────────────────

/** A context name as a profile name: trimmed, 1-64 characters (profiles are unique by name). */
export function contextName(v: unknown, fallback: () => string): string {
  const name = stringField(v, 'name')?.trim();
  if (name === undefined || name === '') return fallback();
  if (name.length > 64) throw badRequest('name must be at most 64 characters on Platinum', 'name');
  return name;
}

/** POST /v1/contexts (and the deprecated PUT): Browserbase's upload keys are gone from its own API
 *  (uploadUrl is a sentinel there), and Platinum never takes a user-data-dir upload, so they are
 *  empty; the cipher fields keep their documented values. */
export function contextCreatedOf(p: NativeProfile): Record<string, unknown> {
  return { id: p.id, cipherAlgorithm: 'AES-256-CBC', initializationVectorSize: 16, publicKey: '', uploadUrl: '' };
}

export function contextOf(p: NativeProfile, orgId: string): Record<string, unknown> {
  return { id: p.id, createdAt: p.created_at, updatedAt: p.updated_at, projectId: orgId, name: p.name };
}

// ── errors ──────────────────────────────────────────────────────────────────

/** Browserbase's error body (its API answers Fastify-style): statusCode, error, message. */
export function envelope(e: BrowserCompatError): Record<string, unknown> {
  return { statusCode: e.status, error: reasonPhrase(e.status), message: e.message, code: e.code };
}
