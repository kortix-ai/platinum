// /v1/browsers/:id/downloads and /v1/browsers/:id/uploads: a browser's files (browsers/files.ts).
// Mounted inside browsersRoute, so it sits behind the same flags.browsers_enabled gate and the
// same cross-region forwarding as every /v1/browsers/:id/* route.
//
//   GET    /:id/downloads          what its pages downloaded (browsers:write: a site picks the names)
//   GET    /:id/downloads/:name    one of them, whole (browsers:write: page content)
//   DELETE /:id/downloads/:name
//   GET    /:id/uploads            the files put in for a page to upload (browsers:read)
//   POST   /:id/uploads            put one in: the bytes as the body with ?name=, or multipart/form-data with one file
//   DELETE /:id/uploads/:name

import { createReadStream } from 'node:fs';
import { Readable } from 'node:stream';
import { Hono } from 'hono';
import { audit } from '../audit';
import type { AuthCtx } from '../auth';
import { scopeAllows } from '../scopes';
import { drainBeforeRefusal } from '../drainBody';
import { acquireBodyTransfer, BODY_BUDGET_WAIT_MS, BodyBudgetExhausted } from '../bodyBudget';
import {
  spoolFileUpload, FileUploadLengthMismatch, FileUploadReceiveTimeout, FileUploadSpoolExhausted, FileUploadTooLarge, type FileUploadSpool,
} from '../fileUploadSpool';
import { FileTooLargeToRead, WriteTooLargeForTransport } from '../invmAgent';
import { releaseOnSettle, suspendServerIdleTimeout } from '../responseStream';
import { BrowserError } from '../browsers/service';
import { upstreamRetryHint } from '../browsers/upstream';
// One namespace: route tests mock this module with only what they use.
import * as files from '../browsers/files';

/** Bytes [start, end) of a file as a stream. Not Bun.file().slice().stream(): on Bun 1.3.14 a slice that stops
 *  before the end of a file over a few hundred KB never finishes, which hung every multipart upload of such a
 *  file and every part of a large one. */
export function fileRange(path: string, start: number, end: number): ReadableStream<Uint8Array> {
  if (end <= start) return new Blob([]).stream();
  return Readable.toWeb(createReadStream(path, { start, end: end - 1 })) as unknown as ReadableStream<Uint8Array>;
}

/** Room for a multipart body's delimiters and part headers around the file. */
const MULTIPART_ROOM = 64 * 1024;

const on = (id: string, ok: boolean, metadata?: Record<string, unknown>) =>
  ({ resourceType: 'browser', resourceId: id, status: ok ? 'ok' as const : 'error' as const, ...(metadata ? { metadata } : {}) });
const refusal = (c: any, e: BrowserError) => { upstreamRetryHint(c, e); return c.json({ error: e.message, code: e.code }, e.status as any); };
async function answer(c: any, fn: () => Promise<unknown>) {
  try { return c.json(await fn(), 200); }
  catch (e) { if (e instanceof BrowserError) return refusal(c, e); throw e; }
}
/** The code of a refusal, for its audit row. */
const codeOf = (e: unknown) => (e instanceof BrowserError ? e.code : (e as Error)?.name ?? 'error');

// A file's bytes are page content: like the CDP URL that reaches a page, they need browsers:write.
const mayReadContent = (auth: AuthCtx) => !Array.isArray(auth.scopes) || scopeAllows(auth.scopes, 'browsers', 'write');

