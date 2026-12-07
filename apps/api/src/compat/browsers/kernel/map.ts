// Kernel ⇄ Platinum, both ways, with no I/O. The wire shapes are those of the official SDKs
// (@onkernel/sdk on npm, kernel on PyPI: Stainless clients of api.onkernel.com, generated from
// Kernel's OpenAPI).
//
// A Kernel browser session is a Platinum browser (session_id = brw_…); a Kernel profile is a
// Platinum browser profile (bpf_…), its name the profile's name. cdp_ws_url is the browser's CDP
// URL; browser_live_view_url and POST /browsers/{id}/live_view are Platinum live links.

import { BrowserCompatError, badRequest, unsupported } from '../core/errors';
import {
  BOOK, IDLE_BACKSTOP_MIN, book, boolField, callerMetadata, intField, httpUrlField, managedProxy, nonEmpty, objectField, offOnly,
  onlyKnown, regionFromNative, regionToNative, stringField, stringMap, viewportField, viewportOf, withBook,
} from '../core/mapping';
import type { FieldNames } from '../core/session';
import type { NativeBrowser, NativeCreate, NativeFingerprint, NativeProfile, OptionalNativeField } from '../core/types';

export const VENDOR = 'kernel';
export const LABEL = 'Kernel';

/** Kernel's timeout_seconds: the default, and the range it takes. */
export const DEFAULT_TIMEOUT_S = 60;
export const TIMEOUT_MIN_S = 10;
export const TIMEOUT_MAX_S = 259_200;

/** The memory a Platinum browser has (browsers/image.ts BROWSER_SANDBOX), in Kernel's terms. */
export const MEMORY = '2GiB';

/** Kernel regions → the Platinum region nearest each. */
export const REGIONS: Record<string, string | null> = {
  'us-east': 'us-east', 'us-west': 'us-east', 'eu-west': 'eu-west', 'ap-southeast': null,
};

const CREATE_KEYS = [
  'bandwidth', 'captcha_solver', 'chrome_policy', 'extensions', 'fingerprint', 'gpu', 'headless', 'invocation_id',
  'kiosk_mode', 'location', 'memory', 'name', 'network', 'platform', 'profile', 'proxy', 'proxy_id', 'region',
  'standby_idle_timeout_seconds', 'start_replay', 'start_url', 'stealth', 'tags', 'telemetry', 'timeout_seconds',
  'vaults', 'video_memory', 'viewport',
  // Retired by Kernel (persistent browsers); sent by SDKs before 0.9.
  'persistence',
] as const;

export type KernelCreate = {
  body: NativeCreate;
  fieldNames: FieldNames;
  /** Optional native fields asked only as part of stealth: dropped where not served. */
  soft: OptionalNativeField[];
  /** The profile to load, by name: resolved by the router (Kernel loads a profile by id or name). */
  profileName?: string;
  startUrl?: string;
};

function proxy(input: Record<string, unknown>, wantsDefault: boolean): NativeCreate['proxy'] {
  if (input.proxy_id !== undefined && input.proxy_id !== null) {
    throw unsupported('proxy_id', 'Kernel proxy objects are not served; stealth: true uses the managed residential proxy');
  }
  const p = objectField(input.proxy, 'proxy');
  if (p) {
    onlyKnown(p, ['mode', 'id', 'name'], 'proxy.', LABEL);
    if (p.id !== undefined || p.name !== undefined) {
      throw unsupported(p.id !== undefined ? 'proxy.id' : 'proxy.name', 'Kernel proxy objects are not served; stealth: true uses the managed residential proxy');
    }
    if (p.mode === 'direct') return undefined;
    if (p.mode !== 'default') throw badRequest('proxy.mode must be direct or default', 'proxy.mode');
  }
  // mode "default" (or no proxy): Kernel's stealth proxy for a stealth or CAPTCHA-solving browser.
  return wantsDefault ? managedProxy(undefined, 'proxy') : undefined;
}

function fingerprintOf(input: Record<string, unknown>): NativeFingerprint | undefined {
  const out: Exclude<NativeFingerprint, false> = {};
  const fp = objectField(input.fingerprint, 'fingerprint');
  if (fp) {
    onlyKnown(fp, ['os'], 'fingerprint.', LABEL);
    if (fp.os === 'macos') out.platform = 'mac';
    else if (fp.os === 'linux') out.platform = 'linux';
    else if (fp.os !== undefined) throw badRequest('fingerprint.os must be linux or macos', 'fingerprint.os');
  }
  const loc = objectField(input.location, 'location');
  if (loc) {
    onlyKnown(loc, ['locale', 'timezone'], 'location.', LABEL);
    const locale = stringField(loc.locale, 'location.locale');
    const timezone = stringField(loc.timezone, 'location.timezone');
    if (locale) out.locale = locale;
    if (timezone) out.timezone = timezone;
  }
  return Object.keys(out).length ? out : undefined;
}

