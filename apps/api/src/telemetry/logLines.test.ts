// The lines of an app's log file: the same ones however the file is read, and none with a secret in it.
// Run: bun test src/telemetry/logLines.test.ts
import { describe, expect, test } from 'bun:test';
import { lineTone } from '../../../web/lib/apps';
import { readLine } from './logLevel';
import { LINE_COST, LINE_MAX, READ_MAX } from './limits';
import { CONTEXT, lastLines, takeLines, type LogLine } from './logLines';

const bytes = (s: string) => new Uint8Array(Buffer.from(s));
const texts = (lines: LogLine[]) => lines.map((l) => l.text);
/** Follow a file that is written `steps` bytes at a time, as the reader does, and give up waiting only at its end. */
function follow(file: Uint8Array, secrets: string[], sizes: () => number, reads: () => number): LogLine[] {
  const out: LogLine[] = [];
  let next = 0, open = false, have = 0;
  for (let end = false; !end;) {
    end = have === file.length;
    for (let turn = 0; ; turn++) {
      if (turn > 1000) throw new Error(JSON.stringify({ next, open, have, secrets, file: Buffer.from(file).toString() }));
      const at = open ? Math.max(0, next - CONTEXT) : next, upTo = Math.min(have, next + reads());
      const t = takeLines(file.subarray(at, upTo), at, next, secrets, { whole: end && upTo === have });
      out.push(...t.lines);
      const moved = t.next > next || t.lines.length > 0;
      next = t.next; open = t.open;
      if (!moved && upTo === have) break;
    }
    have = Math.min(file.length, have + sizes());
  }
  return out;
}

describe('lines', () => {
  test('each is known by its first byte, and an unfinished one waits', () => {
    const file = bytes('one\ntwo é\n\nthr');
    const t = takeLines(file, 0, 0, []);
    expect(t).toMatchObject({ lines: [{ pos: 0, text: 'one' }, { pos: 4, text: 'two é' }, { pos: 11, text: '' }], next: 12, skipped: 0, open: false, cost: 3 * LINE_COST + 9 });
    expect(takeLines(file.subarray(12), 12, 12, [])).toMatchObject({ lines: [], next: 12 });
    expect(takeLines(file.subarray(12), 12, 12, [], { whole: true })).toMatchObject({ lines: [{ pos: 12, text: 'thr', cut: 0 }], next: 15, open: true });
  });
  test('a character that has only begun is left for the next read', () => {
    const file = bytes('caf\u00e9 \u{1f600}!');
    for (let n = 1; n <= file.length; n++) {
      const a = takeLines(file.subarray(0, n), 0, 0, [], { whole: true });
      const at = Math.max(0, a.next - CONTEXT), b = takeLines(file.subarray(at), at, a.next, [], { whole: true });
      expect(texts(a.lines).join('') + texts(b.lines).join('')).toBe('caf\u00e9 \u{1f600}!');
    }
  });
  test('colours, titles and other control characters are gone, and a redrawn line is its last frame', () => {
    const file = bytes('\x1b[31mred\x1b[0m\x1b]0;title\x07 \x1b(Bx\x00y\x07\r\n10%\r50%\r100%\n\x1b]0;never ended\nnext\n');
    expect(texts(takeLines(file, 0, 0, []).lines)).toEqual(['red xy', '100%', '0;never ended', 'next']);
  });
  test('a colour code inside a secret does not hide it', () => {
    expect(texts(takeLines(bytes('key tok-\x1b[1m123456 ok\n'), 0, 0, ['tok-123456']).lines)).toEqual(['key [REDACTED] ok']);
  });
  test('bytes that are no text move no line', () => {
    const file = new Uint8Array([0xff, 0xe2, 10, 0xc3, 10, 0xf0, 0x9f, 10, 97, 10]);
    expect(takeLines(file, 0, 0, []).lines.map((l) => l.pos)).toEqual([0, 3, 5, 8]);
  });
  test('a long line is cut at a whole character, and says how much is left out', () => {
    const [l] = takeLines(bytes(`${'x'.repeat(LINE_MAX - 1)}é and more\nnext\n`), 0, 0, []).lines;
    expect(l!.text).toBe('x'.repeat(LINE_MAX - 1));
    expect(l!.cut).toBe(Buffer.byteLength('é and more'));
  });
  test('a flood of empty lines is no more than its bytes would allow', () => {
    const t = takeLines(bytes('\n'.repeat(READ_MAX)), 0, 0, []);
    expect(t.lines.length).toBe(Math.floor(READ_MAX / LINE_COST));
    expect(t.cost).toBeLessThanOrEqual(READ_MAX);
    expect(t.next).toBe(t.lines.length);
    // A mark is longer than a one-character secret: what is stored is what counts.
    const longer = takeLines(bytes('a '.repeat(8000).concat('\n').repeat(60)), 0, 0, ['a'], { room: 64 * 1024 });
    expect(longer.cost).toBeLessThanOrEqual(64 * 1024);
    expect(longer.lines.length).toBeGreaterThan(0);
  });
  test('our own health check is not kept, and counted', () => {
    const t = takeLines(bytes('GET / 200 "platinum-health-check"\nGET / 200 "curl"\n'), 0, 0, []);
    expect(texts(t.lines)).toEqual(['GET / 200 "curl"']);
    expect(t.health).toEqual({ rows: 1, bytes: 34 });
  });
  test('after a jump the line it lands in is passed over; so is one whose beginning was freed', () => {
    const file = bytes('first line\nsecond\nthird\n');
    expect(takeLines(file.subarray(3), 3, 3, [], { seek: true })).toMatchObject({ lines: [{ pos: 11, text: 'second' }, { pos: 18, text: 'third' }], skipped: 8 });
    const freed = new Uint8Array(20_480 + 9);
    freed.set(bytes('rest\nok\n'), 20_480);
    expect(takeLines(freed.subarray(0, 20_488), 0, 0, [])).toMatchObject({ lines: [{ pos: 20_485, text: 'ok' }], skipped: 20_485, next: 20_488 });
    // Only whole blocks are freed. After another number of empty bytes an app wrote on in an emptied log, at a line's beginning.
    for (const seek of [false, true]) expect(takeLines(freed.subarray(1, 20_489), 0, 0, [], { seek })).toMatchObject({ lines: [{ pos: 20_479, text: 'rest' }, { pos: 20_484, text: 'ok' }], skipped: 20_479, next: 20_487 });
    // All of it freed: nothing to say, and it goes on after it.
    expect(takeLines(freed.subarray(0, 20_000), 0, 0, [])).toMatchObject({ lines: [], next: 20_000, skipped: 20_000 });
    // An app may print one.
    expect(texts(takeLines(bytes('\0a\nb\n'), 0, 0, []).lines)).toEqual(['a', 'b']);
  });
});

