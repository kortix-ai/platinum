// The caller's mistakes on the file, replace and expose routes are 4xx with a
// machine code — never a 500, never a 200 for something that did not happen.
//
// Each case below is one the giga eval caught on dev (2026-10-16):
//   files.deep.misuse_is_4xx_not_500       mkdir/PUT under a file, PUT onto a directory, DELETE /
//   files.deep.replace_never_silently_noops replace answered ok:true while sed failed
//   network.port_param_validation          DELETE /expose/abc 500'd, /expose/99999 answered 200
//
// Run: cd apps/api && bun test src/api/sandboxFiles.misuse.test.ts
import { afterAll, beforeEach, expect, mock, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const spoolDir = mkdtempSync(join(tmpdir(), 'pt-files-misuse-'));
process.env.PT_FILE_UPLOAD_SPOOL_DIR = spoolDir;
afterAll(() => rmSync(spoolDir, { recursive: true, force: true }));

const { Hono } = await import('hono');

let row: any;
let dbTouched = 0;
const dbFake: any = {
  select: () => {
    dbTouched++;
    const chain: any = {
      from: () => chain, where: () => chain, orderBy: () => chain,
      limit: () => Promise.resolve(row ? [row] : []),
      then: (resolve: any, reject: any) => Promise.resolve(row ? [row] : []).then(resolve, reject),
    };
    return chain;
  },
  insert: () => ({ values: async () => undefined, returning: async () => [] }),
  update: () => { dbTouched++; return { set: () => ({ where: () => ({ returning: async () => [] }) }) }; },
  delete: () => ({ where: async () => undefined }),
  execute: async () => [],
  transaction: async (fn: any) => fn(dbFake),
};
mock.module('../db/client', () => ({ db: dbFake, sql: {}, url: '' }));

let writeError: Error | null = null;
let mkdirReply: { ok: boolean; error?: string } = { ok: true };
let execReply: any = { ok: true, exit_code: 0, stdout: '', stderr: '' };
const deleted: string[] = [];
const execs: string[][] = [];
const actualInvm = await import('../invmAgent');
mock.module('../invmAgent', () => ({
  ...actualInvm,
  writeFileStream: async (...args: any[]) => {
    const body = args[2] as ReadableStream<Uint8Array>;
    if (writeError) { await body.cancel('guest refused'); throw writeError; }
    for await (const _ of body) { /* drain */ }
  },
  mkdir: async () => mkdirReply,
  deletePath: async (_id: string, path: string) => { deleted.push(path); return { ok: true }; },
  execInvm: async (_id: string, cmd: string[]) => { execs.push(cmd); return execReply; },
}));

const { sandboxesRoute } = await import('./sandboxes');

const app = new Hono<{ Variables: { auth: any } }>();
app.use('*', async (c, next) => { c.set('auth', { role: 'admin', orgId: 'org_a', userId: 'usr_1', apiKeyId: null }); await next(); });
app.route('/', sandboxesRoute);

beforeEach(() => {
  row = { id: 'sbx_s', orgId: 'org_a', state: 'running', hostId: 'host_1', deletedAt: null, internalIp: '10.0.0.9', envVars: {}, metadata: {} };
  writeError = null;
  mkdirReply = { ok: true };
  execReply = { ok: true, exit_code: 0, stdout: '', stderr: '' };
  deleted.length = 0;
  execs.length = 0;
  dbTouched = 0;
});

const body = async (res: Response) => (await res.json()) as any;

test('mkdir under a regular file is 409 not_a_directory', async () => {
  mkdirReply = { ok: false, error: 'mkdir /root/wt/file.txt: not a directory' };
  const res = await app.request('/sbx_s/files/mkdir?path=/root/wt/file.txt/sub', { method: 'POST' });
  expect(res.status).toBe(409);
  expect((await body(res)).code).toBe('not_a_directory');
});

test('an unrecognised guest mkdir failure is still a 500', async () => {
  mkdirReply = { ok: false, error: 'mkdir /x: input/output error' };
  const res = await app.request('/sbx_s/files/mkdir?path=/x', { method: 'POST' });
  expect(res.status).toBe(500);
});

test('mkdir and PUT on a full guest disk are 507 disk_full, not 500 internal', async () => {
  // giga load.disk_pressure (L15) phase A, 2026-10-17: PUT answered 500 "no space left on device".
  mkdirReply = { ok: false, error: 'mkdir /x: no space left on device' };
  let res = await app.request('/sbx_s/files/mkdir?path=/x', { method: 'POST' });
  expect(res.status).toBe(507);
  expect((await body(res)).code).toBe('disk_full');

  writeError = new Error('write /root/after-full.txt: no space left on device');
  res = await app.request('/sbx_s/files?path=/root/after-full.txt', { method: 'PUT', body: 'x', headers: { 'content-length': '1' } });
  expect(res.status).toBe(507);
  const b = await body(res);
  expect(b.code).toBe('disk_full');
  expect(b.error).toContain('disk_gb');
});

test('PUT onto a directory is 409 not_a_file; PUT under a file is 409 not_a_directory', async () => {
  writeError = new Error('open /root/wt: is a directory');
  let res = await app.request('/sbx_s/files?path=/root/wt', { method: 'PUT', body: 'x', headers: { 'content-length': '1' } });
  expect(res.status).toBe(409);
  expect((await body(res)).code).toBe('not_a_file');

  writeError = new Error('open /root/wt/file.txt/child: not a directory');
  res = await app.request('/sbx_s/files?path=/root/wt/file.txt/child', { method: 'PUT', body: 'x', headers: { 'content-length': '1' } });
  expect(res.status).toBe(409);
  expect((await body(res)).code).toBe('not_a_directory');
});

test('a transport failure on PUT stays a 500, even when it says "no such file"', async () => {
  writeError = new Error('dial unix /run/pt/vsock.sock: connect: no such file or directory');
  const res = await app.request('/sbx_s/files?path=/root/a', { method: 'PUT', body: 'x', headers: { 'content-length': '1' } });
  expect(res.status).toBe(500);
});

test('DELETE of the root is refused before the guest sees it, in every spelling', async () => {
  for (const p of ['/', '//', '/./', '/.']) {
    const res = await app.request(`/sbx_s/files?path=${encodeURIComponent(p)}&recurse=true`, { method: 'DELETE' });
    expect(res.status).toBe(400);
    expect((await body(res)).code).toBe('root_delete_refused');
  }
  expect(deleted).toEqual([]);
  const ok = await app.request('/sbx_s/files?path=/tmp/x&recurse=true', { method: 'DELETE' });
  expect(ok.status).toBe(200);
  expect(deleted).toEqual(['/tmp/x']);
});

test('replace reports a failed sed as ok:false 422, not ok:true', async () => {
  execReply = { ok: true, exit_code: 123, stdout: "sed: -e expression #1, char 13: unknown option to `s'\n", stderr: '' };
  const res = await app.request('/sbx_s/files/replace', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ path: '/root/rp', find: 'old', replace: 'new' }),
  });
  expect(res.status).toBe(422);
  const j = await body(res);
  expect(j.ok).toBe(false);
  expect(j.code).toBe('replace_failed');
  expect(j.error).toContain('unknown option');
});

test('replace builds one expression whatever delimiters the text holds', async () => {
  const res = await app.request('/sbx_s/files/replace', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ path: '/root/rp', find: 'old', replace: 'u/r#l|x!y@z%' }),
  });
  expect(res.status).toBe(200);
  expect((await body(res)).ok).toBe(true);
  expect(execs[0][2]).toContain(`'s/old/u\\/r#l|x!y@z%/g'`);
});

test('DELETE /expose/:port refuses anything that is not a port, before touching the row', async () => {
  for (const p of ['abc', '0', '-1', '99999', '80abc', '1e3']) {
    const res = await app.request(`/sbx_s/expose/${p}`, { method: 'DELETE' });
    expect(res.status).toBe(400);
    expect((await body(res)).code).toBe('bad_request');
  }
  expect(dbTouched).toBe(0);
});
