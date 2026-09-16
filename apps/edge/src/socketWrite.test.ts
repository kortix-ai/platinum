import { test, expect } from 'bun:test';
import { createBackpressuredWriter } from './socketWrite';

// A fake socket whose send buffer accepts at most `capacity` bytes per write().
// Mirrors Bun's short-write behaviour: write() returns how many bytes it took,
// which can be less than offered once the buffer is full. `drain()` empties the
// buffer so the next write() accepts more — the event Bun fires as `drain`.
function fakeSocket(capacity: number) {
  const received: number[] = [];
  let inBuffer = 0;
  return {
    received: () => received.reduce((n, c) => n + c, 0),
    write(buf: Uint8Array): number {
      const room = capacity - inBuffer;
      if (room <= 0) return 0;
      const take = Math.min(room, buf.length);
      inBuffer += take;
      received.push(take);
      return take;
    },
    drain() {
      inBuffer = 0;
    },
  };
}

test('a body larger than the send buffer is delivered in full across drains', () => {
  const body = new Uint8Array(1_000_000).fill(7);
  const preamble = new TextEncoder().encode('POST /x HTTP/1.1\r\nContent-Length: 1000000\r\n\r\n');
  const writer = createBackpressuredWriter([preamble, body]);
  const sock = fakeSocket(64 * 1024); // 64 KiB send buffer

  // First flush stops at the buffer edge.
  expect(writer.pump((b) => sock.write(b))).toBe(false);
  expect(writer.remaining()).toBeGreaterThan(0);

  // Each drain lets more through until the whole thing is out.
  let guard = 0;
  while (writer.remaining() > 0) {
    if (guard++ > 100_000) throw new Error('did not converge');
    sock.drain();
    writer.pump((b) => sock.write(b));
  }
  expect(writer.pump((b) => sock.write(b))).toBe(true);
  expect(sock.received()).toBe(preamble.length + body.length);
});

test('a body that fits in one write completes without needing a drain', () => {
  const preamble = new TextEncoder().encode('GET / HTTP/1.1\r\n\r\n');
  const writer = createBackpressuredWriter([preamble, null]);
  const sock = fakeSocket(1024 * 1024);
  expect(writer.pump((b) => sock.write(b))).toBe(true);
  expect(writer.remaining()).toBe(0);
  expect(sock.received()).toBe(preamble.length);
});

test('a zero-length or missing body writes only the preamble', () => {
  const preamble = new TextEncoder().encode('GET / HTTP/1.1\r\n\r\n');
  const writer = createBackpressuredWriter([preamble, new Uint8Array(0), undefined]);
  const sock = fakeSocket(1024 * 1024);
  expect(writer.pump((b) => sock.write(b))).toBe(true);
  expect(sock.received()).toBe(preamble.length);
});

test('pump is idempotent once complete — a late drain does not re-send', () => {
  const preamble = new TextEncoder().encode('POST /x HTTP/1.1\r\n\r\n');
  const body = new Uint8Array(10).fill(1);
  const writer = createBackpressuredWriter([preamble, body]);
  const sock = fakeSocket(1024 * 1024);
  expect(writer.pump((b) => sock.write(b))).toBe(true);
  const afterFirst = sock.received();
  // A spurious drain after completion must not write anything more.
  expect(writer.pump((b) => sock.write(b))).toBe(true);
  expect(sock.received()).toBe(afterFirst);
});

test('does not concatenate the request body into a second full-size allocation', () => {
  const preamble = new Uint8Array([1, 2, 3]);
  const body = new Uint8Array(1024 * 1024).fill(4);
  const offered: Uint8Array[] = [];
  const writer = createBackpressuredWriter([preamble, body]);
  expect(writer.pump((b) => { offered.push(b); return b.length; })).toBe(true);
  expect(offered[0].buffer).toBe(preamble.buffer);
  expect(offered[1].buffer).toBe(body.buffer);
  expect(writer.remaining()).toBe(0);
});

test('a write() that returns 0 (buffer full) pauses without dropping bytes', () => {
  const preamble = new TextEncoder().encode('POST /x HTTP/1.1\r\n\r\n');
  const body = new Uint8Array(500).fill(9);
  const writer = createBackpressuredWriter([preamble, body]);
  const sock = fakeSocket(100); // tiny buffer, forces many pauses
  let drains = 0;
  writer.pump((b) => sock.write(b));
  while (writer.remaining() > 0) {
    if (drains++ > 100_000) throw new Error('did not converge');
    sock.drain();
    writer.pump((b) => sock.write(b));
  }
  expect(sock.received()).toBe(preamble.length + body.length);
});
