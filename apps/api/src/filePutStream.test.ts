// spoolTail (fileUploadSpool.ts) and the stream=true switch (filePutStream.ts).
import { afterAll, expect, test } from 'bun:test';
import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spoolProgress, spoolTail } from './fileUploadSpool';
import { filePutStreamEnabled, spoolWhileWriting, wantsStreamedPut } from './filePutStream';

const dir = mkdtempSync(join(tmpdir(), 'pt-spool-tail-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const nap = (ms: number) => new Promise((r) => setTimeout(r, ms));
const text = (b: Uint8Array) => new TextDecoder().decode(b);

test('spoolTail hands on what the spool holds as it lands, never past held(), and ends at size', async () => {
  const path = join(dir, 'grow.upload');
  writeFileSync(path, 'hello');
  const progress = spoolProgress();
  progress.progress(path, 5);
  // Bytes past held() are on disk but not yet reported (a write still in flight): never read.
  appendFileSync(path, ' wor');
  const { stream } = spoolTail(progress, 11, 4);
  const reader = stream.getReader();
  expect(text((await reader.read()).value!)).toBe('hell');
  expect(text((await reader.read()).value!)).toBe('o');
  // The next read waits for the next byte.
  let third = null as string | null;
  const pending = reader.read().then((r) => { third = text(r.value!); });
  await nap(30);
  expect(third).toBeNull();
  appendFileSync(path, 'ld');
  progress.progress(path, 11);
  await pending;
  expect(third).toBe(' wor');
  expect(text((await reader.read()).value!)).toBe('ld');
  expect((await reader.read()).done).toBe(true);
});

test('spoolTail errors with the upload\'s own error when it fails, and when it ends short', async () => {
  const path = join(dir, 'fail.upload');
  writeFileSync(path, 'ab');
  const failing = spoolProgress();
  failing.progress(path, 2);
  const a = spoolTail(failing, 10).stream.getReader();
  expect(text((await a.read()).value!)).toBe('ab');
  const read = a.read();
  failing.fail(new Error('client gone'));
  await expect(read).rejects.toThrow('client gone');

  const short = spoolProgress();
  short.progress(path, 2);
  short.end();
  const b = spoolTail(short, 10).stream.getReader();
  await b.read();
  await expect(b.read()).rejects.toThrow(/ended at 2 bytes/);
});

test('spoolTail close() stops a pending read from reading, even though a consumer holds the lock', async () => {
  const path = join(dir, 'close.upload');
  writeFileSync(path, '');
  const progress = spoolProgress();
  const tail = spoolTail(progress, 4);
  const reader = tail.stream.getReader();
  const pending = reader.read();
  await tail.close();
  writeFileSync(path, 'data');
  progress.progress(path, 4);
  progress.end();
  // The pull returns without enqueueing: nothing was read after the close.
  const outcome = await Promise.race([pending.then(() => 'read'), nap(50).then(() => 'still pending')]);
  expect(outcome).toBe('still pending');
  reader.cancel().catch(() => {});
});

test('the guest write starts only once the spool holds the first byte: a body refused at admission writes nothing', async () => {
  let writes = 0;
  const write = async (source: ReadableStream<Uint8Array>) => { writes++; await source.cancel(); return { ok: true }; };
  // Admission waits, then refuses (a busy spool, a capped org): no byte is ever spooled.
  const refused = spoolWhileWriting({
    body: null, size: 10, signal: new AbortController().signal, write, rewrite: async () => ({ ok: true }),
    spool: (async () => { await nap(40); throw new Error('file upload spool is busy (org-cap), retry shortly'); }) as any,
  });
  await expect(refused).rejects.toThrow('spool is busy');
  expect(writes).toBe(0);

  // Admitted: the write starts with the first spooled byte, while the rest still arrives.
  const path = join(dir, 'admitted.upload');
  writeFileSync(path, '');
  let startedBeforeEnd = false;
  let ended = false;
  const ok = await spoolWhileWriting({
    body: null, size: 4, signal: new AbortController().signal,
    write: async (source) => { startedBeforeEnd = !ended; return { ok: true, size: (await new Response(source).arrayBuffer()).byteLength }; },
    rewrite: async () => { throw new Error('not expected'); },
    spool: (async (_b: unknown, _n: unknown, _s: unknown, o: { onProgress: (p: string, n: number) => void }) => {
      await nap(20);
      appendFileSync(path, 'ab'); o.onProgress(path, 2);
      await nap(40);
      appendFileSync(path, 'cd'); o.onProgress(path, 4);
      ended = true;
      return { path, size: 4, openReadable: async () => new Blob([]).stream(), dispose: async () => {} };
    }) as any,
  });
  expect(startedBeforeEnd).toBe(true);
  expect(ok.ack).toEqual({ ok: true, size: 4 });
  expect(ok.rewritten).toBe(false);
});

test('stream=true streams only a plain PUT with a declared, non-empty body, unless switched off', () => {
  expect(wantsStreamedPut('true', false, 10, {})).toBe(true);
  expect(wantsStreamedPut(undefined, false, 10, {})).toBe(false);
  expect(wantsStreamedPut('1', false, 10, {})).toBe(false);
  expect(wantsStreamedPut('true', true, 10, {})).toBe(false);
  expect(wantsStreamedPut('true', false, null, {})).toBe(false);
  expect(wantsStreamedPut('true', false, 0, {})).toBe(false);
  expect(wantsStreamedPut('true', false, 10, { PT_FILE_PUT_STREAM: '0' })).toBe(false);
  expect(filePutStreamEnabled({})).toBe(true);
  expect(filePutStreamEnabled({ PT_FILE_PUT_STREAM: '1' })).toBe(true);
  expect(filePutStreamEnabled({ PT_FILE_PUT_STREAM: ' 0 ' })).toBe(false);
});
