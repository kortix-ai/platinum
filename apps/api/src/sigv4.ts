// SigV4 verification for the S3 endpoints the control plane answers itself
// (Worker storage, the volume S3 API). Two steps, because the two callers find
// a credential's secret differently: parseSigV4 reads and checks everything
// the request says about itself (shape, clock, the string to sign), the caller
// finds the secret the access key id names, and signingKeyIfValid checks the
// signature with it. Every ambiguity is refused rather than resolved: two
// spellings of one field are how a verifier and the code after it come to
// read different requests.
//
// verifiedBody turns the body into the bytes the signature covers: a signed
// payload hash is checked as the bytes stream (the stream errors at its end
// when they differ, so a write fed from it fails), and an aws-chunked body
// (STREAMING-*) is unframed, each chunk's signature checked on the way.
import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { checksummer, checksumShapeOk, isChecksumAlgo, type ChecksumAlgo } from './s3Checksum';

/**
 * The key a credential this control plane mints is derived under, one per
 * purpose, from the CP's own secret. Nothing about a credential is stored:
 * its secret is an HMAC under this key, so only a holder of PT_BAUTH_SECRET
 * can make one.
 */
const DEV_ROOT = 'dev-worker-storage-root-change-in-production';
export function credentialKey(purpose: string): Buffer {
  const s = process.env.PT_BAUTH_SECRET;
  if (!s && process.env.PT_PRODUCTION === '1') throw new Error('PT_BAUTH_SECRET is required to sign S3 credentials');
  return createHmac('sha256', s || DEV_ROOT).update(purpose).digest();
}

const sha256Hex = (v: string | Uint8Array) => createHash('sha256').update(v).digest('hex');
const hmac = (key: Buffer | string, v: string) => createHmac('sha256', key).update(v).digest();
const EMPTY_SHA256 = sha256Hex('');

