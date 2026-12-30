// Ending a raw TCP socket without losing its last bytes.
//
// Bun's end() is a plain close(). When the other side then says anything, or
// has said something that was never read, Linux answers with a reset and throws
// away what it has not delivered yet: up to 4 MB (net.ipv4.tcp_wmem). A program
// that was writing at that moment can even take it for a normal end.
//
// endAfterDelivery() ends only our side, so that the end comes behind the last
// byte, and reads on for nobody until the other side closes too. What its owner
// still has queued for the socket goes first. The wait is bounded. After it the
// socket is closed like that all the same, which leaves the rest to the kernel as
// before. Only if a part of the rest never got that far it is reset: a stream with
// a hole must not look like a complete one.
//
// One thing end() does right: a client in the middle of an upload gets a reset,
// so it knows that nobody takes the rest. A client whose program has closed gets
// that here too, but not before it has everything (`Talk`). And if the program
// itself broke off, its client gets what arrived and then a reset, never our end:
// an answer that was cut short must not look like a whole one (`lost`).
//
// Whether a slow reader is still taking bytes only the kernel knows: no event
// tells when they arrive, and one that its owner could write has only moved from
// here to there. Its table of connections says it, and that is a file: no native
// call is needed.
import { fstatSync, promises as files } from 'node:fs';
import { constants } from 'node:os';
import type { Socket } from 'bun';

/** Writes what the socket takes, and returns how much that is. `reset`: the other side was reset. So not all it had to say is here,
 *  and its end must not pass for a normal one. The kernel tells that once, to whoever comes first: to close(), or to a write, and
 *  only a negative number says it then (Bun 1.4.2; -1 is a socket that is closed). `EPIPE`: it had ended normally before. */
export function write(socket: Socket<{ reset?: boolean }>, bytes: Uint8Array | string): number {
  const n = socket.write(bytes);
  if (n < -1 && n !== -constants.errno.EPIPE) socket.data.reset = true;
  return Math.max(n, 0);
}

/** The wait is over once nothing more was delivered for this long: a program with one CPU and 140 connections leaves one of them
 *  alone for up to 8 s. Not sooner, even if everything was: that says its kernel has it. The program may still be reading, and
 *  give up at the first write that fails. */
export const END_STALL_MS = 15_000;
/** And after this long in any case: the rest can be taken in crumbs. */
export const END_MAX_MS = 10 * 60_000;
/** An error is not worth that wait: the other side has so long in all then. */
export const END_FAULT_MS = 5_000;
/** Sockets of this process that may wait at a time, and those of them of one sandbox. One past that is closed at once. */
export const ENDING_MAX = 1_000, ENDING_MAX_EACH = ENDING_MAX / 4;
/** What may still be queued for them in this process, and for those of one sandbox. Open connections need that memory too, so
 *  this is half of their budget on the control plane, and less on an edge (wsBudget.ts). A socket without room for its queue is reset. */
export const QUEUED_MAX = 512 << 20, QUEUED_MAX_EACH = QUEUED_MAX / 4;
/** Most queues are written in the first `END_STALL_MS`, so until then a socket with one needs no place and no room of these. Only
 *  that budget bounds the queues then, and this the number of such sockets. All that one sandbox may have open on an edge
 *  (transportAdmission.ts) can end at the same moment. One more is reset at once. */
export const EARLY_MAX_EACH = 1_024, EARLY_MAX = 4 * EARLY_MAX_EACH;
/** How often the kernel is asked, once for all sockets that wait. Most ends are over before the first time: then it is not asked. */
const LOOK_MS = 500;
/** A client in the middle of an upload gets a reset as soon as it has everything. If our end is out by then, it can be through with
 *  the upload before that, and take our end for the answer: a wrong "all arrived", and nothing is worse. So the kernel is asked
 *  this often while there is such a client. And if it has not said `LATE` times in a row that this one has yet to get something, the
 *  reset comes all the same. The last bytes of the program can be lost then, as with end(). */
const SOON_MS = 50, LATE = 4;
/** A program that cannot get rid of its answers may not read either, so they are read for nobody. But it may also send for
 *  ever, so a socket may take `EACH_AT_ONCE`, what its kernel and ours can hold together (4 and 6 MB): a program that has
 *  closed by then is done with. And as much again in every `PAUSE_MS`; for more it is paused. All of them together may take
 *  `ALL_AT_ONCE`, as many can end at the same moment. Past that the sockets of a sandbox that had more than an equal part of
 *  it are paused before their first read and after every one: no sandbox pays for another. */
