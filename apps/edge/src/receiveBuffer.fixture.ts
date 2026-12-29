// The receive buffer that local connections have on the CI machines (apps/api/src/runners/images/loopback-rcvbuf.py).
// Without it, how much is still with the sender when it ends its socket depends on the machine a test runs on.
import { dlopen } from 'bun:ffi';
import { readdirSync, readFileSync, readlinkSync } from 'node:fs';
import type { Socket } from 'bun';

const setsockopt = process.platform === 'linux'
  ? dlopen('libc.so.6', { setsockopt: { args: ['int', 'int', 'int', 'ptr', 'u32'], returns: 'int' } }).symbols.setsockopt : undefined;
/** Handed over as the array, not as its address: the address of a small one changes while a program runs. */
const SIZE = new Int32Array([256 * 1024]);

/** For the `open` of the side that reads. */
export function ciReceiveBuffer(socket: Socket<any>): void {
  setsockopt?.((socket as Socket<any> & { fd: number }).fd, 1 /* SOL_SOCKET */, 8 /* SO_RCVBUF */, SIZE, 4);
}

const SEND = new Int32Array([64 * 1024]);
/** The kernel takes no more than 128 KiB at a time from this socket: the rest of what it is given stays queued in this process. */
export function smallSendBuffer(socket: Socket<any>): void {
  setsockopt?.((socket as Socket<any> & { fd: number }).fd, 1 /* SOL_SOCKET */, 7 /* SO_SNDBUF */, SEND, 4);
}
/** Writes down which of these is done to a socket from now on. */
export function callsTo(socket: Socket<any>, ...names: Array<'pause' | 'resume' | 'shutdown' | 'end' | 'terminate'>): string[] {
  const calls: string[] = [], methods = socket as unknown as Record<string, (...args: unknown[]) => unknown>;
  for (const name of names) { const plain = methods[name]!; methods[name] = (...args) => { calls.push(name); return plain.apply(socket, args); }; }
  return calls;
}
/**
 * A server's connections as over a slow link: the kernel takes 43 to 128 KiB of theirs at a time, not up to 2.5 MB as
 * on a local one. For the port it listens on, before it accepts: a connection has the send buffer of its listener.
 */
export function slowLinkSendBuffer(port: number): void {
  if (process.platform !== 'linux') return;
  const at = `:${port.toString(16).toUpperCase().padStart(4, '0')}`;
  const inode = readFileSync('/proc/self/net/tcp', 'utf8').split('\n').map((l) => l.trim().split(/\s+/)).find((f) => f[1]?.endsWith(at) && f[3] === '0A')?.[9];
  const fd = readdirSync('/proc/self/fd').find((f) => { try { return readlinkSync(`/proc/self/fd/${f}`) === `socket:[${inode}]`; } catch { return false; } });
  if (setsockopt!(Number(fd ?? -1), 1 /* SOL_SOCKET */, 7 /* SO_SNDBUF */, SEND, 4)) throw new Error(`no send buffer set for the listener on ${port}`);
}