/** RFC 3986 encoding as SigV4 wants it: everything but unreserved, `~` included. */
export function awsEncode(v: string): string {
  return encodeURIComponent(v).replace(/[!'()*]/g, (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase());
}

function canonicalQuery(search: URLSearchParams, skip?: string): string {
  const parts: string[] = [];
  for (const [k, v] of search) if (k !== skip) parts.push(`${awsEncode(k)}=${awsEncode(v)}`);
  return parts.sort().join('&');
}

/** The payload modes a signed request may name in x-amz-content-sha256. */
const STREAMING_SIGNED = 'STREAMING-AWS4-HMAC-SHA256-PAYLOAD';
const STREAMING_SIGNED_TRAILER = 'STREAMING-AWS4-HMAC-SHA256-PAYLOAD-TRAILER';
const STREAMING_UNSIGNED_TRAILER = 'STREAMING-UNSIGNED-PAYLOAD-TRAILER';
const STREAMING = new Set([STREAMING_SIGNED, STREAMING_SIGNED_TRAILER, STREAMING_UNSIGNED_TRAILER]);

/** The longest a presigned URL may live: S3's own limit. */
const PRESIGN_MAX_S = 7 * 24 * 3600;

export type SigV4Request = {
  signedHeaders?: string[];
  accessKeyId: string;
  region: string;
  /** A hex sha256, UNSIGNED-PAYLOAD, or (with `streaming`) one of the STREAMING-* modes. */
  payload: string;
  presigned: boolean;
  scopeDate: string;
  amzDate: string;
  signature: string;
  stringToSign: string;
};

type ParseOpts = {
  /** Accept query-string (presigned URL) authentication. */
  presign?: boolean;
  /** Accept aws-chunked bodies (x-amz-content-sha256: STREAMING-*). */
  streaming?: boolean;
  now?: number;
};

function amzTime(amzDate: string): number | null {
  if (!/^\d{8}T\d{6}Z$/.test(amzDate)) return null;
  return Date.UTC(+amzDate.slice(0, 4), +amzDate.slice(4, 6) - 1, +amzDate.slice(6, 8), +amzDate.slice(9, 11), +amzDate.slice(11, 13), +amzDate.slice(13, 15));
}

function canonicalHeaders(req: Request, signedHeaders: string, must: string[]): string | null {
  const h = req.headers;
  const names = signedHeaders.split(';');
  let prev = '';
  let out = '';
  for (const n of names) {
    if (!n || n !== n.toLowerCase() || n <= prev) return null;   // sorted, lower-case, no repeats
    prev = n;
    // Host is the request's own: a Fetch Request does not carry it as a header,
    // and Bun.serve's does. Either way it is what the client dialed and signed.
    // A signed "content-length: 0" on a request with no body: an HTTP/1.1
    // proxy drops it on the way (Go's net/http sends no Content-Length for
    // an empty GET, HEAD or DELETE), and some clients sign it on every
    // request. With neither Content-Length nor Transfer-Encoding the body is
    // empty, so 0 is the length the client signed or the signature fails.
    const v = n === 'host' ? (h.get('host') ?? new URL(req.url).host)
      : n === 'content-length' && !h.has('content-length') && !h.has('transfer-encoding') ? '0'
      : h.get(n);
    if (v === null) return null;
    out += `${n}:${v.trim().replace(/\s+/g, ' ')}\n`;
  }
  for (const m of must) if (!names.includes(m)) return null;
  return out;
}

/**
 * Everything the request says about its own signature, checked except the
 * signature itself: null when anything is malformed, repeated, or outside the
 * clock window (15 minutes back, 5 ahead; a presigned URL until it expires).
 */
export function parseSigV4(req: Request, opts: ParseOpts = {}): SigV4Request | null {
  const now = opts.now ?? Date.now();
  const url = new URL(req.url);
  const q = url.searchParams;
  const auth = req.headers.get('authorization');
  if (auth === null && opts.presign && q.has('X-Amz-Signature')) return parsePresigned(req, url, now);
  // A comma inside a header value is how the Headers API reports a repeat.
  if (!auth || !auth.startsWith('AWS4-HMAC-SHA256 ') || auth.indexOf('AWS4-HMAC-SHA256', 1) >= 0) return null;
  if (q.has('X-Amz-Signature')) return null;   // both forms at once
  const fields = new Map<string, string>();
  for (const part of auth.slice('AWS4-HMAC-SHA256 '.length).split(',')) {
    const i = part.indexOf('=');
    if (i < 0) return null;
    const k = part.slice(0, i).trim();
    if (fields.has(k)) return null;
    fields.set(k, part.slice(i + 1).trim());
  }
  const cred = (fields.get('Credential') ?? '').split('/');
  const signedHeaders = fields.get('SignedHeaders') ?? '';
  const signature = fields.get('Signature') ?? '';
  if (cred.length !== 5 || cred[3] !== 's3' || cred[4] !== 'aws4_request' || !signedHeaders || !/^[0-9a-f]{64}$/.test(signature)) return null;
  const [accessKeyId, scopeDate, region] = cred as [string, string, string];
  if (!accessKeyId || !region) return null;
  const amzDate = req.headers.get('x-amz-date') ?? '';
  const t = amzTime(amzDate);
  if (t === null || amzDate.slice(0, 8) !== scopeDate) return null;
  if (now - t > 15 * 60_000 || t - now > 5 * 60_000) return null;
  const payload = req.headers.get('x-amz-content-sha256') ?? '';
  if (payload !== 'UNSIGNED-PAYLOAD' && !/^[0-9a-f]{64}$/.test(payload) && !(opts.streaming && STREAMING.has(payload))) return null;
  const headers = canonicalHeaders(req, signedHeaders, ['host', 'x-amz-date', 'x-amz-content-sha256']);
  if (headers === null) return null;
  const canonical = [req.method, url.pathname || '/', canonicalQuery(q), headers, signedHeaders, payload].join('\n');
  const scope = `${scopeDate}/${region}/s3/aws4_request`;
  return {
    accessKeyId, region, payload, signedHeaders: signedHeaders.split(';'), presigned: false, scopeDate, amzDate, signature,
    stringToSign: `AWS4-HMAC-SHA256\n${amzDate}\n${scope}\n${sha256Hex(canonical)}`,
  };
}

function parsePresigned(req: Request, url: URL, now: number): SigV4Request | null {
  const q = url.searchParams;
  for (const k of ['X-Amz-Algorithm', 'X-Amz-Credential', 'X-Amz-Date', 'X-Amz-Expires', 'X-Amz-SignedHeaders', 'X-Amz-Signature']) {
    if (q.getAll(k).length !== 1) return null;
  }
  if (q.get('X-Amz-Algorithm') !== 'AWS4-HMAC-SHA256') return null;
  const cred = q.get('X-Amz-Credential')!.split('/');
  const signature = q.get('X-Amz-Signature')!;
  const signedHeaders = q.get('X-Amz-SignedHeaders')!;
  if (cred.length !== 5 || cred[3] !== 's3' || cred[4] !== 'aws4_request' || !/^[0-9a-f]{64}$/.test(signature)) return null;
  const [accessKeyId, scopeDate, region] = cred as [string, string, string];
  if (!accessKeyId || !region) return null;
  const amzDate = q.get('X-Amz-Date')!;
  const t = amzTime(amzDate);
  if (t === null || amzDate.slice(0, 8) !== scopeDate) return null;
  const expires = q.get('X-Amz-Expires')!;
  if (!/^\d{1,7}$/.test(expires) || +expires < 1 || +expires > PRESIGN_MAX_S) return null;
  if (t - now > 5 * 60_000 || now > t + +expires * 1000) return null;
  const headers = canonicalHeaders(req, signedHeaders, ['host']);
  if (headers === null) return null;
  // A presigned URL signs no body (whoever holds it may send any), unless it
  // names one: X-Amz-Content-Sha256 (S3 SDKs put UNSIGNED-PAYLOAD there) as a
  // hex sha256 is the payload hash it was signed with, and the body is checked
  // against it (verifiedBody).
  const named = q.getAll('X-Amz-Content-Sha256');
  if (named.length > 1 || (named.length === 1 && named[0] !== 'UNSIGNED-PAYLOAD' && !/^[0-9a-f]{64}$/.test(named[0]!))) return null;
  const payload = named[0] ?? 'UNSIGNED-PAYLOAD';
  const canonical = [req.method, url.pathname || '/', canonicalQuery(q, 'X-Amz-Signature'), headers, signedHeaders, payload].join('\n');
  const scope = `${scopeDate}/${region}/s3/aws4_request`;
  return {
    accessKeyId, region, payload, presigned: true, scopeDate, amzDate, signature,
    stringToSign: `AWS4-HMAC-SHA256\n${amzDate}\n${scope}\n${sha256Hex(canonical)}`,
  };
}

/** The signing key when `secret` produced the request's signature, else null. */
export function signingKeyIfValid(p: SigV4Request, secret: string): Buffer | null {
  let k = hmac('AWS4' + secret, p.scopeDate);
  k = hmac(k, p.region); k = hmac(k, 's3'); k = hmac(k, 'aws4_request');
  const want = Buffer.from(hmac(k, p.stringToSign).toString('hex'));
  const got = Buffer.from(p.signature);
  return want.length === got.length && timingSafeEqual(want, got) ? k : null;
}

export class SigV4BodyError extends Error {
  constructor(readonly code: 'XAmzContentSHA256Mismatch' | 'BadDigest' | 'SignatureDoesNotMatch' | 'IncompleteBody' | 'InvalidRequest' | 'InvalidDigest', message: string) {
    super(message);
    this.name = 'SigV4BodyError';
  }
}

/**
 * A flexible checksum the request carries: its algorithm, and its value (a
 * header's, or a trailer's once the body has ended). `presetEmpty`: a
 * presigned URL's query value that is the digest of no bytes, which S3 SDKs
 * sign by default (the JavaScript SDK from 3.729 computes it over the empty
 * body it has when presigning); it holds only when the body is empty.
 */
type DeclaredChecksum = { algo: ChecksumAlgo; value: () => string | undefined; presetEmpty?: boolean };

/** The digest of no bytes, per algorithm. */
const EMPTY_DIGEST = (algo: ChecksumAlgo) => checksummer(algo).digest();

/**
 * The x-amz-checksum-<algo> a request declares, as a header or (x-amz-trailer)
 * an aws-chunked trailer; null for none, or for an algorithm this server does
 * not compute (crc64nvme: not checked, not stored). Two at once, or a header
 * value that is not the algorithm's digest, is refused.
 */
function declaredChecksum(req: Request, trailers: Map<string, string>, presigned: boolean): DeclaredChecksum | null {
  const found: DeclaredChecksum[] = [];
  let named = 0;
  // A presigned URL carries its checksum in the query (the SDK hoists the
  // header there, and the signature covers it): the same declaration.
  const query: Array<[string, string]> = presigned ? [...new URL(req.url).searchParams].filter(([k]) => k.toLowerCase() === k && k.startsWith('x-amz-checksum-')) : [];
  const fromQuery = new Set(query);
  for (const entry of [...req.headers, ...query]) {
    const [k, v] = entry;
    const m = /^x-amz-checksum-([a-z0-9]+)$/.exec(k);
    if (!m || m[1] === 'mode' || m[1] === 'type' || m[1] === 'algorithm') continue;
    named++;
    const algo = m[1]!;
    if (!isChecksumAlgo(algo)) continue;
    const value = v.trim();
    if (!checksumShapeOk(algo, value)) throw new SigV4BodyError('InvalidDigest', `x-amz-checksum-${algo} is not a base64 ${algo} digest`);
    found.push({ algo, value: () => value, presetEmpty: fromQuery.has(entry) && value === EMPTY_DIGEST(algo) });
  }
  const t = req.headers.get('x-amz-trailer')?.trim().toLowerCase();
  const m = t ? /^x-amz-checksum-([a-z0-9]+)$/.exec(t) : null;
  if (t && m) {
    named++;
    const algo = m[1]!;
    if (isChecksumAlgo(algo)) found.push({ algo, value: () => trailers.get(t) });
  }
  if (named > 1) throw new SigV4BodyError('InvalidRequest', 'Expecting a single x-amz-checksum- header. Multiple checksum Types are not allowed.');
  return found[0] ?? null;
}

/**
 * The request body as the bytes its signature covers, and their length when
 * the request says it (Content-Length, or x-amz-decoded-content-length for an
 * aws-chunked body). A signed sha256, a Content-MD5 and an x-amz-checksum-*
 * (a header, or an aws-chunked trailer) are checked as the bytes pass; a
 * mismatch errors the stream with a SigV4BodyError, and the last chunk is
 * held back until they match, so nothing reading it can take an altered body
 * for a whole one. `checksum()` is the declared checksum, once the body has
 * ended and matched it; `algo`, its algorithm, is known before the body is read.
 */
export function verifiedBody(req: Request, p: SigV4Request, signingKey: Buffer): { body: ReadableStream<Uint8Array>; length: number | null; algo: ChecksumAlgo | null; checksum: () => { algo: ChecksumAlgo; value: string } | null } {
  const raw = req.body ?? new ReadableStream<Uint8Array>({ start(c) { c.close(); } });
  const md5 = req.headers.get('content-md5')?.trim() ?? null;
  if (md5 !== null && !/^[A-Za-z0-9+/]{22}==$/.test(md5)) throw new SigV4BodyError('InvalidDigest', 'The Content-MD5 you specified is not valid.');
  const trailers = new Map<string, string>();
  const declared = declaredChecksum(req, trailers, p.presigned);
  let verified: { algo: ChecksumAlgo; value: string } | null = null;
  const ck = declared ? { d: declared, done: (value: string) => { verified = { algo: declared.algo, value }; } } : null;
  const checksum = () => verified;
  const algo = declared?.algo ?? null;
  if (STREAMING.has(p.payload)) {
    const decoded = req.headers.get('x-amz-decoded-content-length');
    const length = decoded !== null && /^\d+$/.test(decoded) ? Number(decoded) : null;
    if (length === null) throw new SigV4BodyError('InvalidRequest', 'an aws-chunked body needs x-amz-decoded-content-length');
    const signed = p.payload !== STREAMING_UNSIGNED_TRAILER;
    return { body: checkDigests(unchunk(raw, signed ? { key: signingKey, p } : null, length, trailers), null, md5, length, ck), length, algo, checksum };
  }
  const cl = req.headers.get('content-length');
  const length = cl !== null && /^\d+$/.test(cl) ? Number(cl) : null;
  return { body: checkDigests(raw, /^[0-9a-f]{64}$/.test(p.payload) ? p.payload : null, md5, length, ck), length, algo, checksum };
}

function checkDigests(src: ReadableStream<Uint8Array>, sha256: string | null, md5b64: string | null, length: number | null, ck: { d: DeclaredChecksum; done: (v: string) => void } | null): ReadableStream<Uint8Array> {
  if (sha256 === null && md5b64 === null && length === null && ck === null) return src;
  // A digest is known only once the last byte is in, and by then a consumer
  // that counts bytes (a fetch sending Content-Length of them) has every one
  // it was promised and treats the body as whole, error or not. So the last
  // chunk is held back until the digests match: a body that fails reaches its
  // consumer short, and nothing that writes it can finish.
  if (length === 0 && sha256 !== null && sha256 !== EMPTY_SHA256) {
    return new ReadableStream({ start(c) { c.error(new SigV4BodyError('XAmzContentSHA256Mismatch', 'the body does not match x-amz-content-sha256')); } });
  }
  const sh = sha256 !== null ? createHash('sha256') : null;
  const mh = md5b64 !== null ? createHash('md5') : null;
  const cs = ck ? checksummer(ck.d.algo) : null;
  let n = 0;
  let held: Uint8Array | null = null;
  return src.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, ctl) {
      if (!chunk.byteLength) return;
      n += chunk.byteLength;
      if (length !== null && n > length) throw new SigV4BodyError('InvalidRequest', 'the body is longer than its declared length');
      sh?.update(chunk); mh?.update(chunk); cs?.update(chunk);
      if (held) ctl.enqueue(held);
      held = chunk;
    },
    flush(ctl) {
      if (length !== null && n !== length) throw new SigV4BodyError('IncompleteBody', `the body ended after ${n} of ${length} bytes`);
      if (sh && sh.digest('hex') !== sha256) throw new SigV4BodyError('XAmzContentSHA256Mismatch', 'the body does not match x-amz-content-sha256');
      if (mh && mh.digest('base64') !== md5b64) throw new SigV4BodyError('BadDigest', 'The Content-MD5 you specified did not match what was received.');
      if (cs && ck) {
        const want = ck.d.value();
        if (want === undefined) throw new SigV4BodyError('IncompleteBody', `the body ended without the x-amz-checksum-${ck.d.algo} trailer it named`);
        if (!checksumShapeOk(ck.d.algo, want)) throw new SigV4BodyError('InvalidDigest', `x-amz-checksum-${ck.d.algo} is not a base64 ${ck.d.algo} digest`);
        const got = cs.digest();
        // The SDK's preset empty-body digest on a presigned URL, under a body
        // that is not empty: no checksum was declared for these bytes. S3
        // answers 200 for it, and so must this; nothing is kept for it. A
        // header, a trailer, or any other query value is held to the bytes.
        if (got !== want && ck.d.presetEmpty && n > 0) { if (held) ctl.enqueue(held); return; }
        if (got !== want) throw new SigV4BodyError('BadDigest', `The ${ck.d.algo.toUpperCase()} you specified did not match the calculated checksum.`);
        ck.done(got);
      }
      if (held) ctl.enqueue(held);
    },
  }));
}

