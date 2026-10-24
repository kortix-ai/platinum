// Fixture-only transport calibration. pause() stops JavaScript reads, but Linux
// can still autotune the socket receive queue to tens of MiB. Lock SO_RCVBUF
// before requesting a body so producer bounds measure backpressure, not the OS
// receive-buffer policy. A greedy source must still exceed those same bounds.
import net from 'node:net';
import { constrainClientReceiveBuffer } from '../../../tests/socket-receive-buffer.fixture';

export async function connectStalledClient(port: number) {
  const client = net.createConnection({ host: '127.0.0.1', port });
  let clientBytes = 0;
  client.on('data', (data) => { clientBytes += data.length; client.pause(); });
  // The fixture deliberately destroys this connection while its peer writes.
  client.on('error', () => {});
  try {
    await new Promise<void>((resolve, reject) => {
      client.once('connect', resolve);
      client.once('error', reject);
    });
    const receiveBufferBytes = constrainClientReceiveBuffer(client);
    client.write('GET / HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n');
    return {
      client,
      diagnostics() {
        return {
          clientBytes,
          receiveBufferBytes,
          readableBytes: client.readableLength,
        };
      },
    };
  } catch (error) {
    client.destroy();
    throw error;
  }
}

// Deliberately wrong backpressure: drain the source into an unbounded queue.
// Running this through the same socket proves calibration cannot hide greed.
export function eagerlyBuffer(source: ReadableStream<Uint8Array>) {
  const reader = source.getReader();
  return new ReadableStream<Uint8Array>({
    async start(controller) {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) { controller.close(); return; }
        controller.enqueue(value);
      }
    },
    cancel(reason) { return reader.cancel(reason); },
  });
}
