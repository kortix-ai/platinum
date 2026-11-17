import { expect, spyOn, test } from 'bun:test';
import { RequestBuffer, type RequestBatch, type RequestPolicy } from './requestBuffer';

const policy = (overrides: Partial<RequestPolicy> = {}): RequestPolicy => ({
  sandbox_id: 'sbx_a', org_id: 'org_a', user_id: 'user_a',
  ts: '2026-09-08T12:00:00.000Z', unit: 7, rows_enabled: true,
  accumulators: true, enforced: true, ...overrides,
});

function served(buffer: RequestBuffer, p = policy(), n = 1) {
  for (let i = 0; i < n; i++) buffer.reserve(p).served();
}

test('freezes the batch before settlement and leaves traffic arriving during it active', async () => {
  let resolve!: (n: number) => void;
  const batches: RequestBatch[] = [];
  const buffer = new RequestBuffer(async batch => {
    batches.push(batch);
    if (batches.length === 1) return await new Promise<number>(r => { resolve = r; });
    return batch.quantity - batch.from;
  });
  served(buffer, policy({ unit: 7 }), 2);

  const flush = buffer.flush();
  await Promise.resolve();
  served(buffer, policy({ unit: 7 }), 3);
  expect(batches).toHaveLength(1);
  expect(batches[0]).toMatchObject({ from: 0, quantity: 2, unit: 7, rows_enabled: true, enforced: true });
  expect(buffer.counts().get('sbx_a')).toBe(5);

  resolve(2);
  await flush;
  expect(buffer.counts().get('sbx_a')).toBe(3);
  await buffer.flush();
  expect(batches).toHaveLength(2);
  expect(batches[1]).toMatchObject({ from: 2, quantity: 5, unit: 7, rows_enabled: true, enforced: true });
});

test('a policy change creates a separately frozen stream and cannot reprice captured usage', async () => {
  const batches: RequestBatch[] = [];
  const buffer = new RequestBuffer(async batch => { batches.push(batch); return batch.quantity - batch.from; });
  served(buffer, policy({ unit: 7, rows_enabled: true, accumulators: true, enforced: true }), 2);
  served(buffer, policy({ unit: 99, rows_enabled: false, accumulators: false, enforced: false }), 3);
  await buffer.flush();
  expect(batches).toHaveLength(2);
  expect(batches.map(b => ({ quantity: b.quantity, unit: b.unit, rows: b.rows_enabled, accumulators: b.accumulators, enforced: b.enforced })))
    .toEqual([
      { quantity: 2, unit: 7, rows: true, accumulators: true, enforced: true },
      { quantity: 3, unit: 99, rows: false, accumulators: false, enforced: false },
    ]);
});

test('one overlapping flush shares the same run and cannot settle the immutable batch twice', async () => {
  let calls = 0;
  let unblock!: () => void;
  const buffer = new RequestBuffer(async () => {
    calls++;
    await new Promise<void>(r => { unblock = r; });
    return 4;
  });
  served(buffer, policy(), 4);
  const first = buffer.flush();
  const second = buffer.flush();
  expect(first).toBe(second);
  await Promise.resolve();
  expect(calls).toBe(1);
  unblock();
  await Promise.all([first, second]);
  expect(calls).toBe(1);
  expect(buffer.diagnostics()).toMatchObject({ active: 0, pending: 0 });
});

