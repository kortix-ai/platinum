// spoolTail (fileUploadSpool.ts) and the stream=true switch (filePutStream.ts).
import { afterAll, expect, test } from 'bun:test';
import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spoolProgress, spoolTail } from './fileUploadSpool';
import { filePutStreamEnabled, filePutStreamNewMinBytes, spoolWhileWriting, statSaysMissing, wantsNewFileStream, wantsStreamedPut } from './filePutStream';
import { __setConfigValueForTest, configValidationError, filesPutStreamNewEnabled, K, ORG_OVERRIDE_PATCH_FIELDS, REGISTRY } from './config';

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

test('a new-file PUT streams only with the org on, a plain-route PUT, a declared body at the minimum, unless switched off', () => {
  const MiB = 4 * 1024 * 1024;
  expect(filePutStreamNewMinBytes({})).toBe(MiB);
  expect(filePutStreamNewMinBytes({ PT_FILE_PUT_STREAM_NEW_MIN_BYTES: '4096' })).toBe(4096);
  for (const bad of ['0', '-1', 'x', '1.5', ' ']) expect(filePutStreamNewMinBytes({ PT_FILE_PUT_STREAM_NEW_MIN_BYTES: bad })).toBe(MiB);
  expect(wantsNewFileStream(undefined, false, MiB, true, {})).toBe(true);
  expect(wantsNewFileStream(undefined, false, MiB, false, {})).toBe(false);
  expect(wantsNewFileStream(undefined, false, MiB - 1, true, {})).toBe(false);
  expect(wantsNewFileStream('true', false, MiB, true, {})).toBe(false);
  expect(wantsNewFileStream(undefined, true, MiB, true, {})).toBe(false);
  expect(wantsNewFileStream(undefined, false, null, true, {})).toBe(false);
  expect(wantsNewFileStream(undefined, false, MiB, true, { PT_FILE_PUT_STREAM: '0' })).toBe(false);
});

test('only a stat that says the path does not exist lets a plain PUT stream', () => {
  expect(statSaysMissing({ ok: false, error: 'stat /a/b: no such file or directory' })).toBe(true);
  expect(statSaysMissing({ ok: true })).toBe(false);
  expect(statSaysMissing({ ok: false, error: 'stat /a/b: permission denied' })).toBe(false);
  expect(statSaysMissing({ ok: false, error: 'volume_busy: /a' })).toBe(false);
  expect(statSaysMissing({ ok: false })).toBe(false);
  expect(statSaysMissing(null)).toBe(false);
});

test('streamIf: asked only once the first byte is spooled; false, a throw or a rejection writes the complete spool the plain way', async () => {
  const path = join(dir, 'gated.upload');
  writeFileSync(path, '');
  const fakeSpool = (fail?: Error) => (async (_b: unknown, _n: unknown, _s: unknown, o: { onProgress: (p: string, n: number) => void }) => {
    await nap(10);
    appendFileSync(path, 'ab'); o.onProgress(path, 2);
    await nap(30);
    if (fail) throw fail;
    appendFileSync(path, 'cd'); o.onProgress(path, 4);
    return { path, size: 4, openReadable: async () => new Blob([]).stream(), dispose: async () => {} };
  }) as any;
  for (const answer of [async () => false, () => { throw new Error('stat failed'); }, async () => { throw new Error('stat failed'); }]) {
    let writes = 0;
    let rewrites = 0;
    let spooledSeen = 0;
    const plain = await spoolWhileWriting({
      body: null, size: 4, signal: new AbortController().signal, streamIf: answer as () => Promise<boolean>,
      onSpooled: () => { spooledSeen++; },
      write: async () => { writes++; return { ok: true }; },
      rewrite: async () => { rewrites++; return { ok: true, size: 4 }; },
      spool: fakeSpool(),
    });
    expect([writes, rewrites, plain.streamed, plain.rewritten, spooledSeen]).toEqual([0, 1, false, false, 1]);
  }

  // Refused at admission: never asked.
  let asked = 0;
  const refused = spoolWhileWriting({
    body: null, size: 4, signal: new AbortController().signal, streamIf: async () => { asked++; return true; },
    write: async () => ({ ok: true }), rewrite: async () => ({ ok: true }),
    spool: (async () => { await nap(20); throw new Error('file upload spool is busy (org-cap), retry shortly'); }) as any,
  });
  await expect(refused).rejects.toThrow('spool is busy');
  expect(asked).toBe(0);

  // A body that fails before streamIf answers starts nothing.
  let writes = 0;
  const early = spoolWhileWriting({
    body: null, size: 4, signal: new AbortController().signal, streamIf: () => nap(80).then(() => true),
    write: async () => { writes++; return { ok: true }; },
    rewrite: async () => { throw new Error('not expected'); },
    spool: fakeSpool(new Error('client gone')),
  });
  await expect(early).rejects.toThrow('client gone');
  await nap(100);
  expect(writes).toBe(0);

  // True: streamed.
  const yes = await spoolWhileWriting({
    body: null, size: 4, signal: new AbortController().signal, streamIf: async () => true,
    write: async (source) => ({ ok: true, size: (await new Response(source).arrayBuffer()).byteLength }),
    rewrite: async () => { throw new Error('not expected'); },
    spool: fakeSpool(),
  });
  expect([yes.streamed, yes.rewritten, yes.ack]).toEqual([true, false, { ok: true, size: 4 }]);
});

test('flags.files_put_stream_new is off by default; the org override wins either way and must be a boolean', () => {
  try {
    expect(REGISTRY[K.FILES_PUT_STREAM_NEW]?.default).toBe(false);
    expect(filesPutStreamNewEnabled('org_a')).toBe(false);
    expect(filesPutStreamNewEnabled(null)).toBe(false);
    __setConfigValueForTest(K.ORG_OVERRIDES, { org_a: { filesPutStreamNew: true }, org_b: { filesPutStreamNew: false } });
    expect(filesPutStreamNewEnabled('org_a')).toBe(true);
    expect(filesPutStreamNewEnabled('org_c')).toBe(false);
    __setConfigValueForTest(K.FILES_PUT_STREAM_NEW, true);
    expect(filesPutStreamNewEnabled('org_b')).toBe(false);
    expect(filesPutStreamNewEnabled('org_c')).toBe(true);
    expect(filesPutStreamNewEnabled(undefined)).toBe(false);
    expect(ORG_OVERRIDE_PATCH_FIELDS.has('filesPutStreamNew')).toBe(true);
    const def = REGISTRY[K.ORG_OVERRIDES];
    expect(configValidationError(def, { org_a: { filesPutStreamNew: true } })).toBeNull();
    expect(configValidationError(def, { org_a: { filesPutStreamNew: 'yes' } })).toContain('filesPutStreamNew must be a boolean');
  } finally {
    __setConfigValueForTest(K.FILES_PUT_STREAM_NEW, undefined);
    __setConfigValueForTest(K.ORG_OVERRIDES, undefined);
  }
});
