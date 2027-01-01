// Browser Use Cloud ⇄ Platinum, both ways, with no I/O. The wire shapes are those of the official
// SDKs (browser-use-sdk on npm and PyPI, entry points v2, v3 and v4) and Browser Use's OpenAPI
// (https://api.browser-use.com/api/v{2,3,4}/openapi.json): the browsers and profiles resources are
// the same in all three versions (v4 adds networkPolicyId).
//
// A Browser Use browser session is a Platinum browser; a Browser Use profile is a Platinum browser
// profile. Browser Use ids are UUIDs (its Python SDK refuses anything else), so each id is the
// Platinum id's ULID written as a UUID: brw_01JF… ⇄ 0193c6…-…, both 128 bits, converted both ways
// (uuidOf, idFrom). cdpUrl is the browser's CDP URL; liveUrl a Platinum live link.

import { BrowserCompatError, badRequest, notFound, reasonPhrase } from '../core/errors';
import {
  BOOK, PROFILE_BOOK, book, boolField, callerMetadata, customProxy, durationMinutes, intField, managedProxy, nonEmpty,
  objectField, offOnly, onlyKnown, stringField, stringMap, withBook,
} from '../core/mapping';
import type { FieldNames } from '../core/session';
import type { NativeBrowser, NativeCreate, NativeProfile, OptionalNativeField } from '../core/types';

export const VENDOR = 'browser-use';
export const LABEL = 'Browser Use';
/** The API versions whose browsers and profiles resources this layer serves. */
export const VERSIONS = ['v2', 'v3', 'v4'] as const;

/** Browser Use's defaults: the session timeout (minutes) and the proxy country. */
export const DEFAULT_TIMEOUT_MIN = 60;
export const DEFAULT_PROXY_COUNTRY = 'us';
/** Browser Use takes at most 10 metadata pairs on a browser. */
export const METADATA_MAX = 10;

export const FIELD_NAMES: FieldNames = {
  viewport: 'browserScreenWidth',
  record: 'enableRecording',
  solve_captchas: 'solveCaptchas',
  persist: 'profileId',
};

const CREATE_KEYS = [
  'profileId', 'networkPolicyId', 'proxyCountryCode', 'metadata', 'timeout', 'browserScreenWidth', 'browserScreenHeight',
  'allowResizing', 'pdfRendererEnabled', 'solveCaptchas', 'customProxy', 'enableRecording', 'extensionIds',
] as const;

export type BrowserUseCreate = {
  body: NativeCreate;
  timeoutMin: number;
  /** solveCaptchas left out: Browser Use's default is on, so it is asked where it is served. */
  soft: OptionalNativeField[];
  /** The proxy is Browser Use's default (proxyCountryCode left out), not the caller's ask. */
  defaultProxy: boolean;
};

function proxyOf(input: Record<string, unknown>): { proxy?: NativeCreate['proxy']; byDefault: boolean } {
  const cp = objectField(input.customProxy, 'customProxy');
  if (cp) {
    onlyKnown(cp, ['host', 'port', 'username', 'password', 'ignoreCertErrors', 'protocol', 'caBundle', 'caBundleUrl'], 'customProxy.', LABEL);
    offOnly(boolField(cp.ignoreCertErrors, 'customProxy.ignoreCertErrors'), 'customProxy.ignoreCertErrors', 'certificate errors are never ignored');
    offOnly(cp.caBundle, 'customProxy.caBundle', 'custom CA certificates are not served');
    offOnly(cp.caBundleUrl, 'customProxy.caBundleUrl', 'custom CA certificates are not served');
    const host = stringField(cp.host, 'customProxy.host');
    if (!host) throw badRequest('customProxy.host is required', 'customProxy.host');
    const port = intField(cp.port, 'customProxy.port', 1, 65535);
    if (port === undefined) throw badRequest('customProxy.port is required', 'customProxy.port');
    const protocol = stringField(cp.protocol, 'customProxy.protocol') ?? (port === 443 ? 'https' : 'http');
    if (protocol !== 'http' && protocol !== 'https') throw badRequest('customProxy.protocol must be http or https', 'customProxy.protocol');
    return { proxy: customProxy(`${protocol}://${host}:${port}`, 'customProxy', cp.username, cp.password), byDefault: false };
  }
  if (!('proxyCountryCode' in input) || input.proxyCountryCode === undefined) {
    return { proxy: managedProxy(DEFAULT_PROXY_COUNTRY, 'proxyCountryCode'), byDefault: true };
  }
  if (input.proxyCountryCode === null) return { byDefault: false };
  return { proxy: managedProxy(input.proxyCountryCode, 'proxyCountryCode'), byDefault: false };
}

