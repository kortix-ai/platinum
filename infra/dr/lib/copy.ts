// The copy engine: one source object -> one DR object, ETag preserved.
//
// Every read is conditional on the listed ETag (If-Match), so an object that
// changed between the listing and the copy fails with 412 and is left for the
// next run instead of being copied as a mix of two versions.
//
//   single PUT source (ETag = MD5)
//     <= bufferMax  GET, check MD5(bytes) == ETag, PUT with Content-MD5
//     >  bufferMax  GET streamed into a PUT with Content-Length and the
//                   source ETag as Content-MD5: the DR store itself rejects
//                   any byte that differs (BadDigest)
//   multipart source (ETag md5-N)
//     layout from HEAD ?partNumber=1 (and every part when not uniform), else
//     from the known writers' part sizes; each part is a ranged GET uploaded
//     with its own Content-MD5; the composite ETag is computed BEFORE the
//     upload is completed, and a guessed layout that does not reproduce the
//     source ETag is aborted and the next one tried. If none reproduces it the
//     bytes are still stored (data first) and the pair is recorded as
//     unreproducible, so later runs do not copy it again and again.
//
// Copies carry Content-Type/-Encoding/-Disposition/-Language, Cache-Control
// and user metadata, plus x-amz-meta-dr-src-etag / dr-src-last-modified so a
// DR object always names the source version it holds.
import {
  GetObjectCommand, HeadObjectCommand, PutObjectCommand, CreateMultipartUploadCommand, UploadPartCommand,
  CompleteMultipartUploadCommand, AbortMultipartUploadCommand,
} from '@aws-sdk/client-s3';
import { createHash } from 'node:crypto';
import { Readable } from 'node:stream';
import { withRetry, normEtag, httpStatus, ByteSem, type GuardedS3, type RetryStats } from './creds.ts';
import { etagShape, candidatePartSizes, layoutFromFirstPart, md5hex, hexToB64, multipartEtag, uniformLayout } from './etag.ts';

export type Endpoint = { s3: GuardedS3; bucket: string; root: string; retries: RetryStats; limit: () => Promise<void> };
export type CopyJob = { key: string; size: number; etag: string; lm: number; storageClass?: string; ifNoneMatch?: boolean };
export type CopyOk = { ok: true; dstEtag: string; method: 'single' | 'stream' | 'multipart'; reproduced: boolean; layout?: string; bytes: number };
export type CopyFail = { ok: false; kind: 'changed' | 'gone' | 'exists' | 'failed'; error: string };
export type CopyResult = CopyOk | CopyFail;

export type CopierOpts = {
  src: Endpoint; dst: Endpoint;
  bufferMax: number; byteSem: ByteSem; partConcurrency: number; maxAttempts: number;
  srcBytes: (n: number) => Promise<void>;
  /** Drop x-amz-meta-dr-* from the source's metadata (restore direction). */
  stripDrMeta?: boolean;
  /** Extra user metadata for every copy. */
  addMeta?: boolean;
};

const quote = (e: string) => `"${e}"`;
const MIN_PART_FALLBACK = 5 << 20;
/** The SOURCE answered 412 to If-Match: a new version since the listing. */
class Changed extends Error { noRetry = true; constructor(m: string) { super(m); this.name = 'Changed'; } }
/** The SOURCE answered 404: deleted since the listing. */
class Gone extends Error { noRetry = true; constructor(m: string) { super(m); this.name = 'Gone'; } }
/** The TARGET refused If-None-Match and holds another object under the key. */
class Exists extends Error { noRetry = true; constructor(m: string) { super(m); this.name = 'Exists'; } }
/** A body shorter/longer than promised while If-Match held: transport trouble, retried. */
const shortRead = (m: string) => Object.assign(new Error(m), { name: 'ShortRead' });

const isPrecondition = (e: any) => httpStatus(e) === 412 || e?.name === 'PreconditionFailed';
const isNotFound = (e: any) => httpStatus(e) === 404 || e?.name === 'NoSuchKey' || e?.name === 'NotFound';

/** Source-side errors only: 412 -> Changed, 404 -> Gone. A target 404 (NoSuchUpload, NoSuchBucket) is a failure. */
function srcErr(e: any): never {
  if (isPrecondition(e)) throw new Changed(String(e?.message ?? e));
  if (isNotFound(e)) throw new Gone(String(e?.message ?? e));
  throw e;
}

function classifyFail(e: any): CopyFail {
  if (e instanceof Changed) return { ok: false, kind: 'changed', error: `changed since listed: ${e.message}` };
  if (e instanceof Gone) return { ok: false, kind: 'gone', error: `gone since listed: ${e.message}` };
  if (e instanceof Exists) return { ok: false, kind: 'exists', error: e.message };
  return { ok: false, kind: 'failed', error: `${e?.name ?? 'Error'} ${httpStatus(e) ?? ''} ${e?.message ?? e}`.slice(0, 400) };
}