/** POST /browsers as a native create, or Kernel's 400 naming the field it cannot serve. */
export function createBody(input: Record<string, unknown>): KernelCreate {
  onlyKnown(input, CREATE_KEYS, '', LABEL);
  if (input.persistence !== undefined && input.persistence !== null) {
    throw unsupported('persistence', 'persistent browsers are retired in Kernel\'s own API: load a profile with profile.save_changes instead');
  }
  offOnly(input.bandwidth, 'bandwidth', 'bandwidth limits are not served', nonEmpty);
  offOnly(input.chrome_policy, 'chrome_policy', 'Chrome enterprise policies are not served', nonEmpty);
  offOnly(input.extensions, 'extensions', 'browser extensions are not served', nonEmpty);
  offOnly(boolField(input.gpu, 'gpu'), 'gpu', 'GPU browsers are not served');
  offOnly(input.invocation_id, 'invocation_id', 'Kernel apps and their invocations are not served');
  offOnly(boolField(input.kiosk_mode, 'kiosk_mode'), 'kiosk_mode', 'the live view always shows its tab strip');
  offOnly(input.network, 'network', 'egress allowlists are not served', nonEmpty);
  offOnly(input.standby_idle_timeout_seconds, 'standby_idle_timeout_seconds',
    'a Platinum browser pauses (keeping its state) after timeout_seconds of inactivity; there is no separate standby');
  offOnly(input.vaults, 'vaults', 'vaults are not served', nonEmpty);
  offOnly(input.video_memory, 'video_memory', 'GPU browsers are not served');
  const memory = stringField(input.memory, 'memory');
  if (memory !== undefined && memory !== MEMORY) throw unsupported('memory', `every Platinum browser has ${MEMORY}`);
  const platform = objectField(input.platform, 'platform');
  if (platform) {
    onlyKnown(platform, ['os'], 'platform.', LABEL);
    if (platform.os !== undefined && platform.os !== 'linux') throw unsupported('platform.os', 'every Platinum browser runs on Linux; fingerprint.os makes it report macOS');
  }
  const telemetry = objectField(input.telemetry, 'telemetry');
  if (telemetry) {
    // Kernel starts no capture for {}, or enabled: false with no categories.
    const { enabled, ...categories } = telemetry;
    if (enabled === true || Object.keys(categories).length) throw unsupported('telemetry', 'telemetry capture is not served');
  }

  const t = intField(input.timeout_seconds, 'timeout_seconds', TIMEOUT_MIN_S, TIMEOUT_MAX_S);
  const timeoutS = t ?? DEFAULT_TIMEOUT_S;
  // Kernel ends a browser after timeout_seconds with no connection: so does the compat idle sweep
  // (idleEnd.ts), in whole minutes. The native idle pause comes IDLE_BACKSTOP_MIN later, only if
  // the sweep could not run.
  const idleMin = Math.ceil(timeoutS / 60);
  const body: NativeCreate = { idle_timeout_minutes: idleMin + IDLE_BACKSTOP_MIN };

  const name = stringField(input.name, 'name');
  if (name !== undefined) {
    if (!/^[A-Za-z0-9._-]{1,64}$/.test(name)) throw badRequest('name must be 1-64 letters, digits, dots, underscores or hyphens on Platinum', 'name');
    body.name = name;
  }
  const region = regionToNative(input.region, REGIONS, 'region');
  if (region) body.region = region;
  if (boolField(input.headless, 'headless') === false) body.headful = true;
  const vp = objectField(input.viewport, 'viewport');
  if (vp) {
    onlyKnown(vp, ['width', 'height', 'refresh_rate'], 'viewport.', LABEL);
    if (vp.refresh_rate !== undefined && vp.refresh_rate !== null) throw unsupported('viewport.refresh_rate', 'the display\'s refresh rate is its own');
  }
  const viewport = viewportField(vp ? { width: vp.width, height: vp.height } : undefined, 'viewport');
  if (viewport) body.viewport = viewport;
  if (boolField(input.start_replay, 'start_replay')) body.record = true;
  const fp = fingerprintOf(input);
  if (fp) body.fingerprint = fp;

  const stealth = boolField(input.stealth, 'stealth') ?? false;
  const cs = objectField(input.captcha_solver, 'captcha_solver');
  let captcha: boolean | undefined;
  if (cs) {
    onlyKnown(cs, ['enabled'], 'captcha_solver.', LABEL);
    captcha = boolField(cs.enabled, 'captcha_solver.enabled');
  }
  if (stealth && captcha === false) throw badRequest('stealth cannot be combined with captcha_solver.enabled: false', 'stealth');
  const soft: OptionalNativeField[] = [];
  if (captcha) body.solve_captchas = true;
  else if (stealth) { body.solve_captchas = true; soft.push('solve_captchas'); }
  const p = proxy(input, stealth || !!captcha);
  if (p) body.proxy = p;

  let profileName: string | undefined;
  const prof = objectField(input.profile, 'profile');
  if (prof) {
    onlyKnown(prof, ['id', 'name', 'save_changes'], 'profile.', LABEL);
    const id = stringField(prof.id, 'profile.id');
    profileName = stringField(prof.name, 'profile.name');
    if (!id === !profileName) throw badRequest('profile needs exactly one of id or name', 'profile');
    if (id) body.profile_id = id;
    if (boolField(prof.save_changes, 'profile.save_changes')) body.persist = true;
  }

  const startUrl = httpUrlField(input.start_url, 'start_url');
  body.metadata = withBook(stringMap(input.tags, 'tags'), {
    [BOOK.vendor]: VENDOR,
    [BOOK.timeout]: String(timeoutS),
    [BOOK.idleEnd]: String(idleMin),
    [BOOK.profile]: body.profile_id,
    [BOOK.stealth]: stealth ? 'true' : undefined,
    [BOOK.viewport]: viewport ? `${viewport.width}x${viewport.height}` : undefined,
  }, 'tags');
  return {
    body, soft, profileName, startUrl,
    fieldNames: { viewport: 'viewport', record: 'start_replay', solve_captchas: captcha ? 'captcha_solver.enabled' : 'stealth', persist: 'profile.save_changes' },
  };
}

