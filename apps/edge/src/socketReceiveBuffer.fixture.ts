import { dlopen, FFIType, ptr } from 'bun:ffi';
import type net from 'node:net';

export const STALLED_CLIENT_RECEIVE_BYTES = 64 * 1024;

/** Apply before sending the request: pausing JS reads alone leaves an OS-sized TCP window. */
export function constrainClientReceiveBuffer(socket: net.Socket): number {
  // Bun's node:net handle exposes the connected descriptor, not a public buffer-size setter.
  const handle: unknown = Reflect.get(socket, '_handle');
  if (!handle || typeof handle !== 'object' || !('fd' in handle) ||
      typeof handle.fd !== 'number' || !Number.isInteger(handle.fd) || handle.fd < 0) {
    throw new Error('stalled client has no connected socket descriptor');
  }
  const options = process.platform === 'linux'
    ? { library: 'libc.so.6', level: 1, receive: 8 }
    : process.platform === 'darwin'
      ? { library: '/usr/lib/libSystem.B.dylib', level: 0xffff, receive: 0x1002 }
      : null;
  if (!options) throw new Error(`unsupported stalled-client socket platform: ${process.platform}`);
  const native = dlopen(options.library, {
    setsockopt: { args: [FFIType.i32, FFIType.i32, FFIType.i32, FFIType.ptr, FFIType.u32], returns: FFIType.i32 },
    getsockopt: { args: [FFIType.i32, FFIType.i32, FFIType.i32, FFIType.ptr, FFIType.ptr], returns: FFIType.i32 },
  });
  try {
    const requested = new Int32Array([STALLED_CLIENT_RECEIVE_BYTES]);
    if (native.symbols.setsockopt(handle.fd, options.level, options.receive, ptr(requested), requested.byteLength) !== 0) {
      throw new Error('stalled-client SO_RCVBUF setup failed');
    }
    const actual = new Int32Array(1);
    const length = new Uint32Array([actual.byteLength]);
    if (native.symbols.getsockopt(handle.fd, options.level, options.receive, ptr(actual), ptr(length)) !== 0) {
      throw new Error('stalled-client SO_RCVBUF readback failed');
    }
    // Linux reports twice the requested space for its bookkeeping. Neither OS
    // may silently leave autotuning free to buffer tens of MiB for this client.
    if (length[0] !== actual.byteLength || actual[0] <= 0 || actual[0] > 2 * STALLED_CLIENT_RECEIVE_BYTES) {
      throw new Error(`stalled-client SO_RCVBUF was not bounded: ${actual[0]}`);
    }
    return actual[0];
  } finally {
    native.close();
  }
}
