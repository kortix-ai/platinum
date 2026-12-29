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
//
// Whether a slow reader is still taking bytes only the kernel knows: they have
// left this process, and no event tells when they arrive. Its table of
// connections says it, and that is a file: no native call is needed.
import { fstatSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import type { Socket } from 'bun';

/** The wait is over once nothing more was delivered for this long. */
export const END_STALL_MS = 5_000;
/** How often that is looked up, once for all sockets that wait. Most ends are over before the first time. */
const LOOK_MS = 500;
/** What the other side may send on for nobody from one look to the next. If it has taken everything by then, the wait is over. */
export const END_DROPPED_MAX = 4 * 1024 * 1024;
/** Sockets of this process that may wait at a time. One past that is closed at once. */
export const ENDING_MAX = 1_000;

/** What the socket's own `data` and `close` handlers have to call from now on. */
export type Ending = { drop(bytes: Uint8Array): void; closed(): void };

/** By the inode of the socket: takes what the kernel still has to deliver (our end counts as a byte), if that is known. */
const waiting = new Map<string, (left?: number) => void>();
let timer: ReturnType<typeof setTimeout> | undefined;

async function look() {
  const left = new Map<string, number>();
  for (const table of ['tcp', 'tcp6']) {
    const rows = await readFile(`/proc/self/net/${table}`, 'latin1').catch(() => '');   // not Linux
    // ` 0: 0100007F:1F90 0100007F:B3C2 04 0027BD07:00000000 01:00000014 00000000  1000        0 48213 ...`: state, to deliver:to read, ..., inode.
    for (const [, bytes, inode] of rows.matchAll(/ (?!06)[0-9A-F]{2} ([0-9A-F]{8}):\S+ \S+ \S+ +\d+ +\d+ (\d+) /g)) left.set(inode!, parseInt(bytes!, 16));   // 06: closed long ago
  }
  timer = undefined;
  for (const [inode, tell] of waiting) tell(left.get(inode));
  if (waiting.size) timer = setTimeout(look, LOOK_MS);
}

/** End a socket that all bytes were written to. */
export function endAfterDelivery(socket: Socket<any>, stallMs = END_STALL_MS): Ending {
  const fd = (socket as Socket<any> & { fd?: number }).fd ?? -1;   // not in Bun's types
  if (waiting.size >= ENDING_MAX || fd < 0) { socket.end(); return { drop() {}, closed() {} }; }
  const inode = String(fstatSync(fd).ino);
  let least = Infinity, movedAt = performance.now(), dropped = 0;
  const closed = () => { waiting.delete(inode); };
  waiting.set(inode, (left = least) => {
    if (left < least) { least = left; movedAt = performance.now(); }
    const full = dropped > END_DROPPED_MAX;
    if (performance.now() - movedAt >= stallMs || (full && least === 0)) { closed(); socket.resume(); socket.end(); }   // over TLS a paused socket never closes
    else if (full) { dropped = 0; socket.resume(); }
  });
  timer ??= setTimeout(look, LOOK_MS);
  socket.shutdown();   // without an argument: our side only
  socket.resume();
  return { drop(bytes) { if ((dropped += bytes.byteLength) > END_DROPPED_MAX) socket.pause(); }, closed };
}