export const EACH_AT_ONCE = 10 << 20, ALL_AT_ONCE = 1280 << 20, PAUSE_MS = 500;
/** So many may be paused at a time, as the kernel keeps up to 6 MB for each. For one more, the sandbox that has most of them
 *  pays: of its sockets the one that has sent most is closed. */
export const PAUSED_MAX = 64;
/** They go on one by one, so that this process is never busy with all of them in one go: after `PAUSE_MS`, and as many in
 *  that time as may be paused. With each of them fades as much of what was read as Bun reads at a time: 64 MiB/s, and that is
 *  all that is read past `ALL_AT_ONCE`. */
export const STEP_MS = PAUSE_MS / PAUSED_MAX, READ_MAX = 512 << 10;
/** A client goes on answering what it reads when its program has closed. One that sends more than the program has said in all, or
 *  more than this, is in the middle of an upload. But `FEW` is always an answer. */
export const UPLOAD = 64 << 10;
/** One that had just sent more than this has nothing to answer: it is in the middle of an upload, or through with it. A connection
 *  begins with a larger window, so as little as this is on its way at once, and arrives before a reset that is sent now. */
export const FEW = 10 << 10;
/** Who has said nothing for this long is quiet. The client of a quiet program has nothing to answer either. */
export const QUIET_MS = 1_000;

/** Tests put their own here. No timer keeps the process alive: a socket that waits does that itself. */
export const clock = { now: () => performance.now(), later: (run: () => void, ms: number): unknown => setTimeout(run, ms).unref() };

/** What a client and its program say to each other. When the program has closed, that tells how the client's connection ends. */
export class Talk {
  /** `ahead`: what the client has said since it was quiet, less what the program has said to that. One that only answers says less.
   *  `pause`: its longest pause in that time. */
  said = 0; saidAt = -Infinity; ahead = 0; heardAt = -Infinity; pause = 0;
  program(bytes: number) { this.said += bytes; this.saidAt = clock.now(); this.ahead = Math.max(0, this.ahead - bytes); }
  client(bytes: number) {
    const now = clock.now(), pause = now - this.heardAt;
    if (pause < QUIET_MS) this.pause = Math.max(this.pause, pause); else this.ahead = this.pause = 0;
    this.ahead += bytes; this.heardAt = now;
  }
  /** Is it in the middle of an upload, or was it just before? */
  uploads(now: number) { return this.ahead > FEW && now - this.heardAt < QUIET_MS; }
  /** How much it may send when the program has closed. */
  answer() { return Math.min(UPLOAD, Math.max(FEW, this.said)); }
}

/** How to break off each connection that is open. When this process exits, the kernel closes its sockets, and that looks like a
 *  normal end to the other side: a stream that is not complete by then has to be reset. The owner of a socket puts it in here
 *  when it opens, and takes it out when it has closed. */
export const unfinished = new Map<Socket<any>, () => void>();
/** The last thing to do before the exit. A client in the middle of an upload must not take that for the answer either. If it has our
 *  end already and sends on, the kernel resets it then. */
export function breakOff() {
  for (const reset of unfinished.values()) try { reset(); } catch {}
  for (const [socket, w] of waiting) if (due(w) || !w.out && w.talk?.uploads(clock.now())) try { socket.terminate(); } catch {}
}

/** What the socket's own `data`, `drain` and `close` handlers have to call from now on. `written`: its queue is empty. */
export type Ending = { drop(bytes: Uint8Array): void; written(): void; closed(): void };

/** Places taken, and what is queued for the sockets on them. */
type Room = { places: number; queued: number };
/** What a sandbox has here: its room, how many sockets with or without a place, and its part of `readAll`. */
type Share = Room & { sandbox: string; waiting: number; read: number };
/** `has`: what is counted for it. `left`: the least that was still to be delivered when the kernel was asked, with the queue. Our
 *  end counts as a byte. `missed`: how many times in a row the kernel's table did not list the paused socket. `sent`: what was read
 *  for nobody since the end, `run`: what of it has not faded yet, `at`: when the last of it came. `enough`: with more than that
 *  sent, it is reset once no more than `flies` is left, as that is on its way for sure. `out`: our end is out. `late`: see `LATE`.
 *  `lost`: see endAfterDelivery(). */
