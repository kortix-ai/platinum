// Reading OpenTelemetry batches: what real SDKs send, and what a hostile VM can.
import { describe, expect, test } from 'bun:test';
import { gzipSync } from 'node:zlib';
import { MAX_UNPACKED, readTraces, unpack, Unreadable, type Span } from './otlp';
import { SDK_BATCHES, SENT_AT } from './otlp.fixture';

const TRACE = '4bf92f3577b34da6a3ce929d0e0e4736', SPAN = '00f067aa0ba902b7';
const NOW = 1_800_000_000_000, ns = (ms: number) => BigInt(ms) * 1_000_000n;

// A protobuf writer that also writes what no SDK would.
type Bytes = Buffer;
const varint = (n: bigint | number): Bytes => {
  const out: number[] = [];
  let v = BigInt.asUintN(64, BigInt(n));
  for (; v > 127n; v >>= 7n) out.push(Number(v & 127n) | 128);
  return Buffer.from([...out, Number(v)]);
};
const len = (no: number, v: Bytes | string): Bytes => { const b = Buffer.from(v as string); return Buffer.concat([varint((no << 3) | 2), varint(b.length), b]); };
const int = (no: number, v: bigint | number): Bytes => Buffer.concat([varint(no << 3), varint(v)]);
const fixed = (no: number, v: bigint): Bytes => { const b = Buffer.alloc(8); b.writeBigUInt64LE(v); return Buffer.concat([varint((no << 3) | 1), b]); };
const all = (...parts: Bytes[]): Bytes => Buffer.concat(parts);
const attr = (key: string, value: Bytes): Bytes => all(len(1, key), len(2, value));
const base = all(len(1, Buffer.from(TRACE, 'hex')), len(2, Buffer.from(SPAN, 'hex')), len(5, 'GET /'), int(6, 2), fixed(7, ns(NOW - 50)), fixed(8, ns(NOW)));
const span = (...more: Bytes[]): Bytes => len(2, all(base, ...more));
const batch = (...spans: Bytes[]): Bytes => len(1, len(2, all(...spans)));
const read = (b: Uint8Array, format: 'protobuf' | 'json' = 'protobuf') => readTraces(b, format, NOW);
const one = async (...more: Bytes[]): Promise<Span> => (await read(batch(span(...more)))).spans[0]!;
const asJson = (...spans: unknown[]) => Buffer.from(JSON.stringify({ resourceSpans: [{ scopeSpans: [{ spans }] }] }));
const jsonSpan = { traceId: TRACE, spanId: SPAN, name: 'GET /', kind: 2, startTimeUnixNano: String(ns(NOW - 50)), endTimeUnixNano: String(ns(NOW)) };
const refused = async (p: Promise<unknown>): Promise<number> => p.then(() => 200, (e) => { if (e instanceof Unreadable) return e.status; throw e; });

describe('what stock SDKs send', () => {
  const sdk = async (name: keyof typeof SDK_BATCHES) => readTraces(await unpack(Buffer.from(SDK_BATCHES[name], 'base64')), name === 'nodeJson' ? 'json' : 'protobuf', SENT_AT);
  const named = (spans: Span[], name: string) => spans.find((s) => s.name === name)!;

  for (const name of ['node', 'nodeJson'] as const) test(`${name}: a request, its steps, and one that failed`, async () => {
    const { spans, rejected } = await sdk(name);
    expect(rejected).toBe(0);
    const user = named(spans, 'GET /users/:id');
    // The visitor's own trace goes on, and the request is still the app's first span in it.
    expect(user).toMatchObject({ traceId: TRACE, parentId: SPAN, kind: 'server', entry: true, error: false });
    expect(user.attributes).toMatchObject({ 'http.route': '/users/:id', 'http.response.status_code': '200' });
    expect(user.durationUs).toBeGreaterThan(5000);
    expect(named(spans, 'load user')).toMatchObject({ traceId: TRACE, entry: false, events: [{ name: 'cache miss', attributes: { key: 'user:7' } }],
      attributes: { 'user.plan': 'pro', 'cache.hit': 'false', 'retry.count': '2', ratio: '0.25', tags: '["a","b"]' } });
    expect(named(spans, 'charge card')).toMatchObject({ error: true, message: 'card declined', events: [{ name: 'exception' }] });
    // A request the app made, and a connection it opened, are nobody asking it for something.
    expect(spans.filter((s) => s.entry).map((s) => s.name).sort()).toEqual(['GET /boom', 'GET /users/:id']);
  });
  test('python', async () => {
    const { spans, rejected } = await sdk('python');
    expect(rejected).toBe(0);
    const [query, request] = spans as [Span, Span];
    expect(request).toMatchObject({ name: 'GET /orders/{id}', kind: 'server', parentId: '', entry: true });
    expect(query).toMatchObject({ name: 'SELECT orders', kind: 'client', parentId: request.spanId, traceId: request.traceId, entry: false, error: true, attributes: { rows: '[1,2,3]', ok: 'true', score: '0.5' } });
    expect(query.events[1]!.attributes['exception.message']).toBe('größer als erlaubt');
  });
  test('go', async () => {
    const { spans, rejected } = await sdk('go');
    expect(rejected).toBe(0);
    expect(spans[1]).toMatchObject({ name: 'POST /pay', entry: true, attributes: { 'http.response.status_code': '502' } });
    expect(spans[0]).toMatchObject({ name: 'send receipt', kind: 'producer', message: 'no broker', attributes: { big: '9007199254740993', f: '1.5', to: '["x","y"]' } });
  });
});

