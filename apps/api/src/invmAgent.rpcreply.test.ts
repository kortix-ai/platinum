// Guest RPC replies (exec, run-code, files find/grep, proc logs, ...) are held
// to the in-memory body budget once they are over 1 MiB (invmAgent.ts
// readRpcReply). They were read whole with `await r.arrayBuffer()`, up to the
// host's 16 MiB frame and ~3x that once decoded and parsed, never counted, so
// ~80 parallel GET files/grep on a 15 MB line could carry the CP past its cgroup.
//
// The budget is the REAL one (bodyBudget.ts), shrunk through its env knobs,
// which it reads at import: that is why every import here is dynamic. The last
// block drives execInvm through the real proxy dial against a stand-in host
// agent; ./db/client is mocked for its host lookup (mock.module is
// process-global, so this lives in its own file; CI runs one file per process).
import { afterAll, beforeAll, beforeEach, describe, expect, mock, test } from 'bun:test';
import { createServer, type Socket } from 'node:net';
import { mkdir } from 'node:fs/promises';
import { createServer as createHttpsServer } from 'node:https';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { hostA_CERT, hostA_KEY } from './orgSecrets/testCerts';

const MiB = 1024 * 1024;
const BUDGET = 24 * MiB;

mock.module('./db/client', () => ({
  db: { execute: async () => [{ public_ip: '127.0.0.1', internal_ip: null, region: null, host_alive: true }] },
  sql: {}, url: '',
}));

let agent: typeof import('./invmAgent');
let budget: typeof import('./bodyBudget');
let port = 0;
let caDir = '';

beforeAll(async () => {
  process.env.PT_BODY_BUDGET_BYTES = String(BUDGET);
  process.env.PT_BODY_BUDGET_WAIT_MS = '300';
  const tmp = createServer();
  await new Promise<void>((r) => tmp.listen(0, '127.0.0.1', () => r()));
  port = (tmp.address() as { port: number }).port;
  await new Promise<void>((r) => tmp.close(() => r()));
  process.env.PT_VSOCK_PROXY_PORT = String(port);
  process.env.PT_VSOCK_PROXY_URL = `https://127.0.0.1:${port}`;
  caDir = mkdtempSync(join(tmpdir(), 'pt-vsock-ca-'));
  writeFileSync(join(caDir, 'host.crt'), hostA_CERT);
  process.env.PT_VSOCK_PROXY_CA = join(caDir, 'host.crt');
  budget = await import('./bodyBudget');
  agent = await import('./invmAgent');
  expect(budget.BODY_BUDGET_BYTES).toBe(BUDGET);
});
afterAll(() => { if (caDir) rmSync(caDir, { recursive: true, force: true }); });
beforeEach(() => budget._resetBodyBudgetForTests());

/** [u32 BE len][json]. */
function frame(obj: unknown): Uint8Array {
  const json = new TextEncoder().encode(typeof obj === 'string' ? obj : JSON.stringify(obj));
  const out = new Uint8Array(4 + json.length);
  new DataView(out.buffer).setUint32(0, json.length, false);
  out.set(json, 4);
  return out;
}
/** A reply of about `bytes` of stdout. */
const execReply = (bytes: number) => ({ ok: true, stdout: 'x'.repeat(bytes), exit_code: 0 });

type Pulls = { bytes: number; cancelled: boolean };
/** The reply as the host sends a large one: chunked, no Content-Length. `stallAfter` stops delivering past that many bytes. */
function chunkedReply(bytes: Uint8Array, opts: { step?: number; stallAfter?: number; signal?: AbortSignal; resume?: Promise<void> } = {}): { res: Response; pulls: Pulls } {
  const step = opts.step ?? 64 * 1024;
  const pulls: Pulls = { bytes: 0, cancelled: false };
  let i = 0;
  let stalled = false;
  const body = new ReadableStream<Uint8Array>({
    async pull(ctl) {
      if (opts.stallAfter !== undefined && i >= opts.stallAfter && !stalled) {
        stalled = true;
        await new Promise<void>((resolve, reject) => {
          opts.resume?.then(resolve);
          opts.signal?.addEventListener('abort', () =>
            reject(Object.assign(new Error('The operation was aborted.'), { name: 'AbortError' })), { once: true });
        });
      }
      if (i >= bytes.length) return ctl.close();
      const chunk = bytes.slice(i, i + step);
      i += step;
      pulls.bytes += chunk.length;
      ctl.enqueue(chunk);
    },
    cancel() { pulls.cancelled = true; },
  }, { highWaterMark: 0 });
  return { res: new Response(body), pulls };
}
const declaredReply = (bytes: Uint8Array) => new Response(bytes, { headers: { 'content-length': String(bytes.length) } });

