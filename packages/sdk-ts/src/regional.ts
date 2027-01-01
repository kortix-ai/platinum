// Regional routing: a call about a sandbox or a browser goes straight to the
// API host of the region it lives in.
//
// WHY
// api.platinum.dev is served from eu-west. A call it receives about a us-east
// sandbox or browser is forwarded to the us-east control plane
// (apps/api/src/crossRegionProxy.ts, regionalCreate.ts). For a caller in the US
// that hop cost +180 ms per create, +390 ms per delete and ~70 ms per other
// call (Prod, 2026-12). https://us-east.api.platinum.dev reaches that control
// plane directly. Sandbox handles already pinned themselves to the row's
// `api_url` (Platinum.forOrigin), but a call by bare id (`sandboxes.get(id)`,
// `sandboxes.delete(id)`, every `browsers.*` call) and every create did not.
//
// WHERE A CALL GOES
//   - /v1/sandboxes/<id>… and /v1/browsers/<id>… for a resource this process
//     has seen in an answer (a create, get, list…, through any client with the
//     same default host, so a client made per call still finds it): that
//     resource's host. That is the row's `api_url` when it has one, else the
//     host of its `region`.
//   - POST /v1/sandboxes and POST /v1/browsers that name a region with a host
//     of its own: that host.
//   - A create that names no region (see LEARNED CREATES below): the default
//     host, until this process has seen where such a create of the same caller
//     lands; then that region's host, with the region named in the body. Sent
//     region-less to a regional control plane it would land in that control
//     plane's own region, so it is never sent there unnamed.
//   - everything else (lists, templates, regions, billing, keys, profiles,
//     webhooks): the default host. A regional control plane lists only its own
//     rows for an organization without a second-region grant.
// The host of a region comes from the API: `api_url` on each GET /v1/regions
// row. KNOWN_REGIONAL_HOSTS seeds the map for the hosted API so that the first
// create needs no extra round trip; GET /v1/regions replaces the seed. A create
// naming a region the map does not know reads GET /v1/regions first (at most
// once per REGIONS_TTL_MS). Where a resource lives comes only from the rows the
// API itself builds: a create's answer, a list's rows, and GET/PATCH of the
// resource. Answers about things inside a sandbox (files, processes, exec) can
// carry what the guest wrote, so they teach nothing.
//
// SAFETY
//   - On only for the hosted API (DEFAULT_API_URL). A client given any other
//     apiUrl keeps every call on it unless it sets `regionalRouting: true`.
//     `regionalRouting: false` or PLATINUM_REGIONAL_ROUTING=0 turns it off;
//     handles then pin to `api_url` exactly as before (streams and terminals
//     need the owning control plane).
//   - A call is only ever routed to a host in the region map, and a host enters
//     the map only from the seed or GET /v1/regions, only if pinnableOrigin()
//     accepts it AND it is the default host or a name under it
//     (us-east.api.platinum.dev under api.platinum.dev; never a preview host).
//     A row's api_url only chooses among those hosts.
//   - A call that fails on a regional host is sent to the default host once,
//     within the call's own deadline, and never by requestOnce():
//       any transport failure marks the host down for DOWN_MS (later calls go
//         to the default host); the call itself is resent only if it never
//         reached the server (DNS, refused, unreachable) or is idempotent;
//       a 5xx without a Platinum error code (an edge in front of the regional
//         host, not its control plane): idempotent calls, unless the answer
//         said not to retry. A control plane's own 5xx would be forwarded back
//         to it, so it stands;
//       the resource is not on that host (404 sandbox_not_found or
//         browser_not_found, or a bare not_found on /v1/<kind>/<id>), on a host
//         the SDK chose from its own map: the remembered host is forgotten and
//         the call resent. A handle's host was named by the server: its 404
//         stands. A create's 404 stands: a create may have done work first.
//     A client-side timeout is not sent again elsewhere: its time is spent.
//
// LEARNED CREATES
// A create that names no region lands where the server decides: a browser in
// its organization's default browser region (limits browserRegion) or else in
// the browser template's region; a sandbox in its template's region. For a US
// organization that is us-east, reached through api.platinum.dev: two Atlantic
// legs per create. So:
//   - The first such create goes to the default host, region-less, as before.
//     Its answer's `region` is where creates of that shape land: remembered per
//     (caller, kind, template) for LANDED_TTL_MS. "Caller" is a digest of the
//     token: two organizations in one process never share what they learned.
//   - Later ones go to that region's host (from the region map, never from an
//     answer) with `region` named, which is what the default host's own hop
//     does (api/browsers.ts applies the default region as if named;
//     api/sandboxes.ts forwards a template's create to its region), so the
//     answer is the same one. A region served by the default host changes
//     nothing.
//   - Only for bodies whose fields cannot move a create (createShape): no
//     volumes, parent, snapshot, runner, pool, worker, runtime or GPUs; a
//     sandbox create with an Idempotency-Key stays as it is (the key is bound
//     to the body's hash). A client pinned to a regional host never learns.
//   - A create from an `image` (and no template) is a shape of its own,
//     "images", whatever the image: the API places it by the organization
//     alone. Without flags.image_creates_follow_placement it lands on the
//     control plane that takes it (the default host's region: eu-west), so
//     what is learned is the default host's own region and nothing moves. With
//     the flag on for the organization, the default host forwards it to the
//     region of the organization's default template (apps/api/src/
//     imageCreateRegion.ts): learned from that answer, later image creates go
//     straight to that region's host, naming it, as the forward would.
//   - When LANDED_TTL_MS has passed (LANDED_SESSION_TTL_MS for a token that is
//     not a pt_live_ key), one create goes to the default host again and learns
//     afresh: an organization whose default region changed is followed within
//     that window.
//   - A regional failure that says nothing was made sends the create, as the
//     caller wrote it, to the default host once, within the call's deadline
//     (learnedCreateFallback): a host it could not connect to (marked down);
//     region_not_enabled, an unknown region, or a template not resident there
//     (these three also forget the learned region: the default host decides
//     again); and, unless the caller set `retries: 0`, a 5xx the server marked
//     retryable (Should-Retry: true, retryable: true) or a 503 whose code is
//     answered only before a create makes anything (REFUSED_BEFORE_CREATE).
//     Any other 5xx (a 500 or a 503 unavailable after the create was saved, an
//     edge's 502 when the API died mid-request, a 504), a dropped connection
//     after the request went out (the host is skipped after it), a timeout, and
//     every other 4xx stand, as for any create: the default host would have
//     sent it to the same region.
//   - What was learned can be stale for up to its TTL: an organization's
//     default browser region changed, a template moved, or a session token
//     (not a pt_live_ key) switched its active organization. A session token's
//     landings last LANDED_SESSION_TTL_MS.
//   PLATINUM_REGIONAL_CREATES=0 turns learned creates off alone, and the
//   lookup below with them.
//
// CREATE REGION LOOKUP
// A burst from a fresh process leaves before any create has answered, so every
// create of the first burst went the long way (Prod 2026-12-13, an organization
// whose sandboxes land in us-east, 100 concurrent creates: control-plane create
// p50 1,241 ms, client time to interactive p50 2,721 ms). So before a
// region-less create of a shape GET /v1/me answers for (createRegionKind: a
// browser, or a sandbox naming no template or `pt-base`), with nothing learned
// for it yet, the client reads GET /v1/me once per caller (single flight: one
// round of reads however many creates wait on it, per default host and token). Its
// `create_region` (sandboxes) and `browser_create_region` (browsers) are where
// the API itself says such creates land (apps/api/src/createRegion.ts). Each is
// recorded as a create's answer would be (`landed`), for as long as that answer
// is fresh (the caller's LANDED_TTL_MS), when the region map holds a host for
// it, and the create goes on as a learned one: to that region's host (from the
// region map, never from the answer) with the region named, a region served by
// the default host changing nothing. A region the map does not know teaches
// nothing (the create goes as before; its answer teaches, as it always did).
//   - The read is asked of every host of the region map at once: the default
//     host and each regional host (the seed or GET /v1/regions, so only hosts
//     regionalHost() accepted; never one that is down), with the same
//     credential the creates then take there. From a US client the default
//     host took 227-543 ms to answer cold (TLS and the Atlantic) where us-east
//     took 74 ms (Prod 2026-12-14), and every create of a burst waited for it.
//     The first answer that names a create_region or browser_create_region
//     releases the waiting creates. A field it leaves out (a server whose
//     template read took over 500 ms) may come from a later regional answer;
//     once both are known the other regional reads are aborted. An answer that
//     fails or names neither field decides nothing; a regional host the read
//     could not connect to is marked down, as after any call.
//   - The default host's read is never aborted for a regional answer, and when
//     it names a field its answer replaces what regional hosts said: exactly
//     what the SDK learned before they were asked. Its control plane reads the
//     home database; a regional one reads a logical-replication copy of the
//     organization settings and templates (docs/multi-region-db.md) that can
//     lag (a lost slot lasted ~18 h, 2026-12-10), and a default template with
//     no region lands where the create is received, so each control plane
//     names its own region for it (on Prod every template carries one: 41 of
//     41 GET /v1/templates lists for a test organization, 2026-12-14). A
//     landing the lookup taught from a value the default host changes is
//     dropped: the creates after its answer follow it. The giga check
//     sdk.create_region_every_host fails wherever two hosts of the map answer
//     differently.
//   - A create waits for the reads at most CREATE_REGION_READ_MS, at most its
//     own timeout, and not past its caller's abort; the time waited is added to
//     its deadline, so its retries and its regional resend keep their whole
//     budget. Reads that all fail, are late, or answer without the fields teach
//     nothing: the create goes as before. A late answer still teaches the
//     creates after it.
//   - No read while the region map holds no host but the default one (another
//     apiUrl with `regionalRouting: true` before GET /v1/regions was read):
//     nothing it said could steer a create.
//   - One round of reads per caller per LANDED_TTL_MS (whatever it answered),
//     then one again: a create that is still in a fresh landing never waits for it.
//   - A learned create refused for its region (learnedCreateFallback `forget`)
//     also drops what the read said for that kind: the next create asks the
//     default host, as before.
//   - Image creates read `image_create_region` (images), which the API names
//     only while flags.image_creates_follow_placement moves such a create
//     (apps/api/src/createRegion.ts). Without the field (the flag off, or an API
//     before it) the read teaches nothing for images: the first image create
//     goes to the default host, as before, and its answer teaches. As for the
//     other kinds, a regional answer may release the first burst before the
//     default host's (whose answer then replaces it): a regional control plane
//     whose copy of the settings lags (the flag just turned off) can steer that
//     burst to the region the flag named, a region the org may use and its other
//     creates land in. And a learned region steers for its landing TTL: turning
//     the flag off reaches a client within LANDED_TTL_MS (a session token's
//     LANDED_SESSION_TTL_MS). The first image create of a token waits for the
//     read, as a template create's does (one read per token per TTL).
//   - Off with learned creates: `regionalRouting: false`,
//     PLATINUM_REGIONAL_ROUTING=0, PLATINUM_REGIONAL_CREATES=0, a client pinned
//     to a regional host, and a create naming a region or another template.

