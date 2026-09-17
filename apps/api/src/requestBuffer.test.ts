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

test('the backlog gauge prints at most once a minute, not once per flush that attempted something', async () => {
  let now = 0;
  const buffer = new RequestBuffer(async () => { throw new Error('settlement down'); }, () => now);
  const warn = spyOn(console, 'warn').mockImplementation(() => {});
  try {
    const backlogLines = () => warn.mock.calls.filter(c => c[0] === '[request-meter] backlog').length;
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