/** attachment, with the name as ASCII and as UTF-8 (RFC 6266). */
function disposition(name: string): string {
  const ascii = name.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_');
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(name).replace(/['()*]/g, (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`)}`;
}
/** A downloaded file is whatever a site sent: never rendered on the API's origin. */
const fileHeaders = (name: string, mime: string, size: number) => ({
  'content-type': mime, 'content-length': String(size), 'content-disposition': disposition(name),
  'x-content-type-options': 'nosniff', 'content-security-policy': "sandbox; default-src 'none'", 'cache-control': 'no-store',
});

/**
 * How far a spool has got, for readers that start before the body ends: `waitFor(n)` answers the spool file once
 * it holds `n` bytes, and rejects when the upload fails or ends short of `n`.
 */
export function spoolProgress() {
  let path = '';
  let written = 0;
  let failure: { error: unknown } | null = null;
  let ended = false;
  const waiters: Array<{ n: number; resolve: (path: string) => void; reject: (error: unknown) => void }> = [];
  const settle = () => {
    for (let i = waiters.length - 1; i >= 0; i--) {
      const w = waiters[i]!;
      if (failure) w.reject(failure.error);
      else if (path && written >= w.n) w.resolve(path);
      else if (ended) w.reject(new Error(`the upload ended at ${written} bytes, before byte ${w.n}`));
      else continue;
      waiters.splice(i, 1);
    }
  };
  return {
    progress(p: string, n: number) { path = p; written = n; settle(); },
    end() { ended = true; settle(); },
    fail(error: unknown) { failure ??= { error }; settle(); },
    waitFor(n: number): Promise<string> {
      return new Promise((resolve, reject) => { waiters.push({ n, resolve, reject }); settle(); });
    },
  };
}

async function sha256Of(stream: ReadableStream<Uint8Array>): Promise<string> {
  const h = new Bun.CryptoHasher('sha256');
  for await (const chunk of stream as unknown as AsyncIterable<Uint8Array>) h.update(chunk);
  return h.digest('hex');
}

export const browserFilesRoute = new Hono<{ Variables: { auth: AuthCtx } }>()
  // The names and hashes of a page's downloads are page content too (a site picks the names).
  .get('/:id/downloads', (c) => {
    if (!mayReadContent(c.get('auth'))) return c.json({ error: 'reading a browser\'s downloads needs browsers:write', code: 'forbidden' }, 403);
    return answer(c, () => files.listDownloads(c.get('auth'), c.req.param('id')));
  })

  .get('/:id/downloads/:name', async (c) => {
    const auth = c.get('auth');
    const id = c.req.param('id'), name = c.req.param('name');
    if (!mayReadContent(auth)) {
      await audit(c, 'browser.download', on(id, false, { name, code: 'forbidden' }));
      return c.json({ error: 'reading a download needs browsers:write', code: 'forbidden' }, 403);
    }
    // HEAD: from the listing, so no stream is opened for a body nobody reads.
    if (c.req.method === 'HEAD') {
      try {
        if (!files.fileName(name)) throw new BrowserError(400, 'bad_name', 'not a file name');
        const f = (await files.listDownloads(auth, id)).downloads.find((d) => d.name === name);
        if (!f) return c.json({ error: 'no such file in this browser', code: 'file_not_found' }, 404);
        return new Response(null, { status: 200, headers: { ...fileHeaders(f.name, f.mime, f.size), 'x-pt-sha256': f.sha256 } });
      } catch (e) { if (e instanceof BrowserError) return refusal(c, e); throw e; }
    }
    const signal = c.req.raw.signal;
    let releaseTransfer: (() => void) | undefined;
    try {
      releaseTransfer = await acquireBodyTransfer(auth.orgId, BODY_BUDGET_WAIT_MS, signal);
      const d = await files.openDownload(auth, id, name, signal);
      // A slow reader keeps the socket write-blocked past Bun's idle timeout (responseStream.ts).
      const restoreIdle = suspendServerIdleTimeout(c.env, c.req.raw);
      const release = releaseTransfer;
      releaseTransfer = undefined;
      const body = releaseOnSettle(d.file.body, (failed) => { try { d.done(); release(); } finally { restoreIdle(failed); } });
      // A file leaves the browser: every download is recorded. A record that fails closes the read
      // (the staged link, the guest's stream, the transfer slot) before the error goes on.
      try { await audit(c, 'browser.download', on(id, true, { name: d.name, bytes: d.file.size })); }
      catch (e) { await body.cancel(e).catch(() => {}); throw e; }
      return new Response(body, { status: 200, headers: fileHeaders(d.name, d.mime, d.file.size) });
    } catch (e) {
      releaseTransfer?.();
      await audit(c, 'browser.download', on(id, false, { name, code: codeOf(e) }));
      if (e instanceof BrowserError) return refusal(c, e);
      if ((e as Error)?.name === 'AbortError') return new Response(JSON.stringify({ error: 'download aborted' }), { status: 499, headers: { 'content-type': 'application/json' } });
      if (e instanceof BodyBudgetExhausted) {
        c.header('retry-after', String(e.retryAfterS));
        return c.json({ error: 'control plane is at its in-memory body budget, retry shortly', code: e.code, retry_after_s: e.retryAfterS }, 503);
      }
      if (e instanceof FileTooLargeToRead) return c.json({ error: `the file is ${e.size} bytes, over the ${e.maxBytes} one download returns`, code: 'file_too_large' }, 413);
      return refusal(c, new BrowserError(502, 'browser_files_failed', `the file could not be read from the browser: ${(e as Error)?.message ?? e}`));
    }
  })

  .delete('/:id/downloads/:name', async (c) => {
    const id = c.req.param('id'), name = c.req.param('name');
    const res = await answer(c, () => files.removeFile(c.get('auth'), id, 'downloads', name));
    await audit(c, 'browser.download_delete', on(id, res.status < 400, { name }));
    return res;
  })

  .get('/:id/uploads', (c) => answer(c, () => files.listUploads(c.get('auth'), c.req.param('id'))))

  // A refusal waits for the unread body to be discarded, or clients that send before they read never see it.
  .post('/:id/uploads', drainBeforeRefusal(async (c) => {
    const auth = c.get('auth');
    const id: string = c.req.param('id') ?? '';
    const fail = async (status: number, code: string, error: string, extra: Record<string, unknown> = {}) => {
      await audit(c, 'browser.upload', on(id, false, { code }));
      return c.json({ error, code, ...extra }, status as any);
    };
    const boundary = files.multipartBoundary(c.req.header('content-type'));
    const asked = c.req.query('name');
    if (asked !== undefined && !files.fileName(asked)) return fail(400, 'bad_name', 'name: not a file name (one name of at most 255 bytes, without a slash, a leading dot or a control character)');
    if (asked === undefined && !boundary) {
      return fail(400, 'bad_request', 'give the file name: POST /v1/browsers/:id/uploads?name=<file name> with the bytes as the body, or a multipart/form-data body with one file');
    }
    const max = files.uploadFileMax();
    const lenHeader = c.req.header('content-length');
    const declared = lenHeader === undefined ? null : Number(lenHeader);
    if (declared !== null && (!Number.isSafeInteger(declared) || declared < 0)) return fail(400, 'bad_request', 'invalid Content-Length');
    if (declared !== null && declared > max + (boundary ? MULTIPART_ROOM : 0)) return fail(413, 'payload_too_large', files.uploadTooLarge(declared).message, { max_bytes: max });
    let spool: FileUploadSpool | undefined;
    try {
      // Checked before the body is read: a browser that is not there, not running or not the caller's.
      await files.ownSandbox(auth, id);
      // A raw body over one part (files.receivingPartBytes(), 16 MiB) goes up in parts. Each part goes to the guest as
      // soon as the spool holds it, while the rest of the body still arrives: the guest's writes no longer wait for the
      // whole body (about 1 s of a 100 MB upload). The part size does not follow a larger transport write (128 MiB on
      // the load lane), which would leave every upload under the cap one write after its whole body. The parts stay in
      // the guest's parts directory until the join, and a failed upload removes them, so the browser never sees a
      // partial file.
      const partBytes = files.receivingPartBytes();
      if (!boundary && declared !== null && declared > partBytes) {
        const progress = spoolProgress();
        // The body's failure stops the guest side at once: no lock taken, no further part written.
        const bodyFailed = new AbortController();
        const spooling = spoolFileUpload(c.req.raw.body, declared, c.req.raw.signal, { orgId: auth.orgId, maxBytes: max, onProgress: progress.progress });
        spooling.then(() => progress.end(), (error) => { progress.fail(error); bodyFailed.abort(error); });
        const sha256 = spooling.then((whole) => sha256Of(fileRange(whole.path, 0, whole.size)));
        sha256.catch(() => {});
        const signal = AbortSignal.any([c.req.raw.signal, bodyFailed.signal]);
        const writing = files.putUpload(auth, id, asked!, declared, sha256, async (a, b) => fileRange(await progress.waitFor(b), a, b), signal, partBytes);
        const [spooled, written] = await Promise.allSettled([spooling, writing]);
        if (spooled.status === 'fulfilled') spool = spooled.value;
        // The body's own failure (a disconnect, a length mismatch) is the answer, not what it did to the parts.
        if (spooled.status === 'rejected') throw spooled.reason;
        if (written.status === 'rejected') throw written.reason;
        await audit(c, 'browser.upload', on(id, true, { name: written.value.name, bytes: written.value.size }));
        return c.json(written.value, 201);
      }
      spool = await spoolFileUpload(c.req.raw.body, declared, c.req.raw.signal, { orgId: auth.orgId, maxBytes: max + (boundary ? MULTIPART_ROOM : 0) });
      let start = 0, end = spool.size, name = asked ?? null;
      if (boundary) {
        const part = await files.multipartFile(spool.path, spool.size, boundary);
        if ('error' in part) return fail(400, 'bad_request', `multipart body: ${part.error}`);
        ({ start, end } = part);
        name ??= part.filename;
        if (!name) return fail(400, 'bad_request', 'the file part names no filename: add ?name=<file name>');
        if (!files.fileName(name)) return fail(400, 'bad_name', 'the file part\'s filename is not a file name (one name of at most 255 bytes, without a slash, a leading dot or a control character): add ?name=<file name>');
      }
      const whole = spool;
      const sha256 = await sha256Of(fileRange(whole.path, start, end));
      const out = await files.putUpload(auth, id, name!, end - start, sha256, async (a, b) => fileRange(whole.path, start + a, start + b), c.req.raw.signal);
      await audit(c, 'browser.upload', on(id, true, { name: out.name, bytes: out.size }));
      return c.json(out, 201);
    } catch (e) {
      if (e instanceof BrowserError) return fail(e.status, e.code, e.message, e.code === 'payload_too_large' ? { max_bytes: max } : {});
      if (e instanceof FileUploadTooLarge || e instanceof WriteTooLargeForTransport) return fail(413, 'payload_too_large', files.uploadTooLarge(null).message, { max_bytes: max });
      if (e instanceof FileUploadLengthMismatch) return fail(400, 'content_length_mismatch', e.message);
      if (e instanceof FileUploadSpoolExhausted) { c.header('retry-after', String(e.retryAfterS)); return fail(503, e.code, e.message, { retry_after_s: e.retryAfterS }); }
      if (e instanceof FileUploadReceiveTimeout) return fail(408, 'upload_timeout', e.message);
      if ((e as Error)?.name === 'AbortError') return new Response(JSON.stringify({ error: 'upload aborted' }), { status: 499, headers: { 'content-type': 'application/json' } });
      const up = new BrowserError(502, 'browser_files_failed', `the file could not be written into the browser: ${(e as Error)?.message ?? e}`);
      return fail(up.status, up.code, up.message);
    } finally {
      await spool?.dispose();
    }
  }))

  .delete('/:id/uploads/:name', async (c) => {
    const id = c.req.param('id'), name = c.req.param('name');
    const res = await answer(c, () => files.removeFile(c.get('auth'), id, 'uploads', name));
    await audit(c, 'browser.upload_delete', on(id, res.status < 400, { name }));
    return res;
  });