describe('a span', () => {
  test('reads the same from either format', async () => {
    const value = all(len(6, all(len(1, attr('n', int(3, -7))), len(1, attr('l', len(5, len(1, int(2, 1))))))));
    const pb = await one(len(4, Buffer.from(SPAN, 'hex')), len(9, attr('m', value)), len(15, all(len(2, 'no'), int(3, 2))));
    const json = (await read(asJson({ ...jsonSpan, parentSpanId: SPAN.toUpperCase(), status: { code: 2, message: 'no' },
      attributes: [{ key: 'm', value: { kvlistValue: { values: [{ key: 'n', value: { intValue: '-7' } }, { key: 'l', value: { arrayValue: { values: [{ boolValue: true }] } } }] } } }] }), 'json')).spans[0]!;
    expect(json).toEqual(pb);
    expect(pb).toEqual({ traceId: TRACE, spanId: SPAN, parentId: SPAN, name: 'GET /', kind: 'server', startUs: (NOW - 50) * 1000, durationUs: 50_000,
      error: true, message: 'no', entry: true, attributes: { m: '{"n":-7,"l":[true]}' }, events: [] });
  });
  test('is where the app was asked for something unless its SDK says that its parent is here', async () => {
    const parent = len(4, Buffer.from(SPAN, 'hex')), flags = (n: number) => { const b = Buffer.alloc(4); b.writeUInt32LE(n); return all(varint((16 << 3) | 5), b); };
    expect((await one(parent, flags(0x101))).entry).toBe(false);
    expect((await one(parent, flags(0x301))).entry).toBe(true);
    expect((await one(parent)).entry).toBe(true);
    expect((await one(int(6, 3))).entry).toBe(false);
  });
  test('is read so far in each part and no further', async () => {
    const s = await one(len(5, 'n'.repeat(5000)), ...Array.from({ length: 100 }, (_, i) => len(9, attr(`k${i}`, len(1, 'v'.repeat(3000))))),
      ...Array.from({ length: 50 }, () => len(11, all(fixed(1, ns(NOW)), len(2, 'e')))));
    expect(s.name.length).toBe(128 + 64);
    expect(Object.keys(s.attributes).length).toBe(64);
    expect(s.attributes.k0!.length).toBe(1024 + 64);
    expect(s.events.length).toBe(32);
  });
  test('is never cut inside a character, whichever way it is written', async () => {
    const text = `${'a'.repeat(1087)}😀`;
    expect((await one(len(9, attr('k', len(1, text))))).attributes.k!.isWellFormed()).toBe(true);
    const lone = Buffer.from(asJson({ ...jsonSpan, name: 'x', attributes: [{ key: 'k', value: { stringValue: 'HALF' } }] }).toString().replace('HALF', '\\ud83d'));
    expect((await read(lone, 'json')).spans[0]!.attributes.k).toBe('\ufffd');
    expect((await one(len(9, attr('k', len(1, Buffer.from([0xff, 0xfe, 0x41])))))).attributes.k).toBe('\ufffd\ufffdA');
  });
  test('named like a part of every object is only a name', async () => {
    const s = await one(len(9, attr('__proto__', len(1, 'x'))), len(9, attr('constructor', len(1, 'y'))));
    expect(Object.entries(s.attributes)).toEqual([['__proto__', 'x'], ['constructor', 'y']]);
    expect(({} as any).x).toBeUndefined();
  });
  test('without an id, or with a clock that is off, is left out, and the others stay', async () => {
    const at = (start: number, end: number) => len(2, all(base, fixed(7, ns(start)), fixed(8, ns(end))));
    const r = await read(batch(span(), span(len(1, Buffer.alloc(16))), span(len(2, 'short')), at(NOW - 2 * 86_400_000, NOW), at(NOW, NOW + 3600_000), at(0, 0), len(2, Buffer.alloc(0))));
    expect(r.spans.length).toBe(1);
    expect(r.rejected).toBe(6);
    expect(r.why).toBe('a span has no valid trace id or span id');
  });
  test('that ends before it starts took no time', async () => {
    expect((await one(fixed(8, ns(NOW - 90)))).durationUs).toBe(0);
  });
  test('without a time it can be placed by is left out, and so is an event', async () => {
    const bad = [undefined, null, 0, '0', -1, '-1', 1.5, 1e308, '1e18', 'x', '99999999999999999999', {}, []];
    const good = { ...jsonSpan, events: [...bad.map((timeUnixNano) => ({ timeUnixNano, name: 'bad' })), { timeUnixNano: String(ns(NOW)), name: 'good' }] };
    const r = await read(asJson(...bad.map((endTimeUnixNano) => ({ ...jsonSpan, endTimeUnixNano })), ...bad.map((startTimeUnixNano) => ({ ...jsonSpan, startTimeUnixNano })), good), 'json');
    expect([r.spans.length, r.rejected, r.why]).toEqual([1, 2 * bad.length, 'a span has no valid start or end time']);
    expect(r.spans[0]!.events).toEqual([{ atUs: NOW * 1000, name: 'good', attributes: {} }]);
    // Protobuf: none, and one that is not a fixed64.
    const ids = all(len(1, Buffer.from(TRACE, 'hex')), len(2, Buffer.from(SPAN, 'hex')), fixed(7, ns(NOW)));
    expect(await read(batch(len(2, ids), len(2, all(ids, int(8, ns(NOW))))))).toMatchObject({ spans: [], rejected: 2, why: 'a span has no valid start or end time' });
    expect((await one(len(11, len(2, 'no time')), len(11, all(fixed(1, ns(NOW)), len(2, 'good'))))).events.map((e) => e.name)).toEqual(['good']);
  });
});

