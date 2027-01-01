// An exec whose reply is cut after the host agent began answering ran ONCE.
//
// The host agent (vsockrpc.go) writes its status line only once it holds the
// guest's whole reply frame, and the guest (invm-agent doExec) writes that frame
// only once the command has exited. So a 2xx proves the command ran. A
// connection reset after it (some body bytes, then ECONNRESET) read exactly
// like a dial that never landed: isRetryableExecFailure matched ECONNRESET,
// runExecUnderBudget sent the command through the host_commands queue, and the
// caller got 200 from a SECOND run. Reproduced for an org with no setting: an
// 8 MiB reply cut mid-body gave enqueued=1 and the second run's 200.
//
// Now: a cut after the host answered is 500 exec_reply_cut, command_ran: true,
// retryable: false, and nothing is sent again. The same holds for the host's own
// 502s once its write to the guest had succeeded: "vsock read header:" (no reply
// byte yet: 500 exec_transport, command_ran: null) and "vsock read body:" (the
// guest had begun answering: exec_reply_cut). A failure before that (a reset
// before any response byte, the host's "vsock dial:" / "vsock write:") is re-sent
// through the queue exactly as before.
//
// Drives the REAL /exec and /run-code handlers and the REAL guest RPC client
// (execInvm -> rpcJSONViaProxy -> readRpcReply) against a stand-in host agent
// over TLS; only the database and the host_commands queue are stubbed. The env
// is set before invmAgent loads (it reads PT_VSOCK_PROXY_URL at import), so
// every import here is dynamic. One process per file (scripts/test-files.sh).
import { afterAll, beforeEach, describe, expect, mock, test } from 'bun:test';
import { Hono } from 'hono';
import { createServer } from 'node:net';
import { createServer as createHttpsServer } from 'node:https';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readFileSync } from 'node:fs';
import { hostA_CERT, hostA_KEY } from './orgSecrets/testCerts';

const MiB = 1024 * 1024;

// ── the stand-in host agent's address, before invmAgent reads it ────────────
const port = await new Promise<number>((resolve) => {
  const s = createServer();
  s.listen(0, '127.0.0.1', () => { const p = (s.address() as { port: number }).port; s.close(() => resolve(p)); });
});
const caDir = mkdtempSync(join(tmpdir(), 'pt-exec-cut-'));
writeFileSync(join(caDir, 'host.crt'), hostA_CERT);
process.env.PT_VSOCK_PROXY_PORT = String(port);
process.env.PT_VSOCK_PROXY_URL = `https://127.0.0.1:${port}`;
process.env.PT_VSOCK_PROXY_CA = join(caDir, 'host.crt');
process.env.PT_EXEC_STREAM_KEEPALIVE_MS = '40';

// ── database: every sandbox read is the running row; the host lookup misses,
// so the dial uses PT_VSOCK_PROXY_URL ─────────────────────────────────────────
const ORG = 'org_cut';
const LONG_ORG = 'org_cut_long';
const SBX = {
  id: 'sbx_01KZXGKYQDPMXXYCYV8ESH2MCR', orgId: ORG, templateId: 'tpl_1', hostId: 'host_1', state: 'running',
  deletedAt: null, internalIp: '10.0.0.2', vsockCid: 4242, envVars: null, metadata: {}, language: 'python',
};
const selectChain: any = {
  from() { return this; }, where() { return this; }, innerJoin() { return this; }, leftJoin() { return this; },
  orderBy() { return this; }, offset() { return this; },
  limit() { return Promise.resolve([SBX]); },
  then(resolve: any, reject: any) { return Promise.resolve([SBX]).then(resolve, reject); },
};
mock.module('./db/client', () => ({
  db: {
    select: () => selectChain,
    execute: async () => [],
    insert: () => ({ values: async () => undefined, onConflictDoNothing: () => ({}) }),
    update: () => ({ set: () => ({ where: async () => undefined }) }),
    transaction: async (cb: any) => cb({}),
  },
  sql: {}, url: '',
}));