type Waiting = { who: string; of: Share; has: Room; queued(): number; inode: string; began: number; movedAt: number; left: number; missed: number; stallMs: number; maxMs: number; sent: number; run: number; at: number; enough: number; flies: number; out?: boolean; late: number; talk?: Talk; lost?: boolean };
/** A reset is what it gets, and never a normal end: nobody takes what it sends, or what it got is not all. */
const due = (w: Waiting) => w.lost || w.sent > w.enough;
const waiting = new Map<Socket<any>, Waiting>(), paused = new Set<Socket<any>>(), shares = new Map<string, Share>(), all: Room = { places: 0, queued: 0 };
/** How many wait now. */
export const endsWaiting = () => waiting.size;

const tidy = (s: Share) => { if (!s.waiting && !s.read) shares.delete(s.sandbox); };

function count(w: Waiting, has: Room) {
  for (const room of [all, w.of]) { room.places += has.places - w.has.places; room.queued += has.queued - w.has.queued; }
  w.has = has;
}

/** Is there room for it? It keeps what it has: a queue only gets shorter. */
function place(w: Waiting) {
  const { of } = w, queued = w.queued(), each = of.places >= ENDING_MAX_EACH || of.queued + queued > QUEUED_MAX_EACH;
  if (!w.has.places && (each || all.places >= ENDING_MAX || all.queued + queued > QUEUED_MAX)) {
    const room = each ? of : all;
    full(`${room.places} sockets${each ? ` of sandbox ${of.sandbox}` : ''} with ${room.queued >> 20} MiB in this process`);
    return false;
  }
  count(w, { places: 1, queued });
  return true;
}

function forget(socket: Socket<any>) {
  const w = waiting.get(socket);
  if (!w) return;
  waiting.delete(socket);
  paused.delete(socket);
  count(w, { places: 0, queued: 0 });
  w.of.waiting--;
  tidy(w.of);
}

/** Done with it, whatever happens here: the others that wait must not notice. Without a queue this is what end() alone does for
 *  a plain socket. Over TLS that waits for the other side, and if that one never closes, nothing can cut it any more (Bun
 *  1.4.2). Nor does a paused TLS socket close. */
function close(socket: Socket<any>) {
  const w = waiting.get(socket), cut = w && (due(w) || w.queued());
  forget(socket);
  try {
    if (cut) socket.terminate(); else { socket.resume(); socket.shutdown(); socket.end(); }
  } catch { try { socket.terminate(); } catch {} }
}

/** Our end, behind the last byte. A client in the middle of an upload must not see one: it could be through with that before the
 *  reset comes, and take our end for the answer to it. So it has to be silent for twice its longest pause first, and quiet if it
 *  has gone on since its program closed. */
function end(socket: Socket<any>) {
  const w = waiting.get(socket), now = clock.now();
  if (!w || w.out || w.queued() || due(w)) return;   // gone, or sent already, or that is not the last byte yet, or a reset is what it gets
  const wait = w.talk?.uploads(now) ? w.talk.heardAt + (w.sent ? QUIET_MS : Math.min(2 * w.talk.pause, QUIET_MS)) - now : 0;
  if (wait > 0) clock.later(() => end(socket), wait);
  else try { w.out = true; socket.shutdown(); } catch { close(socket); }   // without an argument: our side only
}

let timer: unknown, soon: unknown;
let askedAt: number | undefined, askAt = 0;

function look() {
  timer = waiting.size ? clock.later(look, LOOK_MS) : undefined;   // first, so that nothing below can lose it
  check();
}

/** See `SOON_MS`. It counts how often it came, not the time: so a moment in which this process did nothing at all cuts nobody off. */
function hurry() {
  soon = undefined;
  for (const w of waiting.values()) if (due(w)) { if (w.out) w.late++; soon ??= clock.later(hurry, SOON_MS); }
  check();
}

function check() {
  const now = clock.now();
  letGo(askedAt !== undefined && now - askedAt >= END_STALL_MS ? now : -Infinity);   // no answer for so long: the limits hold without it
  if (!waiting.size || askedAt !== undefined || now < askAt) return;
  askedAt = now;
  ask().catch(() => {}).finally(() => { askedAt = undefined; letGo(now); });
}

