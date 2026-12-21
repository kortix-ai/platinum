// A guest RPC reply over the 16 MiB frame cap, through the REAL client:
// listDir -> rpcJSON -> rpcJSONViaProxy -> bun's fetch -> a stand-in host agent
// that answers exactly what vsockrpc.go answers for such a frame: 502 with
// http.Error's body, "oversized framed reply <n>\n". The client must throw
// RpcReplyTooLarge (the guest answered, and the answer does not fit), not the
// plain error that every caller mapped to "the host did not answer, retry"
// (prod 2026-11-16: GET /files/list of ~80k long names, 503 on every try).
// The last case is a download over its cap (FileTooLargeToRead), which the
// files route made 404.
//
// ./db/client is mocked for the host lookup; mock.module is process-global, so
// this lives in its own file (CI runs one file per process).
import { afterAll, beforeAll, expect, mock, test } from 'bun:test';
import { createServer } from 'node:net';
import { createServer as createHttpsServer, type Server } from 'node:https';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { hostA_CERT, hostA_KEY } from './orgSecrets/testCerts';

const MiB = 1024 * 1024;

mock.module('./db/client', () => ({
  db: { execute: async () => [{ public_ip: '127.0.0.1', internal_ip: null, region: null, host_alive: true }] },
  sql: {}, url: '',
}));

let agent: typeof import('./invmAgent');
let server: Server;
let caDir = '';
/** What the stand-in host agent answers the next request with. */
let answer: (res: import('node:http').ServerResponse) => void = () => {};
const ops: string[] = [];
let request: any;

beforeAll(async () => {
  const tmp = createServer();
  await new Promise<void>((r) => tmp.listen(0, '127.0.0.1', () => r()));
  const port = (tmp.address() as { port: number }).port;
  await new Promise<void>((r) => tmp.close(() => r()));
  process.env.PT_VSOCK_PROXY_PORT = String(port);
  process.env.PT_VSOCK_PROXY_URL = `https://127.0.0.1:${port}`;
  caDir = mkdtempSync(join(tmpdir(), 'pt-vsock-ca-'));
  writeFileSync(join(caDir, 'host.crt'), hostA_CERT);
  process.env.PT_VSOCK_PROXY_CA = join(caDir, 'host.crt');
  agent = await import('./invmAgent');
  server = createHttpsServer({ cert: hostA_CERT, key: hostA_KEY }, (req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const raw = Buffer.concat(chunks);
      request = JSON.parse(raw.subarray(4).toString('utf8'));
      ops.push(request.op);
      answer(res);
    });
  });
  await new Promise<void>((r) => server.listen(port, '127.0.0.1', () => r()));
});
afterAll(async () => {
  await new Promise<void>((r) => server.close(() => r()));
  if (caDir) rmSync(caDir, { recursive: true, force: true });
});

/** vsockrpc.go: `http.Error(w, fmt.Sprintf("oversized framed reply %d", n), http.StatusBadGateway)`. */
const hostRefusesOversizedFrame = (n: number) => (res: import('node:http').ServerResponse) => {
  res.writeHead(502, { 'content-type': 'text/plain; charset=utf-8', 'x-content-type-options': 'nosniff', connection: 'close' });
  res.end(`oversized framed reply ${n}\n`);
};

test("the host agent's 502 for an oversized guest frame is RpcReplyTooLarge, with the frame's size", async () => {
  answer = hostRefusesOversizedFrame(17_000_123);
  const caught = await agent.listDir('sbx_01KZXGKYQDPMXXYCYV8ESH2MCR', '/root/big').then(() => null, (e) => e);
  expect(ops.at(-1)).toBe('list_dir');
  expect(caught).toBeInstanceOf(agent.RpcReplyTooLarge);
  expect(caught.bytes).toBe(17_000_123);
  expect(caught.maxBytes).toBe(16 * MiB);
  // The text stays what it was, so pingInvm's 'guest-dead' match is unchanged.
  expect(caught.message).toBe('vsock-rpc proxy 502: oversized framed reply 17000123\n');
});

test("any other 502 from the host agent stays a plain error (the proxy's real outages)", async () => {
  answer = (res) => { res.writeHead(502, { connection: 'close' }); res.end('vsock dial: connection refused\n'); };
  const caught = await agent.listDir('sbx_01KZXGKYQDPMXXYCYV8ESH2MCR', '/root').then(() => null, (e) => e);
  expect(caught).toBeInstanceOf(Error);
  expect(caught).not.toBeInstanceOf(agent.RpcReplyTooLarge);
});

