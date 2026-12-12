// Pure mapping helpers every browser vendor shares: the bookkeeping a vendor session keeps in its
// browser's metadata, caller metadata rules, durations, regions, proxies, live-link lifetimes and
// the field-by-field refusal of what Platinum does not serve. No I/O here.

import { BrowserCompatError, badRequest, unsupported } from './errors';
import type { NativeBrowser, NativeProxyRequest } from './types';

// ── bookkeeping in the browser's metadata ───────────────────────────────────

/**
 * What a vendor session remembers about itself lives in its browser's metadata under this prefix
 * (native metadata keys allow `.`), so it survives every control plane and region with no table
 * of its own. Vendor reads hide these keys; native reads show them. A caller's own key may not
 * start with it.
 */
export const COMPAT_PREFIX = 'pt.compat.';
export const BOOK = {
  /** The vendor that made the browser: browserbase | steel | kernel | browser-use | hyperbrowser | anchor. */
  vendor: 'pt.compat.vendor',
  /** The profile (vendor context/profile) the browser started from. */
  profile: 'pt.compat.profile_id',
  /** How the profile is saved back: "release" = by this layer when the session is released;
   *  "native" = by the native API at every stop (its persist: true). */
  persist: 'pt.compat.persist',
  /** The vendor's own timeout as asked (seconds or ms, the vendor's unit), echoed on reads. */
  timeout: 'pt.compat.timeout',
  /** Browserbase keepAlive as asked. */
  keepAlive: 'pt.compat.keep_alive',
  /** Browserbase userMetadata when it is not a flat string map: the JSON as given. */
  userMetadata: 'pt.compat.user_metadata',
  /** Steel debugConfig.interactive = false: the debug URL is a view-only live link. */
  interactive: 'pt.compat.interactive',
  /** "off": the browser runs without its fingerprint (Steel skipFingerprintInjection). */
  fingerprint: 'pt.compat.fingerprint',
  /** A hash of the caller and a create's Idempotency-Key, so a retried create finds what its first
   *  attempt made: on a profile this layer made (session.ts sessionProfile, idempotentProfile), and
   *  on a named Kernel browser (its name check lets the retry through to the native replay). */
  idempotency: 'pt.compat.idempotency',
  /** The viewport the vendor asked for (WxH), echoed when the native read has none. */
  viewport: 'pt.compat.viewport',
  /** Kernel stealth: true as asked (the managed proxy and CAPTCHA solving it stands for). */
  stealth: 'pt.compat.stealth',
  /** Anchor session tags: the JSON array as given. */
  tags: 'pt.compat.tags',
  /** The live link lifetime the vendor asked for at create, in seconds (Hyperbrowser). */
  liveTtl: 'pt.compat.live_ttl',
  /** Minutes without client activity after which the session ENDS (released, then deleted) rather
   *  than pauses: Kernel timeout_seconds, Anchor idle_timeout (compat/browsers/idleEnd.ts). */
  idleEnd: 'pt.compat.idle_end_minutes',
} as const;

/**
 * What a vendor remembers about a PROFILE lives in the profile's metadata, under the same prefix.
 * A vendor whose profile names are free text (Browser Use, Hyperbrowser: any length, not unique)
 * keeps its name here, beside a generated native name, which is unique and at most 64 characters.
 */
export const PROFILE_BOOK = {
  /** The vendor's own name for the profile. */
  name: 'pt.compat.name',
  /** Browser Use's userId. */
  userId: 'pt.compat.user_id',
  /** Anchor's description. */
  description: 'pt.compat.description',
  /** Anchor: the session this profile is saved from when that session ends (POST /v1/profiles
   *  with source "session"). */
  saveFrom: 'pt.compat.save_from',
} as const;

export const book = (b: Pick<NativeBrowser, 'metadata'>, key: string): string | undefined => b.metadata?.[key];

/** How much later than a vendor's idle end (BOOK.idleEnd) the native idle pause comes: a backstop
 *  for when the compat idle sweep (idleEnd.ts) cannot run. */
export const IDLE_BACKSTOP_MIN = 5;

/** The caller's metadata: every key but this layer's own. */
export function callerMetadata(meta: Record<string, string> | null | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(meta ?? {})) if (!k.startsWith(COMPAT_PREFIX)) out[k] = v;
  return out;
}

