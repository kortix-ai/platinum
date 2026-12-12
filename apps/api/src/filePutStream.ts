// ── PUT /v1/sandboxes/:id/files?stream=true: the guest writes while the body arrives ──
//
// A plain PUT /files receives the whole body into the spool, and only then
// sends it to the guest: the write takes the upload's time PLUS the copy from
// the control plane through the host into the guest. Dev 2026-12-11, one
// sandbox: a 16 MiB copy CP -> host -> guest alone took 150-200 ms
// (~110 MB/s, the 1 Gb/s link), after an upload of 300-450 ms. That order is
// what keeps an interrupted upload from destroying an existing file: the guest
// truncates its destination before it copies.
//
// A caller writing a scratch file that it removes on failure (the SDKs' parts
// of a large files.write, `.pt-part-<tag>-<i>`) does not need that guarantee
// and asks for `stream=true`. The body is spooled exactly as a plain PUT's is
// (the same admission, per-org slots, limits, receive timers and length
// check), and the guest's write_file reads the spool as it grows, so the copy
// runs alongside the upload instead of after it. The write starts only once the
// spool has admitted the body and holds its first byte.
//
//   - The body fails (a disconnect, a receive timeout, the wrong length): that
//     is the answer, as on the plain path, and the guest's write is stopped.
//     The file at `path` is left partly written: the trade the caller asked for.
//   - The guest's write fails while the body arrives whole (a host-agent
//     restart, a deadline, a guest refusal): it is written again from the
//     complete spool, the plain path's write with its restart retry. A
//     streamed PUT never answers worse than a plain one.
//
// PT_FILE_PUT_STREAM=0 turns it off: `stream=true` is then ignored and every
// PUT takes the plain path, as a control plane without this change does.

import { spoolFileUpload, spoolProgress, spoolTail, type FileUploadSpool } from './fileUploadSpool';
import type { WriteFileAck } from './invmAgent';

/** Whether PUT /files honours `stream=true` (PT_FILE_PUT_STREAM, on unless "0"). Read per request. */
export function filePutStreamEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return (env.PT_FILE_PUT_STREAM ?? '').trim() !== '0';
}

/**
 * Whether this PUT streams: asked for with `stream=true`, not the atomic route
 * (replace_file never exposes a partial file, so it keeps the plain order),
 * with a declared, non-zero length (write_file's header names the size before
 * the first byte), and not switched off.
 */
export function wantsStreamedPut(query: string | undefined, atomic: boolean, declaredLen: number | null,
  env: Record<string, string | undefined> = process.env): declaredLen is number {
  return query === 'true' && !atomic && declaredLen !== null && declaredLen > 0 && filePutStreamEnabled(env);
}

export type StreamedPut = {
  spool: FileUploadSpool;
  ack: WriteFileAck | undefined;
  /** The streamed write failed and the complete spool was written again. */
  rewritten: boolean;
};

/**
 * Spool `body` (exactly `size` bytes) and, at the same time, `write` it to the
 * guest from the spool as it grows. Resolves once both are done, with the
 * spool (the caller disposes it); a failed body rejects with the spool's own
 * error (it disposed itself). A write that fails while the body arrives whole
 * is redone by `rewrite` from the complete spool; if that fails too, the
 * spool is disposed here and its error thrown.
 */
export async function spoolWhileWriting(opts: {
  body: ReadableStream<Uint8Array> | null;
  size: number;
  signal: AbortSignal;
  orgId?: string | null;
  /** The guest write, fed the spool as it lands. `signal` fires when the body fails. */
  write: (source: ReadableStream<Uint8Array>, signal: AbortSignal) => Promise<WriteFileAck | undefined>;
  /** The plain path's write, from the complete spool. */
  rewrite: (spool: FileUploadSpool) => Promise<WriteFileAck | undefined>;
  /** Test seam. */
  spool?: typeof spoolFileUpload;
}): Promise<StreamedPut> {
  const progress = spoolProgress();
  const bodyFailed = new AbortController();
  const spooling = (opts.spool ?? spoolFileUpload)(opts.body, opts.size, opts.signal, { orgId: opts.orgId, onProgress: progress.progress });
  spooling.then(() => progress.end(), (error) => { progress.fail(error); bodyFailed.abort(error); });
  const tail = spoolTail(progress, opts.size);
  // Not before the spool admitted the body and holds its first byte: until then nothing reaches the host (no
  // connection, no guest open with O_TRUNC), so a PUT queued or refused at admission holds only a promise, as a
  // plain one does. A body that fails first (refused, gone, short) rejects the wait and nothing is written.
  const writing = (async () => {
    await progress.waitFor(1);
    return opts.write(tail.stream, AbortSignal.any([opts.signal, bodyFailed.signal]));
  })();
  const [spooled, written] = await Promise.allSettled([spooling, writing]);
  await tail.close();
  if (spooled.status === 'rejected') throw spooled.reason;
  const spool = spooled.value;
  if (written.status === 'fulfilled') return { spool, ack: written.value, rewritten: false };
  const why = (written.reason as Error)?.message ?? String(written.reason);
  console.warn(`[files] a streamed write failed with the body whole (${why.slice(0, 200)}); writing it again from the spool`);
  try {
    return { spool, ack: await opts.rewrite(spool), rewritten: true };
  } catch (error) {
    await spool.dispose();
    throw error;
  }
}
