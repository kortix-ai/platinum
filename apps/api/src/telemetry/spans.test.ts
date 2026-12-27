// The rows of spans: whose they are, what is taken out of them, and what a hostile batch costs.
import { describe, expect, test } from 'bun:test';
import { type Span, readTraces, unpack } from '../apps/otlp';
import { SDK_BATCHES, SENT_AT } from '../apps/otlp.fixture';
import { schemaFiles } from './migrate';
import type { SpanRow } from './rows';
import { type Sender, clipBytes, spanRows } from './spans';

const from: Sender = { orgId: 'org_a', appId: 'app_1', sandboxId: 'sbx_1', release: 7, secrets: ['hunter2hunter2'] };
const NOW = Date.UTC(2026, 11, 27, 12);
const span = (more: Partial<Span> = {}): Span => ({ traceId: 'a'.repeat(32), spanId: 'b'.repeat(16), parentId: '', name: 'GET /', kind: 'server', startUs: NOW * 1000 + 42, durationUs: 5,
  error: false, message: '', entry: true, attributes: {}, events: [], ...more });
const only = async (s: Span): Promise<SpanRow> => (await spanRows(from, [s], NOW))[0]!;

describe('a row', () => {
  test('says whose it is from the sender, and what happened from the span', async () => {
    const row = await only(span({ parentId: 'c'.repeat(16), message: 'no', error: true, attributes: { 'http.route': '/users/:id', 'http.response.status_code': '503', org_id: 'org_b', 'platinum.app_id': 'app_9' }, events: [{ atUs: NOW * 1000 + 43, name: 'e', attributes: { a: 'b' } }] }));
    expect(row).toEqual({ org_id: 'org_a', app_id: 'app_1', sandbox_id: 'sbx_1', release: 7, received: '2026-12-27T12:00:00.000Z', started: '2026-12-27T12:00:00.000042Z',
      trace_id: 'a'.repeat(32), span_id: 'b'.repeat(16), parent_id: 'c'.repeat(16), entry: true, name: 'GET /', kind: 'server', duration_us: 5, error: true, message: 'no', route: '/users/:id', status: 503,
      attributes: { 'http.route': '/users/:id', 'http.response.status_code': '503', org_id: 'org_b', 'platinum.app_id': 'app_9' }, events: `[{"atUs":${NOW * 1000 + 43},"name":"e","attributes":{"a":"b"}}]` });
    // The names of rows.ts are the table's.
    const table = schemaFiles().flatMap((f) => f.statements).find((s) => s.includes('EXISTS app_spans ('))!;
    for (const column of Object.keys(row)) expect([column, new RegExp(`^\\s*${column}\\s`, 'm').test(table)]).toEqual([column, true]);
  });
  test('has a route by its method, old name or new, where that is one', async () => {
    const route = async (a: Record<string, string>) => (await only(span({ attributes: a }))).route;
    expect(await route({ 'http.route': '/a', 'http.request.method': 'GET' })).toBe('GET /a');
    expect(await route({ 'http.route': '/a', 'http.method': 'POST' })).toBe('POST /a');
    expect(await route({ 'http.route': '/a', 'http.method': 'x y' })).toBe('/a');
    expect(await route({ 'http.request.method': 'GET', 'url.path': '/users/7' })).toBe('');
  });
  test('has a route and a status only where the app was asked for something, and only real ones', async () => {
    expect(await only(span({ entry: false, attributes: { 'http.route': '/x', 'http.status_code': '200' } }))).toMatchObject({ route: '', status: 0 });
    for (const [said, status] of [['404', 404], ['99999', 0], ['-1', 0], ['x', 0], ['2.5', 0]] as const) expect((await only(span({ attributes: { 'http.status_code': said } }))).status).toBe(status);
  });
  test('of a stock SDK is taken whole', async () => {
    const read = await readTraces(await unpack(Buffer.from(SDK_BATCHES.node, 'base64')), 'protobuf', SENT_AT);
    const rows = await spanRows(from, read.spans, NOW);
    expect(rows.map((r) => r.span_id)).toEqual(read.spans.map((s) => s.spanId));
    // The SDK sent `token=…` as the address's query, without its `?`.
    expect(rows.find((r) => r.entry && r.route === 'GET /users/:id')).toMatchObject({ status: 200, attributes: {
      ...read.spans.find((s) => s.attributes['http.route'] === '/users/:id' && s.entry)!.attributes, 'url.query': 'token=[REDACTED]' } });
  });
});

