// Reads the trace batches an OpenTelemetry SDK sends: OTLP over HTTP, as
// protobuf or as JSON.
//
// The bytes are whatever a tenant's VM chose to send, and they are read on a
// thread that has the telemetry of every other app to do too. So the cost depends
// on nothing but their number, which is bounded, and it is given back every SLICE_MS:
//   - gzip is undone on zlib's own threads, and stops at MAX_UNPACKED;
//   - a span is read field by field, up to MAX_FIELDS of them. What is over a
//     limit is stepped over and never becomes a string;
//   - a batch is MAX_PARTS parts at most, so a few bytes that unpack to a
//     million empty spans end early;
//   - JSON cannot be parsed in slices, so a JSON batch is held to MAX_JSON.
//
// A batch that is not OTLP is refused whole (Unreadable). A span that is, but
// that cannot be kept, is left out and counted, as the protocol wants it said.
// Who sent it is not read here: nothing in a batch says whose it is.
import { setImmediate } from 'node:timers/promises';
import { gunzip } from 'node:zlib';

/** Most bytes of a batch as it is sent, and once it is unpacked. */
export const MAX_SENT = 512 * 1024;
export const MAX_UNPACKED = 2 * 1024 * 1024;
const MAX_JSON = 512 * 1024;
const MAX_SPANS = 1000;
/** Most spans, and lists of them, looked at. */
const MAX_PARTS = 10_000;
/** Of one span. An event has as many attributes as a span at most. */
const MAX_ATTRIBUTES = 64, MAX_EVENTS = 32;
/** Most characters kept of a name, and of a value or a message. */
export const NAME_LENGTH = 128, VALUE_LENGTH = 1024;
/**
 * What is read of each is this much longer, for whoever keeps it to cut (clip)
 * once credentials are masked: one that goes over the end is still whole then,
 * or a whole piece of it, which is how redact.ts looks for a longer one.
 */
const SPARE = 64;
const MAX_NAME = NAME_LENGTH + SPARE, MAX_VALUE = VALUE_LENGTH + SPARE;
/** Most protobuf fields read for one span, nested ones too. An SDK at its own defaults stays under a third of it. */
const MAX_FIELDS = 10_000;
/** Deepest value kept in an attribute, and deepest JSON looked at. */
const MAX_DEPTH = 4, MAX_JSON_DEPTH = 32;
/** A span that ended longer ago, or later from now, has a clock nobody can place on a page. */
const OLDEST_MS = 24 * 3600_000, NEWEST_MS = 10 * 60_000;
const SLICE_MS = 2;

const KINDS = ['internal', 'internal', 'server', 'client', 'producer', 'consumer'] as const;
export type SpanKind = (typeof KINDS)[number];

export type Span = {
  /** Lowercase hex. `parentId` is '' for a span that has none. */
  traceId: string; spanId: string; parentId: string;
  name: string; kind: SpanKind;
  /** Microseconds, since 1970 and long. */
  startUs: number; durationUs: number;
  error: boolean; message: string;
  /** The first span of something the app was asked to do, in this app (see isEntry). */
  entry: boolean;
  attributes: Record<string, string>;
  events: { atUs: number; name: string; attributes: Record<string, string> }[];
};
/** `why`: the reason for the first span that was left out. */
export type Batch = { spans: Span[]; rejected: number; why: string };

/** The batch as a whole cannot be read. Sending it again does not help. */
export class Unreadable extends Error {
  constructor(public status: 400 | 413, message: string) { super(message); }
}
const broken = () => new Unreadable(400, 'the batch is not valid OTLP');

/** The batch a gzip body holds. It is never unpacked past the limit. */
export function unpack(body: Uint8Array): Promise<Uint8Array> {
  return new Promise((resolve, reject) => gunzip(body, { maxOutputLength: MAX_UNPACKED }, (e, out) => {
    if (!e) resolve(out);
    else if ((e as NodeJS.ErrnoException).code === 'ERR_BUFFER_TOO_LARGE') reject(new Unreadable(413, `a batch can be ${MAX_UNPACKED / 1024 ** 2} MiB at most, unpacked`));
    else reject(new Unreadable(400, 'the body is not valid gzip'));
  }));
}

