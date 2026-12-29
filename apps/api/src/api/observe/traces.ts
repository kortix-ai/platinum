// GET /v1/apps/:id/traces: the requests an app served, as its own OpenTelemetry
// SDK tells of them. The newest first or the slowest, a page at a time.
import { z } from 'zod';
import { liveRelease } from '../../apps/deploys';
import { NOT_SHOWN } from '../../apps/log';
import type { AppRow } from '../../apps/state';
import { keptTo } from '../../telemetry/sampling';
import { query } from '../../telemetry/store';
import { appSecrets } from '../apps';
import { RANGE, rangeOf } from './logFilters';
import { holdsSecret, redactLines } from './logs';
import { ReleaseZ, VmZ, cursorZ, isoOf, keptSince, nextDay, observe, sealCursor } from './read';

const MIN = 60_000, DAY = 24 * 60 * MIN;

export type TraceRow = {
  /** Its trace's id. One trace can hold several requests of an app: each has a `t` of its own. */
  id: string;
  t: string;
  /** Its own span, or of a partial one the first step that is here: what to open the trace at. */
  span: string;
  /** Null, as `route`, `status` and `ms`, while it is not known. */
  name: string | null;
  route: string | null;
  status: number | null;
  ms: number | null;
  error: boolean;
  spans: number;
  vm: string;
  release: number;
  /** Steps of the trace are here and no request of it is: that is not over, or its VM ended first. Of a trace, not of a request. */
  partial: boolean;
  /** Spans were left out while its own came in, and some of them can have been its own. */
  incomplete: boolean;
};
export type TraceList = {
  traces: TraceRow[];
  older: string | null;
  kept_since: string;
  /** When spans were left out, one for each day that was used up. */
  capped: { since: string; until: string }[];
  /** When a busy app's traces were not all kept, but one in `one_of`, and whole. */
  sampled: { since: string; until: string; one_of: number }[];
  routes: string[];
  /** Whether what the app runs now was told where to send its traces. */
  sends: boolean;
};

type Row = { at_us: number; trace: string; span: string; title: string; way: string; answer: number; took: number; failed: boolean; vm: string; release_seq: number; open_still: boolean };
type Beside = { what: 'trace' | 'route' | 'capped' | 'sampled'; of: string; n: number; first_s: number; last_s: number; left_out: number };

const Us = z.number().int().min(0).max(8.64e18);
const Ms = z.number().int().min(0).max(8.64e15);
/** Where a page ended: how long the last request took (for the slowest first), when it began, and which it was. */
const Older = z.strictObject({ s: Ms, u: Ms, o: z.enum(['new', 'slow']), p: z.tuple([z.number().int().min(0), Us, z.string().max(32), z.string().max(16)]) });

// These files load each other, and which is first is not theirs to say: what is made of the others' parts waits.
const makeList = () => z.strictObject({
  ...RANGE,
  min_ms: z.string().regex(/^\d{1,8}$/, 'milliseconds').transform(Number).optional(),
  errors: z.enum(['true', 'false']).optional(),
  route: z.string().min(1).max(256).regex(/^[^\0]*$/, 'no NUL characters').optional(),
  vm: VmZ.optional(),
  release: ReleaseZ.optional(),
  sort: z.enum(['new', 'slow']).default('new'),
  limit: z.string().regex(/^\d{1,3}$/).transform(Number).pipe(z.number().int().min(1).max(100)).default(50),
  cursor: cursorZ(Older).optional(),
});
type List = z.infer<ReturnType<typeof makeList>>;
let List: ReturnType<typeof makeList> | undefined;

/** When the spans that began in a time range can have come, and nothing from before what is kept. */
export const receivedIn = (since: number, until: number, kept: number) =>
  ({ received_from: new Date(Math.max(kept, since - 10 * MIN)), received_until: new Date(until + DAY + MIN) });

/** Everything of an app that is kept: what belongs to one trace is counted here, in the list and in the trace. */
export const keptIn = (kept: number, now: number) => ({ kept_from: new Date(kept), kept_until: new Date(now + MIN) });

/** Can a trace have lost spans that came with those that are here? `leftOut`: how strictly some were left out then (queries/traces.ts). */
export const incomplete = (trace: string, leftOut: number): boolean => leftOut > keptTo(trace);

/** A time with its microseconds: two requests of one trace can begin in the same millisecond. */
const isoOfUs = (us: number): string => `${isoOf(Math.floor(us / 1000)).slice(0, -1)}${String(us % 1000).padStart(3, '0')}Z`;

