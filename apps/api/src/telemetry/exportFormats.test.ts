// Run: bun test src/telemetry/exportFormats.test.ts
// With OTELCOL=<the OpenTelemetry Collector's program> a real one reads the lines as well.
import { expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BinaryReader } from '@bufbuild/protobuf/wire';
import { type Chunk, encode } from './exportFormats';
import type { LogRow } from './rows';

const TS = '2026-12-28T10:00:00.123Z', NS = 1798452000123_000000n;
const row = (line: string, more: Partial<LogRow> = {}): LogRow => ({ org_id: 'org_a', app_id: 'app_1', ts: TS, sandbox_id: 'sbx_1', boot: 'b1', pos: 0, release: 7, source: 'app', level: 'info', trace_id: '', line, cut_bytes: 0, ...more });
const TRACE = 'ab'.repeat(16), ODD = '{"a":"\\"é😀"}\ttab \u2028 end';
const ROWS = [
  row('first'), row(ODD, { pos: 6, level: 'error', trace_id: TRACE }), row('cut', { pos: 90, level: 'unknown', cut_bytes: 12 }),
  row('of the other VM', { sandbox_id: 'sbx_2', level: 'debug' }),
  { org_id: 'org_a', app_id: 'app_2', ts: TS, event_key: 'live:2', source: 'platform', level: 'warn', line: 'platinum: said of the app' } satisfies LogRow,
];
const nameOf = (id: string) => `shop-${id.at(-1)}`;
const joined = (chunks: Chunk[]) => Buffer.concat(chunks.map((c) => c.bytes));

// ── a reader of OTLP that shares nothing with the writer but the numbers of the fields ──
type Fields = Map<number, (Uint8Array | bigint | number)[]>;
function fields(bytes: Uint8Array): Fields {
  const r = new BinaryReader(bytes), out: Fields = new Map();
  while (r.pos < r.len) {
    const [no, type] = r.tag(), v = type === 0 ? Number(r.int64()) : type === 1 ? BigInt(r.fixed64()) : r.bytes();
    out.set(no, [...out.get(no) ?? [], v]);
  }
  return out;
}
const sub = (f: Fields, no: number) => (f.get(no) ?? []).map((b) => fields(b as Uint8Array)), str = (f: Fields, no: number) => new TextDecoder().decode((f.get(no)?.[0] ?? new Uint8Array()) as Uint8Array);
const attributes = (f: Fields, no: number) => Object.fromEntries(sub(f, no).map((kv) => { const v = sub(kv, 2)[0]!; return [str(kv, 1), v.has(3) ? v.get(3)![0] : str(v, 1)]; }));
const read = (body: Uint8Array) => sub(fields(body), 1).flatMap((rl) => sub(rl, 2).flatMap((sl) => sub(sl, 2)).map((r) => ({
  of: attributes(sub(rl, 1)[0]!, 1), at: r.get(1)![0], seen: r.get(11)![0], severity: r.get(2)?.[0], word: str(r, 3), body: str(sub(r, 5)[0]!, 1), attributes: attributes(r, 6), trace: Buffer.from((r.get(9)?.[0] ?? '') as Uint8Array).toString('hex'),
})));

test('OTLP: each line with its app, release, VM, time, level, trace and identity', () => {
  const lines = read(joined(encode('otlp', ROWS, nameOf)));
  expect(lines.map((l) => l.body)).toEqual(ROWS.map((r) => r.line));
  expect(lines[1]).toEqual({
    of: { 'service.name': 'shop-1', 'service.version': '7', 'service.instance.id': 'sbx_1', 'platinum.app.id': 'app_1' },
    at: NS + 1n, seen: NS + 1n, severity: 17, word: 'ERROR', body: ODD, attributes: { 'log.record.uid': 'sbx_1/b1/6', 'platinum.source': 'app' }, trace: TRACE,
  });
  expect([lines[2]!.severity, lines[2]!.word, lines[2]!.attributes['platinum.cut_bytes'], lines[2]!.trace]).toEqual([undefined, '', 12, '']);
  expect(lines[4]).toMatchObject({ of: { 'service.name': 'shop-2', 'platinum.app.id': 'app_2' }, severity: 13, attributes: { 'log.record.uid': 'app_2/live:2', 'platinum.source': 'platform' } });
  // Of one millisecond, and still in the order they were printed.
  expect(lines.map((l) => l.at)).toEqual(ROWS.map((_, i) => NS + BigInt(i)));
});

