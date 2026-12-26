import { afterAll, beforeAll, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Socket } from 'bun';
import { type Piece, READ_MS, readPiece, readSmall } from './guestFile';

// The guest agent's frame: how long the answer is, the answer, then the bytes.
const ack = (a: object) => { const b = Buffer.from(JSON.stringify(a)), h = Buffer.alloc(4); h.writeUInt32BE(b.length); return Buffer.concat([h, b]); };
const FILE = Buffer.from('0123456789'.repeat(1000));
/** What a guest agent does with a request, as one that behaves. */
function honest(req: { path: string; offset?: number; limit?: number }): Buffer {
  if (req.path === '/boot') return Buffer.concat([ack({ ok: true }), Buffer.from('a-boot\n')]);
  if (req.path !== '/log') return ack({ ok: false, error: 'open: no such file' });
  const bytes = FILE.subarray(req.offset ?? 0, (req.offset ?? 0) + req.limit!);
  return Buffer.concat([ack({ ok: true, size: FILE.length, ...(bytes.length ? { returned: bytes.length } : {}), ...((req.offset ?? 0) + bytes.length >= FILE.length ? { eof: true } : {}) }), bytes]);
}
type Answer = Uint8Array | { parts: Buffer[]; hang?: boolean; endless?: Buffer };
let answer: (req: any) => Answer = honest;
let asked: any[] = [], gone = 0;

const root = mkdtempSync(join(tmpdir(), 'guest-'));
const was = process.env.PT_VM_DATA_ROOT;
let host: ReturnType<typeof Bun.serve>, sock: ReturnType<typeof Bun.listen>;
beforeAll(() => {
  process.env.PT_VM_DATA_ROOT = root;
  host = Bun.serve({
    port: 0, idleTimeout: 30,
    async fetch(req) {
      expect(new URL(req.url).pathname).toBe('/v1/vsock-rpc-stream/sbx_far');
      expect(req.headers.get('authorization')).toStartWith('Bearer');
      const body = Buffer.from(await req.arrayBuffer());
      const q = JSON.parse(body.toString('utf8', 4)); asked.push(q);
      const a = answer(q);
      if (a instanceof Uint8Array) return new Response(new Uint8Array(a));
      let stop = false;
      return new Response(new ReadableStream({
        async start(c) {
          for (const p of a.parts) { c.enqueue(new Uint8Array(p)); await Bun.sleep(2); }
          while (a.endless && !stop) { c.enqueue(new Uint8Array(a.endless)); await Bun.sleep(1); }
          if (!a.hang) c.close();
        },
        cancel() { stop = true; gone++; },
      }));
    },
  });
  mkdirSync(join(root, 'sbx_near'));
  sock = Bun.listen<{ open: boolean }>({
    unix: join(root, 'sbx_near', 'vsock.sock'),
    socket: {
      open(s) { s.data = { open: false }; },
      async data(s: Socket<{ open: boolean }>, d) {
        if (!s.data.open) { expect(d.toString()).toStartWith('CONNECT 18047\n'); s.data.open = true; s.write('OK 1073\n'); if (d.length < 15) return; d = d.subarray(14); }
        const q = JSON.parse(d.toString('utf8', 4)); asked.push(q);
        const a = answer(q);
        if (a instanceof Uint8Array) { s.write(a); s.end(); return; }
        for (const p of a.parts) { s.write(p); await Bun.sleep(2); }
        while (a.endless && s.readyState === 1) { s.write(a.endless); await Bun.sleep(1); }
        if (!a.hang) s.end();
      },
      close() { gone++; },
    },
  });
});
afterAll(() => { host.stop(true); sock.stop(true); rmSync(root, { recursive: true }); if (was === undefined) delete process.env.PT_VM_DATA_ROOT; else process.env.PT_VM_DATA_ROOT = was; });

const ways = () => [{ sandbox: 'sbx_near', host: null }, { sandbox: 'sbx_far', host: `http://127.0.0.1:${host.port}` }];
const str = (p: Piece) => Buffer.from(p.bytes).toString();

test('a piece of a file comes from a VM on this machine and from one on a host, with the size of the whole', async () => {
  answer = honest;
  for (const vm of ways()) {
    const p = await readPiece(vm, '/log', 5, 10);
    expect([p.size, str(p)]).toEqual([FILE.length, '5678901234']);
    expect(asked.at(-1)).toEqual({ op: 'read_file', path: '/log', offset: 5, limit: 10 });
    // Fewer where the file ends, and none past its end.
    expect(str(await readPiece(vm, '/log', FILE.length - 3, 100))).toBe('789');
    expect(await readPiece(vm, '/log', Number.MAX_SAFE_INTEGER, 1)).toEqual({ size: FILE.length, bytes: new Uint8Array(0) });
    expect(await readSmall(vm, '/boot', 64)).toBe('a-boot\n');
    await expect(readPiece(vm, '/other', 0, 10)).rejects.toThrow('the guest agent refused: open: no such file');
  }
});