/** An admit that records what it was asked and how often its lease was returned. */
function spyAdmit() {
  const asked: number[] = [];
  let released = 0;
  return {
    asked, released: () => released,
    admit: async (n: number) => { asked.push(n); return () => { released++; }; },
  };
}

describe('a reply at or under 1 MiB', () => {
  test('takes no budget, declared or chunked, and parses as before', async () => {
    for (const make of [declaredReply, (b: Uint8Array) => chunkedReply(b).res]) {
      const spy = spyAdmit();
      const r = await agent.readRpcReply<any>(make(frame({ ok: true, stdout: 'hi', exit_code: 0 })), { admit: spy.admit });
      expect(r).toEqual({ ok: true, stdout: 'hi', exit_code: 0 });
      const near = await agent.readRpcReply<any>(make(frame(execReply(agent.RPC_REPLY_FREE_BYTES - 64))), { admit: spy.admit });
      expect(near.stdout.length).toBe(agent.RPC_REPLY_FREE_BYTES - 64);
      expect(spy.asked).toEqual([]);
    }
    // and the real budget never saw them
    await agent.readRpcReply(chunkedReply(frame(execReply(1000))).res);
    expect(budget.bodyBudgetStats().admitted).toBe(0);
  });
  test('the short and truncated frames still fail with their old messages', async () => {
    await expect(agent.readRpcReply(declaredReply(new Uint8Array([0, 0])))).rejects.toThrow('short proxy reply (2B)');
    await expect(agent.readRpcReply(chunkedReply(new Uint8Array([0, 0])).res)).rejects.toThrow('short proxy reply (2B)');
    const cut = frame({ ok: true }).subarray(0, 7);
    await expect(agent.readRpcReply(declaredReply(cut))).rejects.toThrow('truncated proxy reply 7 < 4+11');
    await expect(agent.readRpcReply(chunkedReply(cut).res)).rejects.toThrow('truncated proxy reply 7 < 4+11');
  });
  test('bytes after the frame are ignored, as before', async () => {
    const f = frame({ ok: true, n: 1 });
    const padded = new Uint8Array(f.length + 5); padded.set(f, 0);
    expect(await agent.readRpcReply<unknown>(chunkedReply(padded, { step: 3 }).res)).toEqual({ ok: true, n: 1 });
  });
});

