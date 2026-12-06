import { afterAll, afterEach, expect, test } from 'bun:test';
import { createServer, type Server, type Socket } from 'node:net';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

const root = await mkdtemp(join(tmpdir(), 'pt-vsock-session-'));
const previousVmDataRoot = process.env.PT_VM_DATA_ROOT;
process.env.PT_VM_DATA_ROOT = root;
const { _openSessionForTests, readFileStream, writeFileStream, VSOCK_SESSION_BUFFER_BYTES, execInvm, rpcReplyStarted, rpcRequestDelivered } = await import('./invmAgent');
const servers: Server[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => new Promise<void>((resolve) => server.close(() => resolve()))));
});
afterAll(async () => {
  if (previousVmDataRoot === undefined) delete process.env.PT_VM_DATA_ROOT;
  else process.env.PT_VM_DATA_ROOT = previousVmDataRoot;
  await rm(root, { recursive: true, force: true });
});

async function listen(sandboxId: string, handler: (socket: Socket) => void) {
  const dir = join(root, sandboxId);
  await mkdir(dir, { recursive: true });
  const path = join(dir, 'vsock.sock');
  const server = createServer({}, handler);
  servers.push(server);
  await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(path, resolve); });
  return server;
}

test('a stalled CONNECT handshake times out and destroys the Unix socket', async () => {
  let markClosed!: () => void;
  const closed = new Promise<void>((resolve) => { markClosed = resolve; });
  await listen('sbx_stalled_connect', (socket) => {
    socket.once('close', markClosed);
    // Bun on Linux does not dispatch a paused Unix socket's peer FIN until its
    // readable side is consumed. The real bridge always reads CONNECT bytes.
    socket.resume();
  });
  await expect(_openSessionForTests('sbx_stalled_connect', 30)).rejects.toThrow('vsock CONNECT timeout');
  await Promise.race([closed, Bun.sleep(1_000).then(() => { throw new Error('timed-out CONNECT socket remained open'); })]);
});

test('an oversized CONNECT line is rejected without retaining unbounded bytes', async () => {
  let markClosed!: () => void;
  const closed = new Promise<void>((resolve) => { markClosed = resolve; });
  await listen('sbx_long_connect', (socket) => {
    socket.write(Buffer.alloc(4_097, 0x61));
    socket.once('close', markClosed);
    socket.resume();
  });
  await expect(_openSessionForTests('sbx_long_connect', 100)).rejects.toThrow('CONNECT reply exceeds');
  await Promise.race([closed, Bun.sleep(1_000).then(() => { throw new Error('rejected CONNECT socket remained open'); })]);
});

test('a stalled guest acknowledgement and a post-connect abort both close the session', async () => {
  let markClosed!: () => void;
  const closed = new Promise<void>((resolve) => { markClosed = resolve; });
  await listen('sbx_stalled_ack', (socket) => {
    socket.once('data', () => socket.write('OK 18047\n'));
    socket.once('close', markClosed);
  });
  const abort = new AbortController();
  const session = await _openSessionForTests('sbx_stalled_ack', 1_000, abort.signal);
  const read = session.readJSON();
  abort.abort();
  await expect(read).rejects.toMatchObject({ name: 'AbortError' });
  await Promise.race([closed, Bun.sleep(1_000).then(() => { throw new Error('aborted guest socket remained open'); })]);
});

test('a CONNECT reply may share a binary guest frame without applying the line cap to that tail', async () => {
  await listen('sbx_coalesced_tail', (socket) => {
    socket.once('data', () => {
      const reply = Buffer.from(JSON.stringify({ ok: true }));
      const frame = Buffer.alloc(4 + reply.length);
      frame.writeUInt32BE(reply.length, 0); reply.copy(frame, 4);
      socket.write(Buffer.concat([Buffer.from('OK 18047\n'), frame]));
    });
  });
  const session = await _openSessionForTests('sbx_coalesced_tail', 100);
  await expect(session.readJSON()).resolves.toEqual({ ok: true });
  session.close();
});

