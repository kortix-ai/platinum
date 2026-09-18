// writeFileStream deadlines over a local vsock session (same-box layout). Cases
// in invmAgent.writedeadline.fixture.ts.
import { afterAll, afterEach } from 'bun:test';
import { createServer, type Server, type Socket } from 'node:net';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { defineWriteDeadlineTests, frame, type Sink } from './invmAgent.writedeadline.fixture';

const root = await mkdtemp(join(tmpdir(), 'pt-write-deadline-'));
const previousRoot = process.env.PT_VM_DATA_ROOT;
process.env.PT_VM_DATA_ROOT = root;
const { writeFileStream } = await import('./invmAgent');

const servers: Server[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((s) => new Promise<void>((resolve) => s.close(() => resolve()))));
});
afterAll(async () => {
  if (previousRoot === undefined) delete process.env.PT_VM_DATA_ROOT; else process.env.PT_VM_DATA_ROOT = previousRoot;
  await rm(root, { recursive: true, force: true });
});

/** A guest behind vsock.sock: CONNECT, the request frame, then the payload. */
defineWriteDeadlineTests('session', writeFileStream, async (sandboxId, reply): Promise<Sink> => {
  const dir = join(root, sandboxId);
  await mkdir(dir, { recursive: true });
  let received = 0;
  let closed = false;
  const server = createServer((socket: Socket) => {
    socket.on('error', () => {});
    socket.on('close', () => { closed = true; });
    let buf = Buffer.alloc(0);
    let phase: 'connect' | 'header' | 'payload' = 'connect';
    let size = 0;
    socket.on('data', (d: Buffer) => {
      if (phase === 'payload') received += d.length;
      else {
        buf = Buffer.concat([buf, d]);
        if (phase === 'connect') {
          const nl = buf.indexOf(0x0a);
          if (nl < 0) return;
          socket.write('OK 18047\n');
          buf = buf.subarray(nl + 1); phase = 'header';
        }
        if (buf.length < 4 || buf.length < 4 + buf.readUInt32BE(0)) return;
        const n = buf.readUInt32BE(0);
        size = JSON.parse(buf.subarray(4, 4 + n).toString()).size;
        received = buf.length - 4 - n; phase = 'payload';
      }
      if (received >= size && reply === 'ack') socket.end(frame({ ok: true }));
    });
  });
  servers.push(server);
  await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(join(dir, 'vsock.sock'), resolve); });
  return { received: () => received, aborted: () => closed };
});