import { PlatinumConnectionError, PlatinumError, PlatinumTimeoutError } from './errors.js';
import { pinnableOrigin } from './origin.js';
import { REFUSED_BEFORE_CREATE, failedToConnect, toldToRetry } from './retry.js';

/** Regions of the hosted API and the API host that serves each one. A seed:
 *  `api_url` from the API (GET /v1/regions, sandbox rows) replaces it. eu-west
 *  is served by the default host itself. */
export const KNOWN_REGIONAL_HOSTS: Readonly<Record<string, string>> = Object.freeze({
  'us-east': 'https://us-east.api.platinum.dev',
  'eu-west': 'https://api.platinum.dev',
});

/** How long a regional host that could not be reached is skipped. */
export const DOWN_MS = 5 * 60_000;
/** How often a create naming an unknown region may read GET /v1/regions. */
export const REGIONS_TTL_MS = 10 * 60_000;
/** Resources remembered per default host, oldest dropped first. */
export const MAX_REMEMBERED = 10_000;
/** How long the region a region-less create landed in steers later creates of
 *  the same shape before one goes to the default host to learn it again. */
export const LANDED_TTL_MS = 10 * 60_000;
/** The same, for a token that is not an API key (pt_live_…): a session's
 *  active organization can change under the same token (apps/api auth.ts). */
