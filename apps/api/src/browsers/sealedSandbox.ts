// A browser that holds a sealed profile's state (browsers.sealed_at, browsers/profiles.ts) runs in a
// sandbox whose disk holds that state: Chromium's profile directory, cookies included. The browsers
// API never hands it out, so the sandbox API must not either: every sandbox route that reads,
// writes or copies its disk, or runs code in it, is refused for that sandbox, whatever the key (an
// org admin key and the operator's token included), as a sealed profile's download is.
//
// What stays open is what the browsers service itself sends through the sandbox route (service.ts
// sbxCall): reads, pause and resume, stop and start, delete, and the private exposure of the
// browser's own CDP port. An expose of any browser's sandbox, sealed or not, is the service's alone
// (browserExposeRefusal). Its guest steps (the profile's load and save, the CDP filter, probes) go
// to the guest agent directly (invmAgent.ts), never through these routes.
//
// A browser is known as such by its sandbox's metadata.browser_id, which only the service writes
// (api/sandboxes.ts serviceMetadataOf), so any other sandbox costs nothing here. Its seal is its row's
// sealed_at, or (marked here the first time it is asked) the profile its sandbox started from
// (metadata.browser_profile_id, else the row's profile_id) having been sealed since, or deleted while
// sealed (sealed_profile_tombstones, profiles.ts deleteProfile). That profile's seal is read through
// dbGlobal, never this region's copy of browser_profiles: a region may lag the seal, or hold no copy
// at all, and a profile sealed in another region must mark this region's browsers the first time they
// are asked. This region's own seals mark at once (profiles.ts markBrowsersOf). A seal is never undone,
// so a sealed answer is kept for good in this process; an unsealed one is kept only on a read without
// the sandbox's row (files.ts, the narrow re-expose read), for UNSEALED_TTL_MS.
//
// A mark is not retroactive: what the sandbox API did in a browser's sandbox before it was marked
// (a process started, a file written, an SSH key, an exposure) stays. Every call that reaches the
// guest records the browser as touched (sandbox_touched_at), and a sealed profile never loads into a
// touched browser. A browser created from a sealed profile is marked before its sandbox exists.

import { sql } from 'drizzle-orm';
import { db } from '../db/client';
import { dbGlobal } from '../db/global';

/** The browser's own CDP port (image.ts BROWSER_PORT). */
const BROWSER_CDP_PORT = 3000;
export const PROFILE_SEALED_CODE = 'profile_sealed';

/**
 * A sealed profile's state goes only into a browser with restricted CDP: a full-CDP client reads every
 * cookie (Storage.getCookies, Network.getAllCookies), so a sealed profile in a full-CDP browser would
 * be exported by the first client that asked. A create from a sealed profile that leaves cdp_access out
 * is restricted; one that asks for "full" is refused (400), as are load-profile and save-profile with
 * a browser whose CDP is not restricted (409). browsers.cdp_access is fixed at create.
 */
export const SEALED_NEEDS_RESTRICTED = 'sealed_profile_requires_restricted_cdp';
export const sealedNeedsRestrictedMessage = (what: 'create' | 'load' | 'save' | 'sealed-since' | 'url'): string => ({
  create: 'a browser created from a sealed profile (exportable: false) has restricted CDP: a full-CDP client can read every cookie of the profile. '
    + 'Leave cdp_access out, or set it to "restricted"',
  load: 'a sealed profile (exportable: false) loads only into a browser with restricted CDP: a full-CDP client of this browser could read every cookie '
    + 'of the profile. Create a browser from the profile instead (its CDP is restricted)',
  save: 'only a browser with restricted CDP saves into a sealed profile (exportable: false): a full-CDP client of this browser could read every cookie '
    + 'the profile would hold. Create a browser with cdp_access "restricted" (or from the profile) and save that one',
  url: 'this browser holds a sealed profile\'s state (exportable: false) and its CDP is not restricted: a CDP URL or live link to it would hand out '
    + 'every cookie of the profile, so none is made. Create a browser from the profile instead: its CDP is restricted',
  'sealed-since': 'the profile was sealed (exportable: false) while this browser was being created without restricted CDP, so it was not made. '
    + 'Create it again: a browser from a sealed profile has restricted CDP',
})[what];

interface SealedRoute {
  /** Matched against the path after the router's mount prefix, `/:id/...`. */
  test: RegExp;
  /** Only these methods; every method when absent. */
  methods?: ReadonlyArray<string>;
  /** What the caller tried, in words, for the error. */
  what: string;
}

