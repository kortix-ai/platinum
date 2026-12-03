// GET /v1/browsers: what a list may ask for, and how pages from several regions become one.
//
// A page is a keyset page over (created_at DESC, id DESC): `limit` rows (1-100, default 50)
// after the position the `cursor` names (cursor.ts), with `has_more` and the `next_cursor` for
// the page after it. `offset` still works for callers written before the cursor (a legacy
// path, refused together with a cursor).
//
// Filters are typed parameters, every one a condition of the SQL that pages:
//   status          live statuses, `failed`, `deleted`, or the groups `active` (the default:
//                   every live status), `ended` (failed and deleted) and `all`; comma
//                   separated or repeated
//   profile_id      browsers started from that saved profile
//   created_after   RFC 3339, inclusive
//   created_before  RFC 3339, exclusive
//   metadata[k]=v   owner tags (metadata.ts)
//
// `total` is the count of every row the filters match. It is cheap for a list of live browsers
// (the default): those rows are few by construction and indexed apart (browsers_org_active_idx),
// so such a list always carries it. A list that reaches into ended browsers counts them only
// when asked (`include=total`): counting the whole retained history on every page is the cost
// the cursor exists to avoid. The legacy offset path always carries it, as before.

import { createHash } from 'node:crypto';
import { metadataFilter, type Metadata } from './metadata';
import { readCursor, type Position } from './cursor';

export const LIST_LIMIT_DEFAULT = 50;
export const LIST_LIMIT_MAX = 100;

/** Statuses a list can tell apart. `unresponsive` is not one: only a get asks Chromium. */
export const LIVE_STATUSES = ['starting', 'running', 'pausing', 'paused', 'resuming'] as const;
export const ENDED_STATUSES = ['failed', 'deleted'] as const;
export type ListStatus = (typeof LIVE_STATUSES)[number] | (typeof ENDED_STATUSES)[number];
const GROUPS: Record<string, readonly ListStatus[]> = {
  active: LIVE_STATUSES, ended: ENDED_STATUSES, all: [...LIVE_STATUSES, ...ENDED_STATUSES],
};
const ALL_STATUSES = GROUPS.all;

export type ListFilter = {
  statuses: ListStatus[];
  profileId: string | null;
  createdAfter: string | null;
  createdBefore: string | null;
  metadata: Metadata;
};

export type ListQuery = {
  limit: number;
  /** Legacy paging; null on a keyset request. */
  offset: number | null;
  /** The cursor's position; null on a first page. */
  after: Position | null;
  filter: ListFilter;
  /** Whether the answer carries `total`. */
  total: boolean;
  /** The org and the filters, as a cursor is bound to them. */
  hash: string;
};

type Refusal = { error: string; code: string };
const refuse = (error: string, code = 'bad_request'): Refusal => ({ error, code });

/** Only live statuses: the rows are the active set, and `ended_at IS NULL` holds for each. */
export const liveOnly = (statuses: readonly ListStatus[]) => statuses.every((s) => (LIVE_STATUSES as readonly string[]).includes(s));
/** Every status: no status condition at all. */
export const everyStatus = (statuses: readonly ListStatus[]) => ALL_STATUSES.every((s) => statuses.includes(s));

const RFC3339 = /^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,9})?)?(?:Z|[+-]\d{2}:\d{2}))?$/i;

function one(queries: Record<string, string[]>, name: string): string | undefined | Refusal {
  const v = queries[name];
  if (!v || !v.length) return undefined;
  if (v.length > 1) return refuse(`${name}: give one value`);
  return v[0];
}
const isRefusal = (v: unknown): v is Refusal => typeof v === 'object' && v !== null && 'error' in v;

function instant(name: string, v: string | undefined): string | null | Refusal {
  if (v === undefined) return null;
  const ms = RFC3339.test(v) ? Date.parse(v) : NaN;
  if (!Number.isFinite(ms)) return refuse(`${name}: an RFC 3339 time such as 2026-12-01T00:00:00Z`);
  return new Date(ms).toISOString();
}

/** The hash a cursor carries: the caller's org and every filter, in one canonical order. */
export function filterHash(orgId: string, f: ListFilter): string {
  const canonical = JSON.stringify([
    orgId, [...f.statuses].sort(), f.profileId, f.createdAfter, f.createdBefore,
    Object.entries(f.metadata).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
  ]);
  return createHash('sha256').update(canonical).digest('base64url').slice(0, 22);
}

/** A list's query (Hono's c.req.queries()), checked. Anything malformed is refused, never
 *  ignored: a filter dropped in silence lists rows the caller did not ask for. */
