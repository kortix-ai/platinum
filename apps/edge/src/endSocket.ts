// Ending a raw TCP socket without losing its last bytes.
//
// Bun's end() is a plain close(). When the other side then says anything, or
// has said something that was never read, Linux answers with a reset and throws
// away what it has not delivered yet: up to 4 MB (net.ipv4.tcp_wmem). A program
// that was writing at that moment can even take it for a normal end.
//
// endAfterDelivery() ends only our side, so that the end comes behind the last
// byte, and reads on for nobody until the other side closes too. It never does
// worse than end(): the wait is bounded, and after it the socket is closed like
// that all the same, which leaves the rest to the kernel as before.
import { dlopen, ptr } from 'bun:ffi';
import type { Socket } from 'bun';

/** The wait is over once nothing more was delivered for this long. */
export const END_STALL_MS = 5_000;
/** …or once the other side, sending on although nobody is there, has sent as much as the kernel can still have for it. */
export const END_DROPPED_MAX = 4 * 1024 * 1024;
/** Sockets of this process that may wait at a time. One past that is closed at once. */
export const ENDING_MAX = 1_000;

/** What the kernel still has to deliver on a socket (SIOCOUTQ; our end counts as a byte). -1: closed, or not Linux. */
const undelivered = (() => {
  try {
    const n = new Int32Array(1), out = ptr(n);
    const { ioctl } = dlopen('libc.so.6', { ioctl: { args: ['int', 'u64', 'ptr'], returns: 'int' } }).symbols;
    return (fd: number) => (ioctl(fd, 0x5411n, out) === 0 ? n[0]! : -1);
  } catch { return () => -1; }
})();
const fdOf = (socket: Socket<any>) => (socket as Socket<any> & { fd?: number }).fd ?? -1;   // not in Bun's types

let ending = 0;

/** What the socket's own `data` and `close` handlers have to call from now on. */
export type Ending = { drop(bytes: Uint8Array): void; closed(): void };

/** End a socket that all bytes were written to. */
export function endAfterDelivery(socket: Socket<any>, stallMs = END_STALL_MS): Ending {
  if (ending >= ENDING_MAX || fdOf(socket) < 0) { socket.end(); return { drop() {}, closed() {} }; }
  ending++;
  let over = false, dropped = 0, left = Infinity, movedAt = performance.now();
  const closed = () => { if (!over) { over = true; ending--; clearInterval(check); } };
  const close = () => { closed(); socket.end(); };
  const check = setInterval(() => {
    const n = undelivered(fdOf(socket));
    if (n >= 0 && n < left) { left = n; movedAt = performance.now(); }
    else if (performance.now() - movedAt >= stallMs) close();
  }, stallMs / 10);
  socket.shutdown();   // without an argument: our side only
  socket.resume();
  return { drop(bytes) { if ((dropped += bytes.byteLength) > END_DROPPED_MAX) close(); }, closed };
}
