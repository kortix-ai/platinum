// Anchor Browser ⇄ Platinum, both ways, with no I/O. The wire shapes are those of the official
// SDKs (anchorbrowser on npm and PyPI) and Anchor's OpenAPI (https://docs.anchorbrowser.io/openapi.yaml).
//
// An Anchor session is a Platinum browser (id = brw_…); an Anchor profile is a Platinum browser
// profile, found by its name (Anchor addresses profiles by name). cdp_url is the browser's CDP
// URL; live_view_url a Platinum live link (view-only with session.live_view.read_only).

import { BrowserCompatError, badRequest } from '../core/errors';
import {
  BOOK, IDLE_BACKSTOP_MIN, PROFILE_BOOK, book, boolField, customProxy, durationMinutes, httpUrlField, managedProxy, nonEmpty, objectField, offOnly,
  onlyKnown, stringField, viewportField, viewportOf, withBook,
} from '../core/mapping';
import type { FieldNames } from '../core/session';
import type { NativeBrowser, NativeCreate, NativeProfile, OptionalNativeField } from '../core/types';

export const VENDOR = 'anchor';
export const LABEL = 'Anchor';

/** Anchor's session timeouts when left out, in minutes. */
export const DEFAULT_MAX_DURATION_MIN = 20;
export const DEFAULT_IDLE_MIN = 5;
/** Anchor session tags, kept whole in the browser's metadata (512 characters of JSON). */
export const TAGS_MAX_JSON = 512;

export const FIELD_NAMES: FieldNames = {
  viewport: 'browser.viewport',
  record: 'session.recording.active',
  solve_captchas: 'browser.captcha_solver.active',
  persist: 'browser.profile.persist',
};

const TOP_KEYS = ['session', 'browser', 'integrations', 'identities', 'identity_skip_validation', 'identity_async_auth'] as const;
const SESSION_KEYS = ['initial_url', 'tags', 'recording', 'proxy', 'timeout', 'live_view', 'scoped_access', 'x402', 'domain_allowlist'] as const;
const BROWSER_KEYS = [
  'profile', 'adblock', 'popup_blocker', 'captcha_solver', 'headless', 'viewport', 'fullscreen', 'pdf_viewer', 'p2p_download',
  'extensions', 'volume', 'disable_web_security', 'extra_stealth', 'force_popups_as_tabs', 'web_bot_auth', 'disable_dialogs',
  'keep_http_cache', 'drop_unrestorable_crypto_keys', 'tracing', 'sensitive_data_mask',
] as const;

/** browser.<key>.active: what "true" asks for that Platinum does not do. */
const ACTIVE_OFF_ONLY: Record<string, string> = {
  adblock: 'ad blocking is not served',
  popup_blocker: 'popup blocking is not served',
  fullscreen: 'a fullscreen window is not served',
  p2p_download: 'download capture is not served',
  disable_web_security: 'web security is never turned off',
  force_popups_as_tabs: 'popups open as Chromium opens them',
  disable_dialogs: 'native dialogs are not suppressed',
  drop_unrestorable_crypto_keys: 'a profile keeps what Chromium saves',
  sensitive_data_mask: 'sensitive data masking is not served',
};

export type AnchorCreate = {
  body: NativeCreate;
  /** Seconds the session runs before it is ended (null: no limit asked). */
  maxDurationS: number | null;
  /** recording left out: Anchor records unless told not to, so it is asked where it is served. */
  soft: OptionalNativeField[];
  /** browser.profile: by name, resolved by the router. */
  profile?: { name: string; persist: boolean };
  initialUrl?: string;
};

/** `{active: boolean}`, Anchor's switch object, as its boolean (undefined when absent). */
export function active(v: unknown, param: string, more: readonly string[] = []): boolean | undefined {
  const o = objectField(v, param);
  if (!o) return undefined;
  onlyKnown(o, ['active', ...more], `${param}.`, LABEL);
  return boolField(o.active, `${param}.active`);
}