// Every route here reads, writes or copies the disk, or runs code in the guest. Not here, and so
// open: GET /:id and the list, the control-plane reads (metrics, usage, events, network, children),
// pause, resume, stop, start, restart, archive, resize, migrate, delete, the network policy, and
// expose, which is checked on its body (sealedExposeRefusal): the browser's own CDP port must stay.
const SEALED_ROUTES: ReadonlyArray<SealedRoute> = [
  { test: /^\/[^/]+\/(exec|run-code)$/, what: 'running a command' },
  { test: /^\/[^/]+\/processes(\/|$)/, what: 'running a process' },
  { test: /^\/[^/]+\/schedules(\/|$)/, what: 'scheduling a process' },
  { test: /^\/[^/]+\/terminal(\/|$)/, what: 'an interactive terminal' },
  // Screenshots read the screen and input drives it, through the guest's exec (computer/actions.ts).
  { test: /^\/[^/]+\/computer(\/|$)/, what: 'driving its screen' },
  { test: /^\/[^/]+\/files(\/|$)/, what: 'filesystem access' },
  { test: /^\/[^/]+\/ssh-keys$/, what: 'installing SSH keys' },
  // The env reaches every process the guest starts after it (LD_PRELOAD, NODE_OPTIONS): code, in effect.
  { test: /^\/[^/]+\/env$/, what: 'changing the environment' },
  { test: /^\/[^/]+\/snapshots?(\/|$)/, what: 'snapshots' },
  { test: /^\/[^/]+\/restore$/, what: 'restoring a snapshot onto it' },
  { test: /^\/[^/]+\/(fork|clone)$/, what: 'copying it (fork or clone)' },
  { test: /^\/[^/]+\/(backup|restore-from-backup)$/, what: 'backups' },
  // Operator routes: a guest-staged binary run as PID 1, a guest file read.
  { test: /^\/[^/]+\/agent\/upgrade$/, what: 'upgrading the guest agent' },
  { test: /^\/[^/]+\/logs$/, what: 'reading its log files' },
  // The volume routes (api/volumes.ts): attach, detach, commit, pull, and the layout.
  { test: /^\/[^/]+\/volumes(\/|$)/, methods: ['POST', 'PUT', 'PATCH', 'DELETE'], what: 'attaching volumes' },
  { test: /^\/[^/]+\/layout$/, what: 'mounting volumes' },
];

/** What a request to a sealed browser's sandbox would do, in words, or null when the route stays open. */
export function sealedRouteFor(method: string, path: string): string | null {
  const m = method.toUpperCase();
  for (const r of SEALED_ROUTES) if (r.test.test(path) && (!r.methods || r.methods.includes(m))) return r.what;
  return null;
}

export function sealedRefusal(what: string): { status: 403; body: { error: string; code: typeof PROFILE_SEALED_CODE } } {
  return {
    status: 403,
    body: {
      error: `this sandbox runs a browser that holds a sealed profile's state (exportable: false): ${what} is refused for every key, `
        + 'so that state never leaves it. Use /v1/browsers for this browser.',
      code: PROFILE_SEALED_CODE,
    },
  };
}

/** POST /:id/expose on a sealed browser's sandbox: only the browser's own CDP port, privately, over
 *  http, as the browsers service asks for it. Anything else (Chromium's own DevTools port) is refused. */
export function sealedExposeRefusal(body: { port?: unknown; public?: unknown; protocol?: unknown; direct?: unknown; proxy_protocol?: unknown }) {
  const own = body.port === BROWSER_CDP_PORT && body.public !== true
    && (body.protocol === undefined || body.protocol === 'http') && body.direct !== true && body.proxy_protocol === undefined;
  return own ? null : sealedRefusal('exposing a port other than the browser\'s own CDP port, privately');
}

/** A browser's sandbox refuses every expose but the browsers service's own (browserExposeRefusal). */
export const BROWSER_EXPOSE_REFUSED = 'browser_sandbox_expose_refused';