describe('secrets', () => {
  const pem = 'BEGIN-KEY\nline-one-of-it\nQ==\nEND-KEY';
  test('one that has begun in the last line is waited for, then gone from each line', () => {
    const file = bytes(`ok\nkey BEGIN-KEY\nline-one-of-it\nQ==\nEND-KEY.\nafter Q==\n`);
    const a = takeLines(file.subarray(0, 32), 0, 0, [pem]);
    expect(texts(a.lines)).toEqual(['ok']);
    expect(texts(takeLines(file.subarray(a.next), a.next, a.next, [pem]).lines)).toEqual(['key [REDACTED]', '[REDACTED]', '[REDACTED]', '[REDACTED].', 'after Q==']);
  });
  test('one that nobody waits for any longer is gone from both parts', () => {
    const file = bytes('key BEGIN-KEY\nline-one-of-it\nQ==\nEND-KEY.\n');
    for (let n = 11; n < file.length; n++) {
      const a = takeLines(file.subarray(0, n), 0, 0, [pem], { whole: true });
      expect(a.open).toBe(true);
      const b = takeLines(file, 0, a.next, [pem], { whole: true });
      const all = [...texts(a.lines), ...texts(b.lines)].join('|');
      for (const part of ['BEGIN-KEY', 'line-one', 'Q==', 'ND-KEY']) expect(all).not.toContain(part);
    }
  });
  test('a read that begins a line does not take its first word for the end of a secret', () => {
    const file = bytes('x\nproduction is up\n');
    expect(texts(takeLines(file.subarray(2), 2, 2, ['postgres://h/production']).lines)).toEqual(['production is up']);
  });
});