test('a reply whose own frame header is over the cap is RpcReplyTooLarge before a byte of it is buffered', async () => {
  const n = 16 * MiB + 1;
  answer = (res) => {
    const hdr = Buffer.alloc(4);
    hdr.writeUInt32BE(n, 0);
    // Chunked (no Content-Length), as the host sends a large reply: the frame length is read first.
    res.writeHead(200, { 'content-type': 'application/octet-stream', connection: 'close' });
    res.write(hdr);
    res.end(Buffer.from('{"ok":true,"entries":['));
  };
  const caught = await agent.listDir('sbx_01KZXGKYQDPMXXYCYV8ESH2MCR', '/root/big').then(() => null, (e) => e);
  expect(caught).toBeInstanceOf(agent.RpcReplyTooLarge);
  expect(caught.bytes).toBe(n);
});

// exec's reply is the same frame: stdout + stderr over 16 MiB (docs/exec.md).
test('an exec whose output is over the cap is RpcReplyTooLarge too, so the routes can type it', async () => {
  answer = hostRefusesOversizedFrame(17_825_814);
  const caught = await agent.execInvm('sbx_01KZXGKYQDPMXXYCYV8ESH2MCR', ['sh', '-c', 'head -c 17M /dev/zero | tr "\\0" a'], 30_000)
    .then(() => null, (e) => e);
  expect(ops.at(-1)).toBe('exec');
  expect(caught).toBeInstanceOf(agent.RpcReplyTooLarge);
  expect(caught.bytes).toBe(17_825_814);
});

// execcap.go: a guest given max_output_bytes keeps no more than that, and past it answers with the size alone.
test('an exec given a cap sends it to the guest, and the guest\'s own refusal is RpcReplyTooLarge', async () => {
  const reply = (body: unknown) => (res: import('node:http').ServerResponse) => {
    const json = Buffer.from(JSON.stringify(body)), hdr = Buffer.alloc(4);
    hdr.writeUInt32BE(json.length, 0);
    res.writeHead(200, { 'content-type': 'application/octet-stream', connection: 'close' });
    res.end(Buffer.concat([hdr, json]));
  };
  const id = 'sbx_01KZXGKYQDPMXXYCYV8ESH2MCR';
  answer = reply({ ok: false, exit_code: 0, error: 'output_too_large', output_too_large: true, output_bytes: 40_000_000 });
  const caught = await agent.execInvm(id, ['yes'], 5_000, 16 * MiB).then(() => null, (e) => e);
  expect(request).toEqual({ op: 'exec', cmd: ['yes'], timeout_ms: 5_000, max_output_bytes: 16 * MiB });
  expect(caught).toBeInstanceOf(agent.RpcReplyTooLarge);
  expect([caught.bytes, caught.maxBytes]).toEqual([40_000_000, 16 * MiB]);
  // Within the cap it is any other reply, and with no cap the request is the one it always was.
  answer = reply({ ok: true, exit_code: 0, stdout: 'y\n' });
  expect(await agent.execInvm(id, ['yes'], 5_000, 16 * MiB)).toEqual({ ok: true, exit_code: 0, stdout: 'y\n' });
  await agent.execInvm(id, ['yes'], 5_000);
  expect(request).toEqual({ op: 'exec', cmd: ['yes'], timeout_ms: 5_000 });
});

// A download is not a framed RPC reply, but the same kind of answer: the guest
// found the file and said how big it is (read_file's ack), and it is over what
// one GET /files returns. The client's planRead refuses it before reading a
// payload byte; it threw a plain "file too large", which the route made 404.
test('a read_file ack over the 256 MiB download cap is FileTooLargeToRead, with both sizes', async () => {
  answer = (res) => {
    const ack = Buffer.from(JSON.stringify({ ok: true, size: 256 * MiB + 1, mode: 0o644 }));
    const hdr = Buffer.alloc(4);
    hdr.writeUInt32BE(ack.length, 0);
    res.writeHead(200, { 'content-type': 'application/octet-stream', connection: 'close' });
    res.end(Buffer.concat([hdr, ack]));
  };
  const caught = await agent.readFileStream('sbx_01KZXGKYQDPMXXYCYV8ESH2MCR', '/root/big.bin').then(() => null, (e) => e);
  expect(ops.at(-1)).toBe('read_file');
  expect(caught).toBeInstanceOf(agent.FileTooLargeToRead);
  expect(caught.size).toBe(256 * MiB + 1);
  expect(caught.maxBytes).toBe(256 * MiB);
  expect(caught.message).toBe('file too large: 268435457 > 268435456');
});