/**
 * The largest aws-chunked chunk taken: a chunk is held whole until its
 * signature is checked. SDKs send 8 KiB to 1 MiB (the aws CLI and boto3
 * 1 MiB; Go and minio clients 64 KiB; Java 128 KiB).
 */
const CHUNK_MAX_BYTES = 16 * 1024 * 1024;
/** The longest aws-chunked header or trailer line looked for. */
const LINE_MAX_BYTES = 8192;

/**
 * aws-chunked, unframed: `<hex size>[;chunk-signature=<sig>]\r\n<bytes>\r\n`
 * until a zero-size chunk, then optional trailer lines and a blank line. With
 * `signed`, every chunk's signature is checked against the chain that starts
 * at the request's own signature. The trailer (a checksum the client computed)
 * is read into `trailers`, and its checksum is recomputed over the bytes
 * (checkDigests), never trusted. A trailer's own x-amz-trailer-signature is not
 * checked: the bytes are bound by the chunk signatures, and the checksum is
 * the bytes' own.
 */
function unchunk(src: ReadableStream<Uint8Array>, signed: { key: Buffer; p: SigV4Request } | null, decodedLength: number, trailers: Map<string, string>): ReadableStream<Uint8Array> {
  const reader = src.getReader();
  // What is read and not yet taken, as the reads delivered it: each byte is
  // copied once, into the line or chunk it belongs to. (Joining every read
  // onto one buffer copied the whole chunk so far on each read: quadratic.)
  const pieces: Uint8Array[] = [];
  let avail = 0;
  let prevSig = signed?.p.signature ?? '';
  let total = 0;
  let finished = false;
  const scope = signed ? `${signed.p.scopeDate}/${signed.p.region}/s3/aws4_request` : '';
  const ended = () => new SigV4BodyError('IncompleteBody', 'the aws-chunked body ended early');
  const more = async (): Promise<boolean> => {
    const { done, value } = await reader.read();
    if (done) return false;
    if (value.byteLength) { pieces.push(value); avail += value.byteLength; }
    return true;
  };
  /** The next `n` buffered bytes, removed from the buffer. */
  const consume = (n: number): Uint8Array => {
    const out = new Uint8Array(n);
    let o = 0, i = 0;
    while (o < n) {
      const p = pieces[i]!;
      const k = Math.min(p.byteLength, n - o);
      out.set(k === p.byteLength ? p : p.subarray(0, k), o);
      o += k;
      if (k < p.byteLength) { pieces[i] = p.subarray(k); break; }
      i++;
    }
    pieces.splice(0, i);
    avail -= n;
    return out;
  };
  const line = async (): Promise<string> => {
    // The pieces before index i (o bytes) hold no newline.
    let i = 0, o = 0;
    for (;;) {
      for (; i < pieces.length; i++) {
        const j = pieces[i]!.indexOf(10);
        if (j >= 0) {
          const l = consume(o + j + 1);
          if (o + j === 0 || l[o + j - 1] !== 13) throw new SigV4BodyError('InvalidRequest', 'malformed aws-chunked framing');
          return new TextDecoder().decode(l.subarray(0, o + j - 1));
        }
        o += pieces[i]!.byteLength;
        if (o > LINE_MAX_BYTES) throw new SigV4BodyError('InvalidRequest', 'an aws-chunked header line is too long');
      }
      if (!(await more())) throw ended();
    }
  };
  const take = async (n: number): Promise<Uint8Array> => {
    while (avail < n) if (!(await more())) throw ended();
    return consume(n);
  };
  return new ReadableStream<Uint8Array>({
    async pull(ctl) {
      try {
        if (finished) { ctl.close(); return; }
        const head = await line();
        const m = /^([0-9a-fA-F]{1,16})(?:;chunk-signature=([0-9a-f]{64}))?$/.exec(head);
        if (!m) throw new SigV4BodyError('InvalidRequest', 'malformed aws-chunked chunk header');
        const size = parseInt(m[1]!, 16);
        if (size > CHUNK_MAX_BYTES) throw new SigV4BodyError('InvalidRequest', 'an aws-chunked chunk is too large');
        const data = await take(size);
        if (signed) {
          if (!m[2]) throw new SigV4BodyError('SignatureDoesNotMatch', 'an aws-chunked chunk has no signature');
          const sts = `AWS4-HMAC-SHA256-PAYLOAD\n${signed.p.amzDate}\n${scope}\n${prevSig}\n${EMPTY_SHA256}\n${sha256Hex(data)}`;
          const want = Buffer.from(hmac(signed.key, sts).toString('hex'));
          if (!timingSafeEqual(want, Buffer.from(m[2]))) throw new SigV4BodyError('SignatureDoesNotMatch', 'an aws-chunked chunk signature does not match');
          prevSig = m[2];
        }
        if (size === 0) {
          // Trailer lines until the blank one (or the end of the body).
          for (;;) {
            if (avail === 0 && !(await more())) break;
            const l = await line();
            if (l === '') break;
            const c = l.indexOf(':');
            if (c > 0 && trailers.size < 8) trailers.set(l.slice(0, c).trim().toLowerCase(), l.slice(c + 1).trim());
          }
          if (total !== decodedLength) throw new SigV4BodyError('IncompleteBody', `the body ended after ${total} of ${decodedLength} bytes`);
          finished = true;
          ctl.close();
          return;
        }
        if ((await line()) !== '') throw new SigV4BodyError('InvalidRequest', 'malformed aws-chunked framing');
        total += size;
        if (total > decodedLength) throw new SigV4BodyError('InvalidRequest', 'the body is longer than x-amz-decoded-content-length');
        ctl.enqueue(data);
      } catch (e) {
        ctl.error(e);
        reader.cancel().catch(() => {});
      }
    },
    cancel(reason) { return reader.cancel(reason); },
  });
}