/** What the kernel still has to deliver on every connection, by the inode of its socket. `took`: the time of this thread. */
async function readTable() {
  const table = new Map<string, number>();
  let whole = true, took = 0;
  for (const half of ['tcp', 'tcp6']) {
    const text = await files.readFile(`/proc/self/net/${half}`, 'latin1').catch(() => ''), from = clock.now();   // not Linux: no rows
    const [, ...rows] = text.split('\n');
    if (rows.pop() !== '') whole = false;   // it breaks off
    for (const line of rows) {
      // ` 0: 0100007F:1F90 0100007F:B3C2 04 0027BD07:00000000 01:00000014 00000000  1000        0 48213 ...`: to deliver:to read, ..., inode.
      const row = /^ *\d+: \S+ \S+ \S+ ([0-9A-F]{8}):\S+ \S+ \S+ +\d+ +\d+ (\d+) /.exec(line);
      if (row) table.set(row[2]!, parseInt(row[1]!, 16)); else whole = false;
    }
    took += clock.now() - from;
  }
  return { table, whole, took };
}

const inodeOf = (socket: Socket<any>) => String(fstatSync((socket as Socket<any> & { fd?: number }).fd ?? -1).ino);   // `fd` is not in Bun's types
/** What the kernel still has to deliver on this one, NaN if it does not say. */
export const undelivered = async (socket: Socket<any>) => { try { const inode = inodeOf(socket); return (await readTable()).table.get(inode) ?? NaN; } catch { return NaN; } };

async function ask() {
  // The queues come first: a byte that goes to the kernel meanwhile counts twice then, and never as delivered.
  const began = clock.now(), asked = [...waiting].map(([socket, w]) => [socket, w, w.queued()] as const), { table, whole, took } = await readTable(), now = clock.now();
  askAt = began + Math.max(SOON_MS / 2, 10 * took);   // a tenth of this thread's time at most: 1,000 connections of the machine take it 0.4 ms
  for (const [socket, w, queued] of asked) {
    const left = table.get(w.inode)! + queued;   // NaN if it is not listed
    // Not listed any more: the other side has closed and has everything, or has reset. A paused socket does not say so itself.
    w.missed = !table.has(w.inode) && whole && paused.has(socket) ? w.missed + 1 : 0;
    if (w.left === Infinity && !w.lost) {
      if (left <= FEW) w.flies = left;
      else if (!w.enough) { w.enough = w.talk!.answer(); end(socket); }   // it has yet to read, so it may answer that
    }
    if (left > w.flies) w.late = 0;
    if (left < w.left) { w.left = left; w.movedAt = now; }
  }
}

/** Closes those that are over, or whose time is. `asked`: when the kernel was asked whether they made progress. Its answer can take
 *  long, and says nothing about one that has come since. */
function letGo(asked: number) {
  const now = clock.now(), secs = (since: number) => `${Math.round((now - since) / 1000)} s`;
  for (const [socket, w] of waiting) {
    if (due(w) && w.left <= w.flies) { close(socket); continue; }
    const over = w.missed > 1;   // once can be a row that was skipped, as others went while the table was read
    if (!over && w.late < LATE && now - w.began < w.maxMs && asked - w.movedAt < w.stallMs && (now - w.began < w.stallMs || place(w))) continue;
    if (over || w.left > 1) console.warn(`[end-socket] sandbox ${w.of.sandbox}, ${w.who}: closed ${over ? 'as the kernel does not list the connection any more' : `with ${w.left === Infinity ? 'an unknown number of' : w.left} bytes not delivered yet, ${secs(w.movedAt)} after the last progress`}, ${secs(w.began)} after its end`);
    close(socket);
  }
}

let step: unknown, readAll = 0;

/** Some of what was read for nobody fades, and the socket that has been paused longest goes on. */
function goOn() {
  const rest = Math.max(0, 1 - READ_MAX / readAll);
  readAll *= rest;
  for (const s of shares.values()) { s.read = Math.floor(s.read * rest); tidy(s); }
  const [socket] = paused;
  step = readAll || socket ? clock.later(goOn, STEP_MS) : undefined;
  if (!socket || clock.now() - waiting.get(socket)!.at < PAUSE_MS) return;
  paused.delete(socket);
  try { socket.resume(); } catch { close(socket); }
}

/** All together are past their limit, and this sandbox had more than an equal part of it. */
function pays(s: Share) {
  if (readAll <= ALL_AT_ONCE) return false;
  let parts = 0;
  for (const { read } of shares.values()) if (read) parts++;
  return s.read > ALL_AT_ONCE / parts;
}

