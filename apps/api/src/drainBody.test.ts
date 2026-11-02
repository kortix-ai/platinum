// An early refusal must reach a client that sends its whole body before reading.
//
// Real Bun.serve, real socket: the failure is a TCP reset, which no in-process
// app.request() can show. The client below writes the full body and only then
// looks at what came back, as Python's urllib does. Without the drain, Bun
// answers, closes, and the client's writes hit ECONNRESET (and behind Cloudflare
// the request becomes a 502 page) — giga volume.deep.single_write_cap_413.
import { afterAll, expect, test } from 'bun:test';
import { connect } from 'node:net';
import { Hono } from 'hono';
import { discardUnreadBody, drainBeforeRefusal } from './drainBody';

const CAP = 4 * 1024 * 1024;
const app = new Hono();
// Refuses on Content-Length alone, exactly like the volume write route.
app.put('/drained', drainBeforeRefusal(async (c) => c.json({ error: 'too big', code: 'payload_too_large' }, 413)));
app.put('/accepted', drainBeforeRefusal(async (c) => {
  const n = (await c.req.arrayBuffer()).byteLength;
  return c.json({ ok: true, n }, 201);
}));
const srv = Bun.serve({ port: 0, fetch: app.fetch, maxRequestBodySize: 64 * CAP });
afterAll(() => srv.stop(true));

/** Send headers + the whole body, then report how the connection ended. */
function putWholeBody(path: string, size: number): Promise<{ ended: 'close' | string; response: string }> {
  return new Promise((resolve) => {
    const sock = connect(srv.port!, '127.0.0.1');
    let response = '';
    let settled = false;
    const done = (ended: string) => { if (!settled) { settled = true; resolve({ ended, response }); } };
    sock.on('data', (d) => { response += d.toString('latin1'); });
    sock.on('error', (e: any) => done(e.code ?? String(e)));
    sock.on('close', () => done('close'));
    sock.write(`PUT ${path} HTTP/1.1\r\nHost: t\r\nContent-Type: application/octet-stream\r\nContent-Length: ${size}\r\nConnection: close\r\n\r\n`);
    const chunk = Buffer.alloc(1 << 20, 120);
    let sent = 0;
    const pump = () => {
      while (sent < size) {
        const n = Math.min(chunk.length, size - sent);
        sent += n;
        if (!sock.write(n === chunk.length ? chunk : chunk.subarray(0, n))) { sock.once('drain', pump); return; }
      }
    };
    pump();
  });
}

test('a refusal sent before the body was read reaches a send-everything client intact', async () => {
  const r = await putWholeBody('/drained', 16 * CAP);
  expect(r.ended).toBe('close');               // not ECONNRESET
  expect(r.response.startsWith('HTTP/1.1 413')).toBe(true);
  expect(r.response).toContain('payload_too_large');
}, 30_000);

test('a handler that read its body is untouched', async () => {
  const r = await putWholeBody('/accepted', CAP);
  expect(r.ended).toBe('close');
  expect(r.response.startsWith('HTTP/1.1 201')).toBe(true);
  expect(r.response).toContain(`"n":${CAP}`);
}, 30_000);

test('discarding is bounded by bytes and by time', async () => {
  // A stream that never ends: the time bound must cut it.
  let pulls = 0;
  const endless = new ReadableStream<Uint8Array>({ pull(ctl) { pulls++; ctl.enqueue(new Uint8Array(1024)); } });
  const t0 = Date.now();
  await discardUnreadBody(new Request('http://x/', { method: 'PUT', body: endless }), { maxBytes: Number.MAX_SAFE_INTEGER, timeoutMs: 200 });
  expect(Date.now() - t0).toBeLessThan(2000);
  expect(pulls).toBeGreaterThan(0);

  // A stream larger than the byte bound stops at it.
  let read = 0;
  const big = new ReadableStream<Uint8Array>({ pull(ctl) { read += 1024; ctl.enqueue(new Uint8Array(1024)); } });
  await discardUnreadBody(new Request('http://x/', { method: 'PUT', body: big }), { maxBytes: 10 * 1024, timeoutMs: 5000 });
  expect(read).toBeLessThan(64 * 1024);
});

test('a body already read, or none at all, is left alone', async () => {
  const used = new Request('http://x/', { method: 'PUT', body: 'abc' });
  await used.text();
  await discardUnreadBody(used);
  await discardUnreadBody(new Request('http://x/'));
});