describe('a batch', () => {
  test('keeps the first 1,000 spans and counts the rest', async () => {
    const r = await read(batch(...Array.from({ length: 1003 }, () => span())));
    expect([r.spans.length, r.rejected, r.why]).toEqual([1000, 3, 'a batch can hold 1000 spans at most']);
  });
  test('of a million parts is refused early', async () => {
    const empty = (tag: number) => Buffer.from(Array.from({ length: 200_000 }, () => [tag, 0]).flat());
    for (const b of [empty(0x0a), len(1, empty(0x12)), batch(empty(0x12))]) expect(await refused(read(b))).toBe(413);
    expect(await refused(read(asJson(...Array.from({ length: 20_000 }, () => 0)), 'json'))).toBe(413);
  });
  test('with nothing in it is fine', async () => {
    expect(await read(Buffer.alloc(0))).toEqual({ spans: [], rejected: 0, why: '' });
    expect(await read(Buffer.from('{}'), 'json')).toEqual({ spans: [], rejected: 0, why: '' });
  });
  test('skips what it does not know, in any wire type', async () => {
    const later = all(int(900, 1), len(901, 'x'), fixed(902, 1n), Buffer.from([...varint((903 << 3) | 5), 1, 2, 3, 4]));
    const r = await read(all(later, len(1, all(later, len(2, all(later, span(later), later)), later))));
    expect(r.spans[0]!.name).toBe('GET /');
    // A known field in another wire type is not that field.
    expect((await one(int(5, 7))).name).toBe('GET /');
  });
  test('that is not protobuf is refused whole', async () => {
    const good = batch(span()), bad = {
      'a length past the end': Buffer.from([0x0a, 0xff, 0xff, 0xff, 0xff, 0x0f]),
      'a length no memory holds': Buffer.from([0x0a, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0x01]),
      'a number that never ends': Buffer.alloc(64, 0xff),
      'a number past 64 bits': Buffer.from('08ffffffffffffffffff02', 'hex'),
      'field 0': Buffer.from([0x00, 0x00]),
      'a field number past 32 bits': Buffer.from('808080801000', 'hex'),
      'a group': Buffer.from([0x0b, 0x0c]),
      'text': Buffer.from('hello, this is not a batch'),
      'an inner length past its message': len(1, Buffer.from([0x12, 0x7f, 0x01])),
      'one cut short': good.subarray(0, good.length - 3),
    };
    for (const [what, b] of Object.entries(bad)) expect([what, await refused(read(b))]).toEqual([what, 400]);
  });
  test('that is not JSON of a batch is refused whole, and wrong types in one are nothing', async () => {
    for (const b of ['', '[]', '1', 'null', '{"resourceSpans":[', `{"a":${'['.repeat(100)}${']'.repeat(100)}}`]) expect([b.slice(0, 20), await refused(read(Buffer.from(b), 'json'))]).toEqual([b.slice(0, 20), 400]);
    const odd = { ...jsonSpan, name: { a: 1 }, kind: '__proto__', parentSpanId: 7, attributes: { length: 1e9 }, events: [null, 3, { timeUnixNano: '1e999' }], status: 'x' };
    expect((await read(asJson(odd, null, 5, []), 'json'))).toMatchObject({ spans: [{ name: '', kind: 'internal', parentId: '', attributes: {} }], rejected: 3 });
    for (const resourceSpans of [null, 'x', { length: 5 }, [null, { scopeSpans: 3 }, { scopeSpans: [{ spans: 'abc' }] }]]) {
      expect((await read(Buffer.from(JSON.stringify({ resourceSpans })), 'json')).spans).toEqual([]);
    }
    expect(await refused(read(Buffer.from(`{"a":"${'x'.repeat(600 * 1024)}"}`), 'json'))).toBe(413);
  });
  test('of JSON with any value in the place of another is read or refused, and never anything else', async () => {
    const whole = JSON.parse((await unpack(Buffer.from(SDK_BATCHES.nodeJson, 'base64'))).toString()) as unknown;
    const odd: unknown[] = [null, true, -1, 1e308, '', 'x', '-Infinity', [], {}, { toString: 0 }, { valueOf: 0, length: -1 }, [[null]], { doubleValue: { toString: 0 } }, { intValue: {} }, { arrayValue: { values: 3 } }, { kvlistValue: { values: [null, {}] } }];
    // One span of it is enough: the others have the same places.
    const seen = new Set<string>(), places: [any, string][] = [];
    const walk = (v: any, path: string): void => {
      if (v && typeof v === 'object') for (const k of Object.keys(v)) {
        const at = `${path}/${Array.isArray(v) ? Math.min(Number(k), 1) : k}`;
        if (!seen.has(at)) { seen.add(at); places.push([v, k]); }
        walk(v[k], at);
      }
    };
    walk(whole, '');
    expect(places.length).toBeGreaterThan(40);
    for (const [of, key] of places) for (const v of odd) {
      const was = of[key];
      of[key] = v;
      expect([200, 400]).toContain(await refused(readTraces(Buffer.from(JSON.stringify(whole)), 'json', SENT_AT)));
      of[key] = was;
    }
    const doubles = [1.5, '2.5', '-1e3', 'NaN', '-Infinity', { toString: 0 }, null, 'x', '0x10', '', [1], true];
    const { attributes } = (await read(asJson({ ...jsonSpan, attributes: doubles.map((doubleValue, i) => ({ key: `k${i}`, value: { doubleValue } })) }), 'json')).spans[0]!;
    expect(Object.values(attributes)).toEqual(['1.5', '2.5', '-1000', 'NaN', '-Infinity', '', '', '', '', '', '', '']);
  });
  test('damaged anywhere is read or refused, and never anything else', async () => {
    const seed = (n: number) => () => (n = (Math.imul(n, 1103515245) + 12345) & 0x7fffffff) / 0x7fffffff;
    for (const name of Object.keys(SDK_BATCHES) as (keyof typeof SDK_BATCHES)[]) {
      const whole = await unpack(Buffer.from(SDK_BATCHES[name], 'base64')), rand = seed(7);
      for (let i = 0; i < 1500; i++) {
        const b = Buffer.from(whole);
        for (let k = 0; k <= i % 4; k++) b[Math.floor(rand() * b.length)] = Math.floor(rand() * 256);
        expect([200, 400]).toContain(await refused(readTraces(i % 5 ? b : b.subarray(0, Math.floor(rand() * b.length)), name === 'nodeJson' ? 'json' : 'protobuf', SENT_AT)));
      }
    }
  });
});