/**
 * POST /:id/expose on a browser's sandbox (metadata.browser_id, which only the browsers service writes):
 * refused for every key, an admin's included, unless it is the browsers service's own call for that
 * browser (its in-process request names the browser in service metadata, api/sandboxes.ts
 * serviceMetadataOf, which no HTTP request can carry). A browser's ports are reached through
 * /v1/browsers (CDP URLs, live links), which check what an expose would skip: a restricted browser's
 * CDP port is handed out only once its filter is in and proven, and only while its guest runs the
 * current filter and policy (service.ts keepRestrictedCurrent); and no other port of its guest is
 * opened. Null when the expose may go on. A sandbox tagged browser_id before the key was reserved,
 * with no browser of that id in its org, is no browser's: one indexed read, for a tagged sandbox only.
 */
export async function browserExposeRefusal(
  sbx: { orgId: string; metadata: unknown }, service: { browser_id: string } | null,
): Promise<{ status: 403; body: { error: string; code: typeof BROWSER_EXPOSE_REFUSED } } | null> {
  const m = sbx.metadata as Record<string, unknown> | null | undefined;
  const browserId = m && typeof m === 'object' ? m.browser_id : undefined;
  if (typeof browserId !== 'string' || service?.browser_id === browserId) return null;
  const rows = await db.execute(sql`SELECT 1 AS one FROM browsers WHERE id = ${browserId} AND org_id = ${sbx.orgId} LIMIT 1`) as unknown as unknown[];
  if (!rows.length) return null;
  return {
    status: 403,
    body: {
      error: `this sandbox runs browser ${browserId}: its ports are not exposed through the sandbox API. `
        + `Ask for its CDP URL (POST /v1/browsers/${browserId}/cdp-url) or a live link instead`,
      code: BROWSER_EXPOSE_REFUSED,
    },
  };
}

/** What a check that marks a full-CDP browser sealed calls: service.ts cutSealedFullCdp, which registers
 *  itself (this module cannot load the service). */
let fullCdpSealed: ((orgId: string, sandboxId: string) => Promise<void>) | null = null;
export function whenFullCdpSealed(fn: (orgId: string, sandboxId: string) => Promise<void>): void { fullCdpSealed = fn; }

const sealedSandboxes = new Set<string>();
/** Browsers' sandboxes this process has seen touched (sandbox_touched_at set): never written again. */
const touchedSandboxes = new Set<string>();
/** Without the row's metadata (the narrow re-expose read, about 10 a second on prod), an unsealed
 *  answer is kept for this long, so a re-expose costs no read; a later seal is honoured after it. */
const UNSEALED_TTL_MS = 5_000;
const unsealedUntil = new Map<string, number>();
const keep = <T>(set: Set<T>, v: T) => { if (set.size >= 100_000) set.clear(); set.add(v); };

/**
 * Whether this sandbox runs a browser that holds a sealed profile's state. `metadata`: the sandbox
 * row's, already read by the caller (a sandbox that is no browser's then costs nothing); left out,
 * one read here, and an unsealed answer is kept UNSEALED_TTL_MS.
 *
 * The browser is found by the id its sandbox was created with (metadata.browser_id, which the create
 * writes, while the browser's row, marked or not, already exists), so its sandbox is covered from its
 * first moment, before the create answers and the row records it; else by the sandbox the row records.
 *
 * `touch`: the caller is about to let a call reach the guest (sealedRouteFor, an expose of another
 * port). An unsealed browser is recorded as touched (browsers.sandbox_touched_at) in the same statement
 * that checks it is still unsealed, so a seal and a touch never both win: a sealed profile never loads
 * into a browser something else already reached (profiles.ts).
 */
