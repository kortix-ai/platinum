import net from 'node:net';
import { createDirectResponseBridge, directResponseDiagnostics } from './directResponse';

const MiB = 1024 * 1024;
const target = 64 * MiB;
let produced = 0;
let producedChecksum = 0;
let bridge: ReturnType<typeof createDirectResponseBridge> | undefined;
let sourceAborted = 0;
let settled = 0;

function chunkAt(offset: number, size = 64 * 1024): Uint8Array {
  const chunk = new Uint8Array(Math.min(size, target - offset));
  for (let i = 0; i < chunk.length; i++) chunk[i] = ((offset + i) * 17 + 31) % 251;
  return chunk;
}

function pump() {
  while (produced < target) {
    const chunk = chunkAt(produced);
    for (const byte of chunk) producedChecksum = (producedChecksum + byte) >>> 0;
    const accepted = bridge!.write(chunk);
    produced += chunk.byteLength;
    if (!accepted) return;
  }
  bridge!.close();
}

const server = Bun.serve({
  hostname: '127.0.0.1',
  port: 0,
  fetch(req) {
    if (new URL(req.url).pathname === '/checksum') {
      const checksumTarget = 2 * MiB + 19;
      let offset = 0;
      const checksumBridge = createDirectResponseBridge();
      void (async () => {
        while (offset < checksumTarget) {
          const chunk = new Uint8Array(Math.min(64 * 1024, checksumTarget - offset));
          for (let i = 0; i < chunk.length; i++) chunk[i] = ((offset + i) * 13 + 7) % 251;
          offset += chunk.length;
          if (!checksumBridge.write(chunk)) await checksumBridge.waitForDrain();
        }
        checksumBridge.close();
      })();
      return new Response(checksumBridge.stream);
    }
    bridge = createDirectResponseBridge({
      onBackpressure(paused) { if (!paused) queueMicrotask(pump); },
      onCancel() { sourceAborted++; },
      onSettled() { settled++; },
    });
    queueMicrotask(pump);
    return new Response(bridge.stream, { headers: { 'content-type': 'application/octet-stream' } });
  },
});

if (server.port == null) throw new Error('fixture server did not bind a port');
const client = net.createConnection({ host: '127.0.0.1', port: server.port });
client.on('error', () => {});
client.write('GET / HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n');
let clientBytes = 0;
client.on('data', (data) => {
  clientBytes += data.length;
  client.pause();
});

await Bun.sleep(1_000);
const mem = process.memoryUsage();
const stalled = {
  producedBytes: produced,
  producedChecksum,
  clientBytes,
  rssBytes: mem.rss,
  externalBytes: mem.external,
  bridge: bridge!.snapshot(),
};
bridge!.error(new Error('fixture upstream reset while downstream is stalled'));
await Bun.sleep(20);
client.destroy();

const cancelDeadline = Date.now() + 2_000;
while (directResponseDiagnostics().active > 0 && Date.now() < cancelDeadline) await Bun.sleep(20);

const checksumResponse = new Uint8Array(await (await fetch(`http://127.0.0.1:${server.port}/checksum`)).arrayBuffer());
let checksum = 0;
let expectedChecksum = 0;
for (const byte of checksumResponse) checksum = (checksum + byte) >>> 0;
for (let i = 0; i < checksumResponse.length; i++) expectedChecksum = (expectedChecksum + ((i * 13 + 7) % 251)) >>> 0;

console.log(JSON.stringify({
  ...stalled,
  afterDisconnect: bridge!.snapshot(),
  sourceAborted,
  settled,
  diagnostics: directResponseDiagnostics(),
  checksumBytes: checksumResponse.length,
  checksum,
  expectedChecksum,
}));
server.stop(true);