/** The spans of an unpacked batch. */
export async function readTraces(batch: Uint8Array, format: 'protobuf' | 'json', now = Date.now()): Promise<Batch> {
  const out: Batch = { spans: [], rejected: 0, why: '' };
  let since = performance.now(), parts = 0;
  const pause = async () => {
    if (performance.now() - since < SLICE_MS) return;
    await setImmediate();
    since = performance.now();
  };
  for (const read of format === 'json' ? jsonSpans(batch) : protobufSpans(batch)) {
    if (++parts > MAX_PARTS) throw new Unreadable(413, `a batch can have ${MAX_PARTS} parts at most`);
    if (read) {
      const span = out.spans.length < MAX_SPANS ? spanOf(read(), now) : `a batch can hold ${MAX_SPANS} spans at most`;
      if (typeof span !== 'string') out.spans.push(span);
      else { out.rejected++; out.why ||= span; }
    }
    await pause();
  }
  return out;
}

/** A span as either format has it, already within the limits. */
type Raw = {
  traceId: string; spanId: string; parentId: string; name: string; kind: number; flags: number;
  /** 0 where it has none, or one that cannot be a time. */
  startNs: bigint; endNs: bigint; code: number; message: string;
  attributes: Record<string, string>; events: { atNs: bigint; name: string; attributes: Record<string, string> }[];
};
const blank = (): Raw => ({ traceId: '', spanId: '', parentId: '', name: '', kind: 0, flags: 0, startNs: 0n, endNs: 0n, code: 0, message: '', attributes: {}, events: [] });
/** Reads the next span, or says why it cannot be kept. */
type Reader = () => Raw | string;

const hasId = (id: string, digits: number) => id.length === digits && /[^0]/.test(id);
const micros = (ns: bigint) => Number(ns / 1000n);

/** The span to keep, or why it cannot be. */
function spanOf(raw: Raw | string, now: number): Span | string {
  if (typeof raw === 'string') return raw;
  const { traceId, spanId, name, message, attributes } = raw;
  if (!hasId(traceId, 32) || !hasId(spanId, 16)) return 'a span has no valid trace id or span id';
  if (!raw.startNs || !raw.endNs) return 'a span has no valid start or end time';
  const startUs = micros(raw.startNs), endUs = Math.max(startUs, micros(raw.endNs));
  if (startUs < (now - OLDEST_MS) * 1000 || endUs > (now + NEWEST_MS) * 1000) return 'a span is more than a day old, or its clock is ahead';
  const parentId = hasId(raw.parentId, 16) ? raw.parentId : '';
  return {
    traceId, spanId, parentId, name, message, attributes,
    kind: KINDS[raw.kind] ?? 'internal', startUs, durationUs: endUs - startUs,
    error: raw.code === 2, entry: isEntry(raw, parentId),
    events: raw.events.filter((e) => e.atNs).map((e) => ({ atUs: micros(e.atNs), name: e.name, attributes: e.attributes })),
  };
}

/** Bits of a span's flags: whether the SDK says where the parent is, and that it is in another process. */
const PARENT_KNOWN = 0x100, PARENT_REMOTE = 0x200;
/**
 * Whether this is where the app was asked to do something. A visitor's own
 * trace can begin before the app, so a parent does not rule it out: it may be
 * in their browser. Nor does having none decide it: a stock SDK sends every
 * connection the app opens on its own as a trace of one span.
 */
function isEntry({ kind, flags }: Raw, parentId: string): boolean {
  if (KINDS[kind] !== 'server' && KINDS[kind] !== 'consumer') return false;
  return !parentId || !(flags & PARENT_KNOWN) || (flags & PARENT_REMOTE) !== 0;
}

/** Cut to `max` characters, none of them half of a pair: a store refuses a whole insert for one. */
export const clip = (s: string, max: number): string => (s.length > max ? s.slice(0, max) : s).toWellFormed();
/** A value as one line of text: a list or a map as JSON. */
const asText = (v: unknown): string => clip(typeof v === 'object' ? JSON.stringify(v) : String(v), MAX_VALUE);
/** An integer in a list or a map, which JSON can hold only up to 2^53. */
const inJson = (n: bigint) => (Number.isSafeInteger(Number(n)) ? Number(n) : String(n));
const TOO_DEEP = '…';

// ── protobuf ────────────────────────────────────────────────────────────────

/** A span with more fields than any SDK sends. */
class TooManyFields extends Error {}