export const LANDED_SESSION_TTL_MS = 60_000;
/** Learned create regions remembered per default host, oldest dropped first. */
export const MAX_LANDINGS = 1_000;
/** How long a region-less create waits for GET /v1/me (CREATE REGION LOOKUP). */
export const CREATE_REGION_READ_MS = 2_000;
/** Callers whose GET /v1/me answer is remembered per default host, oldest dropped first. */
export const MAX_CREATE_REGION_CALLERS = 1_000;
// The shape of a region name in GET /v1/me (apps/api config.ts BROWSER_REGION_RE).
const REGION_NAME = /^[a-z][a-z0-9-]{1,31}$/;

/** How long what a token's creates taught steers its later creates. */
export function landedTtlFor(token: string): number {
  return /^pt_live_/.test(token) ? LANDED_TTL_MS : LANDED_SESSION_TTL_MS;
}

/** Clock and timer, replaceable in tests. Not public API. */
export const regionalRuntime = {
  now: () => Date.now(),
  /** Resolves after ms; never keeps the process alive. */
  after: (ms: number): { wait: Promise<void>; cancel: () => void } => {
    let t: ReturnType<typeof setTimeout> | undefined;
    const wait = new Promise<void>((resolve) => {
      t = setTimeout(resolve, ms);
      (t as { unref?: () => void }).unref?.();
    });
    return { wait, cancel: () => clearTimeout(t) };
  },
};

/** How long a read of GET /v1/regions may hold up the create that needed it. */
export const REGIONS_READ_MS = 5_000;

const IDEMPOTENT = new Set(['GET', 'HEAD', 'OPTIONS', 'DELETE']);
// /v1/sandboxes or /v1/browsers, then an optional id segment and the rest.
const RESOURCE_PATH = /^\/v1\/(sandboxes|browsers)(?:\/([A-Za-z0-9_-]+))?(\/[^?]*)?(?:\?.*)?$/;
// Only these are routed by id: everything else under those collections
// (profiles, credentials, extensions, signing-keys, events, from-snapshot…) is
// global or region-agnostic and never matches.
const ROUTED_ID = /^(sbx|brw)_[A-Za-z0-9]+$/;
// 404 codes that say the sandbox or browser itself is not on this control
// plane, wherever in its paths they come from. A bare `not_found` (or none)
// says so only on /v1/<kind>/<id> itself: under it, `not_found` also means a
// profile or a recording, and path_not_found, process_not_found… are answers
// about something inside a resource the host does serve.
const RESOURCE_MISSING = new Set(['sandbox_not_found', 'browser_not_found']);

/** What a failure on a regional host means: resend the call to the default
 *  host (once), mark the host down, forget where the resource lives. */
export interface RegionalVerdict { resend: boolean; down: boolean; forget: boolean }

/**
 * What a call that failed on a regional host does next, or null when the
 * failure stands. `pinned`: the host was named by the server for this handle
 * (forOrigin), not chosen by the SDK from its map. `bare`: the path is
 * /v1/<kind>/<id> itself. `routed`: the path is about one sandbox or browser
 * (routedId), not a create or a collection.
 */