test('a failed tenant moves to the tail so later tenants settle, then retries its exact batch after bounded backoff', async () => {
  let now = 1_000_000;
  const calls: RequestBatch[] = [];
  let failA = true;
  const buffer = new RequestBuffer(async batch => {
    calls.push(batch);
    if (batch.org_id === 'org_a' && failA) throw new Error('database unavailable');
    return batch.quantity - batch.from;
  }, () => now, { streams: 10_000, perOrg: 1_000, page: 256, flushMs: 5_000, maxQuantity: 1_000_000_000 });
  served(buffer, policy({ org_id: 'org_a', sandbox_id: 'sbx_a' }), 2);
  served(buffer, policy({ org_id: 'org_b', sandbox_id: 'sbx_b' }), 3);

  await expect(buffer.flush()).rejects.toThrow('request settlement failed');
  expect(calls.map(x => x.org_id)).toEqual(['org_a', 'org_b']);
  expect(buffer.counts()).toEqual(new Map([['sbx_a', 2]]));
  expect(buffer.diagnostics()).toMatchObject({ pending: 2, failingStreams: 1, attempts: 2 });

  // Backoff prevents a tight retry loop even when callers keep asking for flushes.
  await buffer.flush();
  expect(calls).toHaveLength(2);
  now += 1_000;
  failA = false;
  await buffer.flush();
  expect(calls).toHaveLength(3);
  expect(calls[2]).toEqual(calls[0]);
  expect(buffer.diagnostics()).toMatchObject({ active: 0, pending: 0, failingStreams: 0 });
});

test('the page bound retains a backlog larger than one page and drains it without per-request state', async () => {
  let now = Date.parse('2026-09-08T12:00:00.000Z');
  const batches: RequestBatch[] = [];
  const buffer = new RequestBuffer(async batch => { batches.push(batch); return batch.quantity - batch.from; }, () => now,
    { streams: 2_000, perOrg: 2_000, page: 256, flushMs: 60_000, maxQuantity: 1_000_000_000 });
  for (let i = 0; i < 513; i++) served(buffer, policy({ sandbox_id: `sbx_${i}`, org_id: `org_${i}` }));
  expect(buffer.diagnostics()).toMatchObject({ streams: 513, active: 513, pending: 0 });
  await buffer.flush();
  expect(batches).toHaveLength(256);
  expect(buffer.diagnostics()).toMatchObject({ streams: 513, active: 257, pending: 0 });
  await buffer.flush();
  await buffer.flush();
  expect(batches).toHaveLength(513);
  expect(buffer.diagnostics()).toMatchObject({ active: 0, pending: 0, streams: 513 });
  // Streams retain fixed aggregate metadata only; completed historic streams are swept by time.
  now += 3_600_000;
  buffer.reserve(policy({ sandbox_id: 'sweep', org_id: 'sweep' })).release();
  expect(buffer.diagnostics().streams).toBe(0);
});

test('capacity overload rejects admission explicitly without losing already accepted counts', () => {
  const buffer = new RequestBuffer(async () => 0, Date.now,
    { streams: 2, perOrg: 1, page: 256, flushMs: 5_000, maxQuantity: 2 });
  served(buffer, policy({ sandbox_id: 'one', org_id: 'org_a' }), 2);
  expect(() => buffer.reserve(policy({ sandbox_id: 'one', org_id: 'org_a' }))).toThrow('backlog capacity');
  expect(() => buffer.reserve(policy({ sandbox_id: 'two', org_id: 'org_a' }))).toThrow('backlog capacity');
  expect(() => buffer.reserve(policy({ sandbox_id: 'three', org_id: 'org_b' }))).not.toThrow();
  expect(buffer.diagnostics()).toMatchObject({ active: 2, rejected: 2, streams: 2 });
});

test('round-robin selection lets a healthy tenant settle inside the first page behind a thousand failing streams', async () => {
  let now = Date.parse('2026-09-08T12:00:00.000Z');
  const settled: string[] = [];
  const buffer = new RequestBuffer(async b => {
    if (b.org_id === 'org_poison') throw new Error('db unavailable for poison tenant');
    settled.push(b.org_id); return b.quantity - b.from;
  }, () => now, { streams: 2_000, perOrg: 2_000, page: 256, flushMs: 60_000, maxQuantity: 1_000_000_000 });
  for (let i = 0; i < 1_000; i++) served(buffer, policy({ org_id: 'org_poison', sandbox_id: `poison_${i}` }));
  served(buffer, policy({ org_id: 'org_healthy', sandbox_id: 'healthy' }));
  await expect(buffer.flush()).rejects.toThrow('request settlement failed');
  expect(settled).toEqual(['org_healthy']);
  expect(buffer.diagnostics()).toMatchObject({ pending: 255, active: 745, failingStreams: 255 });
});