// The native metadata rules (browsers/metadata.ts), checked here so a refusal names the vendor's
// field instead of the native one.
export const METADATA_MAX_KEYS = 50;
export const METADATA_KEY_RE = /^[A-Za-z0-9_.:-]{1,64}$/;
export const METADATA_VALUE_MAX = 512;
/** The most metadata pairs one native list filter takes (browsers/metadata.ts). */
export const METADATA_FILTER_MAX = 5;

export function checkCallerKey(key: string, param: string): void {
  if (!METADATA_KEY_RE.test(key)) {
    throw badRequest(`${param}: the key "${key.slice(0, 80)}" is not allowed: a key is 1-64 of A-Z a-z 0-9 _ . : -`, param);
  }
  if (key.startsWith(COMPAT_PREFIX)) throw badRequest(`${param}: keys starting with "${COMPAT_PREFIX}" are reserved`, param);
}

export function checkMetadataValue(key: string, value: string, param: string): void {
  if (value.length < 1 || value.length > METADATA_VALUE_MAX) {
    throw badRequest(`${param}: the value of "${key}" must be 1-${METADATA_VALUE_MAX} characters on Platinum`, param);
  }
}

/** Caller metadata plus this layer's keys, refused (by the vendor's field name) when over the cap. */
export function withBook(caller: Record<string, string>, bookkeeping: Record<string, string | undefined>, param: string): Record<string, string> {
  const out: Record<string, string> = { ...caller };
  for (const [k, v] of Object.entries(bookkeeping)) if (v !== undefined) out[k] = v;
  if (Object.keys(out).length > METADATA_MAX_KEYS) {
    throw badRequest(`${param}: at most ${METADATA_MAX_KEYS - Object.keys(bookkeeping).filter((k) => bookkeeping[k] !== undefined).length} keys on Platinum`, param);
  }
  return out;
}

/**
 * Every string leaf of a JSON object as a dotted key (run.id), for the native metadata filter.
 * A leaf whose path is not a valid native key, or whose value is not a non-empty string of at
 * most 512 characters, is left out: the object is still kept whole (BOOK.userMetadata), it is
 * only not filterable.
 */
export function flattenStrings(obj: Record<string, unknown>, prefix = ''): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(obj)) {
    const key = prefix ? `${prefix}.${k}` : k;
    if (typeof v === 'string') {
      if (METADATA_KEY_RE.test(key) && !key.startsWith(COMPAT_PREFIX) && v.length >= 1 && v.length <= METADATA_VALUE_MAX) out[key] = v;
    } else if (v && typeof v === 'object' && !Array.isArray(v)) {
      Object.assign(out, flattenStrings(v as Record<string, unknown>, key));
    }
  }
  return out;
}

// ── durations ───────────────────────────────────────────────────────────────

/** The native max_duration_minutes range (browsers/limits.ts). */
export const MAX_DURATION_MIN = 1;
export const MAX_DURATION_MAX = 10080;

/** A vendor duration in seconds or milliseconds as whole native minutes, rounded up. */
export function durationMinutes(value: unknown, unit: 's' | 'ms', param: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    throw badRequest(`${param} must be a positive number of ${unit === 's' ? 'seconds' : 'milliseconds'}`, param);
  }
  const minutes = Math.ceil(value / (unit === 's' ? 60 : 60_000));
  if (minutes > MAX_DURATION_MAX) {
    throw badRequest(`${param}: a Platinum browser runs at most ${MAX_DURATION_MAX} minutes (7 days) in one go`, param);
  }
  return Math.max(MAX_DURATION_MIN, minutes);
}

// ── regions ─────────────────────────────────────────────────────────────────

/**
 * A vendor region as a Platinum region. `table` maps each vendor region to the Platinum region
 * nearest it, or null where Platinum has none. A name the table does not hold is passed on as is,
 * so a Platinum region name (eu-west, us-east) works too; the native create answers for it
 * (unknown region 400, not enabled 403).
 */
export function regionToNative(asked: unknown, table: Record<string, string | null>, param: string): string | undefined {
  if (asked === undefined || asked === null) return undefined;
  if (typeof asked !== 'string' || !asked) throw badRequest(`${param} must be a region name`, param);
  if (!(asked in table)) return asked;
  const ours = table[asked];
  if (!ours) {
    const served = [...new Set(Object.values(table).filter(Boolean))].join(', ');
    throw unsupported(`${param} "${asked}"`, `Platinum has no region there; regions near what this vendor offers: ${served}`);
  }
  return ours;
}

