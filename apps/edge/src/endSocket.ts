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
import { fstatSync, promises as files } from 'node:fs';
import type { Socket } from 'bun';

/** The wait is over once nothing more was delivered for this long. Not sooner, even if everything was: that says its
 *  kernel has it. The program may still be reading, and give up at the first write that fails. */
export const END_STALL_MS = 5_000;
/** And after this long in any case: the last 4 MB can be taken in crumbs. */
export const END_MAX_MS = 10 * 60_000;
/** Sockets of this process that may wait at a time, and those of them for one and the same `who`. One past that is closed at once. */
export const ENDING_MAX = 1_000, ENDING_MAX_EACH = ENDING_MAX / 4;
/** How often the kernel is asked, once for all sockets that wait: less often where its table is long, so that it takes a
 *  twentieth of the time at most. Most ends are over before the first time: then it is not asked. */
const LOOK_MS = 500;
/** A program that cannot get rid of its answers may not read either, so they are read for nobody. But it may also send for
 *  ever, so there are turns of half a second. In each a socket may take what its kernel and ours can hold together (4 and
 *  6 MB): a program that has closed by then is done with. All of them together may take `ALL_AT_ONCE`, as many can end at
 *  the same moment, and from there on `TURN_ALL` in each turn. One that is past either is paused until the next. */
const TURN_MS = 500;
export const TURN_EACH = 10 << 20, TURN_ALL = 160 << 20, ALL_AT_ONCE = 1280 << 20;
/** So many may be paused at a time, as the kernel keeps up to 6 MB for each. For one more, the one that has sent most is closed. */
export const PAUSED_MAX = 64;

/** What the socket's own `data` and `close` handlers have to call from now on. */
export type Ending = { drop(bytes: Uint8Array): void; closed(): void };

/** `left`: what the kernel still had to deliver when it was asked last, our end counts as a byte. `sent`: what was read for
 *  nobody since the end, `turn`: in this turn. */
type Waiting = { who: string; inode: string; began: number; movedAt: number; left: number; stallMs: number; maxMs: number; sent: number; turn: number };
const waiting = new Map<Socket<any>, Waiting>(), paused = new Set<Socket<any>>();
/** How many wait now. */
export const endsWaiting = () => waiting.size;

/** Done with it, whatever happens here: the others that wait must not notice. This is what end() alone does for a plain
 *  socket. Over TLS that waits for the other side, and if that one never closes, nothing can cut it any more (Bun 1.4.2).
 *  Nor does a paused TLS socket close. */
function close(socket: Socket<any>) {
  waiting.delete(socket);
  paused.delete(socket);
  try { socket.resume(); socket.shutdown(); socket.end(); } catch { try { socket.terminate(); } catch {} }
}

let timer: ReturnType<typeof setTimeout> | undefined;
let askedAt: number | undefined, askAt = 0;

function look() {
  timer = waiting.size ? setTimeout(look, LOOK_MS) : undefined;   // first, so that nothing below can lose it
  if (askedAt !== undefined) return letGo();   // no answer yet: the limits hold without it
  if (!timer || performance.now() < askAt) return;
  askedAt = performance.now();
  ask().catch(() => {}).finally(() => { askedAt = undefined; letGo(); });
}

async function ask() {
  const began = performance.now(), table = new Map<string, number>();
  for (const half of ['tcp', 'tcp6']) {
    const rows = await files.readFile(`/proc/self/net/${half}`, 'latin1').catch(() => '');   // not Linux
    // ` 0: 0100007F:1F90 0100007F:B3C2 04 0027BD07:00000000 01:00000014 00000000  1000        0 48213 ...`: state, to deliver:to read, ..., inode.
    for (const [, bytes, inode] of rows.matchAll(/ (?!06)[0-9A-F]{2} ([0-9A-F]{8}):\S+ \S+ \S+ +\d+ +\d+ (\d+) /g)) table.set(inode!, parseInt(bytes!, 16));   // 06: closed long ago
  }
  const now = performance.now();
  askAt = now + Math.min(END_STALL_MS, 20 * (now - began));   // about 2 ms for every 1,000 connections of the machine, most of it in another thread
  for (const w of waiting.values()) {
    const left = table.get(w.inode) ?? Infinity;
    if (left < w.left) { w.left = left; w.movedAt = now; }
  }
}

/** Closes those whose time is over. An answer that is still to come may know of progress, but not for ever. */
function letGo() {
  const now = performance.now(), asking = askedAt !== undefined && now - askedAt < END_STALL_MS;
  const secs = (since: number) => `${Math.round((now - since) / 1000)} s`;
  for (const [socket, w] of waiting) {
    if ((asking || now - w.movedAt < w.stallMs) && now - w.began < w.maxMs) continue;
    if (w.left > 1) console.warn(`[end-socket] ${w.who}: closed with ${w.left === Infinity ? 'an unknown number of' : w.left} bytes not delivered yet, ${secs(w.movedAt)} after the last progress, ${secs(w.began)} after its end`);
    close(socket);
  }
}

let turn: ReturnType<typeof setTimeout> | undefined, readAll = 0;

function nextTurn() {
  readAll = Math.max(0, readAll - TURN_ALL);
  turn = readAll ? setTimeout(nextTurn, TURN_MS) : undefined;
  for (const w of waiting.values()) w.turn = 0;
  const all = [...paused];
  paused.clear();
  for (const socket of all) try { socket.resume(); } catch { close(socket); }
}

let fullAt = -Infinity;
/** No place for one more: said once a minute. */
function full(who: string) {
  if (performance.now() - fullAt < 60_000) return;
  fullAt = performance.now();
  console.warn(`[end-socket] ${who} wait for their end: more are closed at once and can lose their last bytes`);
}

/** End a socket that all bytes were written to. `who` is the other side, for the log and its share of the places. */
export function endAfterDelivery(socket: Socket<any>, who: string, { stallMs = END_STALL_MS, maxMs = END_MAX_MS }: { stallMs?: number; maxMs?: number } = {}): Ending {
  const began = performance.now();
  let same = 0;
  for (const w of waiting.values()) if (w.who === who) same++;
  if (waiting.size >= ENDING_MAX || same >= ENDING_MAX_EACH) {
    full(same >= ENDING_MAX_EACH ? `${same} sockets to ${who}` : `${ENDING_MAX} sockets`);
    close(socket);
  } else try {
    const { fd = -1 } = socket as Socket<any> & { fd?: number };   // not in Bun's types
    waiting.set(socket, { who, inode: String(fstatSync(fd).ino), began, movedAt: began, left: Infinity, stallMs, maxMs, sent: 0, turn: 0 });
    timer ??= setTimeout(look, LOOK_MS);
    socket.shutdown();   // without an argument: our side only
    socket.resume();
  } catch { close(socket); }
  return {
    drop({ byteLength }) {
      const w = waiting.get(socket);
      if (!w) return;   // closed, and that is final
      turn ??= setTimeout(nextTurn, TURN_MS);
      readAll += byteLength; w.turn += byteLength; w.sent += byteLength;
      if (readAll <= ALL_AT_ONCE && w.turn <= TURN_EACH) return;
      socket.pause();
      paused.add(socket);
      if (paused.size <= PAUSED_MAX) return;
      full(`${PAUSED_MAX} sockets whose other side sends on and on`);
      close([...paused].reduce((a, b) => (waiting.get(b)!.sent > waiting.get(a)!.sent ? b : a)));
    },
    closed() { waiting.delete(socket); paused.delete(socket); },
  };
}