function proxyOf(p: Record<string, unknown> | undefined): NativeCreate['proxy'] {
  if (!p || p.active === false) return undefined;
  if (p.type === 'custom') {
    onlyKnown(p, ['active', 'type', 'server', 'username', 'password'], 'session.proxy.', LABEL);
    return customProxy(p.server, 'session.proxy.server', p.username, p.password);
  }
  if (p.type !== undefined && p.type !== 'anchor_proxy') throw badRequest('session.proxy.type must be anchor_proxy or custom', 'session.proxy.type');
  onlyKnown(p, ['active', 'type', 'country_code', 'region', 'city'], 'session.proxy.', LABEL);
  offOnly(p.region, 'session.proxy.region', 'the managed proxy targets a country, not a region');
  offOnly(p.city, 'session.proxy.city', 'the managed proxy targets a country, not a city');
  if (p.active !== true) return undefined;
  // Anchor's proxy country defaults to us.
  return managedProxy(p.country_code ?? 'us', 'session.proxy.country_code');
}

function tagsOf(v: unknown): string[] {
  if (v === undefined || v === null) return [];
  if (!Array.isArray(v) || !v.every((t) => typeof t === 'string' && t.length > 0)) throw badRequest('session.tags must be an array of non-empty strings', 'session.tags');
  if (JSON.stringify(v).length > TAGS_MAX_JSON) throw badRequest(`session.tags: at most ${TAGS_MAX_JSON} characters of tags on Platinum`, 'session.tags');
  return v as string[];
}

/** A timeout in minutes: -1 is no limit, as in Anchor. */
function minutes(v: unknown, param: string, def: number): number | null {
  if (v === undefined || v === null) return def;
  if (v === -1) return null;
  if (typeof v !== 'number' || !Number.isInteger(v) || v < 1) throw badRequest(`${param} must be a whole number of minutes, or -1 for no limit`, param);
  return v;
}

