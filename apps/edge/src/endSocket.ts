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

/** The wait is over once nothing more was delivered for this long. Not sooner, even if everything was: that says its
 *  kernel has it. The program may still be reading, and give up at the first write that fails. */
export const END_STALL_MS = 5_000;
/** And after this long in any case: the last 4 MB can be taken in crumbs. */
export const END_MAX_MS = 10 * 60_000;
/** Sockets of this process that may wait at a time. One past that is closed at once. */
export const ENDING_MAX = 1_000;
/** How often the kernel is asked, once for all sockets that wait. Most ends are over before the first time. */
const LOOK_MS = 500;
/** A program that cannot get rid of its answers may not read either, but it may also send for ever. So much is read for
 *  nobody, then the socket is paused until its next turn: in 5 s more than its kernel keeps unread for it (6 MB). */
const TURN = 1024 * 1024;
/** Turns that one look gives, however many sockets wait for one. */
const TURNS = 32;

/** What the socket's own `data` and `close` handlers have to call from now on. */
export type Ending = { drop(bytes: Uint8Array): void; closed(): void };

/** By the inode of the socket: takes what the kernel still has to deliver (our end counts as a byte), if that is known. */
const waiting = new Map<string, (left?: number) => void>();
const paused = new Set<Socket<any>>();
/** How many wait now. */
export const endsWaiting = () => waiting.size;
let timer: ReturnType<typeof setTimeout> | undefined;
let fullAt = -Infinity;

async function look() {
  const left = new Map<string, number>();
  for (const table of ['tcp', 'tcp6']) {
    const rows = await readFile(`/proc/self/net/${table}`, 'latin1').catch(() => '');   // not Linux
    // ` 0: 0100007F:1F90 0100007F:B3C2 04 0027BD07:00000000 01:00000014 00000000  1000        0 48213 ...`: state, to deliver:to read, ..., inode.
    for (const [, bytes, inode] of rows.matchAll(/ (?!06)[0-9A-F]{2} ([0-9A-F]{8}):\S+ \S+ \S+ +\d+ +\d+ (\d+) /g)) left.set(inode!, parseInt(bytes!, 16));   // 06: closed long ago
  }
  timer = undefined;
  for (const [inode, tell] of waiting) tell(left.get(inode));
  for (const s of [...paused].slice(0, TURNS)) { paused.delete(s); s.resume(); }
  if (waiting.size) timer = setTimeout(look, LOOK_MS);
}

/** What end() alone does for a plain socket. Over TLS that waits for the other side, and if that one never closes,
 *  nothing can cut it any more (Bun 1.4.2). Nor does a paused TLS socket close. */
const closeNow = (socket: Socket<any>) => { socket.resume(); socket.shutdown(); socket.end(); };

/** End a socket that all bytes were written to. `who` is the other side, for the log. */
export function endAfterDelivery(socket: Socket<any>, who: string, opts: { stallMs?: number; maxMs?: number } = {}): Ending {
  const fd = (socket as Socket<any> & { fd?: number }).fd ?? -1, began = performance.now();   // `fd` is not in Bun's types
  const full = waiting.size >= ENDING_MAX;
  if (full && began - fullAt > 60_000) { fullAt = began; console.warn(`[end-socket] ${ENDING_MAX} sockets wait for their end: more are closed at once and can lose their last bytes`); }
  if (full || fd < 0) { closeNow(socket); return { drop() {}, closed() {} }; }
  const { stallMs = END_STALL_MS, maxMs = END_MAX_MS } = opts, inode = String(fstatSync(fd).ino);
  let least = Infinity, movedAt = began, dropped = 0;
  const closed = () => { waiting.delete(inode); paused.delete(socket); };
  waiting.set(inode, (left = least) => {
    const now = performance.now();
    if (left < least) { least = left; movedAt = now; }
    if (now - movedAt < stallMs && now - began < maxMs) return;
    if (least > 1 && least < Infinity) console.warn(`[end-socket] ${who}: closed with ${least} bytes not delivered yet, ${Math.round((now - movedAt) / 1000)} s after the last progress, ${Math.round((now - began) / 1000)} s after its end`);
    closed();
    closeNow(socket);
  });
  timer ??= setTimeout(look, LOOK_MS);
  socket.shutdown();   // without an argument: our side only
  socket.resume();
  return { drop(bytes) { if ((dropped += bytes.byteLength) > TURN) { dropped = 0; paused.add(socket); socket.pause(); } }, closed };
}
