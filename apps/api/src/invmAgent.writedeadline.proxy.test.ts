// writeFileStream deadlines over the host proxy (POST /v1/vsock-rpc). Cases in
// invmAgent.writedeadline.fixture.ts.
import { afterAll, mock } from 'bun:test';
import { defineWriteDeadlineTests, frame, type Sink } from './invmAgent.writedeadline.fixture';

let mode: 'ack' | 'silent' = 'ack';
let received = 0;
let aborted = false;
const proxy = Bun.serve({
  hostname: '127.0.0.1',
  port: 0,
  idleTimeout: 0,
  async fetch(req) {
    const body = req.body!.getReader();
    let headerLeft = -1;
    let head = Buffer.alloc(0);
    try {
      for (;;) {
        const { value, done } = await body.read();
        if (done) break;
        let bytes = Buffer.from(value);
        if (headerLeft !== 0) {
          head = Buffer.concat([head, bytes]);
          if (head.length < 4) continue;
          const total = 4 + head.readUInt32BE(0);
          if (head.length < total) continue;
          bytes = head.subarray(total); headerLeft = 0;
        }
        received += bytes.length;
      }
    } catch {
      aborted = true;
      return new Response(null, { status: 499 });
    }
    if (mode === 'silent') {
      await new Promise<void>((resolve) => req.signal.addEventListener('abort', () => resolve(), { once: true }));
      aborted = true;
      return new Response(null, { status: 499 });
    }
    return new Response(frame({ ok: true }));
  },
});

const previous = { url: process.env.PT_VSOCK_PROXY_URL, cap: process.env.PT_VSOCK_RPC_PROXY_MAX_REQUEST_BYTES };
// Read at module load: no host row, so every dial uses this URL.
process.env.PT_VSOCK_PROXY_URL = `http://127.0.0.1:${proxy.port}`;
process.env.PT_VSOCK_RPC_PROXY_MAX_REQUEST_BYTES = String(64 * 1024 * 1024);
mock.module('./db/client', () => ({ db: { execute: async () => [] }, sql: {}, url: '' }));
const { writeFileStream } = await import('./invmAgent');

afterAll(() => {
  proxy.stop(true);
  for (const [k, v] of [['PT_VSOCK_PROXY_URL', previous.url], ['PT_VSOCK_RPC_PROXY_MAX_REQUEST_BYTES', previous.cap]] as const) {
    if (v === undefined) delete process.env[k]; else process.env[k] = v;
  }
});

defineWriteDeadlineTests('proxy', writeFileStream, async (_id, reply): Promise<Sink> => {
  mode = reply; received = 0; aborted = false;
  return { received: () => received, aborted: () => aborted };
});