/** POST /v1/sessions as a native create, or Anchor's 400 naming the field it cannot serve. */
export function createBody(input: Record<string, unknown>): AnchorCreate {
  onlyKnown(input, TOP_KEYS, '', LABEL);
  offOnly(input.integrations, 'integrations', 'integrations (1Password) are not served', nonEmpty);
  offOnly(input.identities, 'identities', 'identities are not served', nonEmpty);
  // Only meaningful with identities.
  boolField(input.identity_skip_validation, 'identity_skip_validation');
  boolField(input.identity_async_auth, 'identity_async_auth');

  const s = objectField(input.session, 'session') ?? {};
  onlyKnown(s, SESSION_KEYS, 'session.', LABEL);
  const br = objectField(input.browser, 'browser') ?? {};
  onlyKnown(br, BROWSER_KEYS, 'browser.', LABEL);

  offOnly(active(s.scoped_access, 'session.scoped_access', ['allowed_ips']), 'session.scoped_access', 'scoped access tokens are not served; every URL carries its own credential');
  offOnly(boolField(s.x402, 'session.x402'), 'session.x402', 'x402 payments are not served');
  offOnly(s.domain_allowlist, 'session.domain_allowlist', 'a navigation allowlist is not served', nonEmpty);
  for (const [k, why] of Object.entries(ACTIVE_OFF_ONLY)) {
    const more = k === 'sensitive_data_mask' ? ['custom_selectors', 'site_selectors', 'custom_patterns'] : [];
    offOnly(active(br[k], `browser.${k}`, more), `browser.${k}.active`, why);
  }
  offOnly(active(br.pdf_viewer, 'browser.pdf_viewer'), 'browser.pdf_viewer.active', 'Chromium\'s PDF viewer is always on', (v) => v === false);
  // The HTTP cache is on in every Platinum browser: keep_http_cache true is what it does.
  offOnly(active(br.keep_http_cache, 'browser.keep_http_cache'), 'browser.keep_http_cache.active', 'the HTTP cache is always on', (v) => v === false);
  const tracing = objectField(br.tracing, 'browser.tracing');
  if (tracing) {
    onlyKnown(tracing, ['active', 'snapshots', 'sources'], 'browser.tracing.', LABEL);
    offOnly(boolField(tracing.active, 'browser.tracing.active'), 'browser.tracing.active', 'console and network traces are not kept');
    offOnly(boolField(tracing.snapshots, 'browser.tracing.snapshots'), 'browser.tracing.snapshots', 'console and network traces are not kept');
  }
  offOnly(br.extensions, 'browser.extensions', 'browser extensions are not served', nonEmpty);
  offOnly(br.volume, 'browser.volume', 'volumes are not mounted into browsers', nonEmpty);
  // Every Platinum browser runs a stealth build with its own fingerprint.
  active(br.extra_stealth, 'browser.extra_stealth');

  const t = objectField(s.timeout, 'session.timeout') ?? {};
  onlyKnown(t, ['max_duration', 'idle_timeout'], 'session.timeout.', LABEL);
  const maxMin = minutes(t.max_duration, 'session.timeout.max_duration', DEFAULT_MAX_DURATION_MIN);
  const idleMin = minutes(t.idle_timeout, 'session.timeout.idle_timeout', DEFAULT_IDLE_MIN);
  // Anchor stops a session left idle: so does the compat idle sweep (idleEnd.ts). The native idle
  // pause comes IDLE_BACKSTOP_MIN later, only if the sweep could not run; with idle_timeout -1,
  // none (max_duration alone governs).
  const body: NativeCreate = { idle_timeout_minutes: idleMin === null ? 0 : idleMin + IDLE_BACKSTOP_MIN };
  if (maxMin !== null) {
    body.max_duration_minutes = durationMinutes(maxMin * 60, 's', 'session.timeout.max_duration');
    body.on_expire = 'delete';
  }

  const p = proxyOf(objectField(s.proxy, 'session.proxy'));
  if (p) body.proxy = p;
  if (active(br.headless, 'browser.headless') === false) body.headful = true;
  const viewport = viewportField(br.viewport, 'browser.viewport');
  if (viewport) body.viewport = viewport;
  if (active(br.captcha_solver, 'browser.captcha_solver')) body.solve_captchas = true;
  if (active(br.web_bot_auth, 'browser.web_bot_auth')) body.web_bot_auth = true;

  const soft: OptionalNativeField[] = [];
  const recording = active(s.recording, 'session.recording');
  if (recording !== false) {
    body.record = true;
    if (recording === undefined) soft.push('record');
  }

  const lv = objectField(s.live_view, 'session.live_view');
  let readOnly = false;
  if (lv) {
    onlyKnown(lv, ['read_only', 'one_time_url'], 'session.live_view.', LABEL);
    readOnly = boolField(lv.read_only, 'session.live_view.read_only') ?? false;
    offOnly(boolField(lv.one_time_url, 'session.live_view.one_time_url'), 'session.live_view.one_time_url', 'a live link works until it expires, for any number of viewers');
  }

  let profile: AnchorCreate['profile'];
  const prof = objectField(br.profile, 'browser.profile');
  if (prof) {
    onlyKnown(prof, ['name', 'persist'], 'browser.profile.', LABEL);
    const name = stringField(prof.name, 'browser.profile.name');
    if (!name) throw badRequest('browser.profile.name is required', 'browser.profile.name');
    profile = { name, persist: boolField(prof.persist, 'browser.profile.persist') ?? false };
  }

  const tags = tagsOf(s.tags);
  body.metadata = withBook({}, {
    [BOOK.vendor]: VENDOR,
    [BOOK.timeout]: maxMin === null ? '-1' : String(maxMin),
    [BOOK.idleEnd]: idleMin === null ? undefined : String(idleMin),
    [BOOK.tags]: tags.length ? JSON.stringify(tags) : undefined,
    [BOOK.interactive]: readOnly ? 'false' : undefined,
    [BOOK.viewport]: viewport ? `${viewport.width}x${viewport.height}` : undefined,
  }, 'session.tags');
  return { body, maxDurationS: maxMin === null ? null : maxMin * 60, soft, profile, initialUrl: httpUrlField(s.initial_url, 'session.initial_url') };
}

// ── reads ───────────────────────────────────────────────────────────────────

/** A browser's status in Anchor's words. */
export function statusOf(b: Pick<NativeBrowser, 'status'>): string {
  switch (b.status) {
    case 'deleted': return 'completed';
    case 'failed': return 'failed';
    case 'paused': case 'pausing': return 'idle';
    default: return 'running';
  }
}