test('JSON: an object a line, with what is known of it', () => {
  const text = joined(encode('jsonl', ROWS, nameOf)).toString();
  expect(text.endsWith('}\n')).toBe(true);
  const lines = text.trimEnd().split('\n').map((l) => JSON.parse(l));
  expect(lines.map((l) => l.message)).toEqual(ROWS.map((r) => r.line));
  expect(lines[1]).toEqual({ timestamp: '2026-12-28T10:00:00.123000001Z', level: 'error', message: ODD, app: 'shop-1', app_id: 'app_1', release: 7, vm: 'sbx_1', source: 'app', trace_id: TRACE, id: 'sbx_1/b1/6' });
  expect(lines[2]).not.toHaveProperty('level');
  expect(JSON.parse(joined(encode('jsonl', [row('of no app', { app_id: '', sandbox_id: '', boot: '', pos: undefined, event_key: 'e1' })], () => 'platinum')).toString())).toMatchObject({ app: 'platinum', id: 'e1' });
  expect(lines[4]).toEqual({ timestamp: '2026-12-28T10:00:00.123000004Z', level: 'warn', message: 'platinum: said of the app', app: 'shop-2', app_id: 'app_2', source: 'platform', id: 'app_2/live:2' });
});

test('chunks are small, none of them is of two VMs, and any of them put together are a body', () => {
  const many = Array.from({ length: 3_000 }, (_, i) => row(`${i} ${'x'.repeat(i % 3 ? 40 : 1_000)}`, { pos: i }));
  for (const format of ['otlp', 'jsonl'] as const) {
    expect(encode(format, ROWS, nameOf).map((c) => c.lines)).toEqual([3, 1, 1]);
    expect(encode(format, [], nameOf)).toEqual([]);
    const chunks = encode(format, many, nameOf);
    expect(chunks.reduce((n, c) => n + c.lines, 0)).toBe(3_000);
    // One long line may go over the end, whatever has to be escaped in it.
    expect(Math.max(...encode(format, Array.from({ length: 40 }, () => row('"'.repeat(16_384))), nameOf).map((c) => c.bytes.length))).toBeLessThan(200 * 1024);
    const [a, b] = [chunks.slice(0, 2), chunks.slice(2)].map((c) => (format === 'otlp' ? read(joined(c)).map((l) => l.body) : joined(c).toString().trimEnd().split('\n').map((l) => JSON.parse(l).message)));
    expect([...a!, ...b!]).toEqual(many.map((r) => r.line));
  }
});

const OTELCOL = process.env.OTELCOL;
test.skipIf(!OTELCOL)('a real collector reads the same lines out of the OTLP body, joined from chunks and gzipped', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'otelcol-')), port = 20_000 + (process.pid % 20_000), out = join(dir, 'out.json');
  writeFileSync(join(dir, 'c.yaml'), `
receivers: { otlp: { protocols: { http: { endpoint: '127.0.0.1:${port}' } } } }
exporters: { file: { path: ${out} } }
service: { telemetry: { metrics: { level: none } }, pipelines: { logs: { receivers: [otlp], exporters: [file] } } }`);
  const p = Bun.spawn([OTELCOL!, '--config', join(dir, 'c.yaml')], { stdout: 'ignore', stderr: 'ignore' });
  try {
    const body = Bun.gzipSync(new Uint8Array(joined(encode('otlp', ROWS, nameOf))));
    let status = 0;
    for (let i = 0; i < 100 && !status; i++) status = await fetch(`http://127.0.0.1:${port}/v1/logs`, { method: 'POST', body, headers: { 'content-type': 'application/x-protobuf', 'content-encoding': 'gzip' } }).then((r) => r.status, () => Bun.sleep(100).then(() => 0));
    expect(status).toBe(200);
    p.kill(); await p.exited;
    const lines = readFileSync(out, 'utf8').trim().split('\n').flatMap((l) => JSON.parse(l).resourceLogs as any[]).flatMap((r) => r.scopeLogs[0].logRecords.map((l: any) => ({ app: r.resource.attributes[0].value.stringValue, ...l })));
    expect(lines.map((l) => [l.app, l.body.stringValue, l.timeUnixNano, l.severityNumber ?? 0, l.traceId ?? ''])).toEqual(ROWS.map((r, i) => [nameOf(r.app_id), r.line, String(NS + BigInt(i)), [9, 17, 0, 5, 13][i], r.trace_id ?? '']));
    expect(lines[2].attributes).toContainEqual({ key: 'platinum.cut_bytes', value: { intValue: '12' } });
  } finally { p.kill(); rmSync(dir, { recursive: true, force: true }); }
}, 20_000);
