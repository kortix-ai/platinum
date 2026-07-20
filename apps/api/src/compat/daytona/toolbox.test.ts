// C2 — Daytona toolbox bulk-download hardening.
//
// Drives the REAL /toolbox/:id/files/bulk-download handler with auth + the
// neutral fileService mocked (no DB, no vsock). Covers the input caps (path
// count, non-string paths), the cumulative 128 MiB byte cap, and a full
// round-trip through a real multipart parser to prove the streamed wire format
// is byte-compatible with what the @daytona/sdk busboy parser expects.
//
// mock.module is process-global in bun; CI runs this file on its own, so the
// module stubs here never leak into a sibling suite.

import { describe, it, expect, mock } from 'bun:test';

// Auth middleware: accept any request with a fixed org context.
mock.module('../core/auth', () => ({
  authenticateCompat: async () => ({ role: 'org', orgId: 'org_test', apiKeyId: 'key_t', userId: 'usr_t' }),
  extractCompatToken: () => 'pt_live_test',
}));

// Controllable per-path bytes for fs.readFile. sandboxService (and its real
// CompatError) stays untouched so the handler's `instanceof CompatError` holds.
let fileBytes: Record<string, Uint8Array> = {};
const readCalls: string[] = [];
mock.module('../core/fileService', () => ({
  readFile: async (_auth: any, _id: string, path: string) => {
    readCalls.push(path);
    const b = fileBytes[path];
    if (b == null) throw new Error(`no mock bytes for ${path}`);
    return b;
  },
}));

const { daytonaToolboxRoute } = await import('./toolbox');

function bulkDownload(paths: unknown) {
  return daytonaToolboxRoute.request('/sbx_1/files/bulk-download', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ paths }),
  });
}

describe('daytona toolbox bulk-download hardening', () => {
  it('rejects >64 paths with 400', async () => {
    fileBytes = {};
    readCalls.length = 0;
    const paths = Array.from({ length: 65 }, (_, i) => `/f${i}`);
    const res = await bulkDownload(paths);
    expect(res.status).toBe(400);
    const body: any = await res.json();
    expect(body.message).toBe('too many paths; max 64');
    // The cap is enforced before any read.
    expect(readCalls.length).toBe(0);
  });

  it('rejects a non-string path with 400 before any read', async () => {
    fileBytes = { '/a': new Uint8Array([1]) };
    readCalls.length = 0;
    const res = await bulkDownload(['/a', 123]);
    expect(res.status).toBe(400);
    const body: any = await res.json();
    expect(body.message).toBe('path must be a string');
    expect(readCalls.length).toBe(0);
  });

  it('aborts with 413 when cumulative bytes exceed 128 MiB', async () => {
    const chunk = 45 * 1024 * 1024; // 3 × 45 MiB = 135 MiB > 128 MiB
    fileBytes = {
      '/big0': new Uint8Array(chunk),
      '/big1': new Uint8Array(chunk),
      '/big2': new Uint8Array(chunk),
    };
    readCalls.length = 0;
    const res = await bulkDownload(['/big0', '/big1', '/big2']);
    expect(res.status).toBe(413);
    const body: any = await res.json();
    expect(body.code).toBe('result_too_large');
  });

  it('streams a multipart body that parses back to the input files', async () => {
    const hello = new TextEncoder().encode('hello world');
    const bin = new Uint8Array([0, 1, 2, 253, 254, 255]); // binary — must survive byte-exact
    fileBytes = { '/a.txt': hello, '/b.bin': bin };
    readCalls.length = 0;

    const res = await bulkDownload(['/a.txt', '/b.bin']);
    expect(res.status).toBe(200);

    const ct = res.headers.get('content-type') ?? '';
    expect(ct).toMatch(/^multipart\/form-data; boundary=pt-/);
    const boundary = ct.split('boundary=')[1];

    const bodyBuf = await res.arrayBuffer();

    // Explicit wire-format assertion: exact part header + closing boundary bytes.
    // latin1 preserves bytes 0-255 1:1, so substring checks are byte-accurate.
    const raw = new TextDecoder('latin1' as any).decode(bodyBuf);
    expect(raw.startsWith(
      `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="/a.txt"\r\n` +
      `Content-Type: application/octet-stream\r\nContent-Length: 11\r\n\r\n`,
    )).toBe(true);
    expect(raw.endsWith(`--${boundary}--\r\n`)).toBe(true);

    // And it parses through a real multipart parser (same job busboy does).
    const form = await new Request('http://x/', {
      method: 'POST',
      headers: { 'content-type': ct },
      body: bodyBuf,
    }).formData();
    const files = form.getAll('file') as File[];
    expect(files.length).toBe(2);
    expect(files[0].name).toBe('/a.txt');
    expect(new Uint8Array(await files[0].arrayBuffer())).toEqual(hello);
    expect(files[1].name).toBe('/b.bin');
    expect(new Uint8Array(await files[1].arrayBuffer())).toEqual(bin);
  });
});