export function tagsOfBrowser(b: NativeBrowser): string[] {
  try {
    const t = JSON.parse(book(b, BOOK.tags) ?? '[]');
    return Array.isArray(t) ? t.filter((x) => typeof x === 'string') : [];
  } catch { return []; }
}

/** The settings a session was made with, as Anchor's configuration object reports them. */
function configurationOf(b: NativeBrowser): Record<string, unknown> {
  const viewport = viewportOf(b);
  const profileId = b.profile_id ?? book(b, BOOK.profile);
  return {
    session: {
      recording: { active: b.record ?? false },
      proxy: b.proxy ? { active: true, type: b.proxy.type === 'managed' ? 'anchor_proxy' : 'custom', ...(b.proxy.country ? { country_code: b.proxy.country.toLowerCase() } : {}) } : { active: false },
      timeout: { max_duration: Number(book(b, BOOK.timeout) ?? b.max_duration_minutes ?? -1), idle_timeout: Number(book(b, BOOK.idleEnd) ?? -1) },
      live_view: { read_only: book(b, BOOK.interactive) === 'false' },
    },
    browser: {
      headless: { active: !b.headful },
      captcha_solver: { active: b.solve_captchas ?? false },
      web_bot_auth: { active: !!b.web_bot_auth },
      ...(viewport ? { viewport } : {}),
      ...(profileId ? { profile: { id: profileId, persist: book(b, BOOK.persist) === 'native' || book(b, BOOK.persist) === 'release' } } : {}),
    },
  };
}

export type SessionUrls = { cdp_url: string; live_view_url: string };

/** GET /v1/sessions/{id}: Anchor's session data, plus the URLs to reach it while it runs (Anchor
 *  has the client build its connect URL; here the read hands them out). */
export function sessionOf(b: NativeBrowser, orgId: string, urls?: SessionUrls): Record<string, unknown> {
  const start = Date.parse(b.created_at);
  const ended = b.status === 'deleted' || b.status === 'failed';
  return {
    session_id: b.id,
    team_id: orgId,
    duration: Math.max(0, Math.round(((ended ? Date.parse(b.updated_at) : Date.now()) - start) / 1000)),
    status: statusOf(b),
    credits_used: 0,
    configuration: configurationOf(b),
    proxy_bytes: b.proxy?.type === 'managed' ? b.usage?.residential_bytes ?? 0 : b.proxy ? b.usage?.egress_bytes ?? 0 : 0,
    tokens: {},
    steps: 0,
    tags: tagsOfBrowser(b),
    created_at: b.created_at,
    ...(urls ?? {}),
  };
}

/** A row of GET /v1/sessions. */
export function listRowOf(b: NativeBrowser): Record<string, unknown> {
  const full = sessionOf(b, '');
  return {
    id: b.id, status: full.status, tags: full.tags, headless: !b.headful, recording: b.record ?? false,
    used_credits: 'N/A', proxy_bytes: full.proxy_bytes, proxy_type: b.proxy ? (b.proxy.type === 'managed' ? 'anchor_proxy' : 'custom') : null,
    steps: 0, duration: full.duration, created_at: b.created_at, user_configuration: full.configuration,
    task_initiated: false, task_executions_count: 0, browser_ip: b.proxy?.exit_ip ?? null, domains: [],
  };
}

// ── profiles ────────────────────────────────────────────────────────────────

export function profileOf(p: NativeProfile): Record<string, unknown> {
  const from = p.metadata?.[PROFILE_BOOK.saveFrom];
  return {
    name: p.name,
    description: p.metadata?.[PROFILE_BOOK.description] ?? '',
    source: 'session',
    ...(from ? { session_id: from } : {}),
    status: p.saved_at ? 'ready' : 'pending',
    created_at: p.created_at,
  };
}

// ── errors ──────────────────────────────────────────────────────────────────

/** Anchor's ErrorResponse: {error: {code: <status>, message}}; the field and reason beside them. */
export function envelope(e: BrowserCompatError): Record<string, unknown> {
  return { error: { code: e.status, message: e.message, type: e.code, ...(e.param ? { param: e.param } : {}) } };
}
