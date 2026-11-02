import { describe, expect, test } from 'bun:test';
import { TerminalUpstream } from './terminalUpstream';

const enc = (s: string) => new TextEncoder().encode(s);
const dec = (parts: Uint8Array[]) => new TextDecoder().decode(Buffer.concat(parts.map((p) => Buffer.from(p))));

/** A socket that takes at most `budget` bytes per write (Infinity = everything). */
function fakeSocket(budget = Infinity) {
  const out: Uint8Array[] = [];
  const write = (b: Uint8Array) => {
    const n = Math.min(b.length, budget);
    if (n > 0) out.push(b.slice(0, n));
    return n;
  };
  return { out, write, setBudget: (v: number) => { budget = v; } };
}

describe('TerminalUpstream', () => {
  test('keystrokes typed before the socket exists are delivered, after the upgrade request', () => {
    const up = new TerminalUpstream();
    up.push(enc('echo EARLY\n'));            // the user types the instant the WebSocket opens
    const sock = fakeSocket();
    up.attach(sock.write);                    // TLS handshake done
    up.sendControl(enc('GET /pty HTTP/1.1\r\n\r\n'));
    expect(dec(sock.out)).toBe('GET /pty HTTP/1.1\r\n\r\n');   // nothing but the request yet
    up.markReady();                           // host 101 seen, agent ack stripped
    expect(dec(sock.out)).toBe('GET /pty HTTP/1.1\r\n\r\necho EARLY\n');
  });

  test('a write that takes 0 bytes keeps them; drain sends them in order', () => {
    const up = new TerminalUpstream();
    const sock = fakeSocket(0);               // Bun before the handshake: write() returns 0
    up.attach(sock.write);
    up.sendControl(enc('REQ|'));
    up.markReady();
    up.push(enc('a'));
    up.push(enc('b'));
    expect(sock.out.length).toBe(0);
    sock.setBudget(Infinity);
    up.drain();
    expect(dec(sock.out)).toBe('REQ|ab');
    expect(up.pending).toBe(0);
  });

  test('a short write keeps the tail of a large paste', () => {
    const up = new TerminalUpstream();
    const sock = fakeSocket(1000);
    up.attach(sock.write);
    up.markReady();
    const paste = enc('x'.repeat(10_000) + 'END');
    expect(up.push(paste)).toBe(true);
    for (let i = 0; i < 20 && up.pending > 0; i++) up.drain();
    expect(dec(sock.out)).toBe('x'.repeat(10_000) + 'END');
  });

  test('input beyond the pre-ready bound is refused, not silently truncated', () => {
    const up = new TerminalUpstream(null, { preReady: 8, backlog: 64 });
    expect(up.push(enc('12345678'))).toBe(true);
    expect(up.push(enc('9'))).toBe(false);
    const sock = fakeSocket();
    up.attach(sock.write);
    up.markReady();
    expect(dec(sock.out)).toBe('12345678');
  });

  test('after ready the larger backlog bound applies', () => {
    const up = new TerminalUpstream(null, { preReady: 4, backlog: 16 });
    const sock = fakeSocket(0);
    up.attach(sock.write);
    up.markReady();
    expect(up.push(enc('0123456789'))).toBe(true);
    expect(up.push(enc('abcdef'))).toBe(true);
    expect(up.push(enc('!'))).toBe(false);
  });

  test('a closed socket (-1) stops the writer; close() drops the queue', () => {
    const up = new TerminalUpstream();
    let calls = 0;
    up.attach(() => { calls++; return -1; });
    up.markReady();
    up.push(enc('a'));
    up.push(enc('b'));
    expect(calls).toBe(1);
    up.close();
    expect(up.pending).toBe(0);
  });
});
