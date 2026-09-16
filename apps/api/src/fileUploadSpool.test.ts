import { afterEach, beforeEach, expect, test } from 'bun:test';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { runWithTransportFrontOwner, transportFrontOwner } from './transportFrontContext';
import { startTransportFront } from './transportFront';
import { MAX_REQUEST_BODY_BYTES } from './limits';
import {
  _resetFileUploadSpoolForTests, _setFileUploadSpoolDirForTests,
  _setFileUploadSpoolReceiveTimeoutForTests,
  acquireFileUploadSpool, fileUploadSpoolStats, FILE_UPLOAD_SPOOL_BYTES, FILE_UPLOAD_SPOOL_CHUNK_BYTES,
  FileUploadLengthMismatch, FileUploadTooLarge, spoolFileUpload,
} from './fileUploadSpool';

let root = '';
beforeEach(() => {
  root = mkdtempSync('/tmp/pt-file-upload-spool-');
  _setFileUploadSpoolDirForTests(root);
  _setFileUploadSpoolReceiveTimeoutForTests(120_000);
  _resetFileUploadSpoolForTests();
});
afterEach(() => { _resetFileUploadSpoolForTests(); rmSync(root, { recursive: true, force: true }); });

const streamOf = (...chunks: Uint8Array[]) => new ReadableStream<Uint8Array>({
  start(controller) { for (const chunk of chunks) controller.enqueue(chunk); controller.close(); },
});

test('chunked file uploads spool to disk and replay in bounded chunks', async () => {
  const source = new Uint8Array(FILE_UPLOAD_SPOOL_CHUNK_BYTES * 2 + 7).map((_, i) => i % 251);
  const spool = await spoolFileUpload(streamOf(source.subarray(0, 11), source.subarray(11)), source.byteLength);
  try {
    expect(fileUploadSpoolStats()).toMatchObject({ active: 1, usedBytes: source.byteLength });
    const reader = (await spool.openReadable()).getReader();
    const received: Uint8Array[] = [];
    for (;;) {
      const item = await reader.read();
      if (item.done) break;
      expect(item.value.byteLength).toBeLessThanOrEqual(FILE_UPLOAD_SPOOL_CHUNK_BYTES);
      received.push(item.value);
    }
    const merged = new Uint8Array(source.byteLength); let at = 0;
    for (const chunk of received) { merged.set(chunk, at); at += chunk.byteLength; }
    expect(merged).toEqual(source);
  } finally { await spool.dispose(); }
  expect(fileUploadSpoolStats()).toMatchObject({ active: 0, usedBytes: 0 });
  expect(readdirSync(root).some((name) => name.endsWith('.upload'))).toBe(false);
});

test('a truncated client body is removed before any guest write can begin', async () => {
  await expect(spoolFileUpload(streamOf(new Uint8Array([1, 2])), 3)).rejects.toBeInstanceOf(FileUploadLengthMismatch);
  expect(fileUploadSpoolStats()).toMatchObject({ active: 0, usedBytes: 0 });
  expect(readdirSync(root).some((name) => name.endsWith('.upload'))).toBe(false);
});

test('unknown-length chunked uploads are accepted and given their actual replay size', async () => {
  const spool = await spoolFileUpload(streamOf(new Uint8Array([1]), new Uint8Array([2, 3])), null);
  try { expect(spool.size).toBe(3); } finally { await spool.dispose(); }
});

const stalledStream = () => new ReadableStream<Uint8Array>({
  pull() { return new Promise<void>(() => {}); },
});

test('an abort while an unknown-length body read is pending cannot become a successful partial spool', async () => {
  const abort = new AbortController();
  const upload = spoolFileUpload(stalledStream(), null, abort.signal);
  await Bun.sleep(5);
  abort.abort();
  await expect(upload).rejects.toMatchObject({ name: 'AbortError' });
  expect(fileUploadSpoolStats()).toMatchObject({ active: 0, usedBytes: 0 });
});

test('an unknown-length receive timeout rejects rather than treating cancellation as EOF', async () => {
  _setFileUploadSpoolReceiveTimeoutForTests(5);
  await expect(spoolFileUpload(stalledStream(), null)).rejects.toThrow('file upload receive timed out');
  expect(fileUploadSpoolStats()).toMatchObject({ active: 0, usedBytes: 0 });
});

test('declared-at-limit and unknown uploads reserve their possible input chunk until abort cleanup', async () => {
  const { bodyBudgetStats } = await import('./bodyBudget');
  for (const declared of [MAX_REQUEST_BODY_BYTES, null]) {
    const abort = new AbortController();
    const upload = spoolFileUpload(stalledStream(), declared, abort.signal);
    for (let i = 0; i < 50 && fileUploadSpoolStats().active !== 1; i++) await Bun.sleep(1);
    expect(bodyBudgetStats().inUseBytes).toBe(MAX_REQUEST_BODY_BYTES);
    expect(bodyBudgetStats().activeTransfers).toBe(1);
    abort.abort();
    await expect(upload).rejects.toMatchObject({ name: 'AbortError' });
    expect(bodyBudgetStats()).toMatchObject({ inUseBytes: 0, activeTransfers: 0 });
  }
});

