// The rows of the spans apps send: without the credentials in them, and cut to what is kept of a text. This runs in the
// telemetry process and never in the one that serves visitors: masking alone can take longer than reading a batch.
import { setImmediate } from 'node:timers/promises';
import { NAME_LENGTH, type Span, VALUE_LENGTH } from '../apps/otlp';
import { mark } from '../apps/redact';
import type { SpanRow } from './rows';

/** Credentials are looked for in this much text at a time: one line alone costs much the same. */
const CHUNK = 4 * 1024;
/** The process does the same for every other app's logs and charts: after this long it gets the thread back. */
const SLICE_MS = 2;

/** Whose VM sent it, by our own database, and the secrets its release was given (apps/env.ts releaseSecrets). */
export type Sender = { orgId: string; appId: string; sandboxId: string; release: number; secrets: string[] };

/** A name that says its value is a credential: `http.request.header.authorization`, `db.password`. Not `usage.total_tokens`. */
const CREDENTIAL = /(^|[._-])(authorization|cookie|passw(or)?d|passphrase|secret|(api|access|private)[_-]?key|token|credentials?)$/i;

/** `span` with `f` of each text in it, told how many bytes of it are kept. */
function mapTexts(span: Span, f: (text: string, max: number) => string): Span {
  const all = (of: Record<string, string>) => Object.fromEntries(Object.entries(of).map(([k, v]) => [f(k, NAME_LENGTH), v && CREDENTIAL.test(k) ? '[REDACTED]' : f(v, VALUE_LENGTH)]));
  return {
    ...span, name: f(span.name, NAME_LENGTH), message: f(span.message, VALUE_LENGTH), attributes: all(span.attributes),
    events: span.events.map((e) => ({ atUs: e.atUs, name: f(e.name, NAME_LENGTH), attributes: all(e.attributes) })),
  };
}

/** The first `max` bytes of a text, no character of it cut in half. */
export function clipBytes(s: string, max: number): string {
  if (s.length * 3 <= max) return s;
  const b = Buffer.from(s);
  if (b.length <= max) return s;
  while ((b[max]! & 0xc0) === 0x80) max--;
  return b.toString('utf8', 0, max);
}

/**
 * Every different text of `spans`, and what it is without credentials. They are
 * looked for in many texts at a time. Each stands on a line of its own and after
 * a `?`, as a URL's query is given without one (`url.query`), and its credentials
 * are told by that.
 */
async function masked(spans: Span[], secrets: string[]): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  let chunk: string[] = [], size = 0;
  const finish = () => {
    const m = mark(chunk.map((t) => `?${t}`).join('\n'), secrets);
    let at = 0;
    for (const t of chunk) { out.set(t, m.slice(at + 1, at + 1 + t.length)); at += t.length + 2; }
    chunk = []; size = 0;
  };
  const pause = pauses();
  for (const span of spans) {
    const found: string[] = [];
    mapTexts(span, (t) => { if (t && !out.has(t)) { out.set(t, ''); found.push(t); } return t; });
    for (const t of found) {
      chunk.push(t); size += t.length;
      if (size >= CHUNK) { finish(); await pause(); }
    }
    await pause();
  }
  if (chunk.length) finish();
  return out;
}

const iso = (us: number): string => `${new Date(Math.floor(us / 1000)).toISOString().slice(0, -1)}${String(us % 1000).padStart(3, '0')}Z`;
const httpStatus = (a: Record<string, string>): number => {
  const n = Number(a['http.response.status_code'] ?? a['http.status_code']);
  return Number.isInteger(n) && n >= 100 && n <= 599 ? n : 0;
};

function pauses(): () => Promise<void> {
  let since = performance.now();
  return async () => { if (performance.now() - since > SLICE_MS) { await setImmediate(); since = performance.now(); } };
}

/** `GET /users/:id`, where the framework says which of its routes it was: a path alone can be anything, and any number of them. */
const routeOf = (a: Record<string, string>): string => {
  const route = a['http.route'], method = a['http.request.method'] ?? a['http.method'] ?? '';
  return route ? clipBytes(/^[A-Z]{1,16}$/.test(method) ? `${method} ${route}` : route, 256) : '';
};

/** The rows to store of a sender's spans, in their order. */
export async function spanRows(from: Sender, spans: Span[], now = Date.now()): Promise<SpanRow[]> {
  const texts = await masked(spans, from.secrets), rows: SpanRow[] = [];
  const pause = pauses();
  for (const span of spans) {
    const s = mapTexts(span, (t, max) => t && clipBytes(texts.get(t)!, max));
    rows.push({
      org_id: from.orgId, app_id: from.appId, sandbox_id: from.sandboxId, release: from.release,
      received: new Date(now).toISOString(), started: iso(s.startUs),
      trace_id: s.traceId, span_id: s.spanId, parent_id: s.parentId, entry: s.entry, name: s.name, kind: s.kind,
      duration_us: s.durationUs, error: s.error, message: s.message,
      route: s.entry ? routeOf(s.attributes) : '', status: s.entry ? httpStatus(s.attributes) : 0,
      attributes: s.attributes, events: s.events.length ? JSON.stringify(s.events) : '[]',
    });
    await pause();
  }
  return rows;
}