test('background retry does not flush fresh traffic before the normal sampling age, then recovers it', async () => {
  let now = Date.parse('2026-09-08T12:00:00.000Z');
  const calls: RequestBatch[] = [];
  const buffer = new RequestBuffer(async b => { calls.push(b); return b.quantity - b.from; }, () => now);
  served(buffer);
  expect(await buffer.flush(false)).toEqual([]);
  expect(calls).toEqual([]);
  now += 60_000;
  expect(await buffer.flush(false)).toEqual([{ sandboxId: 'sbx_a', quantity: 1 }]);
  expect(calls).toHaveLength(1);
});

test('the numeric batch cap starts a fresh receipt after acknowledgement instead of overflowing an unsafe cumulative quantity', async () => {
  const batches: RequestBatch[] = [];
  const buffer = new RequestBuffer(async b => { batches.push(b); return b.quantity - b.from; }, Date.now,
    { streams: 10, perOrg: 10, page: 256, flushMs: 5_000, maxQuantity: 2 });
  served(buffer, policy(), 2);
  await buffer.flush();
  served(buffer);
  await buffer.flush();
  expect(batches.map(b => ({ id: b.id, from: b.from, quantity: b.quantity }))).toEqual([
    { id: batches[0].id, from: 0, quantity: 2 },
    { id: batches[1].id, from: 0, quantity: 1 },
  ]);
  expect(batches[0].id).not.toBe(batches[1].id);
});

test('drain refuses new reservations and returns bounded diagnostics for an outstanding admission or hung database write', async () => {
  const reservationBuffer = new RequestBuffer(async () => 0);
  reservationBuffer.reserve(policy());
  const reservationRemaining = await reservationBuffer.drain(20);
  expect(reservationRemaining).toMatchObject({ reserved: 1, active: 0, pending: 0 });
  expect(() => reservationBuffer.reserve(policy())).toThrow('backlog capacity');

  let entered!: () => void;
  const hungBuffer = new RequestBuffer(async () => await new Promise<number>(r => { entered = () => r(1); }));
  served(hungBuffer);
  const running = hungBuffer.flush();
  await Promise.resolve();
  const hungRemaining = await hungBuffer.drain(20);
  expect(hungRemaining).toMatchObject({ pending: 1, batches: 1 });
  entered();
  await running;
});

// ── The hour boundary, and the hour that follows it ─────────────────────────
//
// `policy.ts` is the start of the request's UTC hour (requestMeter.ts:31), so it
// is part of the stream key: at 13:00:00.000Z every live key is replaced by a
// brand-new one while the previous hour's streams still occupy the map. Both
// tests below fill the buffer with streams that are FULLY SETTLED and hold
// nothing at all — no reservation, no active capture, no pending batch — and
// then ask for one more. Refusing there does not shed load; reserve() throws,
// and sandboxProxy.ts:766 turns that into a 503, so the request is neither
// billed nor served.
function fillSettled(buffer: RequestBuffer, count: number, ts: string, orgs = 1) {
  for (let i = 0; i < count; i++) {
    buffer.reserve(policy({ ts, sandbox_id: `sbx_${i}`, org_id: `org_${i % orgs}` })).served();
  }
}