test('a file-protocol acknowledgement uses the compact cap and rejects truncation', async () => {
  await listen('sbx_file_ack_cap', (socket) => {
    socket.once('data', () => {
      const oversized = Buffer.alloc(4); oversized.writeUInt32BE(64 * 1024 + 1, 0);
      socket.write(Buffer.concat([Buffer.from('OK 18047\n'), oversized]));
    });
  });
  const capped = await _openSessionForTests('sbx_file_ack_cap', 100);
  await expect(capped.readJSON(64 * 1024)).rejects.toThrow('oversized JSON');
  capped.close();

  await listen('sbx_file_ack_short', (socket) => {
    socket.once('data', () => {
      const partial = Buffer.alloc(6); partial.writeUInt32BE(8, 0);
      socket.end(Buffer.concat([Buffer.from('OK 18047\n'), partial]));
    });
  });
  const truncated = await _openSessionForTests('sbx_file_ack_short', 100);
  await expect(truncated.readJSON(64 * 1024)).rejects.toThrow('connection closed');
  truncated.close();
});

// ── bounded session reads and writes ─────────────────────────────────────────

function frame(value: object): Buffer {
  const json = Buffer.from(JSON.stringify(value));
  const out = Buffer.alloc(4 + json.length);
  out.writeUInt32BE(json.length, 0); json.copy(out, 4);
  return out;
}
const pattern = (offset: number, length: number) => {
  const b = Buffer.allocUnsafe(length);
  for (let i = 0; i < length; i++) b[i] = (offset + i) % 251;
  return b;
};
async function writeAll(socket: Socket, bytes: Buffer, step: number, onWritten: (n: number) => void) {
  for (let off = 0; off < bytes.length && !socket.destroyed; off += step) {
    const part = bytes.subarray(off, Math.min(off + step, bytes.length));
    const ok = socket.write(part);
    onWritten(part.length);
    if (!ok) await new Promise<void>((resolve) => {
      const done = () => { socket.removeListener('drain', done); socket.removeListener('close', done); resolve(); };
      socket.once('drain', done); socket.once('close', done);
    });
  }
}
async function drain(stream: ReadableStream<Uint8Array>): Promise<Buffer> {
  const parts: Uint8Array[] = [];
  const reader = stream.getReader();
  for (;;) { const { value, done } = await reader.read(); if (done) break; parts.push(value); }
  return Buffer.concat(parts);
}
/** A guest that answers the CONNECT line, then hands the request frame to `onRequest`. */
async function guest(sandboxId: string, onRequest: (socket: Socket, req: any, rest: Buffer) => void) {
  let markClosed!: () => void;
  const closed = new Promise<void>((resolve) => { markClosed = resolve; });
  await listen(sandboxId, (socket) => {
    socket.once('close', markClosed);
    socket.on('error', () => {});
    let buf = Buffer.alloc(0);
    let connected = false;
    const onData = (d: Buffer) => {
      buf = Buffer.concat([buf, d]);
      if (!connected) {
        const nl = buf.indexOf(0x0a);
        if (nl < 0) return;
        connected = true; buf = buf.subarray(nl + 1);
        socket.write('OK 18047\n');
      }
      if (buf.length < 4) return;
      const n = buf.readUInt32BE(0);
      if (buf.length < 4 + n) return;
      socket.removeListener('data', onData);
      onRequest(socket, JSON.parse(buf.subarray(4, 4 + n).toString()), buf.subarray(4 + n));
    };
    socket.on('data', onData);
  });
  return { closed };
}

