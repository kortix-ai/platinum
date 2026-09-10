// Pure-arithmetic fence for the uptime sampler. The sampler bills real elapsed
// seconds against the DATABASE clock; these tests lock the two helpers that do
// the money math (computeSampleSecs / buildSampleRows) so the row shapes and the
// per-org µ$ total can never drift apart from what the readers expect.
import { RUNTIMES, BILLED_UNITS_IMPLEMENTED } from './runtimes';
import { test, expect, describe } from 'bun:test';
import { computeSampleSecs, buildSampleRows, MAX_SAMPLE_SECS, type SampleCandidate } from './billing';

const NOW = Date.UTC(2026, 6, 22, 12, 0, 0);
const PRICES = { cpu: 10, ram: 3, storage: 90, requests: 0 };

const cand = (o: Partial<SampleCandidate> = {}): SampleCandidate => ({
  id: 'sbx_1', orgId: 'org_1', userId: 'usr_1', state: 'running',
  cpu: 2, ramMb: 2048, diskGb: 4,
  anchorMs: NOW - 90_000, createdAtMs: NOW - 300_000, startedAtMs: null,
  ...o,
});

const secs = (o: Partial<Parameters<typeof computeSampleSecs>[0]> = {}) => computeSampleSecs({
  sampledAtMs: NOW, anchorMs: NOW - 90_000, createdAtMs: NOW - 300_000,
  startedAtMs: null, kind: 'compute', ...o,
});

test('an anchor 90s back bills 90 seconds, not a flat 60', () => {
  expect(secs()).toBe(90);
});

test('no anchor at all falls back to created_at', () => {
  expect(secs({ anchorMs: null })).toBe(300);
});

test('started_at newer than the anchor truncates the compute interval', () => {
  // Box was stopped and resumed 10s ago: only the 10s of running time is compute.
  expect(secs({ anchorMs: NOW - 300_000, startedAtMs: NOW - 10_000 })).toBe(10);
});

test('started_at OLDER than the anchor changes nothing', () => {
  expect(secs({ anchorMs: NOW - 90_000, startedAtMs: NOW - 5_000_000 })).toBe(90);
});

test('storage ignores started_at — a stopped rootfs is still billable', () => {
  expect(secs({ anchorMs: NOW - 300_000, startedAtMs: NOW - 10_000, kind: 'storage' })).toBe(300);
});

test('a 6h-stale anchor is clamped to the cap', () => {
  expect(secs({ anchorMs: NOW - 6 * 3600_000 })).toBe(MAX_SAMPLE_SECS);
  expect(MAX_SAMPLE_SECS).toBe(900);
});

test('an anchor in the future bills zero, never a negative quantity', () => {
  expect(secs({ anchorMs: NOW + 30_000 })).toBe(0);
});

test('non-finite timestamps bill zero rather than NaN', () => {
  expect(secs({ anchorMs: null, createdAtMs: NaN })).toBe(0);
});

test('running rows mirror emitUptimeRow: cpu seconds + ROUNDED GiB-seconds', () => {
  const { rows, capped } = buildSampleRows(cand(), { sampledAtMs: NOW, prices: PRICES, billStorage: false });
  expect(capped).toBe(false);
  expect(rows.map((r) => r.sizeClass)).toEqual(['cpu', 'ram_gib']);
  const cpu = rows[0], ram = rows[1];
  expect(cpu.quantity).toBe(90 * 2);
  expect(cpu.unitPriceMicros).toBe(PRICES.cpu);
  expect(cpu.storageTier).toBeNull();
  // byte-parity with emitUptimeRow's Math.round(seconds * ramMb / 1024)
  expect(ram.quantity).toBe(Math.round(90 * 2048 / 1024));
  expect(ram.sizeClass).toBe('ram_gib');   // 'ram_mb' would trip the legacy x10 reader
  expect(rows.every((r) => r.sandboxId === 'sbx_1' && r.userId === 'usr_1')).toBe(true);
});

test('storage rows only appear with the flag on, and carry the nvme tier', () => {
  const off = buildSampleRows(cand(), { sampledAtMs: NOW, prices: PRICES, billStorage: false });
  expect(off.rows.some((r) => r.sizeClass === 'storage')).toBe(false);

  const on = buildSampleRows(cand({ anchorMs: NOW - 60_000 }), { sampledAtMs: NOW, prices: PRICES, billStorage: true });
  const stor = on.rows.find((r) => r.sizeClass === 'storage')!;
  expect(stor.quantity).toBe(60 * 4);                 // GiB-seconds
  expect(stor.unitPriceMicros).toBe(PRICES.storage);  // per GiB-HOUR
  expect(stor.storageTier).toBe('local-nvme');
  expect(stor.micros).toBe(60 * 4 * 90 / 3600);       // readers' /3600 scaling
});

test('a stopped sandbox bills storage only, never cpu/ram', () => {
  const { rows } = buildSampleRows(cand({ state: 'stopped', anchorMs: NOW - 60_000 }),
    { sampledAtMs: NOW, prices: PRICES, billStorage: true });
  expect(rows.map((r) => r.sizeClass)).toEqual(['storage']);
});