test('crossing the UTC hour boundary at the stream cap keeps metering instead of refusing until the next timed sweep', async () => {
  // 12:59:59 — a full buffer, every stream settled and idle.
  let now = Date.UTC(2026, 8, 12, 12, 59, 59, 0);
  const buffer = new RequestBuffer(async b => b.quantity - b.from, () => now,
    { streams: 200, perOrg: 200, page: 1_000, flushMs: 5_000, maxQuantity: 1_000_000_000 });
  fillSettled(buffer, 200, '2026-09-12T12:00:00.000Z');
  await buffer.flush();
  expect(buffer.diagnostics()).toMatchObject({ streams: 200, idle: 200, active: 0, pending: 0, rejected: 0 });

  // 13:00:00.001 — one millisecond into the new hour. Every arriving request now
  // needs a stream the map has no room for, and the sweep that would make room
  // is rate-limited to once per 60s, so it is not due for another 59 seconds.
  now = Date.UTC(2026, 8, 12, 13, 0, 0, 1);
  expect(() => buffer.reserve(policy({ ts: '2026-09-12T13:00:00.000Z', sandbox_id: 'sbx_0' })).served()).not.toThrow();

  // And it is not a one-slot reprieve: the whole new hour is admitted.
  for (let i = 1; i < 200; i++) {
    now += 5;
    buffer.reserve(policy({ ts: '2026-09-12T13:00:00.000Z', sandbox_id: `sbx_${i}` })).served();
  }
  const d = buffer.diagnostics();
  expect(d.rejected).toBe(0);
  expect(d.active).toBe(200);
  expect(d.streams).toBeLessThanOrEqual(200);
  // Nothing captured before the boundary was dropped on the floor.
  expect((await buffer.flush()).reduce((n, s) => n + s.quantity, 0)).toBe(200);
});

test('a buffer filled inside one hour reclaims idle streams instead of wedging until that hour ends', async () => {
  // The boundary is not the only way in. sweep() reclaims on `ts + 1h <= now`,
  // which is false for every stream of the CURRENT hour, so before this change a
  // buffer that filled at 13:05 stayed full until 14:00 no matter how long its
  // streams had been idle, refusing every new policy key for 55 minutes.
  let now = Date.UTC(2026, 8, 12, 13, 5, 0, 0);
  const buffer = new RequestBuffer(async b => b.quantity - b.from, () => now,
    { streams: 200, perOrg: 200, page: 1_000, flushMs: 5_000, maxQuantity: 1_000_000_000 });
  fillSettled(buffer, 200, '2026-09-12T13:00:00.000Z');
  await buffer.flush();

  // Half an hour later, still inside the same hour: every stream is idle and
  // fully settled, and a timed sweep has had 30 opportunities to run.
  now += 30 * 60_000;
  expect(buffer.diagnostics()).toMatchObject({ streams: 200, idle: 200, active: 0 });
  expect(() => buffer.reserve(policy({ ts: '2026-09-12T13:00:00.000Z', sandbox_id: 'sbx_new' })).served()).not.toThrow();
  expect(buffer.diagnostics().rejected).toBe(0);
  expect(buffer.diagnostics().reclaimed).toBeGreaterThan(0);
});

test('a per-organization cap reached inside one hour reclaims too, and settled usage survives the reclaim', async () => {
  let now = Date.UTC(2026, 8, 12, 13, 5, 0, 0);
  const settled: number[] = [];
  const buffer = new RequestBuffer(async b => { settled.push(b.quantity - b.from); return b.quantity - b.from; }, () => now,
    { streams: 10_000, perOrg: 50, page: 1_000, flushMs: 5_000, maxQuantity: 1_000_000_000 });
  fillSettled(buffer, 50, '2026-09-12T13:00:00.000Z');
  await buffer.flush();
  expect(settled.reduce((a, b) => a + b, 0)).toBe(50);

  now += 10 * 60_000;
  buffer.reserve(policy({ ts: '2026-09-12T13:00:00.000Z', sandbox_id: 'sbx_new' })).served();
  await buffer.flush();
  expect(buffer.diagnostics().rejected).toBe(0);
  expect(settled.reduce((a, b) => a + b, 0)).toBe(51);
});

