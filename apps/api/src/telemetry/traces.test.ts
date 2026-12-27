// The telemetry process's end of taking traces: whose turn it is, and what is said of a batch that was not kept.
import { expect, test } from 'bun:test';
import { gzipSync } from 'node:zlib';
import { DAY } from './limits';
import type { SpanRow } from './rows';
import { keptTo } from './sampling';
import { Refused } from './spool';
import { type From, type Outcome, maskable, takeTraces, turns } from './traces';

const FROM: From = { orgId: 'org_1', appId: 'app_1', sandboxId: 'sbx_1', release: 3, secrets: [], format: 'json', gzip: false };
const spans = (n: number, at = Date.now()) => Buffer.from(JSON.stringify({ resourceSpans: [{ scopeSpans: [{ spans: Array.from({ length: n }, (_, i) => (
  { traceId: 'a'.repeat(32), spanId: (i + 1).toString(16).padStart(16, '0'), name: 'GET /', kind: 2, startTimeUnixNano: `${at}000000`, endTimeUnixNano: `${at}000000` })) }] }] }));

/** What the usage table was told was left out on purpose. */
let told: unknown[] = [];
/** Hands one batch to the route takeTraces() registers, with `accept` in the place of the process's. */
async function taken(batch: Uint8Array, accept: (rows: readonly SpanRow[]) => Promise<number>, from: Partial<From> = {}, left = { ...DAY.spans.app, by: 'app_day' }): Promise<Outcome> {
  let call!: (c: any) => any, most = 0;
  takeTraces({ route: (_name: string, maxBytes: number, f: any) => { call = f; most = maxBytes; }, accept: (_kind: string, rows: any) => accept(rows), dayLeft: () => left, leftOut: (...x: unknown[]) => { told.push(x); } } as any);
  const head = Buffer.from(JSON.stringify({ ...FROM, ...from })), size = Buffer.alloc(4);
  size.writeUInt32BE(head.length);
  // As it comes off a socket: a view into a larger buffer, that does not begin at a multiple of 4.
  const bytes = Buffer.concat([Buffer.from('?'), size, head, batch]).subarray(1);
  expect(bytes.length).toBeLessThanOrEqual(most);
  return call({ bytes, headers: new Headers(), query: new URLSearchParams() });
}

test('rows are the sender\'s, and what was kept and what was not add up', async () => {
  let rows: readonly SpanRow[] = [];
  expect(await taken(gzipSync(spans(3)), async (r) => { rows = r; return r.length; }, { gzip: true })).toEqual({ kept: 3, rejected: 0, why: '' });
  expect(rows.map((r) => [r.org_id, r.app_id, r.sandbox_id, r.release])).toEqual(Array(3).fill(['org_1', 'app_1', 'sbx_1', 3]));
  expect(await taken(spans(5), async () => 2)).toEqual({ kept: 2, rejected: 3, why: expect.stringContaining('of one day') });
  expect(await taken(spans(2, Date.now() - 3 * 86_400_000), async () => { throw new Error('there is nothing to accept'); })).toEqual({ kept: 0, rejected: 2, why: expect.stringContaining('day old') });
});

test('a process that takes nothing now is one to come back to, a full one is not, and a broken batch is neither', async () => {
  const refuses = (reason: ConstructorParameters<typeof Refused>[0]) => taken(spans(4), async () => { throw new Refused(reason); });
  for (const r of ['starting', 'stopping'] as const) expect(await refuses(r)).toMatchObject({ refused: 503 });
  // Its memory is free again in a moment: sooner than a process that starts is there.
  expect(await refuses('memory')).toEqual({ refused: 503, soon: true, why: expect.any(String) });
  for (const r of ['spool_full', 'org_full'] as const) expect(await refuses(r)).toMatchObject({ kept: 0, rejected: 4 });
  expect(await taken(Buffer.from('{'), async () => 0)).toMatchObject({ refused: 400 });
  expect(await taken(gzipSync(Buffer.alloc(9_000_000)), async () => 0, { gzip: true })).toMatchObject({ refused: 413 });
});