/** Headers and metadata to carry from a GET/HEAD answer. */
function carry(h: any, job: CopyJob, o: CopierOpts) {
  const meta: Record<string, string> = {};
  for (const [k, v] of Object.entries(h.Metadata ?? {})) {
    if (o.stripDrMeta && k.toLowerCase().startsWith('dr-')) continue;
    meta[k] = String(v);
  }
  if (o.addMeta !== false) {
    meta['dr-src-etag'] = job.etag;
    if (job.lm > 0) meta['dr-src-last-modified'] = new Date(job.lm).toISOString();
  }
  return {
    ContentType: h.ContentType, ContentEncoding: h.ContentEncoding, ContentDisposition: h.ContentDisposition,
    ContentLanguage: h.ContentLanguage, CacheControl: h.CacheControl, Metadata: meta,
    ...(job.storageClass ? { StorageClass: job.storageClass as any } : {}),
  };
}

export class Copier {
  constructor(readonly o: CopierOpts) {}

  async copy(job: CopyJob): Promise<CopyResult> {
    try {
      const shape = etagShape(job.etag);
      if (shape.kind === 'multipart' && job.size > 0) return await this.copyMultipart(job, shape.parts);
      if (job.size <= this.o.bufferMax) return await this.copyBuffered(job);
      return await this.copyStreamed(job);
    } catch (e: any) {
      return classifyFail(e);
    }
  }

  private get src() { return this.o.src; }
  private get dst() { return this.o.dst; }

  private async getSrc(job: CopyJob, range?: [number, number]) {
    await this.src.limit();
    await this.o.srcBytes(range ? range[1] - range[0] : job.size);
    return this.src.s3.send<any>(new GetObjectCommand({
      Bucket: this.src.bucket, Key: this.src.root + job.key, IfMatch: quote(job.etag),
      ...(range ? { Range: `bytes=${range[0]}-${range[1] - 1}` } : {}),
    })).catch(srcErr);
  }

  private async headDst(key: string): Promise<string | null> {
    try {
      await this.dst.limit();
      const h = await withRetry(() => this.dst.s3.send<any>(new HeadObjectCommand({ Bucket: this.dst.bucket, Key: this.dst.root + key })), this.dst.retries, this.o.maxAttempts);
      return normEtag(h.ETag);
    } catch (e: any) { if (isNotFound(e)) return null; throw e; }
  }

  /**
   * A write refused by If-None-Match (412), or a completion whose upload is
   * gone (NoSuchUpload after a retry), may be OUR earlier attempt that
   * succeeded with its answer lost. The target object decides: the expected
   * ETag is a success; anything else is another object, never overwritten.
   */
  private async settle(job: CopyJob, expected: string, method: CopyOk['method'], e: any): Promise<CopyOk> {
    const conflict = isPrecondition(e) || e?.name === 'NoSuchUpload';
    if (!conflict) throw e;
    const now = await this.headDst(job.key);
    if (now === expected) return { ok: true, dstEtag: now, method, reproduced: now === job.etag, bytes: job.size };
    if (isPrecondition(e)) throw new Exists(`target already holds this key with ETag ${now} (If-None-Match), not overwritten`);
    throw e;
  }

  private async copyBuffered(job: CopyJob): Promise<CopyResult> {
    const held = await this.o.byteSem.acquire(job.size);
    try {
      return await withRetry(async () => {
        const g = await this.getSrc(job);
        const body = await g.Body!.transformToByteArray() as Uint8Array;
        if (body.length !== job.size) throw shortRead(`read ${body.length} bytes, listed ${job.size}`);
        const md5 = md5hex(body);
        const shape = etagShape(job.etag);
        if (shape.kind === 'md5' && md5 !== shape.md5) {
          // If-Match held, so this is a corrupt read, not a new version: retry.
          throw Object.assign(new Error(`source bytes hash to ${md5}, ETag says ${job.etag}`), { name: 'ReadCorrupt' });
        }
        await this.dst.limit();
        try {
          const p = await this.dst.s3.send<any>(new PutObjectCommand({
            Bucket: this.dst.bucket, Key: this.dst.root + job.key, Body: body, ContentLength: body.length, ContentMD5: hexToB64(md5),
            ...(job.ifNoneMatch ? { IfNoneMatch: '*' } : {}),
            ...carry(g, job, this.o),
          }));
          const dstEtag = normEtag(p.ETag) || md5;
          return { ok: true as const, dstEtag, method: 'single' as const, reproduced: dstEtag === job.etag, bytes: body.length };
        } catch (e: any) {
          return await this.settle(job, md5, 'single', e);
        }
      }, this.dst.retries, this.o.maxAttempts);
    } finally {
      this.o.byteSem.release(held);
    }
  }