describe('a reply over 1 MiB', () => {
  test('chunked: admitted for its frame length before the payload is read, released exactly once after the parse', async () => {
    const f = frame(execReply(3 * MiB));
    const n = f.length - 4;
    const spy = spyAdmit();
    const { res, pulls } = chunkedReply(f);
    let pulledAtAdmit = -1;
    const admit = async (b: number) => { pulledAtAdmit = pulls.bytes; return spy.admit(b); };
    const r = await agent.readRpcReply<any>(res, { admit });
    expect(r.stdout.length).toBe(3 * MiB);
    expect(spy.asked).toEqual([n]);
    expect(pulledAtAdmit).toBe(64 * 1024); // only the chunk that carried the length
    expect(spy.released()).toBe(1);
  });
  test('declared: admitted for its Content-Length before a byte is read', async () => {
    const f = frame(execReply(2 * MiB));
    const spy = spyAdmit();
    const r = await agent.readRpcReply<any>(declaredReply(f), { admit: spy.admit });
    expect(r.stdout.length).toBe(2 * MiB);
    expect(spy.asked).toEqual([f.length]);
    expect(spy.released()).toBe(1);
  });
  test('the real budget: held while reading, back to zero after', async () => {
    const f = frame(execReply(2 * MiB));
    let resume = () => {};
    const { res } = chunkedReply(f, { stallAfter: 256 * 1024, resume: new Promise<void>((r) => { resume = r; }) });
    const reading = agent.readRpcReply<any>(res);
    await Bun.sleep(20);
    const inUseDuring = budget.bodyBudgetStats().inUseBytes;
    resume();
    expect((await reading).stdout.length).toBe(2 * MiB);
    expect(inUseDuring).toBe(f.length - 4);
    const s = budget.bodyBudgetStats();
    expect(s.admitted).toBe(1);
    expect(s.inUseBytes).toBe(0);
  });
  test('a parse error still releases exactly once', async () => {
    for (const make of [declaredReply, (b: Uint8Array) => chunkedReply(b).res]) {
      const spy = spyAdmit();
      await expect(agent.readRpcReply(make(frame(`{"ok":true,"stdout":"${'x'.repeat(2 * MiB)}`)), { admit: spy.admit }))
        .rejects.toBeInstanceOf(SyntaxError);
      expect(spy.asked.length).toBe(1);
      expect(spy.released()).toBe(1);
    }
  });
  test('an abort mid-read (the RPC deadline) releases exactly once and cancels the read', async () => {
    const ac = new AbortController();
    const spy = spyAdmit();
    const { res } = chunkedReply(frame(execReply(2 * MiB)), { stallAfter: 512 * 1024, signal: ac.signal });
    const reading = agent.readRpcReply(res, { admit: spy.admit, signal: ac.signal });
    await Bun.sleep(20);
    ac.abort();
    const e = await reading.then(() => null, (x) => x);
    expect(e?.name).toBe('AbortError');
    expect(spy.asked.length).toBe(1);
    expect(spy.released()).toBe(1);
  });
  test('an abort while waiting for budget: refused, nothing admitted, the read cancelled', async () => {
    const hold = await budget.acquireBodyBudget(BUDGET);
    const ac = new AbortController();
    const { res, pulls } = chunkedReply(frame(execReply(2 * MiB)));
    const reading = agent.readRpcReply(res, { signal: ac.signal });
    await Bun.sleep(20);
    ac.abort();
    const e = await reading.then(() => null, (x) => x);
    expect(e?.name).toBe('AbortError');
    expect(pulls.cancelled).toBe(true);
    expect(pulls.bytes).toBe(64 * 1024);
    expect(budget.bodyBudgetStats().inUseBytes).toBe(BUDGET);
    hold();
    expect(budget.bodyBudgetStats().inUseBytes).toBe(0);
  });
  test('budget exhausted: BodyBudgetExhausted after the normal wait, holding only the first chunk', async () => {
    const hold = await budget.acquireBodyBudget(BUDGET - MiB);
    const { res, pulls } = chunkedReply(frame(execReply(2 * MiB)));
    const t0 = Date.now();
    const e = await agent.readRpcReply(res).then(() => null, (x) => x);
    expect(e).toBeInstanceOf(budget.BodyBudgetExhausted);
    expect(e.code).toBe('overloaded');
    expect(e.reason).toBe('timeout');
    expect(Date.now() - t0).toBeGreaterThanOrEqual(250);
    expect(pulls.bytes).toBe(64 * 1024);   // never the 2 MiB
    expect(pulls.cancelled).toBe(true);
    expect(budget.bodyBudgetStats().inUseBytes).toBe(BUDGET - MiB);
    hold();
  });
  test('declared and refused: not a byte read', async () => {
    const hold = await budget.acquireBodyBudget(BUDGET - MiB);
    const f = frame(execReply(2 * MiB));
    let pulled = 0;
    const res = new Response(new ReadableStream({ pull(ctl) { pulled++; ctl.enqueue(f); ctl.close(); } }, { highWaterMark: 0 }),
      { headers: { 'content-length': String(f.length) } });
    await expect(agent.readRpcReply(res)).rejects.toBeInstanceOf(budget.BodyBudgetExhausted);
    expect(pulled).toBe(0);
    hold();
  });
  test('a frame over the host cap (16 MiB) is refused unread and unadmitted', async () => {
    const spy = spyAdmit();
    const head = new Uint8Array(8);
    new DataView(head.buffer).setUint32(0, agent.MAX_RPC_REPLY_BYTES + 1, false);
    const { res, pulls } = chunkedReply(head);
    await expect(agent.readRpcReply(res, { admit: spy.admit })).rejects.toThrow('oversized proxy reply frame');
    expect(pulls.cancelled).toBe(true);
    const declared = new Response(new ReadableStream({ pull() {} }), { headers: { 'content-length': String(agent.MAX_RPC_REPLY_BYTES + 5) } });
    await expect(agent.readRpcReply(declared, { admit: spy.admit })).rejects.toThrow('oversized proxy reply');
    expect(spy.asked).toEqual([]);
  });
  test('exec\'s 16 MiB promise: a frame at the host cap parses whole', async () => {
    const pad = JSON.stringify(execReply(0)).length;
    const f = frame(execReply(agent.MAX_RPC_REPLY_BYTES - pad));
    expect(f.length - 4).toBe(agent.MAX_RPC_REPLY_BYTES);
    const r = await agent.readRpcReply<any>(chunkedReply(f, { step: 1024 * 1024 }).res);
    expect(r.stdout.length).toBe(agent.MAX_RPC_REPLY_BYTES - pad);
    expect(budget.bodyBudgetStats().admitted).toBe(1);
    expect(budget.bodyBudgetStats().inUseBytes).toBe(0);
  });
});