// ── the queue: one enqueue here is one more run of the caller's command ─────
let enqueued = 0;
const actualPolicy = await import('./hostCommandPolicy');
mock.module('./hostCommandPolicy', () => ({
  ...actualPolicy,
  enqueueHostCommand: async () => { enqueued++; return 'cmd_stub'; },
}));
const actualHelpers = await import('./api/_helpers');
mock.module('./api/_helpers', () => ({
  ...actualHelpers,
  waitForCommand: async () => ({ result: { ok: true, stdout: 'second run\n', exit_code: 0 }, errorMessage: null }),
}));

const { sandboxesRoute, isRetryableExecFailure, isExecReplyCut, isExecOutcomeUnknown } = await import('./api/sandboxes');
const { apiOnError } = await import('./apiOnError');
const { ensureErrorCode } = await import('./apiError');
const { K, __setConfigValueForTest } = await import('./config');
const { rpcReplyStarted, rpcRequestDelivered } = await import('./invmAgent');
__setConfigValueForTest(K.ORG_OVERRIDES, { [LONG_ORG]: { execLongStream: true } });

const app = new Hono<{ Variables: { auth: any } }>();
app.use('*', ensureErrorCode);
app.use('*', async (c, next) => {
  c.set('auth', { role: 'org', orgId: c.req.header('x-test-org') ?? ORG, apiKeyId: 'key_x', userId: 'usr_x' });
  await next();
});
app.onError(apiOnError);
app.route('/v1/sandboxes', sandboxesRoute);

// ── the stand-in host agent ──────────────────────────────────────────────────
/** [u32 BE len][json], the guest's frame the host relays. */
function frame(obj: unknown): Buffer {
  const json = Buffer.from(JSON.stringify(obj));
  const out = Buffer.alloc(4 + json.length);
  out.writeUInt32BE(json.length, 0);
  json.copy(out, 4);
  return out;
}
const reply = (stdoutBytes: number) => frame({ ok: true, stdout: 'x'.repeat(stdoutBytes), exit_code: 0 });

type HostMode =
  /** 200 and the whole frame. */
  | { kind: 'whole'; frame: Buffer }
  /** 200, `send` bytes of the frame, then the connection is destroyed (declared length, or chunked as Go sends a large one). */
  | { kind: 'cut'; frame: Buffer; send: number; chunked: boolean }
  /** The request is read, then the connection is destroyed: no status line, no byte. */
  | { kind: 'reset-before-any-byte' }
  /** The host's own refusal, as http.Error writes it before anything reached the guest. */
  | { kind: 'host-502'; text: string };
let mode: HostMode = { kind: 'whole', frame: reply(4) };
/** Requests the host saw: each one is a run of the command in the guest. */
let hostRuns = 0;
const host = createHttpsServer({ cert: hostA_CERT, key: hostA_KEY }, (req, res) => {
  req.on('data', () => {});
  req.on('end', () => {
    hostRuns++;
    const m = mode;
    if (m.kind === 'reset-before-any-byte') { req.socket.destroy(); return; }
    if (m.kind === 'host-502') { res.writeHead(502, { 'content-type': 'text/plain', connection: 'close' }); res.end(m.text); return; }
    if (m.kind === 'whole') {
      res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': String(m.frame.length), connection: 'close' });
      res.end(m.frame);
      return;
    }
    res.writeHead(200, { 'content-type': 'application/octet-stream', connection: 'close',
      ...(m.chunked ? {} : { 'content-length': String(m.frame.length) }) });
    res.write(m.frame.subarray(0, m.send), () => setTimeout(() => req.socket.destroy(), 20));
  });
});
await new Promise<void>((r) => host.listen(port, '127.0.0.1', () => r()));
afterAll(async () => {
  await new Promise<void>((r) => host.close(() => r()));
  rmSync(caDir, { recursive: true, force: true });
});

beforeEach(() => { enqueued = 0; hostRuns = 0; });

