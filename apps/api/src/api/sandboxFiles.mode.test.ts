// PUT /v1/sandboxes/:id/files?mode= — the mode applied, and the mode reported.
//
// Prod 2026-11-16 (docs verification, published clients): PUT mode=0755 onto
// an existing 0644 file answered "mode":"755" and the file stayed 644; a PUT
// with no mode onto a 0755 file answered "644" and the file stayed 755. The
// guest's O_CREATE mode only reaches a file the write creates, and the route
// echoed the request instead of the file.
//
// The guest is a small fake with the in-VM agent's semantics (pinned on the
// real agent by hosts/invm-agent writefile_mode_test.go): a current agent
// applies `mode` exactly under set_mode and reports `file_mode`; an older one
// ignores set_mode and reports only what was asked. Every case asserts the
// reply against the fake file, not against the request.
import { afterAll, beforeEach, expect, mock, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const spoolDir = mkdtempSync(join(tmpdir(), 'pt-files-mode-'));
process.env.PT_FILE_UPLOAD_SPOOL_DIR = spoolDir;
afterAll(() => rmSync(spoolDir, { recursive: true, force: true }));

const { Hono } = await import('hono');

let row: any;
const dbFake: any = {
  select: () => {
    const chain: any = {
      from: () => chain, where: () => chain, orderBy: () => chain,
      limit: () => Promise.resolve(row ? [row] : []),
      then: (resolve: any, reject: any) => Promise.resolve(row ? [row] : []).then(resolve, reject),
    };
    return chain;
  },
  insert: () => ({ values: async () => undefined, returning: async () => [] }),
  update: () => ({ set: () => ({ where: async () => undefined }) }),
  delete: () => ({ where: async () => undefined }),
  execute: async () => [],
  transaction: async (fn: any) => fn(dbFake),
};
mock.module('../db/client', () => ({ db: dbFake, sql: {}, url: '' }));

// The guest: path -> permission bits.
const UMASK = 0o022;
let files = new Map<string, number>();
let agent: 'current' | 'old' = 'current';
let statFails = false;
const writes: Array<{ mode: number; opts: any }> = [];
let stats = 0;
const actualInvm = await import('../invmAgent');
mock.module('../invmAgent', () => ({
  ...actualInvm,
  writeFileStream: async (_id: string, path: string, body: ReadableStream<Uint8Array>, size: number, mode: number, _t: number, _s: unknown, _l: unknown, opts: any) => {
    for await (const _ of body) { /* drain */ }
    writes.push({ mode, opts });
    const existing = files.get(path);
    const created = (mode || 0o644) & ~UMASK;
    if (agent === 'old') {
      files.set(path, existing ?? created);
      return { ok: true, size, mode: mode || 0o644 };
    }
    const now = opts?.setMode ? mode : (opts?.atomic ? created : (existing ?? created));
    files.set(path, now);
    return { ok: true, size, mode: mode || 0o644, file_mode: now, ...(opts?.atomic ? { atomic: true } : {}) };
  },
  statFile: async (_id: string, path: string) => {
    stats++;
    if (statFails) throw new Error('vsock-rpc proxy 502: vsock dial: connection refused');
    return files.has(path) ? { ok: true, size: 1, mode: files.get(path) } : { ok: false, error: `stat ${path}: no such file or directory` };
  },
}));

const { sandboxesRoute, parsePutFileMode } = await import('./sandboxes');
const app = new Hono<{ Variables: { auth: any } }>();
app.use('*', async (c, next) => { c.set('auth', { role: 'admin', orgId: 'org_a', userId: 'usr_1', apiKeyId: null }); await next(); });
app.route('/', sandboxesRoute);

beforeEach(() => {
  row = { id: 'sbx_s', orgId: 'org_a', state: 'running', hostId: 'host_1', deletedAt: null, internalIp: '10.0.0.9', envVars: {}, metadata: {} };
  files = new Map();
  agent = 'current';
  statFails = false;
  writes.length = 0;
  stats = 0;
});

const put = async (query: string, route = 'files') => {
  const res = await app.request(`/sbx_s/${route}?path=/w/app.sh${query}`, { method: 'PUT', body: '#!/bin/sh\n', headers: { 'content-length': '10' } });
  return { res, body: await res.json() as any };
};
const octal = (path = '/w/app.sh') => files.get(path)!.toString(8);

test('mode=0755 onto an existing 0644 file is applied, and the reply is the file\'s mode', async () => {
  files.set('/w/app.sh', 0o644);
  const { res, body } = await put('&mode=0755');
  expect(res.status).toBe(200);
  expect(octal()).toBe('755');
  expect(body).toEqual({ ok: true, size: 10, mode: '755' });
  expect(writes[0]).toEqual({ mode: 0o755, opts: { atomic: false, setMode: true } });
  expect(stats).toBe(0); // a current agent reports the mode itself: no extra round trip
});

test('no mode onto an existing 0755 file keeps 0755, and the reply says 755, not 644', async () => {
  files.set('/w/app.sh', 0o755);
  const { body } = await put('');
  expect(octal()).toBe('755');
  expect(body.mode).toBe('755');
  // Exactly the request an SDK write always made: no set_mode, the 0644 create default.
  expect(writes[0]).toEqual({ mode: 0o644, opts: { atomic: false } });
});

test('no mode on a new file: 0644, reported', async () => {
  const { body } = await put('');
  expect(octal()).toBe('644');
  expect(body.mode).toBe('644');
});

test('an explicit mode is exact on a new file too (no umask) and on the atomic route', async () => {
  const a = await put('&mode=0777');
  expect([octal(), a.body.mode]).toEqual(['777', '777']);
  files.clear();
  writes.length = 0;
  const b = await put('&mode=0700', 'files/atomic');
  expect([octal(), b.body.mode, b.body.atomic]).toEqual(['700', '700', true]);
  expect(writes[0].opts).toEqual({ atomic: true, setMode: true });
});

test('an agent that predates file_mode: the reply is read back with a stat, so it is still the truth', async () => {
  // Such an agent cannot apply a mode to an existing file (template rebuild).
  // The reply must not claim it did.
  agent = 'old';
  files.set('/w/app.sh', 0o644);
  const { res, body } = await put('&mode=0755');
  expect(res.status).toBe(200);
  expect(octal()).toBe('644');
  expect(body.mode).toBe('644');
  expect(stats).toBe(1);
});

test('when even the stat fails, the reply leaves mode out rather than guess', async () => {
  agent = 'old';
  statFails = true;
  files.set('/w/app.sh', 0o644);
  const { res, body } = await put('&mode=0755');
  expect(res.status).toBe(200);
  expect(body).toEqual({ ok: true, size: 10 });
});

test('a mode that is not octal permission bits is 400 invalid_mode, and nothing is written', async () => {
  for (const bad of ['abc', '0o755', '8', '999', '17777', '-1', '0x1ed', '７５５']) {
    const { res, body } = await put(`&mode=${encodeURIComponent(bad)}`);
    expect([bad, res.status, body.code]).toEqual([bad, 400, 'invalid_mode']);
  }
  expect(writes).toHaveLength(0);
});

test('parsePutFileMode', () => {
  expect(parsePutFileMode(undefined)).toBeUndefined();
  expect(parsePutFileMode('')).toBeUndefined();
  for (const [raw, want] of [['755', 0o755], ['0755', 0o755], ['00644', 0o644], ['4755', 0o4755], ['0', 0], ['7777', 0o7777]] as const) {
    expect([raw, parsePutFileMode(raw)]).toEqual([raw, want]);
  }
  for (const bad of ['abc', '0o755', '8', '10000', '07777 ', ' 755', '1.5']) expect([bad, parsePutFileMode(bad)]).toEqual([bad, null]);
});
