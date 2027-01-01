// A large exec reply on the direct path: the control plane on the sandbox's
// own host dials the VM's vsock.sock (invmAgent.ts openSession) instead of the
// host agent. Every read there is bounded: by the call's deadline until the
// reply's first chunk is in, by the stall window and the floor after. A guest
// that sends the length and stalls left the call pending and its slot held.
// With no slot free when the length is in, the reply is refused at once and
// the guest's connection closed.
//
// A stand-in guest listens on <PT_VM_DATA_ROOT>/<sandbox>/vsock.sock, answers
// the CONNECT handshake, then one framed reply as the test scripts it.
import { afterAll, beforeEach, expect, mock, test } from 'bun:test';
import { createServer, type Server, type Socket } from 'node:net';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Hono } from 'hono';

const MiB = 1024 * 1024;
const root = mkdtempSync(join(tmpdir(), 'pt-exec-large-sess-'));
process.env.PT_VM_DATA_ROOT = root;
delete process.env.PT_VSOCK_PROXY_URL;
process.env.PT_EXEC_LARGE_REPLY_RATE_WINDOW_MS = '300';

const ORG = 'org_big';
const SBX = {
  id: 'sbx_sess', orgId: ORG, templateId: 'tpl_1', hostId: 'host_1', state: 'running', deletedAt: null,
  internalIp: '10.0.0.2', vsockCid: 4242, envVars: {}, metadata: {}, language: 'python',
};
const selectChain: any = {
  from() { return this; }, where() { return this; }, innerJoin() { return this; }, leftJoin() { return this; },
  orderBy() { return this; }, offset() { return this; },
  limit() { return Promise.resolve([SBX]); },
  then(resolve: any, reject: any) { return Promise.resolve([SBX]).then(resolve, reject); },
};
mock.module('../db/client', () => ({
  db: {
    select: () => selectChain, execute: async () => [],
    insert: () => ({ values: async () => undefined, onConflictDoNothing: () => ({}) }),
    update: () => ({ set: () => ({ where: async () => undefined }) }),
    transaction: async (cb: any) => cb({}),
  },
  sql: {}, url: '',
}));
let enqueued = 0;
const actualPolicy = await import('../hostCommandPolicy');
mock.module('../hostCommandPolicy', () => ({ ...actualPolicy, enqueueHostCommand: async () => { enqueued++; return 'cmd_stub'; } }));

const { sandboxesRoute } = await import('./sandboxes');
const { apiOnError } = await import('../apiOnError');
const { __setConfigValueForTest } = await import('../config');
const replyBudget = await import('../execReplyBudget');
const { base64TextReply } = await import('./execLargeFrames.fixture');

const app = new Hono<{ Variables: { auth: any } }>();
app.use('*', async (c, next) => { c.set('auth', { role: 'org', orgId: ORG, apiKeyId: 'key_x', userId: 'usr_x' }); await next(); });
app.onError(apiOnError);
app.route('/', sandboxesRoute);
__setConfigValueForTest('limits.org_overrides', { [ORG]: { execOutputMaxMiB: 192 } });

/** How the guest answers: the frame, and how many of its bytes before it stalls (null: all). */
let script: { frame: Uint8Array; stallAfter: number | null } = { frame: new Uint8Array(0), stallAfter: null };
let closedByCp = 0;
mkdirSync(join(root, SBX.id), { recursive: true });
const guest: Server = createServer((sock: Socket) => {
  let handshook = false;
  let buf = Buffer.alloc(0);
  let answered = false;
  sock.on('close', () => { closedByCp++; });
  sock.on('error', () => {});
  sock.on('data', async (d) => {
    if (!handshook) { handshook = true; sock.write('OK 18047\n'); return; }
    buf = Buffer.concat([buf, d as Buffer]);
    if (answered || buf.length < 4 || buf.length < 4 + buf.readUInt32BE(0)) return;
    answered = true;
    const { frame, stallAfter } = script;
    const head = Buffer.alloc(4);
    head.writeUInt32BE(frame.length, 0);
    sock.write(head);
    const upTo = stallAfter ?? frame.length;
    for (let i = 0; i < upTo && !sock.destroyed; i += MiB) {
      if (!sock.write(frame.subarray(i, Math.min(upTo, i + MiB)))) await new Promise((r) => sock.once('drain', r));
    }
    // stallAfter: keep the connection open and send nothing more
  });
});
await new Promise<void>((r) => guest.listen(join(root, SBX.id, 'vsock.sock'), () => r()));
afterAll(() => { guest.close(); rmSync(root, { recursive: true, force: true }); });
beforeEach(() => { replyBudget.__resetExecReplyBudgetForTest(); closedByCp = 0; enqueued = 0; });