  private async copyStreamed(job: CopyJob): Promise<CopyResult> {
    const shape = etagShape(job.etag);
    const held = await this.o.byteSem.acquire(Math.min(job.size, 16 << 20));
    try {
      return await withRetry(async () => {
        const g = await this.getSrc(job);
        if (Number(g.ContentLength) !== job.size) { (g.Body as any)?.destroy?.(); throw shortRead(`GET says ${g.ContentLength} bytes, listed ${job.size}`); }
        await this.dst.limit();
        try {
          // Readable.from: under Bun the SDK stalls on a GET body piped as is
          // (measured: no progress in 20 s), and a web stream crashes it.
          const p = await this.dst.s3.send<any>(new PutObjectCommand({
            Bucket: this.dst.bucket, Key: this.dst.root + job.key, Body: Readable.from(g.Body as AsyncIterable<Uint8Array>), ContentLength: job.size,
            // With the source MD5 as Content-MD5 the DR store verifies every byte.
            ...(shape.kind === 'md5' ? { ContentMD5: hexToB64(shape.md5) } : {}),
            ...(job.ifNoneMatch ? { IfNoneMatch: '*' } : {}),
            ...carry(g, job, this.o),
          }));
          const dstEtag = normEtag(p.ETag);
          return { ok: true as const, dstEtag, method: 'stream' as const, reproduced: dstEtag === job.etag, bytes: job.size };
        } catch (e: any) {
          (g.Body as any)?.destroy?.();
          return await this.settle(job, shape.kind === 'md5' ? shape.md5 : '', 'stream', e);
        }
      }, this.dst.retries, this.o.maxAttempts);
    } finally {
      this.o.byteSem.release(held);
    }
  }

  private headPart(job: CopyJob, n: number) {
    return withRetry(async () => {
      await this.src.limit();
      return this.src.s3.send<any>(new HeadObjectCommand({ Bucket: this.src.bucket, Key: this.src.root + job.key, IfMatch: quote(job.etag), PartNumber: n })).catch(srcErr);
    }, this.src.retries, this.o.maxAttempts);
  }

  /**
   * Candidate layouts, most likely first, each built only when needed:
   *   uniform-from-part-1  part 1's length (HEAD ?partNumber=1) cut uniformly;
   *                        right for every known writer, but a non-uniform
   *                        upload (6+5+5 MiB looks like 6+6+4) needs...
   *   source-parts         every part's length (N HEADs): exact by definition
   *   guess-<P>            a store that ignores ?partNumber: known part sizes
   */
  private async layouts(job: CopyJob, parts: number): Promise<{ name: string; lens: () => Promise<number[] | null> }[]> {
    let h1: any = null;
    try { h1 = await this.headPart(job, 1); } catch (e: any) {
      if (e instanceof Changed || e instanceof Gone) throw e;
      h1 = null; // a store that refuses partNumber: guess
    }
    if (h1 && Number(h1.PartsCount) === parts) {
      const first = Number(h1.ContentLength);
      const out: { name: string; lens: () => Promise<number[] | null> }[] = [];
      const uniform = layoutFromFirstPart(job.size, parts, first);
      if (uniform) out.push({ name: 'uniform-from-part-1', lens: async () => uniform });
      out.push({
        name: 'source-parts',
        lens: async () => {
          const lens = [first];
          for (let n = 2; n <= parts; n++) lens.push(Number((await this.headPart(job, n)).ContentLength));
          return lens.reduce((a, b) => a + b, 0) === job.size ? lens : null;
        },
      });
      return out;
    }
    const guesses = candidatePartSizes(job.size, parts);
    if (guesses.length === 0) guesses.push(Math.ceil(job.size / parts));
    return guesses.map((p) => ({ name: `guess-${p}`, lens: async () => uniformLayout(job.size, p) }));
  }