export async function browserSandboxSealed(sandboxId: string, metadata?: unknown, opts: { touch?: boolean } = {}): Promise<boolean> {
  if (sealedSandboxes.has(sandboxId)) return true;
  if (metadata !== undefined && !(metadata && typeof metadata === 'object' && typeof (metadata as Record<string, unknown>).browser_id === 'string')) return false;
  if (metadata === undefined && !opts.touch && (unsealedUntil.get(sandboxId) ?? 0) > Date.now()) return false;
  const rows = await db.execute(sql`
    SELECT b.id, b.org_id, b.sealed_at IS NOT NULL AS marked, COALESCE(s.metadata ->> 'browser_profile_id', b.profile_id) AS profile_id
      FROM sandboxes s
      JOIN browsers b ON b.org_id = s.org_id AND (b.id = s.metadata ->> 'browser_id' OR b.sandbox_id = s.id)
     WHERE s.id = ${sandboxId}
     ORDER BY (b.id = s.metadata ->> 'browser_id') DESC NULLS LAST
     LIMIT 1`) as unknown as { id: string; org_id: string; marked: boolean; profile_id: string | null }[];
  const r = rows[0];
  if (r && (r.marked || (r.profile_id && await profileSealedOrGone(r.org_id, r.profile_id)))) {
    // Its profile was sealed after it started: marked now, for good. One with full CDP has its URLs
    // cut off at once (service.ts cutSealedFullCdp), the first time only.
    if (!r.marked) {
      const [m] = await db.execute(sql`UPDATE browsers SET sealed_at = now() WHERE id = ${r.id} AND sealed_at IS NULL
        RETURNING org_id, sandbox_id, cdp_access`) as unknown as { org_id: string; sandbox_id: string | null; cdp_access: string | null }[];
      if (m && m.cdp_access !== 'restricted' && fullCdpSealed) await fullCdpSealed(m.org_id, m.sandbox_id ?? sandboxId).catch(() => {});
    }
    keep(sealedSandboxes, sandboxId);
    return true;
  }
  if (r && opts.touch && !touchedSandboxes.has(sandboxId)) {
    const touched = await db.execute(sql`
      UPDATE browsers SET sandbox_touched_at = COALESCE(sandbox_touched_at, now()) WHERE id = ${r.id} AND sealed_at IS NULL
      RETURNING id`) as unknown as { id: string }[];
    // Sealed between the read and the touch: refused.
    if (!touched.length) { keep(sealedSandboxes, sandboxId); return true; }
    keep(touchedSandboxes, sandboxId);
  }
  if (metadata === undefined && !opts.touch) {
    if (unsealedUntil.size >= 100_000) unsealedUntil.clear();
    unsealedUntil.set(sandboxId, Date.now() + UNSEALED_TTL_MS);
  }
  return false;
}

/** Whether this profile of the org is sealed, or was sealed when it was deleted (sealed_profile_tombstones):
 *  one read of the global database, whichever region asks. */
async function profileSealedOrGone(orgId: string, profileId: string): Promise<boolean> {
  const [r] = await dbGlobal.execute(sql`
    SELECT EXISTS (SELECT 1 FROM browser_profiles WHERE id = ${profileId} AND org_id = ${orgId} AND NOT exportable)
        OR EXISTS (SELECT 1 FROM sealed_profile_tombstones WHERE profile_id = ${profileId} AND org_id = ${orgId}) AS sealed`) as unknown as { sealed: boolean }[];
  return !!r?.sealed;
}

/**
 * Whether a browser holds a sealed profile's state, by its id (ids are unique; an admin key reaches every
 * org's browsers): its row's mark, or what its sandbox says (browserSandboxSealed: its profile sealed since,
 * or deleted while sealed). What a browser's downloads ask (files.ts, through service.ts browserSealed);
 * a save asks the same of the row and the sandbox (profiles.ts browserSealed).
 */
export async function browserSealedById(browserId: string): Promise<boolean> {
  const [b] = await db.execute(sql`
    SELECT org_id, sealed_at IS NOT NULL AS marked, sandbox_id, profile_id FROM browsers WHERE id = ${browserId} LIMIT 1`) as unknown as
    { org_id: string; marked: boolean; sandbox_id: string | null; profile_id: string | null }[];
  if (!b) return false;
  if (b.marked) return true;
  if (b.sandbox_id) return browserSandboxSealed(b.sandbox_id);
  return !!b.profile_id && await profileSealedOrGone(b.org_id, b.profile_id);
}

/** A warm-pool browser's sandbox (browsers/warmPool.ts), by its row's metadata: no caller's until a
 *  create claims it (the claim takes the mark off). Every route that reaches its guest, takes a volume
 *  or opens a terminal answers it 404, as for a sandbox that is not there. */
export function pooledBrowserSandbox(metadata: unknown): boolean {
  const m = metadata as Record<string, unknown> | null | undefined;
  // A warm-pool browser's sandbox (browser_id) or a sandbox warm-pool fill's (pool_key, sandboxPool.ts):
  // platform inventory either way, no caller's until a create claims it.
  return !!m && typeof m === 'object' && m.pool === true && (typeof m.browser_id === 'string' || typeof m.pool_key === 'string');
}

/** A browser was just marked sealed: this process refuses its sandbox's routes at once. */
export function noteSealedSandbox(sandboxId: string | null | undefined): void {
  if (sandboxId) { sealedSandboxes.add(sandboxId); unsealedUntil.delete(sandboxId); }
}
