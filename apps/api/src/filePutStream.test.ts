// spoolTail (fileUploadSpool.ts) and the stream=true switch (filePutStream.ts).
import { afterAll, expect, test } from 'bun:test';
import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spoolProgress, spoolTail } from './fileUploadSpool';
import { filePutStreamEnabled, wantsStreamedPut } from './filePutStream';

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