test('a guest flooding bytes after its ack is held to the session buffer while the consumer is slow', async () => {
  const TOTAL = 8 * 1024 * 1024;
  let written = 0;
  await guest('sbx_flood', (socket) => {
    socket.write(frame({ ok: true, size: TOTAL, mode: 420 }));
    void writeAll(socket, pattern(0, TOTAL), 256 * 1024, (n) => { written += n; }).then(() => socket.end());
  });
  const session = await _openSessionForTests('sbx_flood', 5_000);
  await session.send(frame({ op: 'read_file', path: '/big' }));
  await expect(session.readJSON(64 * 1024)).resolves.toMatchObject({ ok: true, size: TOTAL });
  const got: Buffer[] = [];
  let received = 0;
  let worstQueued = 0;
  const bound = () => VSOCK_SESSION_BUFFER_BYTES + session.buffered().largestChunk;
  for (let i = 0; i < 24; i++) {
    const part = await session.readBytes(64 * 1024);
    got.push(Buffer.from(part)); received += part.length;
    await Bun.sleep(10);
    const b = session.buffered();
    expect(b.bytes).toBeLessThanOrEqual(bound());
    worstQueued = Math.max(worstQueued, b.socketQueued);
  }
  // Idle with the socket paused: nothing more is pulled into the session.
  const before = session.buffered().bytes;
  await Bun.sleep(300);
  expect(session.buffered().bytes).toBe(before);
  expect(session.buffered().peak).toBeLessThanOrEqual(bound());
  // The socket's own readable queue stays bounded too (paused, not flowing into memory).
  expect(worstQueued).toBeLessThanOrEqual(bound());
  // Backpressure reached the guest: it could not push the whole file into the CP.
  expect(written).toBeLessThan(TOTAL);
  expect(received + session.buffered().bytes + worstQueued).toBeLessThan(TOTAL);
  // The stream is still exact once the consumer catches up.
  while (received < TOTAL) {
    const part = await session.readBytes(Math.min(64 * 1024, TOTAL - received));
    got.push(Buffer.from(part)); received += part.length;
    expect(session.buffered().bytes).toBeLessThanOrEqual(bound());
  }
  expect(Buffer.concat(got).equals(pattern(0, TOTAL))).toBe(true);
  expect(session.buffered().peak).toBeLessThanOrEqual(bound());
  session.close();
});

test('readFileStream over a session streams byte-exact and releases the window once', async () => {
  const SIZE = 3 * 1024 * 1024 + 17;
  await guest('sbx_stream_read', (socket, req) => {
    expect(req).toEqual({ op: 'read_file', path: '/f' });
    socket.write(frame({ ok: true, size: SIZE, mode: 0o600 }));
    void writeAll(socket, pattern(0, SIZE), 200_000, () => {}).then(() => socket.end());
  });
  const admitted: number[] = []; let released = 0;
  const r = await readFileStream('sbx_stream_read', '/f', 1_000, async (n) => { admitted.push(n); return () => { released++; }; });
  expect(r.size).toBe(SIZE); expect(r.mode).toBe(0o600); expect(r.returned).toBe(SIZE); expect(r.eof).toBe(true);
  expect(r.body).toBe(r.stream);
  expect(admitted).toEqual([SIZE]);
  // Slower than the 1 s dial deadline: the deadline must not cut a streamed payload.
  const reader = r.body.getReader();
  const parts: Uint8Array[] = [];
  let largest = 0;
  const started = Date.now();
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    parts.push(value); largest = Math.max(largest, value.byteLength);
    if (Date.now() - started < 1_300) await Bun.sleep(25);
  }
  expect(Buffer.concat(parts).equals(pattern(0, SIZE))).toBe(true);
  expect(largest).toBeLessThanOrEqual(64 * 1024);
  expect(released).toBe(1);
  r.release?.();
  expect(released).toBe(1);
});

test('an empty file (guest omits size) and a range past EOF (guest omits returned) both stream empty', async () => {
  await guest('sbx_empty', (socket) => { socket.end(frame({ ok: true })); });
  const empty = await readFileStream('sbx_empty', '/e', 1_000);
  expect(empty.size).toBe(0); expect(empty.mode).toBe(0o644);
  expect((await drain(empty.body)).length).toBe(0);

  await guest('sbx_past_eof', (socket) => { socket.end(frame({ ok: true, size: 10, mode: 420, eof: true })); });
  const past = await readFileStream('sbx_past_eof', '/e', 1_000, undefined, { offset: 50, length: 10 });
  expect(past).toMatchObject({ size: 10, returned: 0, eof: true });
  expect((await drain(past.body)).length).toBe(0);
});