export function regionalFallback(e: unknown, method: string, how: { pinned: boolean; bare: boolean; routed: boolean }): RegionalVerdict | null {
  if (!(e instanceof PlatinumError) || e instanceof PlatinumTimeoutError) return null;
  const idempotent = IDEMPOTENT.has(method.toUpperCase());
  if (e instanceof PlatinumConnectionError) {
    if (/aborted by caller/.test(e.message)) return null;
    return { resend: failedToConnect(e) || idempotent, down: true, forget: false };
  }
  // Only a call about one sandbox or browser (an id-routed path): a create's 404
  // stands whatever its code, since the create may have done work first.
  if (e.status === 404 && !how.pinned && how.routed
      && ((e.code !== undefined && RESOURCE_MISSING.has(e.code)) || (how.bare && (!e.code || e.code === 'not_found')))) {
    return { resend: true, down: false, forget: true };
  }
  if (e.status === 409 && e.code === 'cross_region_in_process') return { resend: true, down: false, forget: true };
  if (e.status >= 500 && idempotent && !e.code && toldToRetry(e) !== false) return { resend: true, down: false, forget: false };
  return null;
}

/** Whether `origin` may be a regional host for a client of `home`: one
 *  pinnableOrigin() accepts that is `home` itself or a name under it, on the
 *  scheme's own port (no `:8443`); or, for a loopback `home`, any loopback
 *  origin (local stacks and tests listen on ports). The normalized origin, or null. */
export function regionalHost(home: string, origin: string): string | null {
  const o = pinnableOrigin(home, origin);
  if (!o) return null;
  try {
    const h = new URL(home).hostname.toLowerCase();
    const target = new URL(o);
    const t = target.hostname.toLowerCase();
    const loop = (x: string) => x === 'localhost' || x.endsWith('.localhost') || x === '[::1]' || /^127(\.\d{1,3}){3}$/.test(x);
    if (loop(t) && loop(h)) return o;
    if (target.port !== '') return null;
    return t === h || t.endsWith('.' + h) ? o : null;
  } catch {
    return null;
  }
}

/** The region a create names: POST /v1/sandboxes or /v1/browsers with a
 *  string `region` in the body. null for any other call. */
export function createRegion(method: string, path: string, body: unknown): string | null {
  if (method.toUpperCase() !== 'POST') return null;
  const m = RESOURCE_PATH.exec(path);
  if (!m || m[2] !== undefined || m[3] !== undefined) return null;
  const region = body && typeof body === 'object' ? (body as { region?: unknown }).region : undefined;
  return typeof region === 'string' && region ? region : null;
}

/** The sandbox or browser id a call is about, when it is one routed by id. */
export function routedId(path: string): string | null {
  const m = RESOURCE_PATH.exec(path);
  return m?.[2] !== undefined && ROUTED_ID.test(m[2]) ? m[2] : null;
}

/** Whether the path is /v1/<kind>/<id> itself, nothing under it. */
export function isBareResource(path: string): boolean {
  const m = RESOURCE_PATH.exec(path);
  return m?.[2] !== undefined && m[3] === undefined;
}

// Sandbox create fields that cannot change where a region-less create lands
// (api/sandboxes.ts: the region asked for, else a mounted volume's, else the
// template's). Any other field (image, volumes, volume_ids, root_volume,
// scratch_from, parent_id, runner, pool, pool_fallback, worker, runtime, gpus,
// and every field this SDK does not know yet) keeps the create on the default
// host, region-less, as before.
const NEUTRAL_SANDBOX_FIELDS = new Set([
  'template', 'templateID', 'name', 'cpu', 'ram_mb', 'ramMb', 'disk_gb', 'diskGb', 'scratch_gb',
  'metadata', 'envVars', 'env', 'ssh_keys', 'auto_stop_minutes', 'auto_archive_days', 'auto_delete_days',
  'auto_resume', 'max_cost_usd', 'backup_interval_min', 'ttl_seconds', 'language', 'wait', 'skipWarmPool',
  'expose', 'network', 'allow_internet_access', 'allowInternetAccess', 'secrets',
]);

/**
 * The shape of a create whose landing region may be learned and reused: a
 * POST /v1/sandboxes or /v1/browsers that names no region, as a key ("browsers",
 * or "sandboxes" + its template), or null. A browser lands by its organization
 * alone (default browser region, else the browser template's); every create
 * field but `region` is region-free (profiles, credentials, extensions, keys
 * are global). A sandbox lands by its template, so only a body of neutral
 * fields qualifies, and not with an Idempotency-Key: the server binds the key
 * to the body's hash, and naming the region changes the body.
 */
export function createShape(method: string, path: string, body: unknown, headers?: Record<string, string>): string | null {
  if (method.toUpperCase() !== 'POST') return null;
  const m = RESOURCE_PATH.exec(path);
  if (!m || m[2] !== undefined || m[3] !== undefined) return null;
  if (!body || typeof body !== 'object' || Array.isArray(body)) return null;
  const b = body as Record<string, unknown>;
  if (b.region !== undefined) return null;
  if (m[1] === 'browsers') return 'browsers';
  for (const k of Object.keys(headers ?? {})) if (k.toLowerCase() === 'idempotency-key') return null;
  // An image create (apps/api/src/imageCreateRegion.ts isNeutralImageCreate): an
  // `image` object and no template; null and undefined fields are absent there.
  const image = b.image !== undefined && b.image !== null;
  if (image && (typeof b.image !== 'object' || Array.isArray(b.image))) return null;
  for (const [k, v] of Object.entries(b)) {
    if (v === undefined || (image && v === null) || NEUTRAL_SANDBOX_FIELDS.has(k)) continue;
    if (k === 'image' && image) continue;
    if (k === 'gpus' && v === 0) continue;
    return null;
  }
  const tpl = typeof b.template === 'string' ? b.template : typeof b.templateID === 'string' ? b.templateID : '';
  if (image) return b.template === undefined && b.templateID === undefined ? IMAGE_SHAPE : null;
  return `sandboxes\u0000${tpl}`;
}

