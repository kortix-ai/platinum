// The bytes of an app's log file as lines that can be stored.
//
// A line is known by where its first byte is in the file, so whoever reads the
// file again, in reads of another size, gets the same lines under the same
// places: a double is seen as one. For that a line is taken only once it is
// finished, and only once no secret that has begun in it can still go on
// (redact.ts mark). What is not taken is read again.
//
// The app writes the file, so nothing in it is believed, and every bound is on
// bytes and lines alike: a line counts LINE_COST bytes beside its text.
import { mark } from '../apps/redact';
import { LINE_COST, LINE_MAX, READ_MAX } from './limits';

/** How far before a place that is not known to begin a line a read starts: longer than a secret is, so one that place is in is still seen. */
export const CONTEXT = 8 * 1024;
/** Our own health check's name for itself (sandboxProxy.ts askEdge), which web servers put in their access log. */
const HEALTH_CHECK = 'platinum-health-check';
/** More empty bytes than this in one place are not something an app wrote. They were freed (apps/logTrim.ts), in whole blocks of this, or the log was emptied and its app writes on after them. */
const HOLE_MIN = 4096;
/** Stands before a text that begins a line: no secret has this in it, so none is taken to have begun before it. */
const START = '\0\n';

export type LogLine = { pos: number; text: string; cut: number };
export type Taken = {
  lines: LogLine[];
  /** What the lines count as, together. */
  cost: number;
  /** Where the next read goes on. Every byte before it is in `lines` or in one of the counts below. */
  next: number;
  /** Bytes that were passed over: freed before they were read, or the rest of a line whose beginning was. */
  skipped: number;
  /** Lines about our own health check, which are not kept. */
  health: { rows: number; bytes: number };
  /** `next` is not known to begin a line that no secret is in: the next read has to begin CONTEXT before it. */
  open: boolean;
};

// Colours, cursor moves and titles; then every other control character but tab and the two that end a line.
// None of them can take a line's end with it.
// eslint-disable-next-line no-control-regex
const ESCAPES = /\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b\n]*(?:\x07|\x1b\\)|\x1b[ -/]*[0-~]/g;
// eslint-disable-next-line no-control-regex
const CONTROL = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/g;
const decoder = new TextDecoder('utf-8', { ignoreBOM: true });
const plain = (bytes: Uint8Array): string => decoder.decode(bytes).replace(ESCAPES, '').replace(CONTROL, '');
/** A progress bar redrawn with \r shows only its last frame. */
const lastFrame = (line: string): string => (line.includes('\r') ? line.replace(/\r+$/, '').split('\r').pop()! : line);

/** `end`, or before it where a character has only begun there. */
function wholeCharacters(b: Uint8Array, end: number): number {
  for (let n = 1; n <= 3 && n <= end; n++) {
    const c = b[end - n]!;
    if ((c & 0xc0) === 0x80) continue;
    return (c >= 0xf0 ? 4 : c >= 0xe0 ? 3 : c >= 0xc0 ? 2 : 1) > n ? end - n : end;
  }
  return end;
}

/**
 * The lines in `chunk`, which is the file from byte `at` on, that begin at
 * `from` or later, without `secrets`. `at` = `from` says that a line begins
 * there; else what is before `from` was taken already, and is only looked at.
 *
 * `whole`: no more is waited for. The line the chunk ends in is taken as it is,
 * and of a secret that has begun there what can be told is taken out.
 * `seek`: `from` is somewhere in a line, whose rest is passed over.
 * `room`: how much the lines may count as together; it takes one line at least.
 */
export function takeLines(chunk: Uint8Array, at: number, from: number, secrets: string[], o: { whole?: boolean; seek?: boolean; room?: number } = {}): Taken {
  const health = { rows: 0, bytes: 0 }, room = o.room ?? READ_MAX, start = from - at;
  let i = start;
  while (chunk[i] === 0) i++;
  if (i - start < HOLE_MIN && i < chunk.length) i = start;
  // What was freed ends somewhere in a line, and always with a block. Where an app writes on, a line begins.
  if (i > start ? (at + i) % HOLE_MIN === 0 : o.seek) i = chunk.indexOf(10, i) + 1 || i;
  const none = { lines: [], cost: 0, next: at + i, skipped: i - start, health, open: i > 0 };

  // Where each line ends in the bytes. The text has as many ends as they do: no other byte is read as one, and `plain` leaves them.
  const ends: number[] = [];
  for (let nl = chunk.indexOf(10, i); nl >= 0 && ends.length * LINE_COST < room; nl = chunk.indexOf(10, nl + 1)) ends.push(nl + 1);
  const finished = ends.at(-1) ?? i, last = !!o.whole && chunk.indexOf(10, finished) < 0;
  if (last) { const rest = wholeCharacters(chunk, chunk.length); if (rest > finished) ends.push(rest); }
  if (!ends.length) return none;

  // Only a chunk that begins a line is known to begin outside of every secret.
  const begins = at === 0 || (start === 0 && !o.seek);
  const before = (begins ? START : '') + plain(chunk.subarray(0, i)), text = before + plain(chunk.subarray(i, ends.at(-1)!));
  const first = (text.indexOf('\n', before.length) + 1) || text.length;
  let marked = mark(text, secrets, !last), forced = last;
  if (o.whole && marked.settled < first) { marked = mark(text, secrets); forced = true; }
  const out: LogLine[] = [];
  let cost = 0, c = before.length, b = i;
  for (const end of ends) {
    const nl = text.indexOf('\n', c), stop = nl < 0 ? text.length : nl + 1;
    if (stop > marked.settled) break;
    const line = lastFrame(marked.slice(c, nl < 0 ? stop : nl));
    if (line.includes(HEALTH_CHECK)) { health.rows++; health.bytes += end - b; }
    else {
      const cut = clip(line), counts = cut.bytes + LINE_COST;
      if (out.length && cost + counts > room) break;
      cost += counts;
      out.push({ pos: at + b, text: cut.text, cut: cut.left });
    }
    c = stop;
    b = end;
  }
  // A secret that ends in the line that is next can only be told from its beginning.
  const inside = marked.slice(c - 1, c) !== text[c - 1];
  return { ...none, lines: out, cost, next: at + b, open: b === i ? none.open : forced || inside };
}

/** Where the last lines of `chunk` begin that count as at most `room`: at the end of the line before them. */
export function lastLines(chunk: Uint8Array, room: number): number {
  let from = chunk.length;
  for (let left = room, end = chunk.length; end > 0;) {
    const nl = end > 1 ? chunk.lastIndexOf(10, end - 2) : -1;
    left -= Math.min(end - nl - 1, LINE_MAX) + LINE_COST;
    if (left < 0) break;
    from = Math.max(0, nl);
    end = nl + 1;
  }
  return from;
}

/** A line's first LINE_MAX bytes, how many those are, and how many are left out. */
function clip(line: string): { text: string; bytes: number; left: number } {
  const all = Buffer.byteLength(line);
  if (all <= LINE_MAX) return { text: line, bytes: all, left: 0 };
  const b = Buffer.from(line), bytes = wholeCharacters(b, LINE_MAX);
  return { text: b.toString('utf8', 0, bytes), bytes, left: all - bytes };
}
