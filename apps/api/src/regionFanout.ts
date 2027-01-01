// ONE ENDPOINT, EVERY REGION.
//
// The sandbox index is REGIONAL by design (db/ownership.ts): each control plane
// owns the boxes on its own hosts, so a list served here is a list of what is
// here. That is right for the hot path — it is what keeps a create at 0.9 s
// instead of 4 s — and wrong for anything that has to show a customer or an
// operator the whole picture. The dashboard hits one origin; from that origin,
// `GET /v1/sandboxes` returned zero US sandboxes while the US region was
// happily running them.
//
// The money does NOT need this. Credit accounts, invoices, orders, spend
// limits and the ledger are global tables, and regional metering settles into
// them exactly once through billing_settlement_outbox. An org's balance and its
// period usage are already one number in one place, whatever region burned it.
//
// So the gap is the index, and this is the aggregator for it: ask every other
// region the same question in parallel, merge, and say plainly which regions
// answered. No new storage, no replication lag, no second source of truth to
// reconcile — one extra round trip (~90 ms EU↔US), paid only by organizations
// enabled for multiple regions or callers requesting all regions explicitly.
//
// WHY FORWARD THE CALLER'S OWN CREDENTIAL, again: same reasoning as
// crossRegionProxy.ts. The target authenticates it exactly as it would a direct
// request, so there is no new trust primitive and no signing key to leak. A
// credential revoked between hops is rejected by the target, which is correct.
//
// LOOPS: every fanned request carries the same header crossRegionProxy uses, and
// a request that arrives carrying it is served locally and never fans out again.

import type { Context } from 'hono';
import { PROXY_HEADER } from './crossRegionProxy';
import { listRegions, apiOriginForRegion, myDatacenters, publicRegionForDatacenter } from './regions';
import { PT_REGION } from './cpRegion';
import { orgGrantedRegions, orgMayUseRegion } from './config';
import { isCrossOrgActor } from './api/_helpers';

/** How long a sibling region gets to answer before it is reported unreachable. */
const FANOUT_TIMEOUT_MS = Math.max(500, parseInt(process.env.PT_FANOUT_TIMEOUT_MS ?? '3000') || 3000);

export type RegionReply = {
  region: string;
  ok: boolean;
  rows: unknown[];
  error?: string;
};

/** The public regions this control plane is NOT serving. */
export function siblingRegions(): string[] {
  const mine = publicRegionForDatacenter(PT_REGION) ?? PT_REGION;
  return listRegions().map((r) => r.key).filter((key) => key && key !== mine);
}

/** True when the caller asked for every region and this request may fan out. */
export function wantsAllRegions(c: Context): boolean {
  if (c.req.header(PROXY_HEADER) === '1') return false;      // we ARE the fan-out target
  const v = (c.req.query('regions') ?? '').trim().toLowerCase();
  return v === 'all' || v === '*';
}

/**
 * Ask every sibling region the same request, in parallel.
 *
 * Returns one entry per region — including the failures, which the caller is
 * expected to surface rather than swallow: a list that silently drops a region
 * is indistinguishable from a region with nothing in it, and that is exactly
 * the confusion this aggregator exists to end.
 */
export async function fanOut(c: Context, pickRows: (body: any) => unknown[], regions = siblingRegions(),
  options: { query?: Record<string, string>; timeoutMs?: number; path?: string } = {}): Promise<RegionReply[]> {
  if (regions.length === 0) return [];
  const auth = c.req.header('authorization');
  const cookie = c.req.header('cookie');
  const url = new URL(c.req.url);

  return Promise.all(regions.map(async (region): Promise<RegionReply> => {
    const origin = apiOriginForRegion(region);
    // `path`: ask the sibling another route than this request's (its query is not carried).
    const target = new URL(options.path ?? url.pathname + url.search, origin);
    target.searchParams.delete('regions');                   // the target answers for itself
    for (const [key, value] of Object.entries(options.query ?? {})) target.searchParams.set(key, value);
    const ctl = new AbortController();
    const timeoutMs = options.timeoutMs ?? FANOUT_TIMEOUT_MS;
    const timer = setTimeout(() => ctl.abort(), timeoutMs);
    try {
      const res = await fetch(target.toString(), {
        method: 'GET',
        redirect: 'manual',
        headers: {
          ...(auth ? { authorization: auth } : {}),
          ...(cookie ? { cookie } : {}),
          [PROXY_HEADER]: '1',
          accept: 'application/json',
        },
        signal: ctl.signal,
      });
      if (!res.ok) {
        await res.body?.cancel();
        return { region, ok: false, rows: [], error: `${res.status}` };
      }
      const body = await res.json();
      return { region, ok: true, rows: pickRows(body) };
    } catch (e: any) {
      const why = e?.name === 'AbortError' ? `no answer in ${timeoutMs}ms` : String(e?.message ?? e).slice(0, 120);
      return { region, ok: false, rows: [], error: why };
    } finally {
      clearTimeout(timer);
    }
  }));
}