/** Walks the fields of a message. Each knows where it ends, so one that is not wanted costs nothing. */
class Fields {
  /** The field last read: its number and wire type as the bytes have them, and where its value is. */
  tag = 0; from = 0; to = 0;
  private at = 0;
  private left = Infinity;
  private view: DataView;
  constructor(private b: Buffer) { this.view = new DataView(b.buffer, b.byteOffset, b.length); }

  /** Every field between `from` and `to`. The value of the one it is at may be walked meanwhile. */
  walk(from: number, to: number, visit: () => void): void {
    this.at = from;
    while (this.next(to)) { const end = this.to; visit(); this.at = end; }
  }
  /** The same, for a caller that pauses. */
  *each(from: number, to: number): Generator<void> {
    this.at = from;
    while (this.next(to)) { const end = this.to; yield; this.at = end; }
  }
  /** Step to the field at the place reached, before `end`. False: there is none left. */
  private next(end: number): boolean {
    if (this.at >= end) return false;
    if (--this.left < 0) throw new TooManyFields();
    this.tag = this.varint(end);
    if (this.tag < 8 || this.tag > 0xffffffff) throw broken();
    const wire = this.tag & 7;
    const size = wire === 2 ? this.varint(end) : wire === 1 ? 8 : wire === 5 ? 4 : 0;
    this.from = this.at;
    if (wire === 0) this.varint(end);
    else if (wire === 3 || wire === 4 || wire > 5 || size > end - this.at) throw broken();
    this.at = this.to = this.at + size;
    return true;
  }
  /** `read` may step over MAX_FIELDS fields. Null: there were more. */
  within<T>(read: () => T): T | null {
    this.left = MAX_FIELDS;
    try { return read(); }
    catch (e) { if (e instanceof TooManyFields) return null; throw e; }
    finally { this.left = Infinity; }
  }

  private varint(end: number): number {
    let n = 0;
    for (let i = 0, unit = 1; i < 10; i++, unit *= 128) {
      if (this.at >= end) throw broken();
      const byte = this.b[this.at++]!;
      if (i === 9 && byte > 1) break; // past 64 bits
      n += (byte & 127) * unit;
      if (byte < 128) return n;
    }
    throw broken();
  }

  // The value of the field last read.
  int(): bigint {
    let n = 0n;
    for (let i = this.to - 1; i >= this.from; i--) n = (n << 7n) | BigInt(this.b[i]! & 127);
    return BigInt.asIntN(64, n);
  }
  small(): number { return Number(BigInt.asIntN(32, this.int())); }
  fixed32(): number { return this.view.getUint32(this.from, true); }
  fixed64(): bigint { return this.view.getBigUint64(this.from, true); }
  double(): number { return this.view.getFloat64(this.from, true); }
  /** A character takes four bytes at most, so no more than that is decoded. */
  text(max: number): string { return clip(this.b.toString('utf8', this.from, Math.min(this.to, this.from + max * 4)), max); }
  hex(digits: number): string { return this.to - this.from === digits / 2 ? this.b.toString('hex', this.from, this.to) : ''; }
  base64(max: number): string { return this.b.toString('base64', this.from, Math.min(this.to, this.from + max)); }
}

// A tag is `field number << 3 | wire type`. Matched whole, a known field in
// another wire type is one we do not know, as every protobuf reader has it.
const field = (no: number, wire: 0 | 1 | 2 | 5) => (no << 3) | wire;
const RESOURCE_SPANS = field(1, 2), SCOPE_SPANS = field(2, 2), SPANS = field(2, 2);
const SPAN = {
  traceId: field(1, 2), spanId: field(2, 2), parentId: field(4, 2), name: field(5, 2), kind: field(6, 0),
  start: field(7, 1), end: field(8, 1), attribute: field(9, 2), event: field(11, 2), status: field(15, 2), flags: field(16, 5),
};
const STATUS = { message: field(2, 2), code: field(3, 0) };
const EVENT = { at: field(1, 1), name: field(2, 2), attribute: field(3, 2) };
const PAIR = { key: field(1, 2), value: field(2, 2) };
const VALUE = { string: field(1, 2), bool: field(2, 0), int: field(3, 0), double: field(4, 1), list: field(5, 2), map: field(6, 2), bytes: field(7, 2) };
const ITEM = field(1, 2);

