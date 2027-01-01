// GET /v1/apps/:id/traces/:trace: every step of one trace that the app's own
// spans tell of, in the order they began.
import { z } from 'zod';
import { liveRelease } from '../../apps/deploys';
import type { AppRow } from '../../apps/state';
import { query } from '../../telemetry/store';
import { appSecrets } from '../apps';
import { keptSince, observe } from './read';
import { incomplete, keptIn, withoutSecrets } from './traces';

const MAX_SPANS = 2_000;
/** The most text of spans in one answer: taking the secrets out of it holds up everyone else here. */
export const ANSWER_MAX = 512 * 1024;

export type SpanOut = {
  id: string;
  /** Null: nothing in this answer called it. */
  parent: string | null;
  name: string;
  kind: 'internal' | 'server' | 'client' | 'producer' | 'consumer';
  /** Since 1970, with a fraction: spans can be microseconds apart. */
  start_ms: number;
  ms: number;
  error: boolean;
  message: string | null;
  attributes: Record<string, string>;
  events: { at_ms: number; name: string; attributes: Record<string, string> }[];
  /** This is a request the app served; the others are steps. */
  entry: boolean;
  vm: string;
  release: number;
};
export type Trace = {
  id: string;
  /** Of all the trace, not only what this answer holds: steps came and no request did. That is not over, or its VM ended first. */
  partial: boolean;
  /** Spans were left out while its own came in, and some of them can have been its own. */
  incomplete: boolean;
  /** There are more spans, or longer ones, than one answer holds. Those from the request asked for on are here first. */
  truncated: boolean;
  spans: SpanOut[];
};

type Row = {
  id: string; caller: string; title: string; sort_of: SpanOut['kind']; at_us: number; took: number; failed: boolean; said: string;
  asked: boolean; vm: string; release_seq: number; attrs: Record<string, string>; happened: string; of_all: number; open_still: boolean; left_out: number;
};
type Texts = { name: string; message: string; attributes: Record<string, string>; events: { atUs: number; name: string; attributes: Record<string, string> }[] };

const TraceZ = z.string().regex(/^[0-9a-f]{32}$/i, 'a trace is 32 hex digits').transform((s) => s.toLowerCase());
const Asked = z.strictObject({ span: z.string().regex(/^[0-9a-f]{16}$/i, 'a span is 16 hex digits').transform((s) => s.toLowerCase()).default('') });

/** Each span's texts without the secrets the app has now, all in one pass: a pass costs the same for one as for all. */
function shown(rows: Row[], secrets: string[] | null): Texts[] {
  const texts: string[] = [];
  const add = (t: string) => { texts.push(t); return t; };
  const walk = (t: Texts, f: (text: string) => string): Texts => {
    const all = (of: Record<string, string>) => Object.fromEntries(Object.entries(of).map(([k, v]) => [f(k), f(v)]));
    return { name: f(t.name), message: f(t.message), attributes: all(t.attributes), events: t.events.map((e) => ({ atUs: e.atUs, name: f(e.name), attributes: all(e.attributes) })) };
  };
  const read = rows.map((r) => ({ name: r.title, message: r.said, attributes: r.attrs, events: JSON.parse(r.happened) as Texts['events'] }));
  for (const t of read) walk(t, add);
  // One that cannot be read: what the app wrote is not shown, only what happened when.
  if (!secrets) { const [none] = withoutSecrets(['x'], null) as [string]; return read.map(() => ({ name: none, message: '', attributes: {}, events: [] })); }
  const clean = withoutSecrets(texts, secrets);
  let i = 0;
  // The text itself where nothing was taken out: it can have more than one line.
  return read.map((t) => walk(t, (was) => { const now = clean[i++]!; return now === was.replaceAll('\n', ' ') ? was : now; }));
}

async function trace(app: AppRow, id: string, span: string, signal: AbortSignal): Promise<Trace | null> {
  const now = Date.now(), kept = keptSince('traces', now);
  const rows = await query<Row>(app.orgId, 'trace_spans', { app: app.id, trace: id, span, ...keptIn(kept, now), limit: MAX_SPANS + 1, max_size: ANSWER_MAX }, { signal });
  const first = rows[0];
  if (!first) return null;
  const here = new Set(rows.map((r) => r.id));
  const texts = shown(rows, appSecrets(app, await liveRelease(app)));
  return {
    id, partial: first.open_still, incomplete: incomplete(id, first.left_out), truncated: rows.length < first.of_all,
    spans: rows.map((r, i) => {
      const t = texts[i]!;
      return {
        id: r.id, parent: here.has(r.caller) && r.caller !== r.id ? r.caller : null, name: t.name, kind: r.sort_of, start_ms: r.at_us / 1000, ms: r.took / 1000, error: r.failed, message: t.message || null,
        attributes: t.attributes, events: t.events.map((e) => ({ at_ms: e.atUs / 1000, name: e.name, attributes: e.attributes })), entry: r.asked, vm: r.vm, release: r.release_seq,
      };
    }),
  };
}

export async function traceRead(c: any): Promise<Response> {
  let missing = false;
  const r = await observe(c, async (app, signal) => {
    const t = await trace(app, TraceZ.parse(c.req.param('trace')), Asked.parse(c.req.query()).span, signal);
    missing = !t;
    return t ?? {};
  });
  // Not `not_found`, which is how a control plane without this route answers.
  return missing ? c.json({ error: 'no trace of this app has this id, or it is not kept any more', code: 'trace_not_found' }, 404) : r;
}