/** `texts` without the secrets the app has now; those it had when they were stored are gone already. */
export const withoutSecrets = (texts: string[], secrets: string[] | null): string[] =>
  (secrets ? redactLines(texts.map((t) => t.replaceAll('\n', ' ')), secrets) : texts.map((t) => (t ? NOT_SHOWN.trim() : '')));

async function list(app: AppRow, p: List, signal: AbortSignal): Promise<TraceList> {
  const now = Date.now(), kept = keptSince('traces', now);
  const { since, until } = p.cursor ? { since: Math.max(p.cursor.s, kept), until: Math.min(p.cursor.u, now) } : rangeOf(p, now);
  const secrets = appSecrets(app, await liveRelease(app)), sort = p.cursor?.o ?? p.sort;
  const of = { app: app.id, since: new Date(since), until: new Date(until), ...receivedIn(since, until, kept), ...keptIn(kept, now) };
  const [took, us, trace, span] = p.cursor?.p ?? [Number.MAX_SAFE_INTEGER, until * 1000 + 1, '', ''];
  let rows: Row[] = [], beside: Beside[] = [];
  // A route that holds a secret does not reach the store, and is answered like any other that it has no request of.
  const route = holdsSecret(p.route ?? '', secrets) ? crypto.randomUUID() : p.route ?? '';
  if (since < until) {
    rows = await query<Row>(app.orgId, sort === 'slow' ? 'traces_slow' : 'traces_new', {
      ...of, vm: p.vm ?? '', release: p.release ?? 0, route, min_us: (p.min_ms ?? 0) * 1000, errors: p.errors === 'true' ? 1 : 0,
      at_us: us, at_trace: trace, at_span: span, limit: p.limit + 1,
      // Neither its route nor how long it takes is known yet.
      ...(sort === 'slow' ? { at_took: took } : { with_open: p.route || p.min_ms ? 0 : 1 }),
    }, { signal });
  }
  const page = rows.slice(0, p.limit), last = page.at(-1);
  // One after the other: whoever has this page open asks for more than it.
  if (last || !p.cursor) {
    beside = await query<Beside>(app.orgId, 'traces_beside', {
      ...of, ids: [...new Set(page.map((r) => r.trace))], first: p.cursor ? 0 : 1,
      // So there are never more than a few dozen of them.
      join_s: Math.ceil(Math.max(5 * MIN, (until - since) / 50) / 1000),
    }, { signal });
  }
  const whole = new Map(beside.filter((b) => b.what === 'trace').map((b) => [b.of, b])), routes = beside.filter((b) => b.what === 'route').map((b) => b.of);
  const said = withoutSecrets([...page.map((r) => r.title), ...page.map((r) => r.way), ...routes], secrets);
  return {
    traces: page.map((r, i) => ({
      id: r.trace, t: isoOfUs(r.at_us), span: r.span, name: r.open_still ? null : said[i]!, route: r.way ? said[page.length + i]! : null, status: r.answer || null, ms: r.open_still ? null : r.took / 1000,
      error: r.failed, spans: whole.get(r.trace)?.n ?? 1, vm: r.vm, release: r.release_seq, partial: r.open_still, incomplete: incomplete(r.trace, whole.get(r.trace)?.left_out ?? 0),
    })),
    older: rows.length > page.length && last ? sealCursor({ s: since, u: until, o: sort, p: [last.took, last.at_us, last.trace, last.span] } satisfies z.infer<typeof Older>) : null,
    kept_since: isoOf(kept),
    // What is over a day's limit is left out until the day ends.
    capped: beside.filter((b) => b.what === 'capped').map((b) => ({ since: isoOf(Math.max(b.first_s * 1000, since)), until: isoOf(nextDay(b.first_s * 1000)) })).sort((a, b) => (a.since < b.since ? -1 : 1)),
    sampled: beside.filter((b) => b.what === 'sampled').map((b) => ({ since: isoOf(Math.max(b.first_s * 1000, since)), until: isoOf(Math.min(b.last_s * 1000 + MIN, until)), one_of: b.n })).sort((a, b) => (a.since < b.since ? -1 : 1)),
    // One that is not shown as it is stored cannot be asked for.
    routes: secrets ? routes.filter((r, i) => said[2 * page.length + i] === r) : [],
    // Nothing gives an app's VMs an address for traces yet.
    sends: false,
  };
}

export async function tracesList(c: any): Promise<Response> {
  return observe(c, (app, signal) => list(app, (List ??= makeList()).parse(c.req.query()), signal));
}
