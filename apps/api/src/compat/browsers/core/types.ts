// The browser-compat layer: an UNMODIFIED cloud-browser SDK (Browserbase, Steel, …) pointed at
// Platinum with its base URL and a Platinum key. Each vendor folder translates its own wire shape
// to and from the NATIVE browser API (/v1/browsers), which is the neutral model here: a vendor
// session IS a Platinum browser, under the browser's own id (brw_…), and a vendor context or
// profile IS a Platinum browser profile (bpf_…). Nothing is stored that the native API does not
// store; what a vendor needs to remember about a session rides in the browser's metadata under
// `pt.compat.` (mapping.ts).
//
// Adding a vendor is one folder (browserbase/, steel/, kernel/, browseruse/, hyperbrowser/, anchor/):
//   map.ts     vendor request → NativeCreate (mapping.ts helpers), NativeBrowser → vendor session
//   router.ts  vendorApp({ vendor, tokenHeaders, envelope }, deps) + its routes, calling
//              c.get('backend') (a BrowserBackend) and throwing BrowserCompatError
// and one line in mount.ts. No change in core.

import type { AuthCtx } from '../../../auth';

export type { AuthCtx };

/** A browser's status as the native API reports it (browsers/service.ts deriveStatus). `deleting` (an
 *  instant release whose sandbox is still going) never reaches a vendor map: native.ts reads it as `deleted`. */
export type NativeStatus = 'starting' | 'running' | 'unresponsive' | 'pausing' | 'paused' | 'resuming' | 'failed' | 'deleted';

export type NativeProxyView = {
  type: 'custom' | 'managed';
  server: string | null;
  authenticated: boolean;
  exit_ip: string | null;
  country: string | null;
  timezone: string | null;
  locale: string | null;
};

/** GET /v1/browsers/:id (and the create's answer, which adds cdp_url). Fields a newer native API
 *  adds (viewport, record, solve_captchas, profile_id, persist) are read when present. */
export type NativeBrowser = {
  id: string;
  name: string | null;
  status: NativeStatus;
  sandbox_id: string | null;
  headful: boolean;
  region: string | null;
  idle_timeout_minutes: number;
  max_duration_minutes: number | null;
  on_expire: 'pause' | 'delete' | null;
  expires_at: string | null;
  proxy: NativeProxyView | null;
  web_bot_auth?: boolean;
  metadata: Record<string, string>;
  last_error: string | null;
  created_at: string;
  updated_at: string;
  started_in_ms: number | null;
  usage?: { egress_bytes?: number; residential_bytes?: number } | null;
  cdp_url?: string;
  cdp_url_expires_at?: string;
  viewport?: { width: number; height: number } | null;
  solve_captchas?: boolean;
  record?: boolean;
  profile_id?: string | null;
  persist?: boolean;
};

export type NativeProxyRequest =
  | { type: 'managed'; country?: string }
  | { type: 'custom'; server: string; username?: string; password?: string; country?: string };

export type NativeFingerprint = false | { country?: string; timezone?: string; locale?: string; platform?: 'linux' | 'windows' | 'mac' };

/** POST /v1/browsers. `viewport`, `record`, `solve_captchas` and `persist` are forwarded as asked;
 *  a native API that does not serve one yet refuses it, and the backend reports which
 *  (NativeFieldUnsupported) so the vendor can name its own field in the answer. */
export type NativeCreate = {
  name?: string;
  idle_timeout_minutes?: number;
  region?: string;
  profile_id?: string;
  cdp_access?: 'full' | 'restricted';
  fingerprint?: NativeFingerprint;
  max_duration_minutes?: number;
  on_expire?: 'pause' | 'delete';
  proxy?: NativeProxyRequest;
  headful?: boolean;
  web_bot_auth?: boolean;
  metadata?: Record<string, string>;
  viewport?: { width: number; height: number };
  record?: boolean;
  solve_captchas?: boolean;
  persist?: boolean;
};

/** The native create fields that only a newer native API serves (each named by the PR adding it). */
export const OPTIONAL_NATIVE_FIELDS = ['viewport', 'record', 'solve_captchas', 'persist'] as const;
export type OptionalNativeField = (typeof OPTIONAL_NATIVE_FIELDS)[number];

export type NativeProfile = {
  id: string;
  name: string;
  metadata: Record<string, string>;
  saved_at: string | null;
  created_at: string;
  updated_at: string;
};

export type LiveMode = 'view' | 'control';
/** POST /v1/browsers/:id/live-url: `url` is the live page (apps/web /live), `cdp_url` its socket. */
export type NativeLiveUrl = { id: string; mode: LiveMode; url: string; cdp_url: string; expires_at: string };

/** One page target, as CDP's Target.getTargets reports it (cdpPages.ts). */
export type CdpPage = { id: string; url: string; title: string };

export type ListQuery = { limit: number; offset: number; metadata?: Record<string, string> };
/** `fanout`: the native list merged other regions' pages (an organization in several regions). */
export type ListPage<T> = { rows: T[]; total: number; has_more: boolean; fanout?: boolean };

/**
 * Everything a vendor router may do to Platinum, for ONE authenticated caller. The production
 * implementation (native.ts) sends each call through the real /v1/browsers stack in-process, so
 * the caller's scopes, spend and suspension gates, quotas, regions and audit apply exactly as they
 * do to a native call. Tests substitute a fake (contract.test.ts). Every method throws
 * BrowserCompatError with the native status, code and message on a refusal.
 */
export interface BrowserBackend {
  /** The org the caller acts for: a vendor's projectId stands for it. */
  readonly orgId: string;
  create(body: NativeCreate, opts?: { idempotencyKey?: string }): Promise<NativeBrowser & { cdp_url: string }>;
  get(id: string): Promise<NativeBrowser>;
  list(q: ListQuery): Promise<ListPage<NativeBrowser>>;
  delete(id: string): Promise<void>;
  cdpUrl(id: string, ttlSeconds?: number): Promise<{ cdp_url: string; expires_at: string }>;
  liveUrl(id: string, mode: LiveMode, ttlSeconds?: number): Promise<NativeLiveUrl>;
  /** The browser's open pages, read over CDP. */
  pages(id: string): Promise<CdpPage[]>;
  saveProfile(browserId: string, profileId: string): Promise<void>;
  createProfile(input: { name: string; metadata?: Record<string, string> }): Promise<NativeProfile>;
  /** Profiles whose metadata has every pair, newest first; `offset` skips that many (a page
   *  shorter than `limit` is the last). */
  listProfiles(q: { limit: number; offset?: number; metadata?: Record<string, string> }): Promise<NativeProfile[]>;
  getProfile(id: string): Promise<NativeProfile>;
  deleteProfile(id: string): Promise<void>;
  /** Replaces a profile's metadata (a vendor's rename or label, kept under `pt.compat.`). */
  updateProfile(id: string, patch: { metadata: Record<string, string> }): Promise<NativeProfile>;
}
