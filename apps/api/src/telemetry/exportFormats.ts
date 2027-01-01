// The log lines of apps as another service takes them: OTLP over HTTP as protobuf, or one JSON object a line.
//
// Lines come out in chunks, and in either format chunks put one after the other are one body again: a repeated field of
// protobuf goes on where it stopped, and so does a list of lines. So whoever sends them can join and split bodies without
// reading them.
import { BinaryWriter } from '@bufbuild/protobuf/wire';
import { KiB } from './limits';
import type { LogRow } from './rows';

/** `lines` of them, whole. */
export type Chunk = { bytes: Uint8Array; lines: number };
type Line = LogRow & { id: string; ns: string };
type Format = { type: string; chunk: (app: string, of: LogRow, lines: Line[]) => Uint8Array };

/** A chunk ends with the line that brings its text to this. The text is all but a few hundred bytes of a long line. */
const CHUNK_BYTES = 64 * KiB, CHUNK_LINES = 500;

export const FORMATS = {
  otlp: { type: 'application/x-protobuf', chunk: otlp },
  jsonl: { type: 'application/x-ndjson', chunk: jsonl },
} satisfies Record<string, Format>;
export type LogFormat = keyof typeof FORMATS;

/**
 * Rows, in their order. `nameOf` gives an app's name; `app_id` '' is a line that is of no app.
 *
 * Lines that were read together have one time, and a service that sorts by time would mix them. So each is one nanosecond
 * after the one before it.
 */
export function encode(format: LogFormat, rows: readonly LogRow[], nameOf: (app: string) => string): Chunk[] {
  const out: Chunk[] = [];
  let lines: Line[] = [], size = 0;
  const end = () => { if (lines.length) out.push({ bytes: FORMATS[format].chunk(nameOf(lines[0]!.app_id), lines[0]!, lines), lines: lines.length }); lines = []; size = 0; };
  rows.forEach((r, i) => {
    const of = lines[0];
    if (of && (of.app_id !== r.app_id || of.sandbox_id !== r.sandbox_id || of.release !== r.release)) end();
    lines.push({ ...r, id: idOf(r), ns: `${Date.parse(r.ts)}${String(i % 1_000_000).padStart(6, '0')}` });
    if ((size += r.line.length) >= CHUNK_BYTES || lines.length === CHUNK_LINES) end();
  });
  end();
  return out;
}

/** The same whoever reads the line and however often, so what came twice can be told. */
const idOf = (r: LogRow): string => [r.sandbox_id || r.app_id, r.boot, r.pos, r.event_key].filter((x) => x !== undefined && x !== '').join('/');

const SEVERITY: Record<string, number> = { debug: 5, info: 9, warn: 13, error: 17 };

/** ExportLogsServiceRequest of opentelemetry-proto, and in it one ResourceLogs with one ScopeLogs. */
function otlp(app: string, of: LogRow, lines: Line[]): Uint8Array {
  const w = new BinaryWriter();
  const text = (field: number, s: string) => w.tag(field, 2).string(s);
  // KeyValue { key = 1, value = 2 }, AnyValue { string_value = 1, int_value = 3 }
  const attribute = (field: number, key: string, value: string | number | undefined) => {
    if (!value) return;
    w.tag(field, 2).fork(); text(1, key); w.tag(2, 2).fork();
    if (typeof value === 'number') w.tag(3, 0).int64(value); else text(1, value);
    w.join().join();
  };
  w.tag(1, 2).fork();                               // resource_logs
  w.tag(1, 2).fork();                               // resource
  attribute(1, 'service.name', app);
  attribute(1, 'service.version', of.release ? String(of.release) : '');
  attribute(1, 'service.instance.id', of.sandbox_id);
  attribute(1, 'platinum.app.id', of.app_id);
  w.join();
  w.tag(2, 2).fork();                               // scope_logs
  for (const l of lines) {
    w.tag(2, 2).fork();                             // log_records
    w.tag(1, 1).fixed64(l.ns);                      // time_unix_nano
    const severity = SEVERITY[l.level ?? ''];
    if (severity) { w.tag(2, 0).int32(severity); text(3, l.level!.toUpperCase()); }
    w.tag(5, 2).fork(); text(1, l.line); w.join();  // body
    attribute(6, 'log.record.uid', l.id);
    // Printed by the app, or said by us about it.
    attribute(6, 'platinum.source', l.source);
    attribute(6, 'platinum.cut_bytes', l.cut_bytes);
    if (l.trace_id) w.tag(9, 2).bytes(Buffer.from(l.trace_id, 'hex'));
    w.tag(11, 1).fixed64(l.ns);                     // observed_time_unix_nano
    w.join();
  }
  w.join().join();
  return w.finish();
}

function jsonl(app: string, of: LogRow, lines: Line[]): Uint8Array {
  return Buffer.from(lines.map((l) => `${JSON.stringify({
    timestamp: `${new Date(l.ts).toISOString().slice(0, -1)}${l.ns.slice(-6)}Z`, level: l.level === 'unknown' ? undefined : l.level, message: l.line,
    app, app_id: of.app_id || undefined, release: of.release || undefined, vm: of.sandbox_id || undefined, source: l.source, trace_id: l.trace_id || undefined, cut_bytes: l.cut_bytes || undefined, id: l.id,
  })}\n`).join(''));
}