test('a legacy guest that ignores the range streams the whole file and the window is cut here', async () => {
  const SIZE = 500_000;
  await guest('sbx_legacy_range', (socket) => {
    socket.write(frame({ ok: true, size: SIZE, mode: 420 }));
    void writeAll(socket, pattern(0, SIZE), 70_000, () => {}).then(() => socket.end());
  });
  const r = await readFileStream('sbx_legacy_range', '/f', 1_000, undefined, { offset: 123_457, length: 200_000 });
  expect(r).toMatchObject({ size: SIZE, returned: 200_000, eof: false });
  expect((await drain(r.body)).equals(pattern(123_457, 200_000))).toBe(true);
});

test('cancelling a streamed read closes the guest socket and releases once; a truncated payload errors and releases', async () => {
  const { closed } = await guest('sbx_cancel', (socket) => {
    socket.write(frame({ ok: true, size: 4 * 1024 * 1024, mode: 420 }));
    void writeAll(socket, pattern(0, 4 * 1024 * 1024), 64 * 1024, () => {});
  });
  let released = 0;
  const r = await readFileStream('sbx_cancel', '/f', 1_000, async () => () => { released++; });
  const reader = r.body.getReader();
  await reader.read();
  await reader.cancel('client went away');
  expect(released).toBe(1);
  await Promise.race([closed, Bun.sleep(1_000).then(() => { throw new Error('cancelled read left the guest socket open'); })]);

  await guest('sbx_truncated', (socket) => {
    socket.write(frame({ ok: true, size: 100_000, mode: 420 }));
    socket.end(pattern(0, 30_000));
  });
  let released2 = 0;
  const t = await readFileStream('sbx_truncated', '/f', 1_000, async () => () => { released2++; });
  await expect(drain(t.body)).rejects.toThrow(/truncated rpc body|connection closed/);
  expect(released2).toBe(1);
});

test('a failed ack or an over-cap file rejects before admission and holds nothing', async () => {
  await guest('sbx_enoent', (socket) => { socket.end(frame({ ok: false, error: 'open /x: no such file or directory' })); });
  let admits = 0;
  await expect(readFileStream('sbx_enoent', '/x', 1_000, async () => { admits++; return () => {}; }))
    .rejects.toThrow('no such file or directory');
  await guest('sbx_huge', (socket) => { socket.end(frame({ ok: true, size: 257 * 1024 * 1024, mode: 420 })); });
  await expect(readFileStream('sbx_huge', '/x', 1_000, async () => { admits++; return () => {}; }))
    .rejects.toThrow('file too large');
  expect(admits).toBe(0);
});

test('an aborted streamed read rejects AbortError before the dial', async () => {
  const ac = new AbortController(); ac.abort();
  await expect(readFileStream('sbx_never', '/x', 1_000, undefined, undefined, ac.signal)).rejects.toMatchObject({ name: 'AbortError' });
});

function sourceOf(parts: Uint8Array[]) {
  let i = 0; let cancelled: unknown = 'not cancelled';
  const stream = new ReadableStream<Uint8Array>({
    pull(c) { if (i < parts.length) c.enqueue(parts[i++]); else c.close(); },
    cancel(reason) { cancelled = reason; },
  });
  return { stream, cancelled: () => cancelled };
}

test('writeFileStream over a session sends exactly the declared bytes and returns the guest ack', async () => {
  const SIZE = 1_000_000;
  let received = Buffer.alloc(0);
  await guest('sbx_write', (socket, req, rest) => {
    expect(req).toEqual({ op: 'write_file', path: '/w', size: SIZE, mode: 0o600 });
    received = Buffer.from(rest);
    const onData = (d: Buffer) => {
      received = Buffer.concat([received, d]);
      if (received.length >= SIZE) { socket.removeListener('data', onData); socket.end(frame({ ok: true })); }
    };
    if (received.length >= SIZE) socket.end(frame({ ok: true })); else socket.on('data', onData);
  });
  const src = sourceOf([pattern(0, 400_000), pattern(400_000, 600_000)]);
  await writeFileStream('sbx_write', '/w', src.stream, SIZE, 0o600, 2_000);
  expect(received.equals(pattern(0, SIZE))).toBe(true);
});