/** The createShape of a sandbox create from an image (and no template). */
export const IMAGE_SHAPE = 'images';

/** A kind of create GET /v1/me names a landing region for. */
export type CreateRegionKind = 'sandboxes' | 'browsers' | 'images';

/** Which of GET /v1/me's create regions a create of `shape` (createShape) may
 *  learn from: 'browsers' (browser_create_region), 'images' for a create from
 *  an image (image_create_region), 'sandboxes' for a sandbox naming no
 *  template or the default alias `pt-base` (create_region), else null: the API
 *  answers for no other template. */
export function createRegionKind(shape: string): CreateRegionKind | null {
  if (shape === 'browsers') return 'browsers';
  if (shape === IMAGE_SHAPE) return 'images';
  if (!shape.startsWith('sandboxes\u0000')) return null;
  const tpl = shape.slice('sandboxes\u0000'.length).trim().toLowerCase();
  return tpl === '' || tpl === 'pt-base' ? 'sandboxes' : null;
}

const KINDS = ['sandboxes', 'browsers', 'images'] as const;

/** One caller's CREATE REGION LOOKUP: until when it steers, the reads while the
 *  creates wait on them, what the answers said, the landings recorded from it
 *  (key → kind, so an answer of the default host can take them back), and the
 *  kinds a learned create was refused for. */
interface CreateRegionEntry {
  until: number;
  read: Promise<void> | null;
  sandboxes?: string;
  browsers?: string;
  images?: string;
  taught: Map<string, CreateRegionKind>;
  refused: Set<CreateRegionKind>;
}

/** What a GET /v1/me answer says about where region-less creates land:
 *  `create_region` (sandboxes), `browser_create_region` (browsers) and
 *  `image_create_region` (images), each only when it is a region name; null
 *  when it names none. */
export function createRegionsIn(answer: unknown): { sandboxes?: string; browsers?: string; images?: string } | null {
  const a = answer && typeof answer === 'object' && !Array.isArray(answer) ? answer as Record<string, unknown> : {};
  const out: { sandboxes?: string; browsers?: string; images?: string } = {};
  if (typeof a.create_region === 'string' && REGION_NAME.test(a.create_region)) out.sandboxes = a.create_region;
  if (typeof a.browser_create_region === 'string' && REGION_NAME.test(a.browser_create_region)) out.browsers = a.browser_create_region;
  if (typeof a.image_create_region === 'string' && REGION_NAME.test(a.image_create_region)) out.images = a.image_create_region;
  return out.sandboxes || out.browsers || out.images ? out : null;
}

/** A digest of a token, so learned creates are kept per caller without
 *  keeping the token itself in the shared map (53-bit cyrb53; not a secret). */