/** A reader for each span of the batch, and null for every other field, so the caller can pause there too. */
function* protobufSpans(batch: Uint8Array): Generator<Reader | null> {
  const f = new Fields(Buffer.from(batch.buffer, batch.byteOffset, batch.byteLength));
  for (const _ of f.each(0, batch.length)) {
    yield null;
    if (f.tag === RESOURCE_SPANS) for (const _ of f.each(f.from, f.to)) {
      yield null;
      if (f.tag === SCOPE_SPANS) for (const _ of f.each(f.from, f.to)) {
        const { from, to } = f;
        yield f.tag === SPANS ? () => f.within(() => protobufSpan(f, from, to)) ?? 'a span has too many fields' : null;
      }
    }
  }
}

function protobufSpan(f: Fields, from: number, to: number): Raw {
  const s = blank();
  const attributes = new Map<string, string>();
  f.walk(from, to, () => {
    switch (f.tag) {
      case SPAN.traceId: s.traceId = f.hex(32); break;
      case SPAN.spanId: s.spanId = f.hex(16); break;
      case SPAN.parentId: s.parentId = f.hex(16); break;
      case SPAN.name: s.name = f.text(MAX_NAME); break;
      case SPAN.kind: s.kind = f.small(); break;
      case SPAN.flags: s.flags = f.fixed32(); break;
      case SPAN.start: s.startNs = f.fixed64(); break;
      case SPAN.end: s.endNs = f.fixed64(); break;
      case SPAN.attribute: addPair(f, attributes); break;
      case SPAN.status:
        f.walk(f.from, f.to, () => {
          if (f.tag === STATUS.message) s.message = f.text(MAX_VALUE);
          else if (f.tag === STATUS.code) s.code = f.small();
        });
        break;
      case SPAN.event: if (s.events.length < MAX_EVENTS) s.events.push(protobufEvent(f)); break;
    }
  });
  s.attributes = Object.fromEntries(attributes);
  return s;
}

function protobufEvent(f: Fields): Raw['events'][number] {
  const attributes = new Map<string, string>();
  let atNs = 0n, name = '';
  f.walk(f.from, f.to, () => {
    if (f.tag === EVENT.at) atNs = f.fixed64();
    else if (f.tag === EVENT.name) name = f.text(MAX_NAME);
    else if (f.tag === EVENT.attribute) addPair(f, attributes);
  });
  return { atNs, name, attributes: Object.fromEntries(attributes) };
}

function addPair(f: Fields, to: Map<string, string>): void {
  if (to.size >= MAX_ATTRIBUTES) return;
  const [key, value] = protobufPair(f, 0);
  if (key) to.set(key, asText(value));
}
function protobufPair(f: Fields, depth: number): [string, unknown] {
  let key = '', value: unknown = '';
  f.walk(f.from, f.to, () => {
    if (f.tag === PAIR.key) key = f.text(MAX_NAME);
    else if (f.tag === PAIR.value) value = protobufValue(f, depth);
  });
  return [key, value];
}
function protobufValue(f: Fields, depth: number): unknown {
  let v: unknown = '';
  f.walk(f.from, f.to, () => {
    switch (f.tag) {
      case VALUE.string: v = f.text(MAX_VALUE); break;
      case VALUE.bool: v = f.int() !== 0n; break;
      case VALUE.int: v = depth ? inJson(f.int()) : f.int(); break;
      case VALUE.double: v = f.double(); break;
      case VALUE.bytes: v = f.base64(MAX_VALUE); break;
      case VALUE.list: case VALUE.map: {
        if (depth >= MAX_DEPTH) { v = TOO_DEEP; break; }
        const map = f.tag === VALUE.map, items: unknown[] = [];
        f.walk(f.from, f.to, () => {
          if (f.tag === ITEM && items.length < MAX_ATTRIBUTES) items.push(map ? protobufPair(f, depth + 1) : protobufValue(f, depth + 1));
        });
        v = map ? Object.fromEntries(items as [string, unknown][]) : items;
      }
    }
  });
  return v;
}

// ── JSON ────────────────────────────────────────────────────────────────────