/** Not read for a while. See `PAUSED_MAX`. */
function hold(socket: Socket<any>) {
  socket.pause();
  paused.add(socket);
  if (paused.size <= PAUSED_MAX) return;
  full(`${PAUSED_MAX} sockets whose other side sends on and on`);
  const all = [...paused].map((s) => [s, waiting.get(s)!] as const), held = new Map<Share, number>();
  for (const [, { of }] of all) held.set(of, (held.get(of) ?? 0) + 1);
  const more = (a: Waiting, b: Waiting) => held.get(a.of)! - held.get(b.of)! || a.of.read - b.of.read || a.sent - b.sent;
  close(all.reduce((a, b) => (more(b[1], a[1]) > 0 ? b : a))[0]);
}

let fullAt = -Infinity;
/** No place for one more: said once a minute. */
function full(who: string) {
  if (clock.now() - fullAt < 60_000) return;
  fullAt = clock.now();
  console.warn(`[end-socket] ${who} wait for their end: more are closed at once and can lose their last bytes`);
}

/** End a socket behind all that was written to it, and behind what is still `queued()` for it: its owner goes on writing that from
 *  its `drain` handler. `sandbox` is the id of the sandbox it belongs to: the places and what may be read for nobody are shared
 *  out by it. `who` is the other side, for the log. `talk`: if that is a client whose program has closed. `behind`:
 *  if the last words of the program had to wait for it, so it has yet to read a lot. `lost`: if they were not all it had to say, or
 *  nobody knows. Then it gets everything there is and a reset. */
export function endAfterDelivery(socket: Socket<any>, sandbox: string, who: string, { queued = () => 0, stallMs = END_STALL_MS, maxMs = END_MAX_MS, talk, behind, lost }: { queued?(): number; stallMs?: number; maxMs?: number; talk?: Talk; behind?: boolean; lost?: boolean } = {}): Ending {
  const began = clock.now(), of = shares.get(sandbox) ?? { sandbox, waiting: 0, places: 0, queued: 0, read: 0 };
  const answers = talk && (behind || !talk.uploads(began) && began - talk.saidAt <= QUIET_MS), little = talk && talk.said <= FEW && !queued() && !lost;
  const w: Waiting = { who, of, has: { places: 0, queued: 0 }, queued, inode: '', began, movedAt: began, left: Infinity, missed: 0, stallMs, maxMs, sent: 0, run: 0, at: began, enough: !talk ? Infinity : answers ? talk.answer() : 0, flies: little ? Infinity : 0, late: 0, talk, lost };
  const written = () => {
    if (!waiting.has(socket)) return;
    if (!place(w)) return close(socket);
    // What a client has sent by now is read between these two turns, if its socket was paused.
    if (lost) soon ??= clock.later(hurry, SOON_MS); else if (talk) setImmediate(() => setImmediate(end, socket)); else end(socket);
  };
  if (little && !answers) try { socket.end(); } catch {}   // that little is on its way, and end() brings the reset if it sends on
  else try {
    waiting.set(socket, w);
    of.waiting++;
    shares.set(sandbox, of);
    timer ??= clock.later(look, LOOK_MS);
    w.inode = inodeOf(socket);
    const each = of.waiting - of.places > EARLY_MAX_EACH;
    if (!queued()) written();
    else if (each || waiting.size - all.places > EARLY_MAX) {
      full(`${each ? `${EARLY_MAX_EACH} sockets of sandbox ${sandbox}` : `${EARLY_MAX} sockets`} with a queue in this process`);
      close(socket);
    }
    if (waiting.has(socket)) { if (pays(of)) hold(socket); else socket.resume(); }
  } catch { close(socket); }
  return {
    written,
    drop({ byteLength }) {
      if (!waiting.has(socket)) return;   // closed, and that is final
      const now = clock.now();
      step ??= clock.later(goOn, STEP_MS);
      readAll += byteLength; of.read += byteLength;
      w.run = Math.max(0, w.run - EACH_AT_ONCE * (now - w.at) / PAUSE_MS) + byteLength;
      w.at = now; w.sent += byteLength;
      talk?.client(byteLength);
      if (w.run > EACH_AT_ONCE || pays(of)) hold(socket);
      if (!due(w)) return;
      if (w.left <= w.flies) return close(socket);
      soon ??= clock.later(hurry, SOON_MS);
      if (askedAt === undefined && now >= askAt) check();   // has it got everything by now?
    },
    closed() { forget(socket); },
  };
}