/** POST /browsers as a native create, or Browser Use's 422 naming the field it cannot serve. */
export function createBody(input: Record<string, unknown>): BrowserUseCreate {
  onlyKnown(input, CREATE_KEYS, '', LABEL);
  offOnly(input.networkPolicyId, 'networkPolicyId', 'network policies are not served');
  offOnly(boolField(input.allowResizing, 'allowResizing'), 'allowResizing', 'the window keeps the size it starts with');
  offOnly(boolField(input.pdfRendererEnabled, 'pdfRendererEnabled'), 'pdfRendererEnabled', 'Chromium\'s PDF viewer is always on', (v) => v === false);
  offOnly(input.extensionIds, 'extensionIds', 'browser extensions are not served', nonEmpty);

  const t = intField(input.timeout, 'timeout', 1, 10_080);
  const timeoutMin = t ?? DEFAULT_TIMEOUT_MIN;
  const body: NativeCreate = { idle_timeout_minutes: 0, on_expire: 'delete', max_duration_minutes: durationMinutes(timeoutMin * 60, 's', 'timeout') };

  const { proxy, byDefault } = proxyOf(input);
  if (proxy) body.proxy = proxy;

  const w = intField(input.browserScreenWidth, 'browserScreenWidth', 320, 6144);
  const h = intField(input.browserScreenHeight, 'browserScreenHeight', 320, 3456);
  if ((w === undefined) !== (h === undefined)) {
    throw badRequest('browserScreenWidth and browserScreenHeight go together', w === undefined ? 'browserScreenWidth' : 'browserScreenHeight');
  }
  if (w !== undefined && h !== undefined) body.viewport = { width: w, height: h };
  if (boolField(input.enableRecording, 'enableRecording')) body.record = true;

  const soft: OptionalNativeField[] = [];
  const captcha = boolField(input.solveCaptchas, 'solveCaptchas');
  if (captcha !== false) {
    body.solve_captchas = true;
    if (captcha === undefined) soft.push('solve_captchas');
  }

  // A Browser Use profile keeps what a session did: saved back when the session stops.
  const asked = stringField(input.profileId, 'profileId');
  const profileId = asked ? idFrom('bpf', asked) : undefined;
  if (profileId) { body.profile_id = profileId; body.persist = true; }

  const meta = stringMap(input.metadata, 'metadata', METADATA_MAX);
  body.metadata = withBook(meta, {
    [BOOK.vendor]: VENDOR,
    [BOOK.timeout]: String(timeoutMin),
    [BOOK.profile]: profileId,
  }, 'metadata');
  return { body, timeoutMin, soft, defaultProxy: byDefault };
}

// ── ids ─────────────────────────────────────────────────────────────────────