test('an answer in any number of parts is the same answer', async () => {
  answer = (q) => { const b = honest(q); return { parts: Array.from({ length: Math.min(b.length, 60) }, (_, i) => b.subarray(i, i < 59 ? i + 1 : undefined)) }; };
  for (const vm of ways()) expect(str(await readPiece(vm, '/log', 1, 20))).toBe('12345678901234567890');
});

test('more than was asked for is never taken, and an answer that makes no sense is none', async () => {
  const say = (a: object, bytes = Buffer.alloc(0)) => () => Buffer.concat([ack(a), bytes]);
  for (const vm of ways()) {
    for (const [a, why] of [
      [say({ ok: true, size: 10, returned: 11, eof: true }, Buffer.alloc(11)), 'another size'],
      [say({ ok: true, size: 10, returned: -1, eof: true }), 'another size'],
      [say({ ok: true, size: 10, returned: 1.5, eof: true }), 'another size'],
      [say({ ok: true, size: -1, returned: 0, eof: true }), 'a size that is none'],
      [say({ ok: true, size: 2 ** 41, returned: 0, eof: true }), 'a size that is none'],
      [say({ ok: true, size: '10', returned: 0, eof: true }), 'a size that is none'],
      // An agent from before it could send a piece answers with the whole file.
      [say({ ok: true, size: 3 }, Buffer.from('abc')), 'cannot send a piece'],
      [say({ ok: true, size: 10, returned: 5 }, Buffer.from('abc')), 'cut off'],
      [say(null as any), 'refused'],
      [() => Buffer.from([255, 255, 255, 255, 1, 2, 3]), 'too long'],
      [() => Buffer.from([0, 0, 0, 2, 123, 123, 1]), ''],
      [() => Buffer.alloc(0), 'cut off'],
      [() => Buffer.from([0, 0]), 'cut off'],
    ] as [() => Buffer, string][]) {
      answer = a;
      await expect(readPiece(vm, '/log', 0, 10)).rejects.toThrow(why);
    }
    // What comes after the piece is not read, and a small file that is none is refused.
    answer = say({ ok: true, size: 10, returned: 2, eof: true }, Buffer.from('abcdef'));
    expect(str(await readPiece(vm, '/log', 0, 10))).toBe('ab');
    answer = say({ ok: true }, Buffer.alloc(100));
    await expect(readSmall(vm, '/boot', 64)).rejects.toThrow('longer than it should be');
  }
});

test('a guest that never stops sending is left, and one that never answers is given up in time', async () => {
  for (const vm of ways()) {
    answer = () => ({ parts: [ack({ ok: true })], endless: Buffer.alloc(16) });
    const before = gone;
    await expect(readSmall(vm, '/boot', 64)).rejects.toThrow('longer than it should be');
    for (let i = 0; i < 100 && gone === before; i++) await Bun.sleep(10);
    expect(gone).toBeGreaterThan(before);
  }
  // Both at once, and one whose caller had less patience.
  answer = () => ({ parts: [ack({ ok: true, size: 10, returned: 10 })], hang: true });
  // Not `rejects`, which waits for one before it looks at the next.
  const t = performance.now();
  const failed = (signal?: AbortSignal) => Promise.all(ways().map((vm) => readPiece(vm, '/log', 0, 10, signal).then(() => 'an answer', (e) => `${e.message}`).then((why) => ({ why, ms: performance.now() - t }))));
  const [patient, less] = await Promise.all([failed(), failed(AbortSignal.timeout(200))]);
  for (const f of patient) { expect(f.why).toContain('no answer within 5 s'); expect(f.ms).toBeLessThan(READ_MS + 1_500); }
  for (const f of less) { expect(f.why).not.toBe('an answer'); expect(f.ms).toBeLessThan(2_000); }
}, 15_000);

test('a VM or host that is not there fails at once', async () => {
  await expect(readPiece({ sandbox: 'sbx_gone', host: null }, '/log', 0, 1)).rejects.toThrow('the VM has no host');
  await expect(readPiece({ sandbox: 'sbx_far', host: 'http://127.0.0.1:1' }, '/log', 0, 1)).rejects.toThrow();
});
