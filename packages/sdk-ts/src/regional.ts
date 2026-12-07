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
// row, and on each sandbox row. KNOWN_REGIONAL_HOSTS seeds the map for the
// hosted API so that the first create needs no extra round trip; whatever the
// API says replaces the seed. A create naming a region the map does not know
// reads GET /v1/regions first (at most once per REGIONS_TTL_MS).
//
// SAFETY
//   - On only for the hosted API (DEFAULT_API_URL). A client given any other
//     apiUrl keeps every call on it unless it sets `regionalRouting: true`.
//     `regionalRouting: false` or PLATINUM_REGIONAL_ROUTING=0 turns it off;
//     handles then pin to `api_url` exactly as before (streams and terminals
//     need the owning control plane).
//   - A host receives the bearer only if pinnableOrigin() accepts it.
//   - A call that fails on a regional host is sent to the default host once:
//       a connection that never opened (DNS, refused, unreachable): any call,
//         since nothing reached the server; that host is then skipped for
//         DOWN_MS;
//       a dropped connection, or a 5xx: idempotent calls only;
//       the resource is not there (404 sandbox_not_found / not_found), or a
//         create was refused (any 404, 409 cross_region_in_process): any call,
//         since the regional control plane did nothing; the resource's
//         remembered host is forgotten.
//     A client-side timeout is not sent again elsewhere: its time is spent.

import { PlatinumConnectionError, PlatinumError, PlatinumTimeoutError } from './errors.js';
import { pinnableOrigin } from './origin.js';
import { failedToConnect } from './retry.js';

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

/** Clock, replaceable in tests. Not public API. */
export const regionalRuntime = { now: () => Date.now() };

const IDEMPOTENT = new Set(['GET', 'HEAD', 'OPTIONS', 'DELETE']);
// /v1/sandboxes or /v1/browsers, then an optional id segment and the rest.
const RESOURCE_PATH = /^\/v1\/(sandboxes|browsers)(?:\/([A-Za-z0-9_-]+))?(\/[^?]*)?(?:\?.*)?$/;
// Only these are routed by id: everything else under those collections
// (profiles, credentials, extensions, signing-keys, events, from-snapshot…) is
// global or region-agnostic and never matches.
const ROUTED_ID = /^(sbx|brw)_[A-Za-z0-9]+$/;
// The 404 codes that say the sandbox or browser itself is not on this control
// plane. Others (path_not_found, process_not_found, snapshot_not_found…) are
// answers about something inside a resource the host does serve.
const RESOURCE_MISSING = new Set(['sandbox_not_found', 'browser_not_found', 'not_found']);

export type RegionalFailure = 'unreachable' | 'missing' | 'failed';

/** Whether a call that failed on a regional host goes to the default host,
 *  and what the failure says: `unreachable` (skip the host for a while),
 *  `missing` (forget where the resource lives), `failed` (just this call).
 *  null: the failure stands. `create` marks a POST that creates. */
export function regionalFallback(e: unknown, method: string, create = false): RegionalFailure | null {
  if (!(e instanceof PlatinumError) || e instanceof PlatinumTimeoutError) return null;
  const idempotent = IDEMPOTENT.has(method.toUpperCase());
  if (e instanceof PlatinumConnectionError) {
    if (/aborted by caller/.test(e.message)) return null;
    if (failedToConnect(e)) return 'unreachable';
    return idempotent ? 'failed' : null;
  }
  if (e.status === 404 && (create || !e.code || RESOURCE_MISSING.has(e.code))) return 'missing';
  if (e.status === 409 && e.code === 'cross_region_in_process') return 'missing';
  if (e.status >= 500 && idempotent) return 'failed';
  return null;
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

  /** Whether a create naming `region` should read GET /v1/regions first. */
  needsRegions(region: string): boolean {
    return !this.regions.has(region) && regionalRuntime.now() - this.regionsReadAt >= REGIONS_TTL_MS;
  }

  /** Reads the region map once, however many callers ask at the same time.
   *  A failed read counts as a read: the map keeps what it had. */
  async readRegions(read: () => Promise<unknown>): Promise<void> {
    if (!this.regionsRead) {
      this.regionsReadAt = regionalRuntime.now();
      this.regionsRead = read().then(() => undefined, () => undefined).finally(() => { this.regionsRead = null; });
    }
    await this.regionsRead;
  }

  /** Learns where resources and regions live from an answer to `path`. */
  learn(path: string, answer: unknown): void {
    const p = path.split('?')[0];
    if (p === '/v1/regions') {
      if (!Array.isArray(answer)) return;
      for (const row of answer) {
        if (row && typeof row === 'object' && typeof row.region === 'string' && typeof row.api_url === 'string') {
          this.setRegion(row.region, row.api_url);
        }
      }
      return;
    }
    if (!RESOURCE_PATH.test(p)) return;
    const rows: unknown[] = Array.isArray(answer) ? answer
      : answer && typeof answer === 'object' && Array.isArray((answer as { rows?: unknown }).rows) ? (answer as { rows: unknown[] }).rows
      : [answer];
    for (const row of rows) this.learnRow(row);
  }

  /** After a call failed on `host`: what to remember about it. */
  failed(host: string, path: string, why: RegionalFailure): void {
    if (why === 'unreachable') this.down.set(host, regionalRuntime.now() + DOWN_MS);
    if (why === 'missing') {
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

  private usable(host: string | undefined): string {
    return host && host !== this.home && !this.isDown(host) ? host : this.home;
  }

  private setRegion(region: string, host: string): void {
    const o = pinnableOrigin(this.home, host);
    if (o) this.regions.set(region, o);
  }

  private learnRow(row: unknown): void {
    if (!row || typeof row !== 'object') return;
    const { id, region, api_url: told } = row as { id?: unknown; region?: unknown; api_url?: unknown };
    if (typeof id !== 'string' || !ROUTED_ID.test(id)) return;
    const named = typeof region === 'string' && region ? region : null;
    const fromRow = typeof told === 'string' ? pinnableOrigin(this.home, told) : null;
    // The row's own api_url is the server's answer for its region too.
    if (fromRow && named) this.regions.set(named, fromRow);
    const host = fromRow ?? (named ? this.regions.get(named) : undefined);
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