test('atomic selects replace_file on the wire and leaves the default write frame untouched', async () => {
  // The whole fail-closed story rests on the op NAME: a guest that predates the
  // verb must see something it does not recognise, not a write_file carrying a
  // flag it ignores. So this asserts the frame, not the outcome.
  const seen: any[] = [];
  const reply = (id: string, ack: object) => guest(id, (socket, req) => {
    seen.push(req);
    socket.end(frame(ack));
  });

  await reply('sbx_atomic', { ok: true, size: 3, mode: 0o644, atomic: true });
  await writeFileStream('sbx_atomic', '/w', sourceOf([new Uint8Array([1, 2, 3])]).stream, 3, 0o644, 1_000, undefined, {}, { atomic: true });

  await reply('sbx_plain', { ok: true, size: 3, mode: 0o644 });
  await writeFileStream('sbx_plain', '/w', sourceOf([new Uint8Array([1, 2, 3])]).stream, 3, 0o644, 1_000);

  await reply('sbx_explicit_plain', { ok: true, size: 3, mode: 0o644 });
  await writeFileStream('sbx_explicit_plain', '/w', sourceOf([new Uint8Array([1, 2, 3])]).stream, 3, 0o644, 1_000, undefined, {}, { atomic: false });

  expect(seen[0]).toEqual({ op: 'replace_file', path: '/w', size: 3, mode: 0o644 });
  // Byte-for-byte: same keys, same order, same values as before atomic existed.
  expect(JSON.stringify(seen[1])).toBe(JSON.stringify({ op: 'write_file', path: '/w', size: 3, mode: 0o644 }));
  expect(seen[2]).toEqual(seen[1]);
});

test('setMode puts set_mode on the wire only when asked, and the guest ack (file_mode) comes back', async () => {
  // PUT /files?mode= applies the mode to an existing file through set_mode, and
  // reports the mode from the ack's file_mode (prod 2026-11-16: the reply
  // echoed the request). Without setMode the frame is exactly what it was.
  const seen: any[] = [];
  const reply = (id: string, ack: object) => guest(id, (socket, req) => {
    seen.push(req);
    socket.end(frame(ack));
  });
  await reply('sbx_setmode', { ok: true, size: 3, mode: 0o755, file_mode: 0o755 });
  const ack = await writeFileStream('sbx_setmode', '/w', sourceOf([new Uint8Array([1, 2, 3])]).stream, 3, 0o755, 1_000, undefined, {}, { setMode: true });
  await reply('sbx_setmode_atomic', { ok: true, size: 3, mode: 0o700, atomic: true, file_mode: 0o700 });
  await writeFileStream('sbx_setmode_atomic', '/w', sourceOf([new Uint8Array([1, 2, 3])]).stream, 3, 0o700, 1_000, undefined, {}, { atomic: true, setMode: true });
  await reply('sbx_nomode', { ok: true, size: 3, mode: 0o644, file_mode: 0o755 });
  const kept = await writeFileStream('sbx_nomode', '/w', sourceOf([new Uint8Array([1, 2, 3])]).stream, 3, 0o644, 1_000, undefined, {}, { setMode: false });

  expect(seen[0]).toEqual({ op: 'write_file', path: '/w', size: 3, mode: 0o755, set_mode: true });
  expect(seen[1]).toEqual({ op: 'replace_file', path: '/w', size: 3, mode: 0o700, set_mode: true });
  expect(JSON.stringify(seen[2])).toBe(JSON.stringify({ op: 'write_file', path: '/w', size: 3, mode: 0o644 }));
  expect(ack.file_mode).toBe(0o755);
  expect(kept).toMatchObject({ ok: true, mode: 0o644, file_mode: 0o755 });
});

test('a guest that does not know replace_file fails the write with its own words', async () => {
  // The CP maps this message to 409 atomic_write_unsupported; nothing here may
  // swallow it or retry the write as a plain write_file.
  await guest('sbx_old_agent', (socket) => {
    socket.on('data', () => {});
    socket.end(frame({ ok: false, error: 'unknown op: replace_file' }));
  });
  const src = sourceOf([new Uint8Array([1, 2, 3])]);
  await expect(writeFileStream('sbx_old_agent', '/w', src.stream, 3, 0o644, 1_000, undefined, {}, { atomic: true }))
    .rejects.toThrow('unknown op: replace_file');
});