const exec = (timeout_ms = 30_000, org = ORG) => app.request(`/v1/sandboxes/${SBX.id}/exec`, {
  method: 'POST', headers: { 'content-type': 'application/json', 'x-test-org': org },
  body: JSON.stringify({ cmd: ['sh', '-c', 'echo $RANDOM >> /tmp/runs; yes | head -c 8M'], timeout_ms }),
});

function expectReplyCut(status: number, body: any) {
  expect({ status, code: body.code, command_ran: body.command_ran, retryable: body.retryable })
    .toEqual({ status: 500, code: 'exec_reply_cut', command_ran: true, retryable: false });
  expect(body.error).toContain('not run again');
  expect(body.result).toBeUndefined();
}

describe('POST /exec, an org with no setting', () => {
  test('a small reply cut mid-body after the 200: one run, 500 exec_reply_cut, nothing re-queued', async () => {
    const f = reply(200 * 1024);
    mode = { kind: 'cut', frame: f, send: 64 * 1024, chunked: false };
    const res = await exec();
    const body: any = await res.json();
    console.log(`[exec-reply-cut] small cut -> status=${res.status} code=${body.code} hostRuns=${hostRuns} enqueued=${enqueued}`);
    expectReplyCut(res.status, body);
    expect({ hostRuns, enqueued }).toEqual({ hostRuns: 1, enqueued: 0 });   // before: enqueued 1, 200 "second run"
  });

  test('an 8 MiB reply, chunked as the host sends it, cut after 2 MiB: one run, 500 exec_reply_cut', async () => {
    mode = { kind: 'cut', frame: reply(8 * MiB), send: 2 * MiB, chunked: true };
    const res = await exec();
    const body: any = await res.json();
    console.log(`[exec-reply-cut] 8 MiB cut -> status=${res.status} code=${body.code} hostRuns=${hostRuns} enqueued=${enqueued}`);
    expectReplyCut(res.status, body);
    expect({ hostRuns, enqueued }).toEqual({ hostRuns: 1, enqueued: 0 });
  });

  test('a cut inside the 4-byte frame length (one byte of body) is still after the 200: not re-sent', async () => {
    mode = { kind: 'cut', frame: reply(1000), send: 1, chunked: true };
    const res = await exec();
    expectReplyCut(res.status, await res.json());
    expect(enqueued).toBe(0);
  });

  test('a reset before any response byte is a dial that never landed: re-sent through the queue, as before', async () => {
    mode = { kind: 'reset-before-any-byte' };
    const res = await exec();
    const body: any = await res.json();
    console.log(`[exec-reply-cut] reset before any byte -> status=${res.status} hostRuns=${hostRuns} enqueued=${enqueued}`);
    expect(res.status).toBe(200);
    expect(body.result.stdout).toBe('second run\n');
    expect(enqueued).toBe(1);
  });

  test("the host's own 502 from its dial (nothing reached the guest) is re-sent through the queue, as before", async () => {
    mode = { kind: 'host-502', text: 'vsock dial: dial unix /var/platinum/data/vms/x/vsock.sock: connect: connection refused\n' };
    const res = await exec();
    expect(res.status).toBe(200);
    expect(((await res.json()) as any).result.stdout).toBe('second run\n');
    expect(enqueued).toBe(1);
  });

  test('host 502 "vsock read header: … connection reset" (request written, no reply byte): 500 exec_transport, command_ran null, not re-queued', async () => {
    mode = { kind: 'host-502', text: 'vsock read header: read unix @->/var/platinum/data/vms/x/vsock.sock: read: connection reset by peer\n' };
    const res = await exec();
    const body: any = await res.json();
    console.log(`[exec-reply-cut] host read-header reset -> status=${res.status} code=${body.code} enqueued=${enqueued}`);
    expect({ status: res.status, code: body.code, command_ran: body.command_ran, retryable: body.retryable })
      .toEqual({ status: 500, code: 'exec_transport', command_ran: null, retryable: false });
    expect('command_ran' in body).toBe(true);
    expect({ hostRuns, enqueued }).toEqual({ hostRuns: 1, enqueued: 0 });   // before: enqueued 1, 200 "second run"
  });

  test('host 502 "vsock read header: EOF" is exec_transport too (was a 504 "timed out")', async () => {
    mode = { kind: 'host-502', text: 'vsock read header: EOF\n' };
    const res = await exec();
    const body: any = await res.json();
    expect([res.status, body.code, body.command_ran, enqueued]).toEqual([500, 'exec_transport', null, 0]);
  });

  test('host 502 "vsock read body: … connection reset" (the guest had begun answering): 500 exec_reply_cut, not re-queued', async () => {
    mode = { kind: 'host-502', text: 'vsock read body: read unix @->/var/platinum/data/vms/x/vsock.sock: read: connection reset by peer\n' };
    const res = await exec();
    expectReplyCut(res.status, await res.json());
    expect(enqueued).toBe(0);
  });

  test('host 502 "vsock write: … connection reset" (nothing delivered) is still re-sent through the queue', async () => {
    mode = { kind: 'host-502', text: 'vsock write: write unix @->/var/platinum/data/vms/x/vsock.sock: write: connection reset by peer\n' };
    const res = await exec();
    expect([res.status, ((await res.json()) as any).result.stdout, enqueued]).toEqual([200, 'second run\n', 1]);
  });

  test('host 502 "vsock read header: … i/o timeout" keeps its 504 exec_timeout', async () => {
    mode = { kind: 'host-502', text: 'vsock read header: read unix @->/var/platinum/data/vms/x/vsock.sock: i/o timeout\n' };
    const res = await exec();
    expect([res.status, ((await res.json()) as any).code, enqueued]).toEqual([504, 'exec_timeout', 0]);
  });

  test('a whole reply is the 200 it always was', async () => {
    mode = { kind: 'whole', frame: frame({ ok: true, stdout: 'once\n', exit_code: 0 }) };
    const res = await exec();
    const body: any = await res.json();
    expect([res.status, body.result.stdout, enqueued]).toEqual([200, 'once\n', 0]);
  });
});

