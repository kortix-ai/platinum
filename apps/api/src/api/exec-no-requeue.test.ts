// Differential regression test for the /exec DOUBLE-EXECUTION (prod 2026-07-31).
//
// POST /:id/exec tries the direct vsock path, and on any throw fell through to
// the host_commands queue. A TIMEOUT is not a delivery failure: the command
// reached the guest and may still be running, so the queued re-dispatch ran the
// payload a SECOND time. Measured in prod: one call carrying
// `setsid nohup cargo test &` executed twice, 32s apart, and took 67s to return
// a failure it already knew about at 33s.
//
// Drives the REAL handler over a stubbed DB and a stubbed invmAgent, so the
// timeout is deterministic:
//   • OLD code: catch → enqueueHostCommand → the payload runs again
//   • NEW code: 504 exec_timeout, queue never touched
//
// The connect-failure case must still fall through — that is what the fallback
// exists for (CH crash, agent restart), and there the guest never ran anything.
import { test, expect, mock } from 'bun:test';
import { Hono } from 'hono';

let enqueued = 0;
let execError: Error | null = null;

const selectChain: any = {
  from() { return this; }, where() { return this; },
  orderBy() { return this; }, offset() { return this; },
  limit() { return Promise.resolve(selectQueue.shift() ?? []); },
};
let selectQueue: any[][] = [];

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
  execInvm: async () => { throw execError; },
}));

// Counting the enqueue IS the assertion: one row here == one extra run of the
// user's command inside the sandbox.
const actualPolicy = await import('../hostCommandPolicy');
mock.module('../hostCommandPolicy', () => ({
  ...actualPolicy,
  enqueueHostCommand: async () => { enqueued++; return 'cmd_stub'; },
}));
const actualHelpers = await import('./_helpers');
mock.module('./_helpers', () => ({
  ...actualHelpers,
  waitForCommand: async () => ({ result: { ok: true }, errorMessage: null }),
}));

const { sandboxesRoute } = await import('./sandboxes');

const ORG = 'org_exec';
const app = new Hono<{ Variables: { auth: any } }>();
app.use('*', async (c, next) => { c.set('auth', { role: 'org', orgId: ORG, apiKeyId: 'key_x', userId: 'usr_x' }); await next(); });
app.onError((err: any, c: any) => c.json({ error: String(err?.message ?? err), code: 'internal' }, 500));
app.route('/', sandboxesRoute);

const RUNNING_SBX = {
  id: 'sbx_exec', orgId: ORG, templateId: 'tpl_1', hostId: 'host_1',
  state: 'running', deletedAt: null, internalIp: '10.0.0.2', vsockCid: 4242, envVars: null,
};

const callExec = async () => {
  selectQueue = [[RUNNING_SBX]];
  return app.request('/sbx_exec/exec', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ cmd: ['sh', '-c', 'setsid nohup sleep 300 & echo launched'], timeout_ms: 30000 }),
  });
};

test('a timed-out exec is NOT re-dispatched to the queue', async () => {
  enqueued = 0;
  execError = Object.assign(new Error('The operation was aborted'), { name: 'AbortError' });
  const res = await callExec();
  console.log(`[exec-no-requeue] timeout → status=${res.status} enqueued=${enqueued}`);
  expect(enqueued).toBe(0);      // OLD code: 1 — the second execution
  expect(res.status).toBe(504);
  expect(((await res.json()) as { code?: string }).code).toBe('exec_timeout');
});

test('the guest-side read timeout is also not re-dispatched', async () => {
  enqueued = 0;
  // The exact string prod recorded on every one of these.
  execError = new Error('read unix @->/var/platinum/data/vms/sbx_exec/vsock.sock: i/o timeout');
  const res = await callExec();
  expect(enqueued).toBe(0);
  expect(res.status).toBe(504);
});

test('a real vsock failure STILL falls through to the queue', async () => {
  enqueued = 0;
  execError = Object.assign(new Error('connect ECONNREFUSED /var/platinum/data/vms/sbx_exec/vsock.sock'), { code: 'ECONNREFUSED' });
  const res = await callExec();
  console.log(`[exec-no-requeue] connect-refused → status=${res.status} enqueued=${enqueued}`);
  expect(enqueued).toBe(1);      // the fallback still does its job
  expect(res.status).toBe(200);
});