test('writeFileStream refuses a mis-sized source, a guest error and an abort, cancelling the source every time', async () => {
  const sink = (id: string, reply?: object) => guest(id, (socket) => {
    socket.on('data', () => {});
    if (reply) socket.end(frame(reply));
  });

  await sink('sbx_write_long');
  const long = sourceOf([new Uint8Array(10), new Uint8Array(10), new Uint8Array(10)]);
  await expect(writeFileStream('sbx_write_long', '/w', long.stream, 15, 0o644, 1_000)).rejects.toThrow('exceeds declared 15');
  expect(long.cancelled()).not.toBe('not cancelled');
  expect(long.stream.locked).toBe(false);

  await sink('sbx_write_short');
  const short = sourceOf([new Uint8Array(10)]);
  await expect(writeFileStream('sbx_write_short', '/w', short.stream, 15, 0o644, 1_000)).rejects.toThrow('truncated: 10 < 15');
  expect(short.stream.locked).toBe(false);

  await sink('sbx_write_denied', { ok: false, error: 'permission denied' });
  const denied = sourceOf([new Uint8Array(4)]);
  await expect(writeFileStream('sbx_write_denied', '/w', denied.stream, 4, 0o644, 1_000)).rejects.toThrow(/permission denied|connection closed|EPIPE|broken pipe/i);
  expect(denied.stream.locked).toBe(false);

  const invalid = sourceOf([]);
  await expect(writeFileStream('sbx_write_denied', '/w', invalid.stream, -1)).rejects.toThrow('invalid write_file size');
  expect(invalid.cancelled()).not.toBe('not cancelled');

  const nowhere = sourceOf([new Uint8Array(4)]);
  await expect(writeFileStream('sbx_no_socket_dir', '/w', nowhere.stream, 4, 0o644, 200)).rejects.toThrow();
  expect(nowhere.cancelled()).not.toBe('not cancelled');

  // A source that never ends: the abort must settle the upload and cancel the source.
  let stalledCancelled = false;
  const stalled = new ReadableStream<Uint8Array>({ pull: () => new Promise(() => {}), cancel() { stalledCancelled = true; } });
  await sink('sbx_write_abort');
  const ac = new AbortController();
  const pending = writeFileStream('sbx_write_abort', '/w', stalled, 4, 0o644, 5_000, ac.signal);
  await Bun.sleep(50);
  ac.abort();
  await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
  expect(stalledCancelled).toBe(true);
});

test('exec on the same-box path: an error after the guest\'s first reply byte is marked begun; a close after the request, before any byte, is marked delivered (exec re-sends neither)', async () => {
  // The guest writes an exec reply only once the command has exited (invm-agent
  // doExec), so any byte of it means the command ran.
  const guest = (cutAfter: number | null) => (socket: Socket) => {
    let chunks = 0;
    socket.on('data', () => {
      if (++chunks === 1) { socket.write('OK 18047\n'); return; }
      if (cutAfter === null) { socket.destroy(); return; }
      const reply = Buffer.from(JSON.stringify({ ok: true, stdout: 'x'.repeat(1000), exit_code: 0 }));
      const frame = Buffer.alloc(4 + reply.length);
      frame.writeUInt32BE(reply.length, 0); reply.copy(frame, 4);
      socket.write(frame.subarray(0, cutAfter), () => socket.destroy());
    });
  };
  await listen('sbx_exec_cut_after_bytes', guest(100));
  const cut = await execInvm('sbx_exec_cut_after_bytes', ['true'], 2_000).then(() => null, (e: unknown) => e);
  expect(cut).toBeTruthy();
  expect(rpcReplyStarted(cut)).toBe(true);
  await listen('sbx_exec_closed_before_bytes', guest(null));
  const early = await execInvm('sbx_exec_closed_before_bytes', ['true'], 2_000).then(() => null, (e: unknown) => e);
  expect(early).toBeTruthy();
  expect([rpcReplyStarted(early), rpcRequestDelivered(early)]).toEqual([false, true]);
});