const listOf = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const objectOf = (v: unknown): Record<string, unknown> => (v && typeof v === 'object' ? v as Record<string, unknown> : {});
const textOf = (v: unknown, max: number): string => (typeof v === 'string' ? clip(v, max) : '');
/** An integer, which OTLP's JSON has as text, or 0 for one outside of `min` to `max`. */
function integerOf(v: unknown, min = -(2n ** 63n), max = 2n ** 63n - 1n): bigint {
  if (typeof v === 'string' ? !/^-?\d{1,20}$/.test(v) : !Number.isInteger(v)) return 0n;
  const n = BigInt(v as string);
  return n >= min && n <= max ? n : 0n;
}
const timeOf = (v: unknown): bigint => integerOf(v, 0n, 2n ** 64n - 1n);
/** A double. JSON has no number for the last three. */
const doubleOf = (v: unknown): number | '' => (typeof v === 'number' || (typeof v === 'string' && /^(-?\d+(\.\d+)?([eE][+-]?\d+)?|NaN|-?Infinity)$/.test(v)) ? Number(v) : '');
const hexOf = (v: unknown, digits: number): string => (typeof v === 'string' && v.length === digits && /^[0-9a-f]+$/i.test(v) ? v.toLowerCase() : '');

/** Whether the JSON is nested deeper than any batch. The parser takes far longer over such text than over any other. */
function isTooDeep(json: Uint8Array): boolean {
  let depth = 0, quoted = false;
  for (let i = 0; i < json.length; i++) {
    const c = json[i];
    if (quoted) { if (c === 0x5c) i++; else if (c === 0x22) quoted = false; }
    else if (c === 0x22) quoted = true;
    else if (c === 0x7b || c === 0x5b) { if (++depth > MAX_JSON_DEPTH) return true; }
    else if (c === 0x7d || c === 0x5d) depth--;
  }
  return false;
}

function* jsonSpans(batch: Uint8Array): Generator<Reader | null> {
  if (batch.length > MAX_JSON) throw new Unreadable(413, `a JSON batch can be ${MAX_JSON / 1024} KiB at most, unpacked; send protobuf`);
  if (isTooDeep(batch)) throw broken();
  let body: unknown;
  try { body = JSON.parse(new TextDecoder().decode(batch)); } catch { throw broken(); }
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw broken();
  for (const resource of listOf(objectOf(body).resourceSpans)) {
    yield null;
    for (const scope of listOf(objectOf(resource).scopeSpans)) {
      yield null;
      for (const span of listOf(objectOf(scope).spans)) yield () => jsonSpan(objectOf(span));
    }
  }
}

function jsonSpan(s: Record<string, unknown>): Raw {
  const status = objectOf(s.status);
  return {
    traceId: hexOf(s.traceId, 32), spanId: hexOf(s.spanId, 16), parentId: hexOf(s.parentSpanId, 16),
    name: textOf(s.name, MAX_NAME), kind: Number(integerOf(s.kind)), flags: Number(integerOf(s.flags)),
    startNs: timeOf(s.startTimeUnixNano), endNs: timeOf(s.endTimeUnixNano),
    code: Number(integerOf(status.code)), message: textOf(status.message, MAX_VALUE),
    attributes: jsonPairs(s.attributes),
    events: listOf(s.events).slice(0, MAX_EVENTS).map(objectOf).map((e) => (
      { atNs: timeOf(e.timeUnixNano), name: textOf(e.name, MAX_NAME), attributes: jsonPairs(e.attributes) })),
  };
}
const jsonPairs = (pairs: unknown): Record<string, string> => Object.fromEntries(listOf(pairs).slice(0, MAX_ATTRIBUTES)
  .map((p) => jsonPair(p, 0)).filter(([k]) => k).map(([k, v]) => [k, asText(v)]));
function jsonPair(pair: unknown, depth: number): [string, unknown] {
  const p = objectOf(pair);
  return [textOf(p.key, MAX_NAME), jsonValue(objectOf(p.value), depth)];
}
function jsonValue(v: Record<string, unknown>, depth: number): unknown {
  if ('stringValue' in v) return textOf(v.stringValue, MAX_VALUE);
  if ('bytesValue' in v) return textOf(v.bytesValue, MAX_VALUE);
  if ('boolValue' in v) return v.boolValue === true;
  if ('intValue' in v) return depth ? inJson(integerOf(v.intValue)) : integerOf(v.intValue);
  if ('doubleValue' in v) return doubleOf(v.doubleValue);
  if (!('arrayValue' in v) && !('kvlistValue' in v)) return '';
  if (depth >= MAX_DEPTH) return TOO_DEEP;
  const items = listOf(objectOf(v.arrayValue ?? v.kvlistValue).values).slice(0, MAX_ATTRIBUTES);
  return 'kvlistValue' in v
    ? Object.fromEntries(items.map((i) => jsonPair(i, depth + 1)))
    : items.map((i) => jsonValue(objectOf(i), depth + 1));
}