test('a capped candidate is reported as capped', () => {
  const { rows, capped } = buildSampleRows(cand({ anchorMs: NOW - 6 * 3600_000 }),
    { sampledAtMs: NOW, prices: PRICES, billStorage: false });
  expect(capped).toBe(true);
  expect(rows[0].quantity).toBe(MAX_SAMPLE_SECS * 2);
});

test('null cpu/ram/disk drop their rows instead of inserting NaN', () => {
  const { rows } = buildSampleRows(cand({ cpu: null, ramMb: null, diskGb: null }),
    { sampledAtMs: NOW, prices: PRICES, billStorage: true });
  expect(rows).toEqual([]);
  expect(rows.every((r) => Number.isFinite(r.quantity))).toBe(true);
});

test('a zero-second interval emits nothing at all', () => {
  const { rows } = buildSampleRows(cand({ anchorMs: NOW }), { sampledAtMs: NOW, prices: PRICES, billStorage: true });
  expect(rows).toEqual([]);
});

test('the per-org micros total equals the readers\' own cost formula', () => {
  // credit_ledger must never diverge from billing_events: the sum of row.micros
  // is exactly what getOrgUsage computes over the same rows.
  const { rows } = buildSampleRows(cand({ anchorMs: NOW - 120_000 }),
    { sampledAtMs: NOW, prices: PRICES, billStorage: true });
  const owed = rows.reduce((a, r) => a + r.micros, 0);
  const readerCost = rows.reduce((a, r) =>
    a + (r.sizeClass === 'storage' ? r.quantity * r.unitPriceMicros / 3600 : r.quantity * r.unitPriceMicros), 0);
  expect(owed).toBe(readerCost);
  expect(owed).toBe(120 * 2 * 10 + Math.round(120 * 2048 / 1024) * 3 + (120 * 4 * 90) / 3600);
});

// EVERY RUNTIME MUST STAY BILLABLE, and this guards a failure mode with a
// precedent in this very branch.
//
// The billing sampler selects sandboxes by STATE, with no runtime filter, so
// every runtime is billed for its allocated cpu/ram/storage on the same path.
// Nothing special was needed to make that true.
//
// The risk is someone making it false by accident. The automatic BACKUP sweep
// in this same file's neighbourhood was correctly narrowed to runtimes that
// declare `snapshot`, and narrowing a sweep by runtime is an established move
// in this codebase. Doing the same to billing would make a whole runtime free,
// silently, with no test failing and no error anywhere -- revenue is not
// something a type checker notices.
describe('every runtime is billed on the same path', () => {
  test('the sampler query filters on state, never on runtime', () => {
    const { readFileSync } = require('node:fs');
    const { join } = require('node:path');
    const src: string = readFileSync(join(import.meta.dir, 'billing.ts'), 'utf8');
    const at = src.indexOf('FROM ${sandboxes} s');
    expect(at, 'the billing sample query moved; this guard needs updating with it').toBeGreaterThan(0);
    // The WHERE clause of the sample query, up to its ORDER BY.
    const where = src.slice(at, src.indexOf('ORDER BY s.id', at));
    expect(where).toContain('s.deleted_at IS NULL');
    expect(where, 'a runtime filter here would make a whole runtime free, silently').not.toContain('s.runtime');
  });

  test('the watermark backfill covers every runtime', () => {
    const { readFileSync } = require('node:fs');
    const { join } = require('node:path');
    const src: string = readFileSync(join(import.meta.dir, 'reconciler.ts'), 'utf8');
    const at = src.indexOf('INSERT INTO sandbox_billing_watermark');
    expect(at).toBeGreaterThan(0);
    const stmt = src.slice(at, at + 600);
    // No watermark means the sampler's JOIN drops the sandbox and it is never
    // charged for anything.
    expect(stmt, 'a runtime filter here leaves a runtime with no watermark, hence unbilled').not.toContain('s.runtime');
  });

  // Generalised over the registry rather than naming one runtime. It used to
  // assert on RUNTIMES.cell, which this release does not ship -- and a test that
  // names a specific runtime stops covering anything the moment that entry moves.
  // Iterating the registry keeps the invariant true for whatever is in it, today
  // and when the excluded runtime is added back.
  test('no runtime claims a billed unit that nothing computes', () => {
    const keys = Object.keys(RUNTIMES);
    expect(keys.length, 'an empty registry would make this vacuous').toBeGreaterThan(0);
    for (const key of keys) {
      for (const unit of RUNTIMES[key].resources.billed) {
        expect(BILLED_UNITS_IMPLEMENTED,
          `${key} claims the billed unit '${unit}', which nothing computes -- an invoice `
          + 'would promise a line no code produces').toContain(unit);
      }
    }
  });

  test('the microVM does not claim per-request billing', () => {
    // requests are metered at the sandbox proxy (src/requestMeter.ts) for
    // runtimes that declare them. The microVM bills cpu/ram/storage and must not
    // also claim requests, or the same traffic is charged twice.
    expect(RUNTIMES.microvm.resources.billed).not.toContain('requests');
  });
});
