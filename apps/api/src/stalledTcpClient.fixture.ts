// Fixture-only transport calibration. pause() stops JavaScript reads, but Linux
// can still autotune the socket receive queue to tens of MiB. Lock SO_RCVBUF
// before requesting a body so producer bounds measure backpressure, not the OS
// receive-buffer policy. A greedy source must still exceed those same bounds.
import net from 'node:net';
import { dlopen, ptr } from 'bun:ffi';

const linux = process.platform === 'linux';
if (!linux && process.platform !== 'darwin') throw new Error('unsupported stalled-client socket platform');
const socketLevel = linux ? 1 : 0xffff;
const receiveBufferOption = linux ? 8 : 0x1002;
const receiveBufferBytes = 64 * 1024;
const { symbols } = dlopen(linux ? 'libc.so.6' : '/usr/lib/libSystem.B.dylib', {
  setsockopt: { args: ['i32', 'i32', 'i32', 'ptr', 'u32'], returns: 'i32' },
  getsockopt: { args: ['i32', 'i32', 'i32', 'ptr', 'ptr'], returns: 'i32' },
  ioctl: { args: ['i32', 'u64', 'ptr'], returns: 'i32' },
});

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
    // Private node:net handle, proved on pinned Bun 1.4.2: this is a fixture
    // compatibility risk, not a product API. Fail closed if its shape changes.
    const handle: unknown = Reflect.get(client, '_handle');
    if (!handle || typeof handle !== 'object' || !('fd' in handle) || typeof handle.fd !== 'number' || !Number.isInteger(handle.fd) || handle.fd < 0) {
      throw new Error('stalled-client socket has no native descriptor');
    }
    const fd = handle.fd;
    const size = new Int32Array([receiveBufferBytes]);
    if (symbols.setsockopt(fd, socketLevel, receiveBufferOption, ptr(size), size.byteLength) !== 0) {
      throw new Error('stalled-client SO_RCVBUF could not be set');
    }
    const actual = new Int32Array(1);
    const length = new Uint32Array([actual.byteLength]);
    if (symbols.getsockopt(fd, socketLevel, receiveBufferOption, ptr(actual), ptr(length)) !== 0) {
      throw new Error('stalled-client SO_RCVBUF could not be read');
    }
    // Linux reports twice the requested value for kernel bookkeeping.
    const expected = receiveBufferBytes * (linux ? 2 : 1);
    if (length[0] !== actual.byteLength || actual[0] !== expected) {
      throw new Error(`stalled-client SO_RCVBUF was ${actual[0]}, expected ${expected}`);
    }
    client.write('GET / HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n');
    return {
      client,
      diagnostics() {
        const queued = new Int32Array(1);
        const fionread = linux ? 0x541b : 0x4004667f;
        if (symbols.ioctl(fd, fionread, ptr(queued)) !== 0) {
          throw new Error('stalled-client kernel receive queue could not be read');
        }
        return {
          clientBytes,
          descriptor: fd,
          socketLevel,
          receiveBufferOption,
          receiveBufferBytes: actual[0],
          readableBytes: client.readableLength,
          kernelQueuedBytes: queued[0],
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
