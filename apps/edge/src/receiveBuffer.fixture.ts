// The receive buffer that local connections have on the CI machines (apps/api/src/runners/images/loopback-rcvbuf.py).
// Without it, how much is still with the sender when it ends its socket depends on the machine a test runs on.
import { dlopen } from 'bun:ffi';
import type { Socket } from 'bun';

const setsockopt = process.platform === 'linux'
  ? dlopen('libc.so.6', { setsockopt: { args: ['int', 'int', 'int', 'ptr', 'u32'], returns: 'int' } }).symbols.setsockopt : undefined;
/** Handed over as the array, not as its address: the address of a small one changes while a program runs. */
const SIZE = new Int32Array([256 * 1024]);

/** For the `open` of the side that reads. */
export function ciReceiveBuffer(socket: Socket<any>): void {
  setsockopt?.((socket as Socket<any> & { fd: number }).fd, 1 /* SOL_SOCKET */, 8 /* SO_RCVBUF */, SIZE, 4);
}