  private async copyMultipart(job: CopyJob, parts: number): Promise<CopyResult> {
    const h = await withRetry(async () => {
      await this.src.limit();
      return this.src.s3.send<any>(new HeadObjectCommand({ Bucket: this.src.bucket, Key: this.src.root + job.key, IfMatch: quote(job.etag) })).catch(srcErr);
    }, this.src.retries, this.o.maxAttempts);
    if (Number(h.ContentLength) !== job.size) throw new Error(`HEAD (If-Match held) says ${h.ContentLength} bytes, listed ${job.size}`);
    const layouts = await this.layouts(job, parts);
    let lastErr = '';
    for (let li = 0; li < layouts.length; li++) {
      const lay = layouts[li]!;
      const lens = await lay.lens();
      if (!lens || lens.length !== parts) { lastErr = `${lay.name}: no layout of ${parts} parts`; continue; }
      // Data first: the last candidate is completed even if its ETag differs
      // (recorded as unreproducible); earlier ones are aborted and retried.
      const final = li === layouts.length - 1;
      const r = await this.uploadLayout(job, h, lens, { completeOnMismatch: final });
      if (r.ok) return { ...r, layout: lay.name };
      lastErr = r.error;
      if (r.kind !== 'failed' || !r.error.startsWith('composite')) return r;
    }
    // No candidate even produced a layout: store the bytes with an even cut.
    const r = await this.uploadLayout(job, h, uniformLayout(job.size, Math.max(MIN_PART_FALLBACK, Math.ceil(job.size / parts))), { completeOnMismatch: true });
    return r.ok ? { ...r, layout: 'fallback' } : { ok: false, kind: 'failed', error: `${lastErr}; ${r.error}` };
  }

  private async uploadLayout(job: CopyJob, h: any, lens: number[], opts: { completeOnMismatch: boolean }): Promise<CopyResult> {
    const dstKey = this.dst.root + job.key;
    await this.dst.limit();
    const mpu = await withRetry(() => this.dst.s3.send<any>(new CreateMultipartUploadCommand({ Bucket: this.dst.bucket, Key: dstKey, ...carry(h, job, this.o) })), this.dst.retries, this.o.maxAttempts);
    const UploadId = mpu.UploadId as string;
    const abort = async () => {
      await withRetry(() => this.dst.s3.send(new AbortMultipartUploadCommand({ Bucket: this.dst.bucket, Key: dstKey, UploadId })), this.dst.retries, 3).catch(() => {});
    };
    try {
      const offs: number[] = [];
      let off = 0;
      for (const l of lens) { offs.push(off); off += l; }
      const md5s: string[] = new Array(lens.length);
      const etags: string[] = new Array(lens.length);
      let next = 0;
      let failure: any = null;
      await Promise.all(Array.from({ length: Math.min(this.o.partConcurrency, lens.length) }, async () => {
        while (next < lens.length && !failure) {
          const i = next++;
          const held = await this.o.byteSem.acquire(lens[i]!);
          try {
            await withRetry(async () => {
              const g = await this.getSrc(job, [offs[i]!, offs[i]! + lens[i]!]);
              const body = await g.Body!.transformToByteArray() as Uint8Array;
              if (body.length !== lens[i]) throw shortRead(`part ${i + 1}: read ${body.length} bytes, wanted ${lens[i]}`);
              md5s[i] = md5hex(body);
              await this.dst.limit();
              const u = await this.dst.s3.send<any>(new UploadPartCommand({ Bucket: this.dst.bucket, Key: dstKey, UploadId, PartNumber: i + 1, Body: body, ContentLength: body.length, ContentMD5: hexToB64(md5s[i]!) }));
              etags[i] = u.ETag;
            }, this.dst.retries, this.o.maxAttempts);
          } catch (e) { failure ??= e; } finally { this.o.byteSem.release(held); }
        }
      }));
      if (failure) throw failure;
      const composite = multipartEtag(md5s);
      if (composite !== job.etag && !opts.completeOnMismatch) {
        await abort();
        return { ok: false, kind: 'failed', error: `composite ${composite} != source ${job.etag} with ${lens.length} parts of ${lens[0]} bytes` };
      }
      await this.dst.limit();
      try {
        const c = await withRetry(() => this.dst.s3.send<any>(new CompleteMultipartUploadCommand({
          Bucket: this.dst.bucket, Key: dstKey, UploadId,
          MultipartUpload: { Parts: etags.map((ETag, i) => ({ ETag, PartNumber: i + 1 })) },
          ...(job.ifNoneMatch ? { IfNoneMatch: '*' } : {}),
        })), this.dst.retries, this.o.maxAttempts);
        const dstEtag = normEtag(c.ETag) || composite;
        return { ok: true, dstEtag, method: 'multipart', reproduced: dstEtag === job.etag, bytes: job.size };
      } catch (e: any) {
        // A retried completion that already succeeded answers NoSuchUpload.
        return await this.settle(job, composite, 'multipart', e);
      }
    } catch (e) {
      await abort();
      throw e;
    }
  }
}

/** sha256 hex of bytes (manifests, sidecars, dumps). */
export const sha256hex = (b: Uint8Array) => createHash('sha256').update(b).digest('hex');
