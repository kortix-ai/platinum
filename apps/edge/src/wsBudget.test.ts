// What waits for a slow socket (guestWebSocket.ts, tcpTunnel.ts, the control plane's tcpIngress.ts): whole, in order, and about as much memory as is charged for it.
import { expect, test } from 'bun:test';
import { dequeue, enqueue, type Queue } from './wsBudget';

const held = ({ queue }: Queue) => [...new Set(queue.map((b) => b.buffer))].reduce((sum, b) => sum + b.byteLength, 0);

test('a queue gives back every byte in order. It never holds more than twice what waits in it, nor many small buffers', () => {
  let seed = 1, room = 0, at = 0, out = 0;
  const upTo = (n: number) => (seed = (seed * 48271) % 2147483647) % (n + 1);   // the same in every run
  const wrong: string[] = [];
  const write = (bytes: Uint8Array) => {
    const n = Math.min(bytes.byteLength, room); room -= n;
    for (const b of bytes.subarray(0, n)) if (b !== out++ % 251) wrong.push(`the byte at ${out - 1}`);
    return n || -1;
  };
  for (const [most, rounds] of [[1, 20], [100, 20], [5_000, 20], [300_000, 2]] as const) for (let round = 0; round < rounds; round++) {
    const q: Queue = { queue: [], queued: 0 };
    const look = () => {
      if (q.queued !== at - out) wrong.push('how much waits');
      if (held(q) > 2 * q.queued || q.queue.length > 2 + q.queued / (32 << 10)) wrong.push(`${held(q)} bytes in ${q.queue.length} buffers for ${q.queued}`);
    };
    at = out = 0;
    for (let step = 0; step < 60; step++) {
      const bytes = Uint8Array.from({ length: 1 + upTo(most - 1) }, () => at++ % 251);
      enqueue(q, step % 2 ? bytes : Buffer.from(bytes.buffer)); look();
      bytes.fill(255);   // its memory is the caller's
      if (step % 3 === 0) continue;   // more comes before the socket is asked
      const before = q.queued, takes = room = step % 3 === 2 ? upTo(before + 10) : 0;
      if (dequeue(q, write) !== Math.min(takes, before)) wrong.push('how much was taken');   // a socket that takes nothing says -1
      look();
    }
    room = Infinity; dequeue(q, write);
    if (q.queued || q.queue.length || out !== at) wrong.push('something is left');
  }
  expect(wrong.slice(0, 5)).toEqual([]);
});
