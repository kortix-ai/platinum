// The E2B and Daytona planes' upload bodies are admitted like native ones.
//
// Before: a compat upload (Daytona files/upload, upload-v2, bulk-upload; E2B
// envd POST /files) was buffered whole with no admission, and an envd RPC
// message was read to Bun's 128 MiB request cap; the planes sit outside the
// /v1 middleware. Now an upload holds a body-budget lease for its bytes while
// it is buffered and written, and an RPC message stops at the /v1 JSON cap.
// Run: `bun test src/compat/core/uploadBody.test.ts`
import { test, expect, beforeEach } from 'bun:test';

process.env.PT_BODY_BUDGET_BYTES = String(8 * 1024 * 1024);
process.env.PT_BODY_BUDGET_WAIT_MS = '50';
process.env.PT_BODY_BUDGET_UNDECLARED_PRECHARGE_BYTES = String(64 * 1024);

const { withAdmittedBody, readRpcBody } = await import('./uploadBody');
const { bodyBudgetStats, _resetBodyBudgetForTests, acquireBodyBudget } = await import('../../bodyBudget');
const { CompatError } = await import('./sandboxService');

const KiB = 1024, MiB = 1024 * KiB;
beforeEach(() => _resetBodyBudgetForTests());

const stream = (total: number, chunk = 64 * KiB, breakAfter = Infinity) => {
  let sent = 0;
  return new ReadableStream<Uint8Array>({
    pull(ctl) {
      if (sent >= breakAfter) { ctl.error(new Error('client stream broke')); return; }
      if (sent >= total) { ctl.close(); return; }
      const n = Math.min(chunk, total - sent);
      const b = new Uint8Array(n);
      for (let i = 0; i < n; i++) b[i] = (sent + i) & 0xff;
      sent += n;
      ctl.enqueue(b);
    },
  });
};
const req = (body: BodyInit | ReadableStream, headers: Record<string, string> = {}) =>
  new Request('http://compat.test/upload', { method: 'POST', body: body as any, headers, duplex: 'half' } as any);

test('a declared upload holds a lease of its bytes x factor while it is written, and gives it back', async () => {
  let held = -1;
  const out = await withAdmittedBody(req(new Uint8Array(300 * KiB), { 'content-length': String(300 * KiB) }), 3, async (bytes) => {
    held = bodyBudgetStats().inUseBytes;
    return bytes.byteLength;
  });
  expect(out).toBe(300 * KiB);
  expect(held).toBe(900 * KiB);
  expect(bodyBudgetStats().inUseBytes).toBe(0);
});

test('an undeclared (chunked) upload starts at the pre-charge, grows with its bytes, and arrives intact', async () => {
  let held = -1, got: Uint8Array | null = null;
  await withAdmittedBody(req(stream(1 * MiB + 7)), 1, async (bytes) => {
    held = bodyBudgetStats().inUseBytes;
    got = bytes;
  });
  expect(got!.byteLength).toBe(1 * MiB + 7);
  for (const i of [0, 255, 256, 65_537, 1 * MiB + 6]) expect(got![i]).toBe(i & 0xff);
  expect(held).toBeGreaterThanOrEqual(1 * MiB + 7);
  expect(held).toBeLessThanOrEqual(8 * MiB);
  expect(bodyBudgetStats().inUseBytes).toBe(0);
});

test('past the budget an upload is a 503 before its body is read, and nothing stays held', async () => {
  const hog = await acquireBodyBudget(8 * MiB - 100 * KiB);
  try {
    let ran = false;
    const e = await withAdmittedBody(req(new Uint8Array(200 * KiB), { 'content-length': String(200 * KiB) }), 1, async () => { ran = true; })
      .catch((x) => x);
    expect(e).toBeInstanceOf(CompatError);
    expect(e.status).toBe(503);
    expect(ran).toBe(false);
    // A chunked body that outgrows the budget mid-read is refused at that point.
    const e2 = await withAdmittedBody(req(stream(4 * MiB)), 1, async () => { ran = true; }).catch((x) => x);
    expect(e2).toBeInstanceOf(CompatError);
    expect(e2.status).toBe(503);
    expect(ran).toBe(false);
  } finally { hog(); }
  expect(bodyBudgetStats().inUseBytes).toBe(0);
});

test('a write that fails still gives the lease back', async () => {
  const e = await withAdmittedBody(req(new Uint8Array(10), { 'content-length': '10' }), 1, async () => { throw new Error('write failed'); })
    .catch((x) => x);
  expect(String(e)).toContain('write failed');
  expect(bodyBudgetStats().inUseBytes).toBe(0);
});

test('an envd RPC message stops at the /v1 JSON cap: 413 at the cap, not after the whole body', async () => {
  const e = await readRpcBody(req(stream(64 * MiB, 256 * KiB, 8 * MiB + 512 * KiB))).catch((x) => x);
  expect(e).toBeInstanceOf(CompatError);
  expect(e.status).toBe(413);
  const ok = await readRpcBody(req(JSON.stringify({ pid: 7 }), { 'content-type': 'application/json' }));
  expect(new TextDecoder().decode(ok)).toBe('{"pid":7}');
  expect((await readRpcBody(new Request('http://compat.test/rpc', { method: 'POST' }))).byteLength).toBe(0);
});