describe('gzip', () => {
  test('stops at the limit: a bomb is refused without being unpacked', async () => {
    const bomb = gzipSync(Buffer.alloc(200 * 1024 * 1024)), before = process.memoryUsage().rss;
    expect(bomb.length).toBeLessThan(512 * 1024);
    expect(await refused(Promise.all(Array.from({ length: 8 }, () => unpack(bomb))))).toBe(413);
    expect(process.memoryUsage().rss - before).toBeLessThan(150 * 1024 * 1024);
    // Many small ones in a row are one body too.
    const part = gzipSync(Buffer.alloc(1024 * 1024));
    expect(await refused(unpack(Buffer.concat([part, part, part])))).toBe(413);
    expect((await unpack(gzipSync(Buffer.alloc(MAX_UNPACKED)))).length).toBe(MAX_UNPACKED);
  });
  test('that is not gzip, or is cut, is refused', async () => {
    const z = gzipSync(batch(span()));
    for (const b of [Buffer.from('plain'), Buffer.alloc(0), z.subarray(0, z.length - 9), Buffer.concat([z, Buffer.from('more')])]) expect(await refused(unpack(b))).toBe(400);
  });
});

// The thread these are read on has the telemetry of every other app to do too.
describe('the thread is given back', () => {
  const fill = (part: Bytes, size = MAX_UNPACKED - 256): Bytes => Buffer.concat(Array.from({ length: Math.floor(size / part.length) }, () => part));
  const tiny = len(9, attr('k', len(1, 'v')));
  const worst: Record<string, [Bytes, 'protobuf' | 'json']> = {
    'a batch of ordinary spans': [batch(...Array.from({ length: 1000 }, () => span(...Array.from({ length: 24 }, (_, i) => len(9, attr(`http.attribute.${i}`, len(1, 'x'.repeat(50)))))))), 'protobuf'],
    'a million empty fields': [fill(Buffer.from([0x0a, 0x00])), 'protobuf'],
    'a million empty spans': [batch(fill(Buffer.from([0x12, 0x00]))), 'protobuf'],
    'one span of tiny attributes': [batch(span(fill(tiny))), 'protobuf'],
    'spans dense with fields': [batch(fill(span(fill(tiny, 90_000)))), 'protobuf'],
    'events full of attributes': [batch(fill(span(...Array.from({ length: 32 }, () => len(11, fill(tiny, 640)))))), 'protobuf'],
    'lists in lists': [batch(fill(span(len(9, attr('k', len(5, fill(len(1, len(5, fill(len(1, int(3, 1)), 250))), 16_000))))))), 'protobuf'],
    'one long value': [batch(span(len(9, attr('k', len(1, fill(Buffer.from('ü'))))))), 'protobuf'],
    'JSON of small spans': [asJson(...Array.from({ length: 2500 }, () => jsonSpan)), 'json'],
    'JSON of empty objects': [Buffer.from(`{"resourceSpans":[${'{},'.repeat(170_000)}{}]}`), 'json'],
  };
  for (const [what, [bytes, format]] of Object.entries(worst)) test(what, async () => {
    expect(bytes.length).toBeLessThanOrEqual(MAX_UNPACKED);
    // The best of a few: another process on the machine can hold any one of them up.
    let held = Infinity;
    for (let i = 0; i < 5 && held > 15; i++) {
      let longest = 0, last = performance.now(), on = true;
      const tick = () => { const now = performance.now(); longest = Math.max(longest, now - last); last = now; if (on) setImmediate(tick); };
      setImmediate(tick);
      await refused(read(bytes, format));
      on = false; tick();
      held = Math.min(held, longest);
    }
    expect(held).toBeLessThan(40);
  });
});