/** The vendor's name for a Platinum region: the first vendor region the table maps to it. */
export function regionFromNative(ours: string | null, table: Record<string, string | null>, fallback: string): string {
  if (!ours) return fallback;
  for (const [vendor, native] of Object.entries(table)) if (native === ours) return vendor;
  return fallback;
}

// ── proxies ─────────────────────────────────────────────────────────────────

const COUNTRY_RE = /^[A-Za-z]{2}$/;
export function managedProxy(country: unknown, param: string): NativeProxyRequest {
  if (country === undefined || country === null) return { type: 'managed' };
  if (typeof country !== 'string' || !COUNTRY_RE.test(country)) {
    throw badRequest(`${param} must be an ISO 3166-1 alpha-2 country code, e.g. US`, param);
  }
  return { type: 'managed', country: country.toUpperCase() };
}

export function customProxy(server: unknown, param: string, username?: unknown, password?: unknown): NativeProxyRequest {
  if (typeof server !== 'string' || !server) throw badRequest(`${param} must be a proxy URL such as http://user:pass@host:8080`, param);
  const out: NativeProxyRequest = { type: 'custom', server };
  if (username !== undefined && username !== null) {
    if (typeof username !== 'string') throw badRequest(`${param}: username must be a string`, param);
    out.username = username;
  }
  if (password !== undefined && password !== null) {
    if (typeof password !== 'string') throw badRequest(`${param}: password must be a string`, param);
    out.password = password;
  }
  return out;
}

// ── live links and CDP URLs ─────────────────────────────────────────────────

/** The native live-link and CDP-URL TTL range (browsers/live.ts, api/browsers.ts CdpBody). */
export const TTL_MIN_S = 60;
export const TTL_MAX_S = 86400;
export const TTL_DEFAULT_S = 3600;

/** A link's lifetime: as asked, else until the browser's own end (expires_at), else an hour. */
export function linkTtlSeconds(b: Pick<NativeBrowser, 'expires_at'>, askedS?: number, now = Date.now()): number {
  let s = askedS;
  if (s === undefined && b.expires_at) s = Math.ceil((Date.parse(b.expires_at) - now) / 1000);
  if (s === undefined || !Number.isFinite(s)) s = TTL_DEFAULT_S;
  return Math.min(TTL_MAX_S, Math.max(TTL_MIN_S, Math.round(s)));
}

/** A status a live link or CDP URL can be minted for (browsers/service.ts cdpUrl). */
export const LINKABLE = new Set(['running', 'paused', 'pausing', 'resuming']);

// ── ids ─────────────────────────────────────────────────────────────────────

/** Platinum's own ids: a prefix and a ULID. A path id that is not one is a 404 here, never
 *  forwarded to the native API. */
const ID_RE = { brw: /^brw_[0-9A-Za-z]{26}$/, bpf: /^bpf_[0-9A-Za-z]{26}$/ } as const;

export function sessionId(id: string): string {
  if (!ID_RE.brw.test(id)) throw new BrowserCompatError(404, 'browser not found', { code: 'not_found' });
  return id;
}

export function profileId(id: string): string {
  if (!ID_RE.bpf.test(id)) throw new BrowserCompatError(404, 'browser profile not found', { code: 'not_found' });
  return id;
}

// ── what a vendor may send ──────────────────────────────────────────────────

/** The request body as an object; an absent body is an empty one. */
export function bodyObject(body: unknown, what = 'body'): Record<string, unknown> {
  if (body === undefined || body === null) return {};
  if (typeof body !== 'object' || Array.isArray(body)) throw badRequest(`${what} must be a JSON object`);
  return body as Record<string, unknown>;
}

/**
 * Every key of `obj` must be one this layer maps or deliberately accepts. Anything else is
 * refused by name: a field a newer SDK sends that this layer does not know about must never be
 * dropped in silence.
 */
export function onlyKnown(obj: Record<string, unknown>, known: readonly string[], prefix: string, vendor: string): void {
  for (const k of Object.keys(obj)) {
    if (obj[k] === undefined) continue;
    if (!known.includes(k)) throw unsupported(`${prefix}${k}`, `it is not part of the ${vendor} API that Platinum serves`);
  }
}

