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
//     of its own: that host. A create that names no region stays on the
//     default host: a regional control plane places such a create in its own
//     region, or refuses it.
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

import { PlatinumConnectionError, PlatinumError, PlatinumTimeoutError } from './errors.js';
import { pinnableOrigin } from './origin.js';
import { failedToConnect, toldToRetry } from './retry.js';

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

/**
 * Where calls go, for every client of one default host in this process:
 * region → host, resource id → host, and the hosts that could not be reached.
 */
export class RegionalRoutes {
  private readonly regions = new Map<string, string>();
  private readonly ids = new Map<string, string>();
  private readonly down = new Map<string, number>();
  private regionsReadAt = Number.NEGATIVE_INFINITY;
  private regionsRead: Promise<void> | null = null;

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

  private usable(host: string | undefined): string {
    return host && host !== this.home && !this.isDown(host) ? host : this.home;
  }

  private setRegion(region: string, host: string): void {
    const o = regionalHost(this.home, host);
    if (o) this.regions.set(region, o);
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