describe('the other routes on the same transport', () => {
  test('a streamed exec (long commands on) cut after the 200 answers exec_reply_cut in its body, never re-queued', async () => {
    mode = { kind: 'cut', frame: reply(200 * 1024), send: 64 * 1024, chunked: false };
    const res = await exec(150_000, LONG_ORG);
    expect(res.status).toBe(200);
    expect(res.headers.get('x-pt-exec-streamed')).toBe('1');
    const body = JSON.parse(await res.text());
    expect({ code: body.code, command_ran: body.command_ran, retryable: body.retryable })
      .toEqual({ code: 'exec_reply_cut', command_ran: true, retryable: false });
    expect({ hostRuns, enqueued }).toEqual({ hostRuns: 1, enqueued: 0 });
  });

  test('a streamed exec whose host read the header in vain answers exec_transport with command_ran null in its body', async () => {
    mode = { kind: 'host-502', text: 'vsock read header: read unix @->x: read: connection reset by peer\n' };
    const res = await exec(150_000, LONG_ORG);
    const body = JSON.parse(await res.text());
    expect([res.status, body.code, body.command_ran, body.retryable, enqueued]).toEqual([200, 'exec_transport', null, false, 0]);
  });

  test('POST /run-code cut after the 200 is not sent a second time by execInvmRetry', async () => {
    mode = { kind: 'cut', frame: reply(200 * 1024), send: 64 * 1024, chunked: false };
    const res = await app.request(`/v1/sandboxes/${SBX.id}/run-code`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ code: 'open("/tmp/runs","a").write("1")', lang: 'python' }),
    });
    console.log(`[exec-reply-cut] run-code cut -> status=${res.status} hostRuns=${hostRuns}`);
    expect(res.status).toBe(502);   // run-code's own "exec failed"
    expect(hostRuns).toBe(1);   // before: 2, the retry ran the cell again
  });

  test('POST /run-code after a reset before any byte keeps its one retry', async () => {
    mode = { kind: 'reset-before-any-byte' };
    const res = await app.request(`/v1/sandboxes/${SBX.id}/run-code`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ code: 'print(1)', lang: 'python' }),
    });
    expect(res.status).toBe(502);
    expect(hostRuns).toBe(2);
  });
});