test('of an app far ahead of its day a trace in so many is kept, and its rows say so; the others are counted and not called rejected', async () => {
  const spent = { rows: 1, bytes: 1, by: 'app_day' }, stored: SpanRow[] = [], keep = async (r: readonly SpanRow[]) => { stored.push(...r); return r.length; };
  const ofTrace = (id: string) => Buffer.from(spans(3).toString().replaceAll('a'.repeat(32), id));
  const lucky = Array.from({ length: 2_000 }, (_, i) => (i + 1).toString(16).padStart(32, '0')).find((t) => keptTo(t) === 128)!;
  told = [];
  // The sender is told that all went well, or it would send them again.
  expect(await taken(spans(3), keep, {}, spent)).toEqual({ kept: 0, rejected: 0, why: '' });
  expect(told).toEqual([['spans', 'org_1', 'app_1', 'sampled_128', 3, 0]]);
  told = [];
  expect(await taken(ofTrace(lucky), keep, {}, spent)).toEqual({ kept: 3, rejected: 0, why: '' });
  expect([stored.map((r) => r.one_of), told]).toEqual([[128, 128, 128], []]);
  // A batch the sender brings again is counted when it is taken, not each time.
  const both = Buffer.from(JSON.stringify({ resourceSpans: [spans(3), ofTrace(lucky)].flatMap((b) => JSON.parse(b.toString()).resourceSpans) }));
  for (const r of ['starting', 'stopping', 'memory'] as const) expect([r, await taken(both, async () => { throw new Refused(r); }, {}, spent), told]).toEqual([r, expect.objectContaining({ refused: 503 }), []]);
  // One that is not kept for good does not come again: those that were not chosen are counted now, apart from the others.
  for (const r of ['spool_full', 'org_full'] as const) {
    expect(await taken(both, async () => { throw new Refused(r); }, {}, spent)).toMatchObject({ kept: 0, rejected: 3 });
    expect([r, told]).toEqual([r, [['spans', 'org_1', 'app_1', 'sampled_128', 3, 0]]]);
    told = [];
  }
  expect(await taken(both, keep, {}, spent)).toMatchObject({ kept: 3 });
  expect(told).toEqual([['spans', 'org_1', 'app_1', 'sampled_128', 3, 0]]);
});

test('orgs take turns, so one with a full queue holds up another by one batch', async () => {
  const turn = turns({ rate: 1e12 }), order: string[] = [];
  const job = (org: string) => turn(org, async () => { order.push(org); await Bun.sleep(2); return { outcome: { kept: 1, rejected: 0, why: '' }, size: 1 }; });
  const loud = Array.from({ length: 12 }, () => job('loud')), quiet = [job('quiet'), job('quiet')];
  const said = await Promise.all(loud);
  await Promise.all(quiet);
  expect(order.slice(0, 5)).toEqual(['loud', 'loud', 'quiet', 'loud', 'quiet']);
  // One runs and 8 wait; there is no room for the others.
  expect(said.filter((r) => 'refused' in r && r.refused === 429).length).toBe(3);
});

const nothing: Outcome = { kept: 0, rejected: 0, why: '' };

test('a batch is charged for its size and its time', async () => {
  const at: number[] = [], t0 = performance.now(), turn = turns({ rate: 1_000_000 });
  const job = (org: string, size: number, ms = 0) => turn(org, async () => { at.push(performance.now() - t0); await Bun.sleep(ms); return { outcome: nothing, size }; });
  await Promise.all([job('a', 100_000), job('b', 1, 40), job('c', 0)]);
  // 100 KB at 1 MB a second; then the small one's 40 ms, and as long again.
  expect(at[1]!).toBeGreaterThanOrEqual(98);
  expect(at[2]! - at[1]!).toBeGreaterThanOrEqual(75);
});

test('one that waited too long is told to come back, and one that fails stops nobody', async () => {
  const turn = turns({ rate: 1_000_000, patienceMs: 50 });
  let ran = false;
  const first = turn('a', async () => ({ outcome: nothing, size: 100_000 })), late = turn('b', async () => { ran = true; return { outcome: nothing, size: 1 }; });
  await first;
  expect([await late, ran]).toEqual([expect.objectContaining({ refused: 429 }), false]);
  await expect(turn('c', async () => { throw new Error('a bug'); })).rejects.toThrow('a bug');
  expect(await turn('d', async () => ({ outcome: nothing, size: 1 }))).toBe(nothing);
});

test('an app with more secrets than can be looked for is told apart', () => {
  expect([maskable([]), maskable(Array(500).fill('s')), maskable(Array(501).fill('s')), maskable(['x'.repeat(256 * 1024)])]).toEqual([true, true, false, false]);
});
