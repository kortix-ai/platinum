// Run in its own process by responseStream.stall.int.test.ts: a fast 256 MiB
// source served through releaseOnSettle to a raw TCP client that stops reading.
import { release as kernelRelease } from 'node:os';
import { connectStalledClient, eagerlyBuffer } from './stalledTcpClient.fixture';
import { releaseOnSettle, responseStreamDiagnostics } from './responseStream';

const MiB = 1024 * 1024;
const target = 256 * MiB;
const greedy = process.argv.includes('--greedy');
let produced = 0;
let sourceCancels = 0;
let released = 0;

function chunkAt(offset: number, size: number, seed: number): Uint8Array {
  const chunk = new Uint8Array(size);
  for (let i = 0; i < size; i++) chunk[i] = ((offset + i) * seed + 7) % 251;
  return chunk;
}

const server = Bun.serve({
  hostname: '127.0.0.1',
  port: 0,
  fetch(req) {
    if (new URL(req.url).pathname === '/checksum') {
      // A normal consumer still receives every byte through the same wrapper.
      const total = 2 * MiB + 19;
      let offset = 0;
      const source = new ReadableStream<Uint8Array>({
        pull(c) {
          if (offset >= total) { c.close(); return; }
          const n = Math.min(300 * 1024, total - offset);
          c.enqueue(chunkAt(offset, n, 13));
          offset += n;
        },
      }, { highWaterMark: 0 });
      return new Response(releaseOnSettle(source, () => { released++; }));
    }
    // One large chunk per pull, as a vsock reader delivers them.
    const source = new ReadableStream<Uint8Array>({
      pull(c) {
        if (produced >= target) { c.close(); return; }
        const n = Math.min(MiB, target - produced);
        c.enqueue(new Uint8Array(n).fill(produced & 0xff));
        produced += n;
      },
      cancel() { sourceCancels++; },
    }, { highWaterMark: 0 });
    const body = releaseOnSettle(source, () => { released++; });
    return new Response(greedy ? eagerlyBuffer(body) : body, { headers: { 'content-type': 'application/octet-stream' } });
  },
});

if (server.port == null) throw new Error('fixture server did not bind a port');
const { client, diagnostics: clientDiagnostics } = await connectStalledClient(server.port);

await Bun.sleep(1_000);
const producedBeforeStall = produced;
await Bun.sleep(500);
const mem = process.memoryUsage();
const stalled = { producedBeforeStall, producedBytes: produced, ...clientDiagnostics(), rssBytes: mem.rss, active: responseStreamDiagnostics().active, released };
client.destroy();

const deadline = Date.now() + 3_000;
while (released === 0 && Date.now() < deadline) await Bun.sleep(20);
const producedAtCancel = produced;
await Bun.sleep(200);

const body = new Uint8Array(await (await fetch(`http://127.0.0.1:${server.port}/checksum`)).arrayBuffer());
let checksum = 0;
let expectedChecksum = 0;
for (let i = 0; i < body.length; i++) {
  checksum = (checksum + body[i]) >>> 0;
  expectedChecksum = (expectedChecksum + ((i * 13 + 7) % 251)) >>> 0;
}
for (let i = 0; i < 50 && released < 2; i++) await Bun.sleep(10);

console.log(JSON.stringify({
  bun: Bun.version,
  kernel: kernelRelease(),
  greedy,
  stalled,
  producedAtCancel,
  producedAfterCancel: produced,
  sourceCancels,
  released,
  diagnostics: responseStreamDiagnostics(),
  checksumBytes: body.length,
  checksum,
  expectedChecksum,
}));
server.stop(true);