export const isTrue = (v: unknown): boolean => v === true;

export function boolField(v: unknown, param: string): boolean | undefined {
  if (v === undefined || v === null) return undefined;
  if (typeof v !== 'boolean') throw badRequest(`${param} must be true or false`, param);
  return v;
}

export function stringField(v: unknown, param: string): string | undefined {
  if (v === undefined || v === null) return undefined;
  if (typeof v !== 'string') throw badRequest(`${param} must be a string`, param);
  return v;
}

export function objectField(v: unknown, param: string): Record<string, unknown> | undefined {
  if (v === undefined || v === null) return undefined;
  if (typeof v !== 'object' || Array.isArray(v)) throw badRequest(`${param} must be an object`, param);
  return v as Record<string, unknown>;
}

/** A viewport the native API takes (#4031: 500-1920 x 300-1080), checked by the native create. */
export function viewportField(v: unknown, param: string): { width: number; height: number } | undefined {
  const o = objectField(v, param);
  if (!o) return undefined;
  const { width, height } = o;
  if (width === undefined && height === undefined) return undefined;
  if (typeof width !== 'number' || typeof height !== 'number' || !Number.isInteger(width) || !Number.isInteger(height)) {
    throw badRequest(`${param} needs integer width and height`, param);
  }
  return { width, height };
}

/** An integer query parameter within [min, max]; absent or empty is `def`. */
export function intParam(v: string | undefined, param: string, min: number, max: number, def: number): number {
  if (v === undefined || v === '') return def;
  const n = Number(v);
  if (!Number.isInteger(n) || n < min || n > max) throw badRequest(`${param} must be an integer from ${min} to ${max}`, param);
  return n;
}

/** An integer body field within [min, max], or undefined when absent. */
export function intField(v: unknown, param: string, min: number, max: number): number | undefined {
  if (v === undefined || v === null) return undefined;
  if (typeof v !== 'number' || !Number.isInteger(v) || v < min || v > max) throw badRequest(`${param} must be an integer from ${min} to ${max}`, param);
  return v;
}

/** An http(s) URL a vendor asks the browser to open first. */
export function httpUrlField(v: unknown, param: string): string | undefined {
  const s = stringField(v, param);
  if (s === undefined || s === '') return undefined;
  let u: URL;
  try { u = new URL(s); } catch { throw badRequest(`${param} must be an absolute http or https URL`, param); }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') throw badRequest(`${param} must be an absolute http or https URL`, param);
  return s;
}

/** A field that is served only in its "off" form: `isOn` says when it asks for something. */
export function offOnly(v: unknown, param: string, why: string, isOn: (v: unknown) => boolean = (x) => x !== undefined && x !== null && x !== false): void {
  if (isOn(v)) throw unsupported(param, why);
}

/** A non-empty array or object asks for something; an empty one, null or absent does not. */
export const nonEmpty = (v: unknown): boolean =>
  v !== undefined && v !== null && (Array.isArray(v) ? v.length > 0 : typeof v === 'object' ? Object.keys(v as object).length > 0 : true);

/** Caller metadata from a flat string map (Kernel tags, Browser Use metadata), checked under `param`. */
export function stringMap(v: unknown, param: string, maxKeys = METADATA_MAX_KEYS): Record<string, string> {
  const o = objectField(v, param);
  if (!o) return {};
  if (Object.keys(o).length > maxKeys) throw badRequest(`${param}: at most ${maxKeys} keys`, param);
  const out: Record<string, string> = {};
  for (const [k, val] of Object.entries(o)) {
    checkCallerKey(k, param);
    if (typeof val !== 'string') throw badRequest(`${param}: the value of "${k}" must be a string`, param);
    checkMetadataValue(k, val, param);
    out[k] = val;
  }
  return out;
}

/** The viewport a browser has: the native read's, else the one the vendor asked for, else null. */
export function viewportOf(b: Pick<NativeBrowser, 'viewport' | 'metadata'>): { width: number; height: number } | null {
  if (b.viewport) return b.viewport;
  const m = /^(\d+)x(\d+)$/.exec(book(b, BOOK.viewport) ?? '');
  return m ? { width: Number(m[1]), height: Number(m[2]) } : null;
}
