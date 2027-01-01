// exec / run-code output over the 16 MiB RPC frame cap (docs/exec.md: "fails
// the call"). The guest runs the command and sends its reply; the host agent
// refuses a frame that big with 502 "oversized framed reply N" (vsockrpc.go).
// /exec answered that as 504 exec_timeout and /run-code as 502 "exec failed",
// and the edge replaces the body of a 502/504 with its own: prod 2026-11-16
// gave a plain-text "error code: 502" and a 504 with no JSON at all, nothing an
// SDK could surface. Now both are a typed 413 output_too_large, and the
// command is never re-sent (that would run it twice).
//
// Drives the REAL handlers over a stubbed DB and a stubbed execInvm, with the
// real apiOnError as the app's error boundary (files/grep relies on it).
import { beforeEach, expect, mock, test } from 'bun:test';
import { Hono } from 'hono';

let enqueued = 0;
let execCalls = 0;
let queued: { result: unknown; errorMessage: string | null };
let execError: () => Error = () => new Error('unset');

let selectQueue: any[][] = [];
const selectChain: any = {
  from() { return this; }, where() { return this; }, innerJoin() { return this; }, leftJoin() { return this; },
  orderBy() { return this; }, offset() { return this; },
  limit() { return Promise.resolve(selectQueue.shift() ?? []); },
  then(resolve: any, reject: any) { return Promise.resolve(selectQueue.shift() ?? []).then(resolve, reject); },
};
mock.module('../db/client', () => ({
  db: {
    select: () => selectChain,
    execute: async () => [],
    insert: () => ({ values: async () => undefined, onConflictDoNothing: () => ({}) }),
    update: () => ({ set: () => ({ where: async () => undefined }) }),
    transaction: async (cb: any) => cb({}),
  },
  sql: {}, url: '',
}));

const actualInvm = await import('../invmAgent');
mock.module('../invmAgent', () => ({
  ...actualInvm,
  execInvm: async () => { execCalls++; throw execError(); },
}));
const actualPolicy = await import('../hostCommandPolicy');
mock.module('../hostCommandPolicy', () => ({
  ...actualPolicy,
  enqueueHostCommand: async () => { enqueued++; return 'cmd_stub'; },
}));
const actualHelpers = await import('./_helpers');
mock.module('./_helpers', () => ({
  ...actualHelpers,
  waitForCommand: async () => queued,
}));

const { sandboxesRoute } = await import('./sandboxes');
const { apiOnError } = await import('../apiOnError');

const ORG = 'org_out';
const app = new Hono<{ Variables: { auth: any } }>();
app.use('*', async (c, next) => { c.set('auth', { role: 'org', orgId: ORG, apiKeyId: 'key_x', userId: 'usr_x' }); await next(); });
app.onError(apiOnError);
app.route('/', sandboxesRoute);

const SBX = {
  id: 'sbx_out', orgId: ORG, templateId: 'tpl_1', hostId: 'host_1', state: 'running', deletedAt: null,
  internalIp: '10.0.0.2', vsockCid: 4242, envVars: {}, metadata: {}, language: 'python',
};
const MiB = 1024 * 1024;
const hostText = 'vsock-rpc proxy 502: oversized framed reply 17000123\n';
// What the client threw before (the host agent's text on a plain error), and
// what it throws now (invmAgent.ts RpcReplyTooLarge).
const forms: Array<[string, () => Error]> = [
  ['plain error with the host text', () => new Error(hostText)],
  ['RpcReplyTooLarge', () => new (actualInvm as any).RpcReplyTooLarge(hostText, 17_000_123)],
];

beforeEach(() => { enqueued = 0; execCalls = 0; queued = { result: { ok: true }, errorMessage: null }; });

const post = (path: string, body: unknown) => {
  // Enough copies of the row for every lookup the route makes.
  selectQueue = Array.from({ length: 8 }, () => [SBX]);
  return app.request(path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
};

function expectOutputTooLarge(label: string, status: number, body: any) {
  expect([label, status]).toEqual([label, 413]);
  expect(body.code).toBe('output_too_large');
  expect(body.max_bytes).toBe(16 * MiB);
  expect(body.error).toContain('16 MiB');
  expect(body.error).toContain('/tmp/out.log');
  expect(body.error).not.toMatch(/timed out/i);
}

test('POST /exec: output over the cap is 413 output_too_large, not a 504 "timed out", and never re-sent', async () => {
  for (const [label, f] of forms) {
    execError = f;
    const res = await post('/sbx_out/exec', { cmd: ['sh', '-c', 'head -c 17M /dev/zero | tr "\\0" a'], timeout_ms: 30000 });
    expectOutputTooLarge(label, res.status, await res.json());
    expect([label, execCalls, enqueued]).toEqual([label, 1, 0]);
    execCalls = 0;
  }
});

test('POST /run-code: output over the cap is 413 output_too_large, not a 502 "exec failed", and never re-sent', async () => {
  for (const [label, f] of forms) {
    execError = f;
    const res = await post('/sbx_out/run-code', { code: 'print("a" * (17 << 20))', lang: 'python' });
    const body: any = await res.json();
    expectOutputTooLarge(label, res.status, body);
    expect(body.lang).toBe('python');
    expect([label, execCalls]).toEqual([label, 1]);
    execCalls = 0;
  }
});

test('GET /files/grep over the cap is a typed 413 through apiOnError, not 502 "exec failed"', async () => {
  for (const [label, f] of forms) {
    execError = f;
    selectQueue = Array.from({ length: 8 }, () => [SBX]);
    const res = await app.request('/sbx_out/files/grep?path=/workspace&pattern=x');
    const body: any = await res.json();
    expect([label, res.status, body.code]).toEqual([label, 413, 'reply_too_large']);
    expect(body.max_bytes).toBe(16 * MiB);
  }
});

test('a lost dial is still what it was: exec falls through to the queue, run-code answers its 502', async () => {
  execError = () => Object.assign(new Error('connect ECONNREFUSED /var/platinum/data/vms/sbx_out/vsock.sock'), { code: 'ECONNREFUSED' });
  const r1 = await post('/sbx_out/exec', { cmd: ['true'], timeout_ms: 30000 });
  expect(r1.status).toBe(200);
  expect(enqueued).toBe(1);
  const r2 = await post('/sbx_out/run-code', { code: 'print(1)', lang: 'python' });
  expect(r2.status).toBe(502);
  expect(((await r2.json()) as any).error).toBe('exec failed');
});

test('the same through the host queue: 413, from a host that caps the guest and from one that does not', async () => {
  execError = () => Object.assign(new Error('connect ECONNREFUSED /var/platinum/data/vms/sbx_out/vsock.sock'), { code: 'ECONNREFUSED' });
  const exec = () => post('/sbx_out/exec', { cmd: ['yes'], timeout_ms: 30000 });
  for (const [label, answer] of [
    ['the guest kept to the cap', { result: { stdout: '', stderr: '', exit_code: 0, error: 'output_too_large', output_too_large: true }, errorMessage: null }],
    ['the host refused the reply', { result: null, errorMessage: 'response too large: 67108901' }],
  ] as const) {
    queued = answer;
    const res = await exec();
    expectOutputTooLarge(label, res.status, await res.json());
  }
  expect(enqueued).toBe(2);
  // What a command prints is never taken for the host's word.
  queued = { result: { stdout: 'response too large: 1', stderr: '', exit_code: 0, error: '' }, errorMessage: null };
  expect((await exec()).status).toBe(200);
  queued = { result: null, errorMessage: 'vsock dial: connection refused' };
  expect([(await exec()).status]).toEqual([200]);
});
