import { afterAll, afterEach, expect, test } from 'bun:test';
import { createServer, type Server, type Socket } from 'node:net';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

const root = await mkdtemp(join(tmpdir(), 'pt-vsock-session-'));
const previousVmDataRoot = process.env.PT_VM_DATA_ROOT;
process.env.PT_VM_DATA_ROOT = root;
const { _openSessionForTests } = await import('./invmAgent');
const servers: Server[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => new Promise<void>((resolve) => server.close(() => resolve()))));
});
afterAll(async () => {
  if (previousVmDataRoot === undefined) delete process.env.PT_VM_DATA_ROOT;
  else process.env.PT_VM_DATA_ROOT = previousVmDataRoot;
  await rm(root, { recursive: true, force: true });
});

async function listen(sandboxId: string, handler: (socket: Socket) => void) {
  const dir = join(root, sandboxId);
  await mkdir(dir, { recursive: true });
  const path = join(dir, 'vsock.sock');
  const server = createServer({}, handler);
  servers.push(server);
  await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(path, resolve); });
  return server;
}

test('a stalled CONNECT handshake times out and destroys the Unix socket', async () => {
  let markClosed!: () => void;
  const closed = new Promise<void>((resolve) => { markClosed = resolve; });
  await listen('sbx_stalled_connect', (socket) => {
    socket.once('close', markClosed);
    // Bun on Linux does not dispatch a paused Unix socket's peer FIN until its
    // readable side is consumed. The real bridge always reads CONNECT bytes.
    socket.resume();
  });
  await expect(_openSessionForTests('sbx_stalled_connect', 30)).rejects.toThrow('vsock CONNECT timeout');
  await Promise.race([closed, Bun.sleep(1_000).then(() => { throw new Error('timed-out CONNECT socket remained open'); })]);
});

test('an oversized CONNECT line is rejected without retaining unbounded bytes', async () => {
  let markClosed!: () => void;
  const closed = new Promise<void>((resolve) => { markClosed = resolve; });
  await listen('sbx_long_connect', (socket) => {
    socket.write(Buffer.alloc(4_097, 0x61));
    socket.once('close', markClosed);
    socket.resume();
  });
  await expect(_openSessionForTests('sbx_long_connect', 100)).rejects.toThrow('CONNECT reply exceeds');
  await Promise.race([closed, Bun.sleep(1_000).then(() => { throw new Error('rejected CONNECT socket remained open'); })]);
});

test('a stalled guest acknowledgement and a post-connect abort both close the session', async () => {
  let markClosed!: () => void;
  const closed = new Promise<void>((resolve) => { markClosed = resolve; });
  await listen('sbx_stalled_ack', (socket) => {
    socket.once('data', () => socket.write('OK 18047\n'));
    socket.once('close', markClosed);
  });
  const abort = new AbortController();
  const session = await _openSessionForTests('sbx_stalled_ack', 1_000, abort.signal);
  const read = session.readJSON();
  abort.abort();
  await expect(read).rejects.toMatchObject({ name: 'AbortError' });
  await Promise.race([closed, Bun.sleep(1_000).then(() => { throw new Error('aborted guest socket remained open'); })]);
});

test('a CONNECT reply may share a binary guest frame without applying the line cap to that tail', async () => {
  await listen('sbx_coalesced_tail', (socket) => {
    socket.once('data', () => {
      const reply = Buffer.from(JSON.stringify({ ok: true }));
      const frame = Buffer.alloc(4 + reply.length);
      frame.writeUInt32BE(reply.length, 0); reply.copy(frame, 4);
      socket.write(Buffer.concat([Buffer.from('OK 18047\n'), frame]));
    });
  });
  const session = await _openSessionForTests('sbx_coalesced_tail', 100);
  await expect(session.readJSON()).resolves.toEqual({ ok: true });
  session.close();
});

test('a file-protocol acknowledgement uses the compact cap and rejects truncation', async () => {
  await listen('sbx_file_ack_cap', (socket) => {
    socket.once('data', () => {
      const oversized = Buffer.alloc(4); oversized.writeUInt32BE(64 * 1024 + 1, 0);
      socket.write(Buffer.concat([Buffer.from('OK 18047\n'), oversized]));
    });
  });
  const capped = await _openSessionForTests('sbx_file_ack_cap', 100);
  await expect(capped.readJSON(64 * 1024)).rejects.toThrow('oversized JSON');
  capped.close();

  await listen('sbx_file_ack_short', (socket) => {
    socket.once('data', () => {
      const partial = Buffer.alloc(6); partial.writeUInt32BE(8, 0);
      socket.end(Buffer.concat([Buffer.from('OK 18047\n'), partial]));
    });
  });
  const truncated = await _openSessionForTests('sbx_file_ack_short', 100);
  await expect(truncated.readJSON(64 * 1024)).rejects.toThrow('connection closed');
  truncated.close();
});
