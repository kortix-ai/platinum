// /api/auth bodies over the cap are refused before any auth code reads them.

import { describe, it, expect } from 'bun:test';
import { Hono } from 'hono';
import { AUTH_BODY_MAX_BYTES, authBodyLimit } from './bodyLimit';

function app() {
  const read: number[] = [];
  const a = new Hono();
  a.use('/api/auth/*', authBodyLimit);
  // Stands in for betterAuth.handler: it reads the whole raw request.
  a.all('/api/auth/*', async (c) => {
    const body = await c.req.raw.text();
    read.push(body.length);
    return c.json({ ok: true, bytes: body.length });
  });
  return { a, read };
}

const url = 'http://localhost/api/auth/sign-in/email';
const json = (n: number) => JSON.stringify({ email: 'a@b.c', password: 'x'.repeat(n) });

describe('authBodyLimit', () => {
  it('passes a normal sign-in body through untouched', async () => {
    const { a, read } = app();
    const body = json(64);
    const res = await a.request(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body });
    expect(res.status).toBe(200);
    expect(read).toEqual([body.length]);
  });

  it('passes a body exactly at the cap', async () => {
    const { a, read } = app();
    const body = 'x'.repeat(AUTH_BODY_MAX_BYTES);
    const res = await a.request(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body });
    expect(res.status).toBe(200);
    expect(read).toEqual([AUTH_BODY_MAX_BYTES]);
  });

  it('refuses a declared over-cap body with 413 and never reaches the handler', async () => {
    const { a, read } = app();
    const res = await a.request(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: json(AUTH_BODY_MAX_BYTES) });
    expect(res.status).toBe(413);
    const body = (await res.json()) as { code?: string };
    expect(body.code).toBe('payload_too_large');
    expect(read).toEqual([]);
  });

  it('refuses a chunked over-cap body after reading at most the cap', async () => {
    const { a, read } = app();
    let sent = 0;
    const chunk = new Uint8Array(64 * 1024).fill(120);
    const stream = new ReadableStream<Uint8Array>({
      pull(ctrl) {
        if (sent > 64 * AUTH_BODY_MAX_BYTES) { ctrl.close(); return; } // a 64 MiB body if fully drained
        sent += chunk.length; ctrl.enqueue(chunk);
      },
    });
    const req = new Request(url, { method: 'POST', headers: { 'content-type': 'application/json', 'transfer-encoding': 'chunked' }, body: stream, duplex: 'half' } as RequestInit);
    const res = await a.request(req);
    expect(res.status).toBe(413);
    expect(read).toEqual([]);
    expect(sent).toBeLessThan(AUTH_BODY_MAX_BYTES + 4 * chunk.length); // stopped near the cap, not at 64 MiB
  });

  it('leaves bodiless requests alone', async () => {
    const { a } = app();
    const res = await a.request('http://localhost/api/auth/get-session');
    expect(res.status).toBe(200);
  });
});

describe('server wiring', () => {
  it('server.ts mounts the cap before every other /api/auth middleware and handler', async () => {
    const src = await Bun.file(new URL('../server.ts', import.meta.url)).text();
    const cap = src.indexOf("app.use('/api/auth/*', authBodyLimit);");
    expect(cap).toBeGreaterThan(-1);
    const others = [...src.matchAll(/app\.(use|all|on|get|post)\(\s*['"`]\/api\/auth[^'"`]*['"`]/g)]
      .map((m) => m.index!)
      .filter((i) => i !== cap);
    expect(others.length).toBeGreaterThan(0);
    for (const i of others) expect(cap).toBeLessThan(i);
  });
});