// ── reads ───────────────────────────────────────────────────────────────────

export type BrowserUrls = { cdp: string; live?: string };

/** A browser as Kernel's browser session (create, retrieve and list answers share the shape). */
export function browserOf(b: NativeBrowser, urls: BrowserUrls, profile?: NativeProfile | null): Record<string, unknown> {
  const timeoutS = Number(book(b, BOOK.timeout) ?? b.idle_timeout_minutes * 60);
  const tags = callerMetadata(b.metadata);
  const persist = book(b, BOOK.persist);
  const profileId = b.profile_id ?? book(b, BOOK.profile);
  const viewport = viewportOf(b);
  return {
    session_id: b.id,
    cdp_ws_url: urls.cdp,
    // WebDriver BiDi is not served: connect over CDP.
    webdriver_ws_url: '',
    created_at: b.created_at,
    headless: !b.headful,
    memory: MEMORY,
    region: regionFromNative(b.region, REGIONS, b.region?.startsWith('eu') ? 'eu-west' : 'us-east'),
    stealth: book(b, BOOK.stealth) === 'true',
    timeout_seconds: Number.isFinite(timeoutS) ? timeoutS : DEFAULT_TIMEOUT_S,
    captcha_solver: { enabled: b.solve_captchas ?? false },
    gpu: false,
    kiosk_mode: false,
    ...(urls.live ? { browser_live_view_url: urls.live } : {}),
    ...(b.name ? { name: b.name } : {}),
    ...(Object.keys(tags).length ? { tags } : {}),
    ...(profileId ? {
      profile: profile ? profileOf(profile) : { id: profileId, created_at: b.created_at },
      profile_save_changes: persist === 'native' || persist === 'release',
    } : {}),
    proxy: { mode: b.proxy?.type === 'managed' ? 'default' : 'direct' },
    ...(viewport ? { viewport } : {}),
    ...(b.status === 'deleted' ? { deleted_at: b.updated_at, usage_status: 'ready' } : {}),
  };
}

/** A Kernel status filter (GET /browsers?status=) as the native statuses listed, or null for
 *  ended browsers (the native list leaves them out). */
export function listedStatuses(status: string | undefined): Set<string> | null {
  switch (status ?? 'active') {
    case 'active': return new Set(['starting', 'running', 'unresponsive', 'pausing', 'paused', 'resuming']);
    case 'deleted': case 'all': return null;
    default: throw badRequest('status must be one of active, deleted, all', 'status');
  }
}

export function profileOf(p: NativeProfile): Record<string, unknown> {
  return { id: p.id, name: p.name, created_at: p.created_at, updated_at: p.updated_at, ...(p.saved_at ? { last_used_at: p.saved_at } : {}) };
}

/** A profile name Kernel takes, as a native one (1-64 of letters, digits, dots, underscores, hyphens). */
export function profileName(v: unknown, param = 'name'): string | undefined {
  const name = stringField(v, param);
  if (name === undefined) return undefined;
  if (!/^[A-Za-z0-9._-]{1,64}$/.test(name)) throw badRequest(`${param} must be 1-64 letters, digits, dots, underscores or hyphens on Platinum`, param);
  return name;
}

// ── errors ──────────────────────────────────────────────────────────────────

/** Kernel's ErrorModel: code and message; a field it cannot take is named in unsupported_fields. */
export function envelope(e: BrowserCompatError): Record<string, unknown> {
  return {
    code: e.code,
    message: e.message,
    ...(e.param && e.code === 'unsupported_parameter' ? { unsupported_fields: [e.param] } : {}),
  };
}