export function parseListQuery(queries: Record<string, string[]>, orgId: string, nowMs = Date.now()): ListQuery | Refusal {
  const rawLimit = one(queries, 'limit');
  if (isRefusal(rawLimit)) return rawLimit;
  let limit = LIST_LIMIT_DEFAULT;
  if (rawLimit !== undefined) {
    if (!/^\d+$/.test(rawLimit) || Number(rawLimit) < 1) return refuse(`limit: an integer from 1 to ${LIST_LIMIT_MAX}`);
    // Larger values are served at the cap (AIP-158), so a caller written for the old 200 still pages.
    limit = Math.min(Number(rawLimit), LIST_LIMIT_MAX);
  }

  const rawOffset = one(queries, 'offset');
  if (isRefusal(rawOffset)) return rawOffset;
  let offset: number | null = null;
  if (rawOffset !== undefined) {
    if (!/^\d+$/.test(rawOffset) || !Number.isSafeInteger(Number(rawOffset))) return refuse('offset: a whole number');
    offset = Number(rawOffset);
  }

  const statuses = new Set<ListStatus>();
  for (const raw of queries.status ?? []) {
    for (const part of raw.split(',')) {
      const s = part.trim().toLowerCase();
      if (!s) continue;
      if (s === 'unresponsive') return refuse('status: a list does not ask Chromium, so it never reports unresponsive; GET /v1/browsers/:id does');
      const group = GROUPS[s] ?? ((ALL_STATUSES as readonly string[]).includes(s) ? [s as ListStatus] : null);
      if (!group) return refuse(`status: ${part.trim()} is not one of ${[...ALL_STATUSES, 'active', 'ended', 'all'].join(', ')}`);
      for (const g of group) statuses.add(g);
    }
  }

  const profileId = one(queries, 'profile_id');
  if (isRefusal(profileId)) return profileId;
  if (profileId !== undefined && (profileId.length < 1 || profileId.length > 64)) return refuse('profile_id: 1-64 characters');

  const after = one(queries, 'created_after');
  if (isRefusal(after)) return after;
  const before = one(queries, 'created_before');
  if (isRefusal(before)) return before;
  const createdAfter = instant('created_after', after);
  if (isRefusal(createdAfter)) return createdAfter;
  const createdBefore = instant('created_before', before);
  if (isRefusal(createdBefore)) return createdBefore;

  const meta = metadataFilter(queries);
  if ('error' in meta) return refuse(meta.error);

  let total = false;
  for (const raw of queries.include ?? []) {
    for (const part of raw.split(',')) {
      const s = part.trim();
      if (!s) continue;
      if (s !== 'total') return refuse(`include: ${s} is not one of total`);
      total = true;
    }
  }

  const filter: ListFilter = {
    statuses: statuses.size ? ALL_STATUSES.filter((s) => statuses.has(s)) : [...LIVE_STATUSES],
    profileId: profileId ?? null, createdAfter, createdBefore, metadata: meta.match,
  };
  const hash = filterHash(orgId, filter);

  const rawCursor = one(queries, 'cursor');
  if (isRefusal(rawCursor)) return rawCursor;
  let pos: Position | null = null;
  if (rawCursor !== undefined) {
    if (offset !== null) return refuse('cursor and offset: give one; the cursor carries its own position');
    const read = readCursor(rawCursor, hash, nowMs);
    if ('error' in read) return refuse(read.error, 'invalid_cursor');
    pos = read.pos;
  }

  return { limit, offset, after: pos, filter, total: total || offset !== null || liveOnly(filter.statuses), hash };
}

/** The rows a list merges: what every region's page carries, local rows included. */
export type PageRow = { id: string; created_at: string };

/** Newest first, the order every region's SQL uses: created_at, then id, both descending. */
export function byKeyDesc(a: PageRow, b: PageRow): number {
  return a.created_at < b.created_at ? 1 : a.created_at > b.created_at ? -1 : a.id < b.id ? 1 : a.id > b.id ? -1 : 0;
}

/**
 * One page out of every region's page for the same position and filters. Each region answered
 * its own first `limit` rows after the position; the whole list's first `limit` are among them,
 * since every region orders by the same key and starts at the same boundary. More follow when a
 * row was left over, or when a region said it had more than it sent and every row it sent was
 * used. The next page's cursor is the last row emitted, wherever it came from.
 */
export function mergePages<T extends PageRow>(pages: { rows: T[]; has_more: boolean }[], limit: number): { rows: T[]; has_more: boolean } {
  const seen = new Set<string>();
  const all: T[] = [];
  for (const p of pages) for (const r of p.rows) if (!seen.has(r.id)) { seen.add(r.id); all.push(r); }
  all.sort(byKeyDesc);
  return { rows: all.slice(0, limit), has_more: all.length > limit || pages.some((p) => p.has_more) };
}
