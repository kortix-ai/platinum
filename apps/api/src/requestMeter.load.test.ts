import { expect, test } from 'bun:test';
import { RequestBuffer, type RequestPolicy } from './requestBuffer';

const policy = (n = 0): RequestPolicy => ({
  sandbox_id: `sbx_load_${n}`, org_id: `org_load_${n}`, user_id: null,
  ts: '2026-09-08T12:00:00.000Z', unit: 1, rows_enabled: true, accumulators: true, enforced: true,
});

test('100k accepted requests for one stream retain one aggregate instead of one object per request', () => {
  const buffer = new RequestBuffer(async () => 0);
  const startHeap = process.memoryUsage().heapUsed;
  const started = performance.now();
  const p = policy();
  for (let i = 0; i < 100_000; i++) buffer.reserve(p).served();
  const elapsedMs = performance.now() - started;
  const heapDelta = process.memoryUsage().heapUsed - startHeap;
  const d = buffer.diagnostics();
  console.info(`[request-meter load] 100000 captures ${elapsedMs.toFixed(1)}ms heap_delta=${heapDelta} streams=${d.streams}`);
  expect(d).toMatchObject({ streams: 1, active: 100_000, pending: 0, reserved: 0 });
});

test('a sustained outage keeps a bounded page of failed immutable work, limits retry frequency, and recovers page by page', async () => {
  let now = Date.parse('2026-09-08T12:00:00.000Z');
  let available = false;
  const buffer = new RequestBuffer(async b => {
    if (!available) throw new Error('postgres unavailable');
    return b.quantity - b.from;
  }, () => now, { streams: 2_000, perOrg: 2_000, page: 256, flushMs: 60_000, maxQuantity: 1_000_000_000 });
  for (let i = 0; i < 513; i++) buffer.reserve(policy(i)).served();

  await expect(buffer.flush()).rejects.toThrow('request settlement failed');
  const first = buffer.diagnostics();
  expect(first).toMatchObject({ pending: 256, active: 257, attempts: 256, failingStreams: 256 });
  // The remaining active streams are snapshotted across two bounded pages.
  await expect(buffer.flush()).rejects.toThrow('request settlement failed');
  await expect(buffer.flush()).rejects.toThrow('request settlement failed');
  const outage = buffer.diagnostics();
  expect(outage).toMatchObject({ active: 0, pending: 513, batches: 513, failingStreams: 513 });
  // Repeated calls before the first backoff expires do no database retry work.
  await buffer.flush(); await buffer.flush();
  expect(buffer.diagnostics().attempts).toBe(outage.attempts);

  available = true;
  // After the first retry backoff, recovery is bounded by the 256-stream page.
  now += 1_000;
  const began = performance.now();
  while (buffer.diagnostics().active || buffer.diagnostics().pending) await buffer.flush();
  console.info(`[request-meter load] recovered 513 retained batches in ${(performance.now() - began).toFixed(1)}ms attempts=${buffer.diagnostics().attempts}`);
  expect(buffer.diagnostics()).toMatchObject({ active: 0, pending: 0, failingStreams: 0 });
});
