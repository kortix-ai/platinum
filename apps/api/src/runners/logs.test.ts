// The tail of a job's log as it streams in (logs.ts readTail): any chunking keeps the same bytes.
import { expect, test } from 'bun:test';
import { readTail } from './logs';

const chunked = (body: Buffer, size: number) => new Response(new ReadableStream({
  start(c) { for (let i = 0; i < body.length; i += size) c.enqueue(new Uint8Array(body.subarray(i, i + size))); c.close(); },
}));

test('the last bytes are kept from a whole line, however the log is chunked', async () => {
  const lines = Array.from({ length: 40 }, (_, i) => `line ${i} ✓\n`);
  const body = Buffer.from(lines.join(''));
  const lastFive = Buffer.byteLength(lines.slice(-5).join(''));
  for (const max of [1, 30, 64, 100, lastFive - 1, lastFive, lastFive + 1, body.length - 1, body.length, body.length + 1]) {
    for (const size of [1, 7, 64, 101, body.length]) {
      const r = await readTail(chunked(body, size), max);
      if (max >= body.length) { expect(r).toEqual({ text: body.toString(), bytes: body.length, kept: 'all' }); continue; }
      expect([r.kept, r.bytes]).toEqual(['tail', max]);
      if (max < 30) continue;
      // The longest run of whole lines at the end that fits.
      let from = lines.length;
      while (Buffer.byteLength(lines.slice(from - 1).join('')) <= max) from--;
      expect(r.text).toBe(lines.slice(from).join(''));
      expect(r.text.endsWith('line 39 ✓\n')).toBe(true);
    }
  }
});

test('a kept part that starts exactly at a line keeps that line', async () => {
  const r = await readTail(chunked(Buffer.from('one\ntwo\nthree\n'), 5), 10);
  expect(r).toEqual({ text: 'two\nthree\n', bytes: 10, kept: 'tail' });
});

test('a last line longer than the cap keeps its end, from a whole character', async () => {
  for (const end of ['', '\n']) {
    const r = await readTail(chunked(Buffer.from(`start\n${'✓'.repeat(50)}${end}`), 9), 32);
    expect(r.kept).toBe('tail');
    expect(r.text).toBe('✓'.repeat(10) + end);
  }
});

test('an empty log is whole', async () => {
  expect(await readTail(new Response(null), 10)).toEqual({ text: '', bytes: 0, kept: 'all' });
  expect(await readTail(new Response(''), 10)).toEqual({ text: '', bytes: 0, kept: 'all' });
});