const request = (cmd: string, timeout_ms: number) => app.request(`/${SBX.id}/exec`, {
  method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ cmd: ['sh', '-c', cmd], timeout_ms }),
});
async function until(cond: () => boolean, ms = 5000) {
  const end = Date.now() + ms;
  while (!cond() && Date.now() < end) await Bun.sleep(20);
  return cond();
}

const FRAME_64 = base64TextReply(64 * MiB);

test('direct path: a 64 MiB reply passes whole, its transfer paced by the client, not cut by the call\'s deadline', async () => {
  script = { frame: FRAME_64, stallAfter: null };
  const res = await request('base64 < /tmp/f', 2000);
  expect(res.status).toBe(200);
  // Read steadily (well above the floor) for longer than the call's 2 s deadline.
  const t0 = Date.now();
  let n = 0;
  for await (const c of res.body as any) { n += c.length; await Bun.sleep(40); }
  expect(Date.now() - t0).toBeGreaterThan(2000);
  expect(n).toBe(FRAME_64.length + 11);
  expect(replyBudget.execReplyBudgetStats()).toMatchObject({ activeStreams: 0, started: 1 });
}, 30000);

test('direct path: a guest that sends the length and stalls answers within the call\'s deadline, 500 command ran; its slot comes back', async () => {
  script = { frame: FRAME_64, stallAfter: 0 };
  const t0 = Date.now();
  const res = await request('base64 < /tmp/f', 2000); // the call's deadline: 2 s + 2 s
  const body = await res.json() as any;
  expect(res.status).toBe(500);
  expect(body.code).toBe('exec_reply_cut');
  expect(Date.now() - t0).toBeLessThan(6000);
  expect(enqueued).toBe(0);
  expect(await until(() => replyBudget.execReplyBudgetStats().activeStreams === 0)).toBe(true);
  expect(await until(() => closedByCp >= 1)).toBe(true);
}, 30000);

test('direct path: a guest that stalls partway is cut after the stall window; the response is aborted and the slot comes back', async () => {
  script = { frame: FRAME_64, stallAfter: 2 * MiB };
  const res = await request('base64 < /tmp/f', 2000);
  expect(res.status).toBe(200);
  const t0 = Date.now();
  let cut: unknown = null;
  try { await res.text(); } catch (e) { cut = e; }
  expect(cut).not.toBeNull();
  expect(Date.now() - t0).toBeLessThan(3000);
  expect(await until(() => replyBudget.execReplyBudgetStats().activeStreams === 0)).toBe(true);
  expect(await until(() => closedByCp >= 1)).toBe(true);
}, 30000);

test('direct path: with the org at its 8, a large reply is refused when its length is in (500 exec_output_busy) and the guest is hung up on', async () => {
  const held = Array.from({ length: 8 }, () => replyBudget.takeLargeStream(ORG));
  script = { frame: FRAME_64, stallAfter: null };
  const t0 = Date.now();
  const res = await request('base64 < /tmp/f', 2000);
  const body = await res.json() as any;
  expect(res.status).toBe(500);
  expect(body).toMatchObject({ code: 'exec_output_busy', command_ran: true, retryable: false, limit_scope: 'org', limit: 8 });
  expect(Date.now() - t0).toBeLessThan(2000);
  expect(enqueued).toBe(0);
  expect(await until(() => closedByCp >= 1)).toBe(true);
  expect(replyBudget.execReplyBudgetStats()).toMatchObject({ activeStreams: 8, refusedOrg: 1 });
  for (const r of held) r();
}, 30000);