/**
 * Merge local rows with every region's, newest first, trimmed to `limit`.
 *
 * `unavailable` is the point of the return shape: a caller rendering a fleet
 * view must be able to say "and us-east did not answer" instead of quietly
 * showing a smaller world.
 */
export function mergeRows<T extends Record<string, any>>(
  local: T[], replies: RegionReply[], opts: { limit?: number; sortKey?: string } = {},
): { rows: T[]; unavailable: Array<{ region: string; error: string }> } {
  const sortKey = opts.sortKey ?? 'created_at';
  const seen = new Set<string>();
  const all: T[] = [];
  for (const r of [...local, ...replies.flatMap((x) => x.rows as T[])]) {
    const id = typeof r?.id === 'string' ? r.id : null;
    if (id) {
      if (seen.has(id)) continue;
      seen.add(id);
    }
    all.push(r);
  }
  // Local Drizzle rows contain Dates; JSON peer rows contain ISO strings.
  const sortValue = (row: T) => row?.[sortKey] instanceof Date ? row[sortKey].toISOString() : String(row?.[sortKey] ?? '');
  all.sort((a, b) => sortValue(b).localeCompare(sortValue(a))
    || String(b?.id ?? '').localeCompare(String(a?.id ?? '')));
  const rows = typeof opts.limit === 'number' ? all.slice(0, opts.limit) : all;
  const unavailable = replies.filter((r) => !r.ok).map((r) => ({ region: r.region, error: r.error ?? 'unknown' }));
  return { rows, unavailable };
}

/** Is this deployment multi-region at all? Single-region fleets never fan out. */
export function fanoutPossible(): boolean {
  return myDatacenters() !== null && siblingRegions().length > 0;
}

/** Unified listing is automatic for opted-in multi-region organizations.
 * Existing EU-only callers make no peer request. Explicit regions=all still
 * permits discovering owned resources after a placement grant is revoked.
 */
export function sandboxListPeers(c: Context): string[] {
  if (c.req.header(PROXY_HEADER) === '1' || process.env.PT_REGIONAL_API !== '1' || !fanoutPossible()) return [];
  if (wantsAllRegions(c)) return siblingRegions();
  if (c.req.query('regions')) return [];
  const auth = c.get('auth');
  if (!orgGrantedRegions(auth?.orgId).some(r => r !== (process.env.PT_HOME_REGION ?? 'eu-west'))) return [];
  return siblingRegions().filter(r => orgMayUseRegion(auth?.orgId, r));
}

type RegionalPageReply = RegionReply & { total?: number };
/** A global offset applies AFTER the merge, never separately to each region.
 * Collect each sorted prefix in bounded pages under one peer deadline. Counts
 * come from the remote query's total, not the number of rows in its first page.
 *
 * `name`: the request's own ?name=. A region on a release from before that filter lists every sandbox, so one row of
 * another name means none of its answer was filtered. A name is unique in an org's region, so two rows are enough to see it.
 */