export function callerTag(token: string): string {
  let h1 = 0xdeadbeef, h2 = 0x41c6ce57;
  for (let i = 0; i < token.length; i++) {
    const ch = token.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 2654435761);
    h2 = Math.imul(h2 ^ ch, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(36);
}

/**
 * What a learned create (one the SDK sent to a regional host with the learned
 * region named) does after it failed there, or null when the failure stands.
 * `resend`: send the caller's own body to the default host once. `down`: skip
 * the host for DOWN_MS. `forget`: drop the learned region. `mayRetry`: false
 * when the caller turned retries off (`retries: 0`): then no 5xx is sent again;
 * a connection that never opened and a refusal of the region the SDK itself
 * added still are, since nothing was made and the default host would have
 * served the create as the caller wrote it.
 */
export function learnedCreateFallback(e: unknown, mayRetry = true): RegionalVerdict | null {
  if (!(e instanceof PlatinumError) || e instanceof PlatinumTimeoutError) return null;
  if (e instanceof PlatinumConnectionError) {
    if (/aborted by caller/.test(e.message)) return null;
    // Never reached the server: nothing was made. A connection dropped after
    // the request went out may have made it: that stands, as for any create;
    // the host is skipped either way.
    return { resend: failedToConnect(e), down: true, forget: false };
  }
  const body = e.body && typeof e.body === 'object' ? e.body as Record<string, unknown> : {};
  // The region is the problem: refused for the organization, unknown to the
  // server, or the template is not there. Nothing was made; the default host
  // decides where the create lands.
  if ((e.status === 403 && e.code === 'region_not_enabled')
      || (e.status === 400 && Array.isArray(body.valid_regions))
      || (e.status === 409 && e.code === 'template_not_resident')) {
    return { resend: true, down: false, forget: true };
  }
  if (e.status === 409 && e.code === 'cross_region_in_process') return { resend: true, down: false, forget: true };
  // A 5xx only when the server said nothing was made: it told the client to
  // retry (Should-Retry: true, or retryable: true), or refused with a 503 whose
  // code it answers only before a create makes anything (REFUSED_BEFORE_CREATE).
  // Every 503 carries a code (apiError.ts ensureErrorCode), and some come after
  // the create was saved: tcp_ports_exhausted ("created without its
  // exposures"), browser_not_ready (the browser is kept), unavailable (a lost
  // COMMIT ack, the sandbox committed). A 500 can follow a saved create too
  // (api/sandboxes.ts, 2026-11-13), and the edge answers 502 when the API
  // process dies mid-request. Sent again, the default host would forward the
  // create to the same region and make a second one: those stand, as the same
  // create sent to the default host would. With retries off (`mayRetry`), no
  // 5xx is sent again at all.
  if (e.status >= 500) {
    if (!mayRetry) return null;
    const told = toldToRetry(e);
    const refused = told === undefined && e.status === 503 && e.code !== undefined && REFUSED_BEFORE_CREATE.has(e.code);
    return told === true || refused ? { resend: true, down: false, forget: false } : null;
  }
  return null;
}

/**
 * Where calls go, for every client of one default host in this process:
 * region → host, resource id → host, and the hosts that could not be reached.
 */
export class RegionalRoutes {
  private readonly regions = new Map<string, string>();
  private readonly ids = new Map<string, string>();
  private readonly down = new Map<string, number>();
  // (caller, create shape) → the region such a create landed in, and until when that steers.
  private readonly landings = new Map<string, { region: string; until: number }>();
  private regionsReadAt = Number.NEGATIVE_INFINITY;
  private regionsRead: Promise<void> | null = null;
  // caller → what its GET /v1/me said about where its region-less creates land,
  // until when that steers, and the read while it is under way.
  private readonly createRegions = new Map<string, CreateRegionEntry>();

  constructor(readonly home: string, seed: Readonly<Record<string, string>> = {}) {
    for (const [region, host] of Object.entries(seed)) this.setRegion(region, host);
  }

  /** The host a call goes to: a regional host, or `home`. */
  hostFor(method: string, path: string, body: unknown): string {
    const region = createRegion(method, path, body);
    if (region !== null) return this.usable(this.regions.get(region));
    const id = routedId(path);
    return id ? this.usable(this.ids.get(id)) : this.home;
  }

  /** Whether a create naming `region` should read GET /v1/regions first (or
   *  wait for the read already under way). */
  needsRegions(region: string): boolean {
    if (this.regions.has(region)) return false;
    return this.regionsRead !== null || regionalRuntime.now() - this.regionsReadAt >= REGIONS_TTL_MS;
  }

  /** Reads the region map once, however many callers ask at the same time,
   *  and holds none of them longer than REGIONS_READ_MS (a fetch that ignores
   *  its abort signal cannot stall every create). A failed or late read counts
   *  as a read: the map keeps what it had. */
  async readRegions(read: () => Promise<unknown>): Promise<void> {
    if (!this.regionsRead) {
      this.regionsReadAt = regionalRuntime.now();
      const timer = regionalRuntime.after(REGIONS_READ_MS);
      this.regionsRead = Promise.race([read().then(() => undefined, () => undefined), timer.wait])
        .finally(() => { timer.cancel(); this.regionsRead = null; });
    }
    await this.regionsRead;
  }

  /** Learns from an answer the API builds itself: GET /v1/regions (the region
   *  map), a create's answer, a list's rows, and GET/PATCH of one sandbox or
   *  browser (whose row must be that resource). Nothing else teaches. */
  learn(method: string, path: string, answer: unknown): void {
    const m = method.toUpperCase();
    const p = path.split('?')[0];
    if (p === '/v1/regions') {
      if (m !== 'GET' || !Array.isArray(answer)) return;
      this.regionsReadAt = regionalRuntime.now();   // any answer is a fresh read
      for (const row of answer) {
        if (row && typeof row === 'object' && typeof row.region === 'string' && typeof row.api_url === 'string') {
          this.setRegion(row.region, row.api_url);
        }
      }
      return;
    }
    const r = RESOURCE_PATH.exec(p);
    if (!r || r[3] !== undefined) return;
    if (r[2] === undefined) {
      if (m === 'POST') this.learnRow(answer);
      else if (m === 'GET') {
        const rows = Array.isArray(answer) ? answer
          : answer && typeof answer === 'object' && Array.isArray((answer as { rows?: unknown }).rows) ? (answer as { rows: unknown[] }).rows : [];
        for (const row of rows) this.learnRow(row);
      }
      return;
    }
    if ((m === 'GET' || m === 'PATCH') && answer && typeof answer === 'object' && (answer as { id?: unknown }).id === r[2]) {
      this.learnRow(answer);
    }
  }

  /** After a call failed on `host`: what to remember about it. */
  failed(host: string, path: string, verdict: RegionalVerdict): void {
    if (verdict.down) this.down.set(host, regionalRuntime.now() + DOWN_MS);
    if (verdict.forget) {
      const id = routedId(path);
      if (id && this.ids.get(id) === host) this.ids.delete(id);
    }
  }

  /** Whether `host` was unreachable within the last DOWN_MS. */
  isDown(host: string): boolean {
    const until = this.down.get(host);
    if (until === undefined) return false;
    if (until > regionalRuntime.now()) return true;
    this.down.delete(host);
    return false;
  }

  /** The remembered host of a resource, if any. */
  hostOf(id: string): string | undefined { return this.ids.get(id); }

  /** The host the map holds for a region, if any. */
  hostOfRegion(region: string): string | undefined { return this.regions.get(region); }

  /** Where a create of `key` (callerTag + createShape) should go instead of the
   *  default host: the region it was seen landing in within LANDED_TTL_MS and
   *  that region's host, when the map holds one other than the default host
   *  and it is not down. null: send it to the default host as it is. */
  learnedCreate(key: string): { region: string; host: string } | null {
    const r = this.landedRegion(key);
    if (r === null) return null;
    const host = this.regions.get(r);
    return host && host !== this.home && !this.isDown(host) ? { region: r, host } : null;
  }

  /** The region a create of `key` was last seen landing in, while it is fresh. */
  landedRegion(key: string): string | null {
    const l = this.landings.get(key);
    if (!l) return null;
    if (l.until > regionalRuntime.now()) return l.region;
    this.landings.delete(key);
    return null;
  }

  /** Learns where a region-less create of `key` landed, from the default
   *  host's answer to it, for `ttl` ms. An answer without a region teaches nothing. */
  landed(key: string, answer: unknown, ttl: number = LANDED_TTL_MS): void {
    const region = answer && typeof answer === 'object' ? (answer as { region?: unknown }).region : undefined;
    if (typeof region !== 'string' || !region) return;
    this.landings.delete(key);
    this.landings.set(key, { region, until: regionalRuntime.now() + ttl });
    if (this.landings.size > MAX_LANDINGS) this.landings.delete(this.landings.keys().next().value as string);
  }

  /** Forgets where creates of `key` land: the next one asks the default host. */
  forgetLanding(key: string): void { this.landings.delete(key); }

  /** The hosts GET /v1/me is asked on (CREATE REGION LOOKUP): the default host
   *  first, then every other host of the region map that is not down. Only the
   *  seed and GET /v1/regions put a host in the map, and only one
   *  regionalHost() accepts: no other host ever gets the credential. */
  createRegionHosts(): string[] {
    const hosts = [this.home];
    for (const h of this.regions.values()) if (!hosts.includes(h) && !this.isDown(h)) hosts.push(h);
    return hosts;
  }

  /**
   * CREATE REGION LOOKUP: reads GET /v1/me for `caller` once per `ttl` (single
   * flight: a create that finds the reads under way waits for those), from
   * every host createRegionHosts() names at once through `read(host, signal)`.
   * The first answer naming a create region releases the waiting creates; a
   * regional answer fills only what no answer gave yet, the default host's
   * replaces it (settleCreateRegions). Waits at most `waitMs` and
   * CREATE_REGION_READ_MS, or until `signal` fires. Failed, late or field-less
   * answers teach nothing.
   */
  async readCreateRegions(caller: string, read: (host: string, signal: AbortSignal) => Promise<unknown>, ttl: number, waitMs: number, signal?: AbortSignal): Promise<void> {
    const now = regionalRuntime.now();
    let entry = this.createRegions.get(caller);
    if (entry && !entry.read && entry.until <= now) {
      this.createRegions.delete(caller);
      entry = undefined;
    }
    if (!entry) {
      const fresh: CreateRegionEntry = { until: now + ttl, read: null, taught: new Map(), refused: new Set() };
      const timer = regionalRuntime.after(CREATE_REGION_READ_MS);
      const hosts = this.createRegionHosts();
      const stops = hosts.map(() => new AbortController());
      const stopAll = (keep: (j: number) => boolean) => stops.forEach((s, j) => { if (!keep(j)) s.abort(); });
      let homeSaid = false;
      // Settles on the first answer that names a create region, or once every read has ended without one.
      const answered = new Promise<void>((resolve) => {
        let left = hosts.length;
        hosts.forEach((host, i) => {
          let asked: Promise<unknown>;
          try { asked = read(host, stops[i].signal); } catch (e) { asked = Promise.reject(e); }
          asked.then((answer) => {
            const got = createRegionsIn(answer);
            if (!got) return;
            if (host === this.home) {
              // The default host reads the home database: what it says stands, and no other read can change it.
              homeSaid = true;
              this.settleCreateRegions(fresh, got);
              stopAll((j) => j === i);
            } else if (!homeSaid) {
              for (const k of KINDS) if (got[k] && !fresh[k] && !fresh.refused.has(k)) fresh[k] = got[k];
              // Both known: the other regional reads can add nothing. The default host's goes on.
              if (fresh.sandboxes && fresh.browsers) stopAll((j) => j === i || hosts[j] === this.home);
            }
            resolve();
          }, (e: unknown) => {
            // A regional host the read could not connect to is skipped by the creates as well, as after any call's.
            if (host !== this.home && !stops[i].signal.aborted && e instanceof PlatinumConnectionError && failedToConnect(e)) {
              this.down.set(host, regionalRuntime.now() + DOWN_MS);
            }
          }).finally(() => { if (--left === 0) resolve(); });
        });
      });
      fresh.read = Promise.race([answered, timer.wait]).finally(() => { timer.cancel(); fresh.read = null; });
      this.createRegions.set(caller, fresh);
      if (this.createRegions.size > MAX_CREATE_REGION_CALLERS) this.createRegions.delete(this.createRegions.keys().next().value as string);
      entry = fresh;
    }
    const pending = entry.read;
    const ms = Math.min(waitMs, CREATE_REGION_READ_MS);
    if (!pending || ms <= 0 || signal?.aborted) return;
    const timer = regionalRuntime.after(ms);
    let onAbort: (() => void) | undefined;
    const aborted = new Promise<void>((resolve) => { onAbort = resolve; signal?.addEventListener('abort', onAbort); });
    try {
      await Promise.race([pending, timer.wait, aborted]);
    } finally {
      timer.cancel();
      if (onAbort) signal?.removeEventListener('abort', onAbort);
    }
  }

  /** The default host answered GET /v1/me with a create region: its answer
   *  replaces what a regional host said (what the SDK learned before regional
   *  hosts were asked too), and a landing taught by a value it changes is
   *  dropped, so the next create of that shape follows the default host. A
   *  kind a learned create was refused for stays unset. */
  private settleCreateRegions(entry: CreateRegionEntry, got: { sandboxes?: string; browsers?: string; images?: string }): void {
    for (const k of KINDS) {
      const was = entry[k];
      const next = entry.refused.has(k) ? undefined : got[k];
      if (was === next) continue;
      if (next === undefined) delete entry[k]; else entry[k] = next;
      for (const [key, kind] of entry.taught) {
        if (kind !== k) continue;
        if (this.landings.get(key)?.region === was) this.landings.delete(key);
        entry.taught.delete(key);
      }
    }
  }

  /** Records what GET /v1/me said about creates of `kind` as where creates of
   *  `key` land, for as long as that answer is fresh, when the region map holds
   *  a host for that region (seed or GET /v1/regions) and nothing is learned
   *  for `key` already. A region the map does not know teaches nothing: the
   *  create goes as before, and its answer teaches. */
  landedFromCreateRegion(caller: string, kind: CreateRegionKind, key: string): void {
    const entry = this.createRegions.get(caller);
    const region = entry?.[kind];
    const left = entry ? entry.until - regionalRuntime.now() : 0;
    if (!entry || !region || left <= 0 || !this.regions.has(region) || this.landedRegion(key) !== null) return;
    this.landed(key, { region }, left);
    entry.taught.set(key, kind);
  }

  /** Drops what GET /v1/me said about creates of `kind` for `caller` (a learned
   *  create was refused for its region), and what a later answer of the same
   *  round would say; the read is not repeated within its TTL. */
  forgetCreateRegion(caller: string, kind: CreateRegionKind): void {
    const entry = this.createRegions.get(caller);
    if (!entry) return;
    delete entry[kind];
    entry.refused.add(kind);
  }

  private usable(host: string | undefined): string {
    return host && host !== this.home && !this.isDown(host) ? host : this.home;
  }

  private setRegion(region: string, host: string): void {
    const o = regionalHost(this.home, host);
    if (o) this.regions.set(region, o);
  }

  /** Whether the map holds a host other than the default one: only then can
   *  GET /v1/me's create regions steer a create (CREATE REGION LOOKUP). */
  holdsRegionalHost(): boolean {
    for (const h of this.regions.values()) if (h !== this.home) return true;
    return false;
  }

  /** Whether `host` is one of the map's regional hosts (seed or GET /v1/regions). */
  holdsHost(host: string): boolean {
    for (const h of this.regions.values()) if (h === host) return true;
    return false;
  }

  private learnRow(row: unknown): void {
    if (!row || typeof row !== 'object') return;
    const { id, region, api_url: told } = row as { id?: unknown; region?: unknown; api_url?: unknown };
    if (typeof id !== 'string' || !ROUTED_ID.test(id)) return;
    // The row's api_url picks among the hosts the map already holds; a host
    // the map does not hold is never used.
    const fromRow = typeof told === 'string' ? pinnableOrigin(this.home, told) : null;
    const host = fromRow !== null && (fromRow === this.home || this.holdsHost(fromRow)) ? fromRow
      : typeof region === 'string' && region ? this.regions.get(region) : undefined;
    if (!host) return;
    this.ids.delete(id);
    if (host === this.home) return;
    this.ids.set(id, host);
    if (this.ids.size > MAX_REMEMBERED) this.ids.delete(this.ids.keys().next().value as string);
  }
}

const shared = new Map<string, RegionalRoutes>();

/** The routes of a client of `apiUrl`, or null when regional routing is off
 *  for it: on for the hosted API (`hosted`), or for any URL with
 *  `option: true`; off with `option: false` or an `env` of 0/false/off/no. */
export function regionalRoutesFor(apiUrl: string, hosted: string, option: boolean | undefined, env: string | undefined): RegionalRoutes | null {
  if (option === false || /^(0|false|off|no)$/i.test((env ?? '').trim())) return null;
  if (option !== true && apiUrl !== hosted) return null;
  let routes = shared.get(apiUrl);
  if (!routes) {
    routes = new RegionalRoutes(apiUrl, apiUrl === hosted ? KNOWN_REGIONAL_HOSTS : {});
    shared.set(apiUrl, routes);
  }
  return routes;
}

/** Tests only: forget every learned route. */
export function __resetRegionalRoutes(): void { shared.clear(); }
