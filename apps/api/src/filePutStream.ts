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
//
// ── A plain PUT of a NEW file streams too (flags.files_put_stream_new, off) ──
//
// The plain order protects an existing file from an interrupted upload. A path
// with no file at it has nothing to protect: once the spool has admitted the
// body and holds its first byte, the guest is asked to stat the path, and only
// a clean ENOENT lets the write start before the body ends (the bytes that
// landed meanwhile are sent first, from the spool). Prod us-east 2026-12-15,
// 22.4 MB from a client in us-east: plain 436-603 ms to a sandbox on a host
// 7 ms from the control plane, 283-324 ms on one 0.3 ms away; streamed 272-314
// and 219-234 ms.
//
//   - The stat is not ENOENT (a file, a directory, a busy volume, a refused or
//     failed stat): the plain order, from the complete spool.
//   - The guest's write fails while the body arrives whole: written again from
//     the complete spool, as for stream=true.
//
// What it gives up (and why it is opt-in), as a stream=true part does:
//   - A body that fails after the write started (a client gone, a receive
//     timeout, a short body) leaves the partial file at the path, where a plain
//     PUT leaves nothing. The caller gets the error. Nothing is removed on its
//     behalf: a removal by path cannot tell this write's file from one another
//     writer (a retry) put there meanwhile.
//   - The path is checked a round trip before the guest opens it: a file another
//     writer creates in that window is truncated by this write, as a plain PUT
//     that ran a moment later would.
//   - A dangling symlink stats as ENOENT; the write follows it, as a plain one
//     does, so a failed body leaves the partial file at the link's target.
// A successful write is byte for byte the plain one's.

import { spoolFileUpload, spoolProgress, spoolTail, type FileUploadSpool } from './fileUploadSpool';
import type { WriteFileAck } from './invmAgent';

/** Whether PUT /files honours `stream=true` (PT_FILE_PUT_STREAM, on unless "0"). Read per request. */
export function filePutStreamEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return (env.PT_FILE_PUT_STREAM ?? '').trim() !== '0';
}

const MiB = 1024 * 1024;

/**
 * The smallest declared body a new-file PUT streams (PT_FILE_PUT_STREAM_NEW_MIN_BYTES, default 4 MiB). Below it the
 * copy into the guest is shorter than the stat's round trip, so the plain order is as fast. Read per request.
 */
export function filePutStreamNewMinBytes(env: Record<string, string | undefined> = process.env): number {
  const raw = (env.PT_FILE_PUT_STREAM_NEW_MIN_BYTES ?? '').trim();
  const n = raw === '' ? NaN : Number(raw);
  return Number.isSafeInteger(n) && n > 0 ? n : 4 * MiB;
}

/**
 * Whether a plain PUT may stream when its path turns out to be new: the org has
 * flags.files_put_stream_new (`orgOn`), not `stream=true` (that one streams
 * anyway), not the atomic route, a declared length of at least the minimum,
 * and streaming not switched off (PT_FILE_PUT_STREAM=0).
 */
export function wantsNewFileStream(query: string | undefined, atomic: boolean, declaredLen: number | null, orgOn: boolean,
  env: Record<string, string | undefined> = process.env): declaredLen is number {
  return orgOn && query !== 'true' && !atomic && declaredLen !== null && declaredLen >= filePutStreamNewMinBytes(env)
    && filePutStreamEnabled(env);
}

/** A guest stat that says the path does not exist: the only answer that lets a plain PUT stream. */
export function statSaysMissing(stat: { ok: boolean; error?: string } | null | undefined): boolean {
  return !!stat && stat.ok === false && /no such file or directory/i.test(stat.error ?? '');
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
  /** The bytes reached the guest while the body arrived (false: `streamIf` said no, or the write was redone). */
  streamed: boolean;
};

/** `streamIf` said no: the write was never started. */
const NOT_STREAMED = Symbol('not streamed');

/**
 * Spool `body` (exactly `size` bytes) and, at the same time, `write` it to the
 * guest from the spool as it grows. Resolves once both are done, with the
 * spool (the caller disposes it); a failed body rejects with the spool's own
 * error (it disposed itself). A write that fails while the body arrives whole
 * is redone by `rewrite` from the complete spool; if that fails too, the
 * spool is disposed here and its error thrown.
 *
 * `streamIf`, when given, is asked once the spool holds the first byte (so never
 * for a PUT queued or refused at admission) and must answer true before the write
 * starts; false, a throw or a rejection writes the complete spool with `rewrite`
 * instead, the plain order. `onSpooled` is told when the whole body is spooled.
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
  /** Asked once the first byte is spooled: stream only when it answers true; otherwise `rewrite` the complete spool. */
  streamIf?: () => Promise<boolean>;
  /** The whole body is on the spool (timing). */
  onSpooled?: () => void;
  /** Test seam. */
  spool?: typeof spoolFileUpload;
}): Promise<StreamedPut> {
  const progress = spoolProgress();
  const bodyFailed = new AbortController();
  const spooling = (opts.spool ?? spoolFileUpload)(opts.body, opts.size, opts.signal, { orgId: opts.orgId, onProgress: progress.progress });
  spooling.then(() => { progress.end(); try { opts.onSpooled?.(); } catch {} }, (error) => { progress.fail(error); bodyFailed.abort(error); });
  const tail = spoolTail(progress, opts.size);
  // Not before the spool admitted the body and holds its first byte: until then nothing reaches the host (no
  // connection, no guest open with O_TRUNC), so a PUT queued or refused at admission holds only a promise, as a
  // plain one does. A body that fails first (refused, gone, short) rejects the wait and nothing is written.
  const writing = (async (): Promise<WriteFileAck | undefined | typeof NOT_STREAMED> => {
    await progress.waitFor(1);
    if (opts.streamIf) {
      let yes = false;
      try { yes = (await opts.streamIf()) === true; } catch { yes = false; }
      if (!yes) return NOT_STREAMED;
      // The body may have failed while the question was out: then nothing is started.
      if (bodyFailed.signal.aborted) throw bodyFailed.signal.reason;
    }
    return opts.write(tail.stream, AbortSignal.any([opts.signal, bodyFailed.signal]));
  })();
  const [spooled, written] = await Promise.allSettled([spooling, writing]);
  await tail.close();
  if (spooled.status === 'rejected') throw spooled.reason;
  const spool = spooled.value;
  if (written.status === 'fulfilled' && written.value === NOT_STREAMED) {
    try {
      return { spool, ack: await opts.rewrite(spool), rewritten: false, streamed: false };
    } catch (error) {
      await spool.dispose();
      throw error;
    }
  }
  if (written.status === 'fulfilled') return { spool, ack: written.value as WriteFileAck | undefined, rewritten: false, streamed: true };
  const why = (written.reason as Error)?.message ?? String(written.reason);
  console.warn(`[files] a streamed write failed with the body whole (${why.slice(0, 200)}); writing it again from the spool`);
  try {
    return { spool, ack: await opts.rewrite(spool), rewritten: true, streamed: false };
  } catch (error) {
    await spool.dispose();
    throw error;
  }
}