const CROCKFORD = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** A Platinum id (brw_ or bpf_ and a ULID) as the UUID Browser Use shows it. */
export function uuidOf(id: string): string {
  let n = 0n;
  for (const ch of id.slice(4).toUpperCase()) {
    const v = CROCKFORD.indexOf(ch);
    if (v < 0) throw new BrowserCompatError(500, `not a ULID id: ${id.slice(0, 40)}`, { code: 'internal_error' });
    n = (n << 5n) | BigInt(v);
  }
  const hex = n.toString(16).padStart(32, '0');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/** A path id as the Platinum id: its UUID form (what this layer hands out), or the Platinum id
 *  itself. Anything else is a 404 that reaches no backend. */
export function idFrom(prefix: 'brw' | 'bpf', v: string): string {
  if (new RegExp(`^${prefix}_[${CROCKFORD}]{26}$`).test(v)) return v;
  if (!UUID_RE.test(v)) throw notFound(prefix === 'brw' ? 'browser' : 'browser profile');
  let n = BigInt(`0x${v.replace(/-/g, '')}`);
  let out = '';
  for (let i = 0; i < 26; i++) { out = CROCKFORD[Number(n & 31n)] + out; n >>= 5n; }
  return `${prefix}_${out}`;
}

// ── reads ───────────────────────────────────────────────────────────────────

export type BUStatus = 'active' | 'stopped';

export function statusOf(b: Pick<NativeBrowser, 'status'>): BUStatus {
  return b.status === 'deleted' || b.status === 'failed' ? 'stopped' : 'active';
}

export type SessionUrls = { cdpUrl: string | null; liveUrl: string | null };
export const NO_URLS: SessionUrls = { cdpUrl: null, liveUrl: null };

/** A browser as Browser Use's BrowserSessionView (item: the list's and the create's shape). */
export function sessionOf(b: NativeBrowser, urls: SessionUrls, view: 'item' | 'detail' = 'detail'): Record<string, unknown> {
  const timeoutMin = Number(book(b, BOOK.timeout) ?? b.max_duration_minutes ?? DEFAULT_TIMEOUT_MIN);
  const started = Date.parse(b.created_at) + (b.started_in_ms ?? 0);
  const ended = b.status === 'deleted' || b.status === 'failed';
  const bytes = b.proxy?.type === 'managed' ? b.usage?.residential_bytes ?? 0 : b.proxy ? b.usage?.egress_bytes ?? 0 : 0;
  return {
    id: uuidOf(b.id),
    status: statusOf(b),
    liveUrl: urls.liveUrl,
    cdpUrl: urls.cdpUrl,
    timeoutAt: b.expires_at ?? new Date(started + (Number.isFinite(timeoutMin) ? timeoutMin : DEFAULT_TIMEOUT_MIN) * 60_000).toISOString(),
    startedAt: new Date(started).toISOString(),
    finishedAt: ended ? b.updated_at : null,
    proxyUsedMb: (bytes / 1_048_576).toFixed(2),
    // Usage is billed by Platinum, not priced per session here.
    proxyCost: '0',
    browserCost: '0',
    agentSessionId: null,
    recordingUrl: null,
    ...(view === 'detail' ? { recordingAvailable: false } : {}),
    metadata: callerMetadata(b.metadata),
    extensions: [],
  };
}

/**
 * GET /browsers?metadata=: each term is `key` (any value) or `key=value` (exactly). Exact pairs
 * go to the native filter (up to its cap); the rest are matched on the rows.
 */
export function metadataTerms(terms: string[]): { exact: Record<string, string>; present: string[] } {
  const exact: Record<string, string> = {};
  const present: string[] = [];
  for (const t of terms) {
    const i = t.indexOf('=');
    if (i < 0) present.push(t);
    else exact[t.slice(0, i)] = t.slice(i + 1);
  }
  return { exact, present };
}

// ── profiles ────────────────────────────────────────────────────────────────

/** A profile as Browser Use's ProfileView: its Browser Use name and userId live in its metadata. */
export function profileOf(p: NativeProfile): Record<string, unknown> {
  return {
    id: uuidOf(p.id),
    userId: p.metadata?.[PROFILE_BOOK.userId] ?? null,
    name: p.metadata?.[PROFILE_BOOK.name] ?? p.name,
    lastUsedAt: p.saved_at,
    createdAt: p.created_at,
    updatedAt: p.updated_at,
    cookieDomains: null,
  };
}

/** name and userId of a ProfileCreateRequest / ProfileUpdateRequest, as profile metadata. */
export function profileFields(body: Record<string, unknown>): { name?: string | null; userId?: string | null } {
  onlyKnown(body, ['name', 'userId'], '', LABEL);
  const out: { name?: string | null; userId?: string | null } = {};
  if ('name' in body) {
    out.name = body.name === null ? null : stringField(body.name, 'name');
    if (out.name && out.name.length > 100) throw badRequest('name must be at most 100 characters', 'name');
  }
  if ('userId' in body) {
    out.userId = body.userId === null ? null : stringField(body.userId, 'userId');
    if (out.userId && out.userId.length > 255) throw badRequest('userId must be at most 255 characters', 'userId');
  }
  return out;
}

export function withProfileFields(meta: Record<string, string>, f: { name?: string | null; userId?: string | null }): Record<string, string> {
  const out = { ...meta };
  if (f.name !== undefined) { if (f.name) out[PROFILE_BOOK.name] = f.name; else delete out[PROFILE_BOOK.name]; }
  if (f.userId !== undefined) { if (f.userId) out[PROFILE_BOOK.userId] = f.userId; else delete out[PROFILE_BOOK.userId]; }
  return out;
}

// ── errors ──────────────────────────────────────────────────────────────────

/** A request Browser Use cannot take is FastAPI's 422; everything else keeps its status. */
export function status(e: BrowserCompatError): number {
  return e.status === 400 && e.param ? 422 : e.status;
}

/**
 * FastAPI's bodies: {detail: "..."}, or for a 422 the validation list naming the field
 * ({detail: [{type, loc, msg}]}), which the SDK's error message carries whole. `code` beside it.
 */
export function envelope(e: BrowserCompatError): Record<string, unknown> {
  if (status(e) === 422) {
    return { detail: [{ type: e.code, loc: e.param!.replace(/ ".*"$/, '').split('.'), msg: e.message }], code: e.code };
  }
  return { detail: e.message, code: e.code, ...(e.status >= 500 ? { error: reasonPhrase(e.status) } : {}) };
}
