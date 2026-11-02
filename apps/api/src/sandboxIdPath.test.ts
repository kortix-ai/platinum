import { describe, expect, it } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { canonicalSandboxId, canonicalSandboxPath, canonicalSandboxRequest } from './sandboxIdPath';

const ULID = '01M52S9TRXV9CW12M7JDPYFBC2';

describe('compat short ids reach native /v1 routes', () => {
  it('the id a Daytona/E2B response carries maps to the stored id', () => {
    expect(canonicalSandboxPath(`/v1/sandboxes/${ULID.toLowerCase()}/exec`)).toBe(`/v1/sandboxes/sbx_${ULID}/exec`);
    expect(canonicalSandboxPath(`/v1/sandboxes/${ULID.toLowerCase()}`)).toBe(`/v1/sandboxes/sbx_${ULID}`);
    expect(canonicalSandboxPath(`/v1/sandboxes/sbx_${ULID.toLowerCase()}/files`)).toBe(`/v1/sandboxes/sbx_${ULID}/files`);
    expect(canonicalSandboxPath(`/v1/sandboxes/SBX_${ULID}/terminal`)).toBe(`/v1/sandboxes/sbx_${ULID}/terminal`);
    expect(canonicalSandboxPath(`/v1/sandboxes/${ULID}/processes/p_1`)).toBe(`/v1/sandboxes/sbx_${ULID}/processes/p_1`);
  });

  it('leaves the stored spelling, other routes and non-ULID segments alone', () => {
    expect(canonicalSandboxPath(`/v1/sandboxes/sbx_${ULID}/exec`)).toBeNull();
    expect(canonicalSandboxPath('/v1/sandboxes')).toBeNull();
    expect(canonicalSandboxPath('/v1/sandboxes/')).toBeNull();
    expect(canonicalSandboxPath('/v1/sandboxes/batch')).toBeNull();
    expect(canonicalSandboxPath('/v1/sandboxes/sbx_test_1/exec')).toBeNull();
    expect(canonicalSandboxPath(`/v1/templates/${ULID.toLowerCase()}`)).toBeNull();
    expect(canonicalSandboxPath(`/api/daytona/sandbox/${ULID.toLowerCase()}`)).toBeNull();
  });

  it('only a real ULID shape is rewritten (Crockford alphabet, timestamp 0-7)', () => {
    expect(canonicalSandboxId('81M52S9TRXV9CW12M7JDPYFBC2')).toBeNull(); // timestamp out of range
    expect(canonicalSandboxId('01M52S9TRXV9CW12M7JDPYFBCU')).toBeNull(); // U is not Crockford
    expect(canonicalSandboxId('01M52S9TRXV9CW12M7JDPYFBC')).toBeNull();  // 25 chars
    expect(canonicalSandboxId(ULID.toLowerCase())).toBe(`sbx_${ULID}`);
  });
});

describe('the ingress rewrite keeps the request whole', () => {
  it('a PUT with a streamed body arrives at the canonical path with the same bytes, query and headers', async () => {
    const body = new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode('hello giga')); c.close(); } });
    const req = new Request(`http://api.test/v1/sandboxes/${ULID.toLowerCase()}/files?path=/tmp/x`, {
      method: 'PUT', body, headers: { authorization: 'Bearer k', 'x-pt-peer-ip': '10.0.0.1' }, duplex: 'half',
    } as RequestInit);
    const out = canonicalSandboxRequest(req)!;
    expect(out.url).toBe(`http://api.test/v1/sandboxes/sbx_${ULID}/files?path=/tmp/x`);
    expect(out.method).toBe('PUT');
    expect(out.headers.get('authorization')).toBe('Bearer k');
    expect(out.headers.get('x-pt-peer-ip')).toBe('10.0.0.1');
    expect(await out.text()).toBe('hello giga');
  });

  it('a stored-id request is passed through untouched', () => {
    expect(canonicalSandboxRequest(new Request(`http://api.test/v1/sandboxes/sbx_${ULID}/exec`, { method: 'POST', body: '{}' }))).toBeNull();
  });

  it('server.ts canonicalizes before the terminal upgrade and before Hono', () => {
    const src = readFileSync(join(import.meta.dir, 'server.ts'), 'utf8');
    const at = src.indexOf('canonicalSandboxRequest(reqWithPeer)');
    expect(at).toBeGreaterThan(0);
    expect(at).toBeLessThan(src.indexOf("url.pathname.endsWith('/terminal')"));
    expect(at).toBeLessThan(src.indexOf('return app.fetch(reqWithPeer, srv)'));
  });
});
