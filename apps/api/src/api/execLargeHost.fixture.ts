// A stand-in host agent in a process of its own, for
// exec-largeOutput.memory.test.ts: it answers every /v1/vsock-rpc call with the
// largest read measured (execLargeFrames.fixture.ts), streamed as the host
// agent streams a large frame (its Content-Length, 1 MiB at a time, as fast as
// the control plane takes it), so the test process holds only the control
// plane's side. Prints its port, the answer's sha256 and the frame's length,
// then serves until killed.
import { createServer } from 'node:https';
import { readFileSync } from 'node:fs';
import { base64TextReply } from './execLargeFrames.fixture';

const MiB = 1024 * 1024;
// The largest read measured, and a 64 MiB one for a command that names /tmp/f64.
const frames = { large: base64TextReply(241_748_892), f64: base64TextReply(64 * MiB) };
const headOf = (f: Uint8Array) => { const h = new Uint8Array(4); new DataView(h.buffer).setUint32(0, f.length, false); return h; };

const server = createServer({ cert: readFileSync(process.env.HOST_CERT_FILE!), key: readFileSync(process.env.HOST_KEY_FILE!) }, (req, res) => {
  const body: Buffer[] = [];
  req.on('data', (c) => body.push(c));
  req.on('end', async () => {
    const frame = Buffer.concat(body).includes('/tmp/f64') ? frames.f64 : frames.large;
    res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': String(4 + frame.length) });
    res.write(headOf(frame));
    for (let i = 0; i < frame.length; i += MiB) {
      if (res.destroyed) return;
      if (!res.write(frame.subarray(i, Math.min(frame.length, i + MiB)))) {
        await new Promise<void>((r) => {
          const done = () => { res.off('drain', done); res.off('close', done); r(); };
          res.once('drain', done); res.once('close', done);
        });
      }
    }
    res.end();
  });
});
// The port, then the sha256 of the answer the control plane must send for it,
// so the measuring process never holds the frame itself.
const answerSha = (f: Uint8Array) => { const h = new Bun.CryptoHasher('sha256'); h.update('{"result":'); h.update(f); h.update('}'); return h.digest('hex'); };
server.listen(0, '127.0.0.1', () => {
  console.log(`${(server.address() as { port: number }).port} ${answerSha(frames.large)} ${frames.large.length} ${answerSha(frames.f64)}`);
});
