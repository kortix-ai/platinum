// PUT /v1/sandboxes/:id/files RIDES OUT A HOST-AGENT RESTART.
//
// Every host roll restarts the agent: new connections are refused and the
// ones in flight are cut. Both used to answer 500. Prod 2026-11-05 03:51:45:
// nine uploads in the second the fast host's agent restarted. Lane repro
// (upload loop across a restart): 25 of 853 PUTs answered 500 with "Unable to
// connect" (ConnectionRefused) or "The socket connection was closed
// unexpectedly" (ECONNRESET).
//
// The body is spooled whole before write_file, so the write is sent again from
// the spool: the guest's file ends complete either way. A host that has
// stopped heartbeating is not waited for, and other errors are not retried.
import { afterAll, beforeEach, expect, mock, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const spoolDir = mkdtempSync(join(tmpdir(), 'pt-files-restart-'));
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

const fail = (code: string, message: string) => Object.assign(new Error(message), { code });
/** What each write_file attempt does, in order; the last one repeats. */
let plan: Array<'refused' | 'reset' | 'other' | 'ok'>;
let heartbeating = true;
const attempts: string[] = [];
const actualInvm = await import('../invmAgent');
mock.module('../invmAgent', () => ({
  ...actualInvm,
  hostHeartbeating: () => heartbeating,
  writeFileStream: async (_id: string, _path: string, body: ReadableStream<Uint8Array>, size: number) => {
    const step = plan[Math.min(attempts.length, plan.length - 1)];
    // Every attempt gets the WHOLE body from the start (a fresh spool reader).
    const got = new Uint8Array(await new Response(body).arrayBuffer());
    attempts.push(`${step}:${got.byteLength}/${size}:${new TextDecoder().decode(got)}`);
    if (step === 'refused') throw fail('ConnectionRefused', 'Unable to connect. Is the computer able to access the url?');
    if (step === 'reset') throw fail('ECONNRESET', 'The socket connection was closed unexpectedly.');
    if (step === 'other') throw new Error('vsock-rpc proxy 502: guest went away');
  },
}));

const { sandboxesRoute } = await import('./sandboxes');
const app = new Hono<{ Variables: { auth: any } }>();
app.use('*', async (c, next) => { c.set('auth', { role: 'admin', orgId: 'org_a', userId: 'usr_1', apiKeyId: null }); await next(); });
app.route('/', sandboxesRoute);

const put = (body = 'hello world') => app.request('/sbx_r/files?path=/tmp/f.txt', {
  method: 'PUT', body, headers: { 'content-type': 'application/octet-stream', 'content-length': String(body.length) },
});

beforeEach(() => {
  row = { id: 'sbx_r', orgId: 'org_a', state: 'running', hostId: 'host_1', deletedAt: null, internalIp: '10.0.0.9', envVars: {}, metadata: {} };
  attempts.length = 0;
  heartbeating = true;
  plan = ['ok'];
});

test('a write refused while the agent restarts is sent again whole and answers 200', async () => {
  plan = ['refused', 'refused', 'ok'];
  const res = await put();
  expect(res.status).toBe(200);
  expect(attempts).toEqual(['refused:11/11:hello world', 'refused:11/11:hello world', 'ok:11/11:hello world']);
});

test('a write cut mid-flight by the restart is sent again whole and answers 200', async () => {
  plan = ['reset', 'ok'];
  const res = await put();
  expect(res.status).toBe(200);
  expect(attempts).toEqual(['reset:11/11:hello world', 'ok:11/11:hello world']);
});

test('a host that stopped heartbeating is not waited for', async () => {
  heartbeating = false;
  plan = ['refused', 'ok'];
  const res = await put();
  expect(res.status).toBeGreaterThanOrEqual(500);
  expect(attempts.length).toBe(1);
});

test('any other error is not retried', async () => {
  plan = ['other', 'ok'];
  const res = await put();
  expect(res.status).toBe(500);
  expect(attempts.length).toBe(1);
});
