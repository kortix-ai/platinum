// upkeepInvm through the real dial, to a stand-in for the host agent (as invmAgent.restartRetry.test.ts): it is nobody's
// use of the sandbox, it is asked once, and its deadline covers all of it.
import { afterAll, beforeAll, expect, mock, spyOn, test } from 'bun:test';
import { createServer, type Server } from 'node:https';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { hostA_CERT, hostA_KEY } from './orgSecrets/testCerts';

const HOST = { public_ip: '127.0.0.1', internal_ip: null, region: null, host_alive: true };
let lookup = async (): Promise<void> => {}, queries = 0;
mock.module('./db/client', () => ({ db: { execute: async () => { queries++; await lookup(); return [HOST]; } }, sql: {}, url: '' }));

let agent: typeof import('./invmAgent'), server: Server, dir = '', served = 0;
let answer = async (): Promise<unknown> => ({ ok: true, exit_code: 0 });
beforeAll(async () => {
  server = createServer({ cert: hostA_CERT, key: hostA_KEY }, (req, res) => {
    served++;
    req.resume().on('end', async () => {
      const json = Buffer.from(JSON.stringify(await answer())), len = Buffer.alloc(4);
      len.writeUInt32BE(json.length);
      res.writeHead(200, { 'content-type': 'application/octet-stream', connection: 'close' });
      res.end(Buffer.concat([len, json]));
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  dir = mkdtempSync(join(tmpdir(), 'pt-upkeep-'));
  writeFileSync(join(dir, 'ca.crt'), hostA_CERT);
  process.env.PT_VSOCK_PROXY_PORT = String((server.address() as { port: number }).port);
  process.env.PT_VSOCK_PROXY_CA = join(dir, 'ca.crt');
  delete process.env.PT_VSOCK_PROXY_URL;
  agent = await import('./invmAgent');
});
afterAll(() => { server.close(); rmSync(dir, { recursive: true, force: true }); });

const op = { op: 'exec', cmd: ['true'] };

test('while it runs the sandbox is not in use, and nothing is set up to write that it is; a command of execInvm is', async () => {
  let go = () => {};
  answer = () => new Promise((r) => { go = () => r({ ok: true, exit_code: 0 }); });
  const repeats = spyOn(globalThis, 'setInterval');
  const during = async (call: Promise<unknown>) => {
    for (const n = served; served === n;) await Bun.sleep(5);
    await Bun.sleep(20);
    const inUse = agent.hasInFlightExec('sbx_a'), beats = repeats.mock.calls.filter(([, ms]) => ms === 30_000).length;
    repeats.mockClear();
    go();
    expect(await call).toMatchObject({ exit_code: 0 });
    return [inUse, beats];
  };
  try {
    expect(await during(agent.upkeepInvm('sbx_a', op, 5_000))).toEqual([false, 0]);
    expect(await during(agent.execInvm('sbx_a', op.cmd, 5_000))).toEqual([true, 1]);
  } finally { repeats.mockRestore(); answer = async () => ({ ok: true, exit_code: 0 }); }
});

test('a host that takes too long to find ends it at its deadline, and nothing is sent after', async () => {
  let found = () => {};
  lookup = () => new Promise((r) => { found = r; });
  const n = served, t0 = Date.now();
  await expect(agent.upkeepInvm('sbx_b', op, 200)).rejects.toThrow('no answer in 200 ms');
  expect(Date.now() - t0).toBeLessThan(1_000);
  found();
  lookup = async () => {};
  await Bun.sleep(200);
  expect(served).toBe(n);
});

test('a caller that knows the host has it asked with no lookup, and nobody else is sent there', async () => {
  const n = queries, m = served;
  expect(await agent.upkeepInvm('sbx_e', op, 5_000, HOST)).toMatchObject({ exit_code: 0 });
  expect([queries, served, agent.proxyRouteCached('sbx_e')]).toEqual([n, m + 1, false]);
  await expect(agent.upkeepInvm('sbx_e', op, 1_000, { ...HOST, public_ip: '127.0.0.2' })).rejects.toThrow();
  await agent.execInvm('sbx_e', op.cmd, 5_000);
  expect([queries, served]).toEqual([n + 1, m + 2]);
});

test('a guest that hangs ends it at its deadline', async () => {
  answer = () => new Promise(() => {});
  const t0 = Date.now();
  await expect(agent.upkeepInvm('sbx_c', op, 200)).rejects.toThrow();
  expect(Date.now() - t0).toBeLessThan(1_000);
});

test('a host agent that restarts is not waited for', async () => {
  await new Promise<void>((r) => { server.closeAllConnections(); server.close(() => r()); });
  const t0 = Date.now();
  await expect(agent.upkeepInvm('sbx_d', op, 5_000)).rejects.toThrow();
  expect(Date.now() - t0).toBeLessThan(1_000); // execInvm goes on for 12 s
});