test('reclaim never drops a stream holding unsettled work, so a genuinely saturated buffer still refuses', async () => {
  let now = Date.UTC(2026, 8, 12, 13, 5, 0, 0);
  let release!: (n: number) => void;
  const buffer = new RequestBuffer(async () => await new Promise<number>(r => { release = r; }), () => now,
    { streams: 3, perOrg: 3, page: 1, flushMs: 5_000, maxQuantity: 1_000_000_000 });
  // One stream mid-settlement (batch), one holding an unflushed capture (active),
  // one holding an open reservation. None of the three may be reclaimed.
  buffer.reserve(policy({ sandbox_id: 'sbx_batch' })).served();
  void buffer.flush();
  await Promise.resolve();
  buffer.reserve(policy({ sandbox_id: 'sbx_active' })).served();
  const open = buffer.reserve(policy({ sandbox_id: 'sbx_reserved' }));
  expect(buffer.diagnostics()).toMatchObject({ streams: 3, idle: 0, batches: 1, active: 1, reserved: 1 });

  now += 10 * 60_000;
  expect(() => buffer.reserve(policy({ sandbox_id: 'sbx_new' }))).toThrow('backlog capacity');
  expect(buffer.diagnostics().reclaimed).toBe(0);

  // The batch settles and that stream goes idle. The refusal above left a
  // one-second cooldown on the scan, which is the whole of the new bound: a
  // buffer that is full of unsettled work refuses for as long as it stays that
  // way, plus at most a second after it stops.
  release(1);
  await new Promise(r => setImmediate(r));
  expect(buffer.diagnostics().idle).toBe(1);
  expect(() => buffer.reserve(policy({ sandbox_id: 'sbx_new' }))).toThrow('backlog capacity');
  now += 1_000;
  expect(() => buffer.reserve(policy({ sandbox_id: 'sbx_new' })).served()).not.toThrow();
  open.release();
});

test('a fruitless reclaim scan is not repeated on every refused admission', async () => {
  let now = Date.UTC(2026, 8, 12, 13, 5, 0, 0);
  const buffer = new RequestBuffer(async b => b.quantity - b.from, () => now,
    { streams: 1, perOrg: 1, page: 1, flushMs: 5_000, maxQuantity: 1_000_000_000 });
  buffer.reserve(policy({ sandbox_id: 'sbx_busy' })).served();
  for (let i = 0; i < 5; i++) expect(() => buffer.reserve(policy({ sandbox_id: `sbx_${i}` }))).toThrow('backlog capacity');
  expect(buffer.diagnostics()).toMatchObject({ rejected: 5, reclaimed: 0, idle: 0 });
});

test('the backlog gauge is one log line of key=value, not an object printed one key per line', async () => {
  let now = 0;
  const buffer = new RequestBuffer(async () => { throw new Error('settlement down'); }, () => now);
  const warn = spyOn(console, 'warn').mockImplementation(() => {});
  try {
    served(buffer);
    await buffer.flush().catch(() => {});
    const lines = warn.mock.calls.filter(c => String(c[0]).startsWith('[request-meter] '));
    expect(lines.length).toBeGreaterThan(0);
    for (const c of lines) {
      expect(c.length).toBe(1);                       // no object argument
      expect(String(c[0])).not.toContain('\n');
    }
    expect(String(lines.find(c => String(c[0]).startsWith('[request-meter] backlog '))?.[0])).toMatch(/ streams=\d+ .*pending=\d+/);
  } finally { warn.mockRestore(); }
});

test('the backlog gauge prints at most once a minute, not once per flush that attempted something', async () => {
  let now = 0;
  const buffer = new RequestBuffer(async () => { throw new Error('settlement down'); }, () => now);
  const warn = spyOn(console, 'warn').mockImplementation(() => {});
  try {
    const backlogLines = () => warn.mock.calls.filter(c => String(c[0]).startsWith('[request-meter] backlog ')).length;
    served(buffer);
    await buffer.flush().catch(() => {});            // first attempt: fails, batch stays pending
    expect(backlogLines()).toBe(1);
    now = 2_000;                                      // backoff (1 s) passed: retried, still pending
    await buffer.flush().catch(() => {});
    expect(buffer.diagnostics()).toMatchObject({ pending: 1, attempts: 2 });
    expect(backlogLines()).toBe(1);
    now = 60_000;
    await buffer.flush().catch(() => {});
    expect(buffer.diagnostics().attempts).toBe(3);
    expect(backlogLines()).toBe(2);
  } finally { warn.mockRestore(); }
});