test('whoever reads the file, in reads of any size, gets the same lines', () => {
  let seed = 11;
  const r = (n: number) => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return (seed >> 8) % n; };
  const word = (n: number, of = 'ab é\n-\r') => Array.from({ length: 1 + r(n) }, () => of[r(of.length)]).join('');
  for (let run = 0; run < 400; run++) {
    const secrets = Array.from({ length: r(4) }, () => word(run % 5 ? 12 : 120));
    let text = '';
    while (text.length < 300) text += r(4) ? word(9) : r(5) && secrets.length ? secrets[r(secrets.length)] : `https://${word(4, 'ab')}@h?token=${word(3, 'ab')} \x1b[1m`;
    const file = bytes(`${text}\n`), once = takeLines(file, 0, 0, secrets, { whole: true }).lines;
    const again = follow(file, secrets, () => 1 + r(40), () => 200 + r(300));
    if (JSON.stringify(again) !== JSON.stringify(once)) throw new Error(JSON.stringify({ secrets, text, once, again }));
    for (const s of secrets) if (s.trim().length >= 4 && !/[\r\n]/.test(s.trim()) && texts(once).join('\0').replaceAll('[REDACTED]', '\x01').includes(s.trim())) throw new Error(JSON.stringify({ secrets, text, once }));
  }
});

test('a line says how bad it is and which request it belongs to', () => {
  const id = 'ABCDEF0123456789abcdef0123456789', low = id.toLowerCase();
  for (const [line, level, trace] of [
    ['{"level":"warning","msg":"failed"}', 'warn', ''], ['{"severity":"ERROR"}', 'error', ''], ['{"level":30,"msg":"error"}', 'info', ''], ['{"level":60}', 'error', ''],
    ['{"level":"later","msg":"it failed"}', 'error', ''], ['{"msg":"a \\"level\\":\\"error\\""}', 'error', ''], ['{"level":"info"', 'unknown', ''], ['{"level":"debug","trace_id":"' + id + '"}', 'debug', low],
    ['{"traceId":"' + id + '"}', 'unknown', low], ['{"trace_id":"12"}', 'unknown', ''], [`GET / trace_id=${id} ok`, 'unknown', low], [`trace_id=${id}0`, 'unknown', ''], [`trace_id=${'0'.repeat(32)}`, 'unknown', ''],
    ['listening on 3000', 'unknown', ''], ['npm ERR! fatal: no', 'error', ''], ['0 errors', 'unknown', ''], ['DeprecationWarning: deprecated', 'warn', ''],
  ] as const) expect({ line, ...readLine(line) }).toEqual({ line, level, trace });
  // The dashboard's own guess for a live log goes by the same words.
  for (const line of ['npm ERR! fatal: no', '0 errors', 'no failed jobs', 'panic: x', 'WARN slow', 'deprecated call', '==> Starting', '--- failed ---', '==> error', 'plain', 'terrors', '']) {
    const tone = lineTone(line);
    expect([line, readLine(line).level]).toEqual([line, tone === 'error' || tone === 'warn' ? tone : 'unknown']);
  }
});

test('a hostile file costs time in proportion to its size', () => {
  for (const [what, text] of [
    ['a title that never ends', `${'\x1b]0;'.repeat(READ_MAX / 4)}\n`], ['a colour that never ends', `\x1b[${'1'.repeat(READ_MAX - 3)}\n`], ['only returns', `${'\r'.repeat(READ_MAX - 1)}\n`],
    ['only escapes', `${'\x1b'.repeat(READ_MAX - 1)}\n`], ['one line', `${'x'.repeat(READ_MAX - 1)}\n`], ['deep JSON', `${'{"level":'.repeat(READ_MAX / 9)}\n`],
  ] as const) {
    const at = performance.now();
    for (const l of takeLines(bytes(text), 0, 0, ['tok-123456', 'x'.repeat(50)]).lines) readLine(l.text);
    const ms = performance.now() - at;
    console.log(`${what}: ${Math.round(ms)} ms`);
    expect(ms).toBeLessThan(1500);
  }
});

test('the last lines there is room for begin at a line and are never more than fits', () => {
  const b = bytes('one\ntwo\nthree\nfour\n'), at = (room: number) => { const i = lastLines(b, room); return Buffer.from(b.subarray(i)).toString(); };
  expect(at(READ_MAX)).toBe('one\ntwo\nthree\nfour\n');
  // From the end of the line before them: what reads on from there passes over the rest of a line.
  expect(at(2 * (LINE_COST + 6))).toBe('\nthree\nfour\n');
  expect(at(10)).toBe('');
  for (const text of ['\n', '\n\n', 'x', '', '\nx', 'x\n']) expect([text, lastLines(bytes(text), READ_MAX)]).toEqual([text, 0]);
  const many = bytes('\n'.repeat(READ_MAX)), from = lastLines(many, READ_MAX), t = takeLines(many, 0, from, [], { seek: true });
  expect(t.cost).toBeLessThanOrEqual(READ_MAX);
  expect(t.next).toBe(READ_MAX);
});