describe('through the real proxy dial (execInvm -> rpcJSONViaProxy)', () => {
  /** A stand-in host agent answering one framed reply, as Go does: a large one chunked. */
  async function hostAnswers(reply: unknown, chunked: boolean) {
    const framed = Buffer.from(frame(reply));
    const server = createHttpsServer({ cert: hostA_CERT, key: hostA_KEY }, (req, res) => {
      req.on('data', () => {});
      req.on('end', () => {
        res.writeHead(200, { 'content-type': 'application/octet-stream', connection: 'close',
          ...(chunked ? {} : { 'content-length': String(framed.length) }) });
        if (chunked) { res.write(framed); res.end(); } else res.end(framed);
      });
    });
    await new Promise<void>((r) => server.listen(port, '127.0.0.1', () => r()));
    return () => new Promise<void>((r) => server.close(() => r()));
  }

  test('a small exec reply takes no budget; a 2 MiB one takes it once and gives it back', async () => {
    let stop = await hostAnswers({ ok: true, stdout: 'small', exit_code: 0 }, false);
    try {
      const r = await agent.execInvm('sbx_01KZXGKYQDPMXXYCYV8ESH2MCR', ['echo', 'small'], 5000);
      expect(r.stdout).toBe('small');
      expect(budget.bodyBudgetStats().admitted).toBe(0);
    } finally { await stop(); }
    stop = await hostAnswers(execReply(2 * MiB), true);
    try {
      const r = await agent.execInvm('sbx_01KZXGKYQDPMXXYCYV8ESH2MCR', ['yes'], 5000);
      expect(r.stdout?.length).toBe(2 * MiB);
      const s = budget.bodyBudgetStats();
      expect(s.admitted).toBe(1);
      expect(s.inUseBytes).toBe(0);
    } finally { await stop(); }
  });
  test('with the budget full the exec is refused BodyBudgetExhausted (never retried as a lost dial)', async () => {
    const hold = await budget.acquireBodyBudget(BUDGET - MiB);
    const stop = await hostAnswers(execReply(2 * MiB), true);
    try {
      const e = await agent.execInvm('sbx_01KZXGKYQDPMXXYCYV8ESH2MCR', ['yes'], 5000).then(() => null, (x) => x);
      expect(e).toBeInstanceOf(budget.BodyBudgetExhausted);
      expect(budget.bodyBudgetStats().inUseBytes).toBe(BUDGET - MiB);
    } finally { hold(); await stop(); }
  });
});

describe('the same-box session (rpcJSON over the local vsock socket)', () => {
  /** A guest bridge that acks CONNECT and then answers one frame. */
  async function guestAnswers(sandboxId: string, reply: unknown) {
    const dir = join(caDir, 'vms', sandboxId);
    await mkdir(dir, { recursive: true });
    process.env.PT_VM_DATA_ROOT = join(caDir, 'vms');
    const server = createServer((socket: Socket) => {
      socket.once('data', () => { socket.write('OK 18047\n'); socket.write(frame(reply)); });
    });
    await new Promise<void>((r) => server.listen(join(dir, 'vsock.sock'), () => r()));
    return () => new Promise<void>((r) => server.close(() => r()));
  }
  test('a frame over 1 MiB is admitted once and released once; a small one is not admitted', async () => {
    for (const [id, size, admits] of [['sbx_local_small', 100, 0], ['sbx_local_big', 2 * MiB, 1]] as const) {
      const stop = await guestAnswers(id, execReply(size));
      try {
        const spy = spyAdmit();
        const sess = await agent._openSessionForTests(id, 5000);
        try {
          await sess.send(new Uint8Array([0, 0, 0, 2, 0x7b, 0x7d]));
          const r = await sess.readJSON<any>(undefined, spy.admit);
          expect(r.stdout.length).toBe(size);
          expect(spy.asked.length).toBe(admits);
          expect(spy.released()).toBe(admits);
        } finally { sess.close(); }
      } finally { await stop(); }
    }
  });
});