describe('the classification', () => {
  test("the host's phases, in vsockrpc.go's own order: dial, write, then the two read refusals this file relies on", () => {
    const dir = join(import.meta.dir, '..', '..', '..', 'hosts/host-agent/cmd/host-agent');
    const go = readFileSync(join(dir, 'vsockrpc.go'), 'utf8');
    const handler = go.slice(go.indexOf('mux.HandleFunc("/v1/vsock-rpc/"'), go.indexOf('mux.HandleFunc("/v1/vsock-rpc-stream/"'));
    // The reads moved into relayFramedReply (vsockrpc_largereply.go) when large frames began streaming;
    // the handler writes the request and only then hands the connection to it.
    const relayGo = readFileSync(join(dir, 'vsockrpc_largereply.go'), 'utf8');
    const relay = relayGo.slice(relayGo.indexOf('func relayFramedReply('), relayGo.indexOf('\nfunc ', relayGo.indexOf('func relayFramedReply(') + 1));
    const at = (src: string, needle: string) => { const i = src.indexOf(needle); expect([needle, i >= 0]).toEqual([needle, true]); return i; };
    const inHandler = [
      at(handler, '"vsock dial: %v"'), at(handler, 'conn.Write(body)'), at(handler, '"vsock write: %v"'), at(handler, 'relayFramedReply('),
    ];
    expect(inHandler).toEqual([...inHandler].sort((a, b) => a - b));
    const inRelay = [
      at(relay, 'io.ReadFull(conn, hdr)'), at(relay, '"vsock read header: %v"'),
      at(relay, 'io.ReadFull(conn, reply[4:])'), at(relay, '"vsock read body: %v"'), relay.lastIndexOf('w.Write(reply)'),   // the 200, after the whole frame
    ];
    expect(inRelay).toEqual([...inRelay].sort((a, b) => a - b));
  });
  test('a host read-header 502 is delivered-not-answered; a dial or write 502 is neither', async () => {
    const { execInvm } = await import('./invmAgent');
    const failOf = async (text: string) => { mode = { kind: 'host-502', text }; return execInvm(SBX.id, ['true'], 5000).then(() => null, (x) => x); };
    const header = await failOf('vsock read header: EOF\n');
    expect([rpcRequestDelivered(header), rpcReplyStarted(header), isExecOutcomeUnknown(header), isRetryableExecFailure(header)])
      .toEqual([true, false, true, false]);
    for (const t of ['vsock dial: connect: connection refused\n', 'vsock write: write: connection reset by peer\n']) {
      const e = await failOf(t);
      expect([t, rpcRequestDelivered(e), rpcReplyStarted(e), isRetryableExecFailure(e)]).toEqual([t, false, false, true]);
    }
  });
  test('a reset after the reply began is not retryable; the same error before it still is', () => {
    const before = Object.assign(new Error('The socket connection was closed unexpectedly.'), { code: 'ECONNRESET' });
    expect([rpcReplyStarted(before), isRetryableExecFailure(before), isExecReplyCut(before)]).toEqual([false, true, false]);
  });
  test('the real cut error carries the mark, its message and code untouched', async () => {
    mode = { kind: 'cut', frame: reply(200 * 1024), send: 64 * 1024, chunked: false };
    const { execInvm } = await import('./invmAgent');
    const e: any = await execInvm(SBX.id, ['true'], 5000).then(() => null, (x) => x);
    expect(e).toBeTruthy();
    expect(rpcReplyStarted(e)).toBe(true);
    expect(isRetryableExecFailure(e)).toBe(false);
    expect(isExecReplyCut(e)).toBe(true);
    expect(Object.keys(e)).not.toContain('rpcReplyStarted');
  });
});