test('a queued disconnected upload is removed immediately', async () => {
  const held = await Promise.all([acquireFileUploadSpool(FILE_UPLOAD_SPOOL_BYTES / 2), acquireFileUploadSpool(FILE_UPLOAD_SPOOL_BYTES / 2)]);
  const abort = new AbortController();
  const waiting = acquireFileUploadSpool(1, 500, abort.signal);
  abort.abort();
  await expect(waiting).rejects.toMatchObject({ name: 'AbortError' });
  expect(fileUploadSpoolStats().waiters).toBe(0);
  for (const release of held) release();
});

test('a body larger than its declared reservation is rejected before it is written', async () => {
  await expect(spoolFileUpload(streamOf(new Uint8Array([1, 2])), 1)).rejects.toBeInstanceOf(FileUploadTooLarge);
  expect(readdirSync(root).some((name) => name.endsWith('.upload'))).toBe(false);
});


test('a restart accounts an existing spool file without deleting a possible live owner', async () => {
  const orphan = join(root, 'other-process.upload');
  writeFileSync(orphan, new Uint8Array(123));
  const spool = await spoolFileUpload(streamOf(new Uint8Array([7])), 1);
  try {
    expect(fileUploadSpoolStats()).toMatchObject({ usedBytes: 1, externalBytes: 123, totalReservedBytes: 124 });
    expect(readdirSync(root)).toContain('other-process.upload');
  } finally { await spool.dispose(); }
  expect(fileUploadSpoolStats()).toMatchObject({ usedBytes: 0, externalBytes: 123, totalReservedBytes: 123 });
});


test('a dead owner directory is reclaimed but a live owner is preserved and refreshed', async () => {
  const dead = join(root, '.owner-99999999-crashed');
  mkdirSync(dead); writeFileSync(join(dead, 'dead.upload'), new Uint8Array(9));
  const live = join(root, `.owner-${process.pid}-blue`);
  mkdirSync(live); const liveFile = join(live, 'live.upload'); writeFileSync(liveFile, new Uint8Array(11));
  const first = await spoolFileUpload(streamOf(new Uint8Array([1])), 1);
  try {
    expect(existsSync(dead)).toBe(false);
    expect(fileUploadSpoolStats().externalBytes).toBe(11);
    expect(existsSync(liveFile)).toBe(true);
  } finally { await first.dispose(); }
  rmSync(liveFile);
  const release = await acquireFileUploadSpool(1);
  expect(fileUploadSpoolStats().externalBytes).toBe(0);
  release();
});


test('spool admission fails closed when existing-owner accounting cannot be read', async () => {
  const blocked = join(root, '.owner-99999998-unreadable');
  mkdirSync(blocked); writeFileSync(join(blocked, 'stuck.upload'), new Uint8Array(4));
  chmodSync(root, 0o000);
  try {
    await expect(acquireFileUploadSpool(1)).rejects.toThrow();
  } finally { chmodSync(root, 0o700); }
});

test('spooling retains the native input envelope through owned cleanup', async () => {
  const { bodyBudgetStats } = await import('./bodyBudget');
  const spool = await spoolFileUpload(streamOf(new Uint8Array([1, 2, 3])), 3);
  expect(bodyBudgetStats().activeTransfers).toBe(1);
  await spool.dispose();
  expect(bodyBudgetStats()).toMatchObject({ inUseBytes: 0, activeTransfers: 0 });
});

test('a real fronted Bun upload accepts a body delivered as one large transport chunk', async () => {
  const inner = Bun.serve({
    port: 0,
    async fetch(req) {
      const owner = transportFrontOwner(req.headers.get('x-pt-transport-front-id'));
      return runWithTransportFrontOwner(owner!, async () => {
        let spool;
        try {
          spool = await spoolFileUpload(req.body, Number(req.headers.get('content-length')), req.signal);
          return new Response(String(spool.size), { headers: { connection: 'close' } });
        } finally { await spool?.dispose(); }
      });
    },
  });
  const front = await startTransportFront({ port: 0, innerPort: inner.port! });
  try {
    const size = 5_841_058;
    const response = await fetch(`http://127.0.0.1:${front.port}/upload`, {
      method: 'PUT', body: new Uint8Array(size), headers: { 'content-type': 'application/octet-stream' },
    });
    expect(response.status).toBe(200);
    expect(await response.text()).toBe(String(size));
    expect(fileUploadSpoolStats()).toMatchObject({ active: 0, usedBytes: 0 });
  } finally {
    front.destroyAll();
    await front.close();
    inner.stop(true);
  }
});