describe('credentials', () => {
  test('are taken out wherever a span can hold text', async () => {
    const s = 'hunter2hunter2', row = await only(span({ name: `a ${s}`, message: `b ${s}`, attributes: { [`k ${s}`]: `v ${s}` }, events: [{ atUs: NOW * 1000, name: `e ${s}`, attributes: { [`k ${s}`]: `v ${s}` } }] }));
    expect(JSON.stringify(row)).not.toContain('hunter2');
    expect(row).toMatchObject({ name: 'a [REDACTED]', message: 'b [REDACTED]', attributes: { 'k [REDACTED]': 'v [REDACTED]' } });
  });
  test('go by their place in an address, also in a query on its own, and by the name of what holds them', async () => {
    const { attributes } = await only(span({ attributes: {
      'url.full': 'https://u:p4ss@db.test/x?token=abc&page=2', 'url.query': 'api_key=abc&page=2', 'db.statement': 'SELECT 1',
      'http.request.header.authorization': '["Bearer abc"]', 'http.request.header.x-api-key': 'abc', 'http.response.header.set-cookie': 'a=b', 'db.password': 'abc', 'gen_ai.usage.total_tokens': '512', 'token.count': '3',
    } }));
    expect(attributes).toEqual({
      'url.full': 'https://[REDACTED]@db.test/x?token=[REDACTED]&page=2', 'url.query': 'api_key=[REDACTED]&page=2', 'db.statement': 'SELECT 1',
      'http.request.header.authorization': '[REDACTED]', 'http.request.header.x-api-key': '[REDACTED]', 'http.response.header.set-cookie': '[REDACTED]', 'db.password': '[REDACTED]', 'gen_ai.usage.total_tokens': '512', 'token.count': '3',
    });
  });
  test('go before a text is cut, so none is left in part at its end', async () => {
    for (let at = 1000; at <= 1024; at++) {
      const v = (await only(span({ attributes: { v: 'x'.repeat(at) + 'hunter2hunter2' } }))).attributes!.v!;
      expect([at, v.replaceAll('x', ''), v.length <= 1024]).toEqual([at, '[REDACTED]'.slice(0, 1024 - at), true]);
    }
  });
});

test('a text is cut in bytes, and never inside a character', () => {
  expect([clipBytes('é'.repeat(100), 128), clipBytes('é'.repeat(100), 127), clipBytes('a😀', 4), clipBytes('a😀', 5), clipBytes('abc', 3)]).toEqual(['é'.repeat(64), 'é'.repeat(63), 'a', 'a😀', 'abc']);
});

describe('the thread is given back', () => {
  const lines = Array.from({ length: 1000 }, (_, i) => i), secrets = Array.from({ length: 60 }, (_, i) => `${i}-${'s'.repeat(4 + i)}`);
  const worst: Record<string, [Span[], string[]]> = {
    'ordinary spans': [lines.map((i) => span({ spanId: String(i).padStart(16, '0'), attributes: Object.fromEntries(Array.from({ length: 12 }, (_, k) => [`http.key${k}`, `value ${i} ${k} ${'x'.repeat(120)}`])) })), secrets.slice(0, 5)],
    'secrets of every length': [lines.map((i) => span({ attributes: { a: `${i}${'x'.repeat(900)}`, b: `${i}${'s'.repeat(900)}` } })), secrets],
    'names and nothing else': [lines.map(() => span({ attributes: Object.fromEntries(Array.from({ length: 64 }, (_, k) => [`k${k}`, ''])), events: Array.from({ length: 3 }, () => ({ atUs: 1, name: '', attributes: Object.fromEntries(Array.from({ length: 64 }, (_, k) => [`k${k}`, ''])) })) })), secrets.slice(0, 1)],
  };
  for (const [what, [spans, of]] of Object.entries(worst)) test(what, async () => {
    const once = async () => {
      let held = 0, last = performance.now(), on = true;
      const tick = () => { const t = performance.now(); held = Math.max(held, t - last); last = t; if (on) setImmediate(tick); };
      await spanRows(from, [span()]);
      last = performance.now(); setImmediate(tick);
      const began = performance.now();
      await spanRows({ ...from, secrets: of }, spans);
      on = false;
      console.log(`${what}: ${(performance.now() - began).toFixed(0)} ms, ${held.toFixed(1)} ms at a time`);
      return held;
    };
    // What other processes take of this machine is no fault of ours, and does not come three times.
    let held = Infinity;
    for (let i = 0; i < 3 && held >= 60; i++) held = await once();
    expect(held).toBeLessThan(60);
  });
});