export async function regionalSandboxPages(c: Context, regions: string[], prefix: number, name?: string): Promise<RegionalPageReply[]> {
  if (name !== undefined) prefix = Math.max(prefix, 2);
  return Promise.all(regions.map(async region => {
    const deadline = Date.now() + FANOUT_TIMEOUT_MS;
    const rows: unknown[] = [];
    let total = 0;
    while (rows.length < prefix) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) return { region, ok: false, rows: [], error: 'regional page deadline' };
      const pageLimit = Math.min(200, prefix - rows.length);
      const [reply] = await fanOut(c, body => {
        if (!body || !Array.isArray(body.rows) || body.rows.length > pageLimit || !body.rows.every((r: any) => r && typeof r.id === 'string')
          || !Number.isSafeInteger(body.total) || body.total < 0 || typeof body.has_more !== 'boolean') {
          throw new Error('invalid regional sandbox page');
        }
        if (name !== undefined && body.rows.some((r: any) => r.name !== name)) throw new Error('this region does not filter by name yet');
        return [body];
      }, [region], { query: { paginated: 'true', limit: String(pageLimit), offset: String(rows.length) }, timeoutMs: remaining });
      if (!reply.ok) return reply;
      const page = reply.rows[0] as { rows: unknown[]; total: number; has_more: boolean };
      total = page.total;
      rows.push(...page.rows);
      if (!page.has_more) break;
      if (!page.rows.length) return { region, ok: false, rows: [], error: 'non-progressing regional page' };
    }
    return { region, ok: true, rows, total };
  }));
}

// /v1/regions is small, caller-independent (region key, label, a GPU boolean —
// deliberately no counts) and hit often, so the cross-region hop is cached for
// a few seconds rather than paid per request. Only a SUCCESSFUL answer is
// cached: one caller presenting a credential the sibling rejects must not blank
// the picker for everyone else until the entry expires.
const SIBLING_REGIONS_TTL_MS = 10_000;
// A sibling that keeps refusing (a credential it does not accept, a region that
// is down) would otherwise be re-dialled on EVERY request, because only a good
// answer was being cached — measured at ~0.5 s per call on us-east while EU
// rejected an ops token. So a failure is cached too, briefly: the tax is capped
// at one dial per window, and a working credential repopulates within it. The
// cost of the short window is that the picker can miss a region for a moment,
// which is the same thing a caller already sees when a sibling is slow.
export const SIBLING_REGIONS_FAIL_TTL_MS = 2_000;
let siblingRegionsCache: { at: number; rows: any[]; ok: boolean; regionsKey: string } | null = null;

export async function mergeSiblingRegions(c: any, mine: any[]): Promise<any[]> {
  if (c.req.header(PROXY_HEADER) === '1') return mine;   // we ARE the fan-out target
  if (!fanoutPossible()) return mine;
  // ASK ONLY FOR REGIONS THIS CALLER IS ENTITLED TO.
  //
  // This was behind flags.region_picker_fanout because the picker could only
  // offer what the create would then refuse — crossRegionProxy covered the
  // per-sandbox routes and not the create. The create now forwards to the region
  // that owns it, so the premise for that flag is gone and the real gate is the
  // per-org grant.
  //
  // The grant is checked BEFORE the hop, not after. Fanning out and filtering
  // the answer would send this caller's own credential to a region their
  // organisation has no grant for, and pay a cross-region round trip to learn
  // something already known locally. An org with no sibling grant never leaves
  // this control plane.
  const auth = c.get?.('auth');
  // Home is implicitly granted even when this request arrives at a non-home
  // CP. An override containing only ['us-east'] must not hide EU on the US API.
  const wanted = siblingRegions().filter(r => isCrossOrgActor(auth) || orgMayUseRegion(auth?.orgId, r));
  if (wanted.length === 0) return mine;
  const regionsKey = wanted.slice().sort().join(',');
  let theirs: any[] | null = null;
  const ttl = siblingRegionsCache?.ok ? SIBLING_REGIONS_TTL_MS : SIBLING_REGIONS_FAIL_TTL_MS;
  if (siblingRegionsCache?.regionsKey === regionsKey && Date.now() - siblingRegionsCache.at < ttl) {
    theirs = siblingRegionsCache.rows;
  } else {
    const replies = await fanOut(c, (body: any) => (Array.isArray(body) ? body : []), wanted);
    const ok = replies.every((r) => r.ok);
    theirs = replies.filter((r) => r.ok).flatMap((r) => r.rows as any[]);
    siblingRegionsCache = { at: Date.now(), rows: theirs, ok, regionsKey };
  }
  const seen = new Set(mine.map((r) => r.region));
  for (const row of theirs) {
    if (!row || typeof row.region !== 'string' || seen.has(row.region)) continue;
    seen.add(row.region);
    mine.push(row);
  }
  return mine;
}

/** Tests only: forget the cached sibling answer. */
export function __resetSiblingRegionsCacheForTests(): void { siblingRegionsCache = null; }
