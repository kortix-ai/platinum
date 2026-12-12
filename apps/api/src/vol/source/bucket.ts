// A customer's bucket, over the S3 API: list, head, get, put. Path-style
// addressing and SigV4 header signing (aws4fetch, already used for presigned
// URLs in s3.ts). Every request goes through `transport`, which in
// production is pinnedFetch: https only, the endpoint resolved and checked
// against the blocked address ranges on every request, the vetted address
// dialed, and no redirect ever followed.
//
// The endpoint may carry a path (providers.ts): a request goes to
// <endpoint>/<bucket>/<key>, and SigV4 signs that whole path, as an S3 API
// served under a path verifies it.
//
// Errors carry a public code (source_access_denied, source_bucket_not_found,
// source_object_gone, source_unreachable, ...) and a message built here, never from the response
// body: an S3 error document can echo the access key id back.

import { AwsV4Signer } from 'aws4fetch';
import { EgressRefused, pinnedFetch, type PinnedInit } from '../../net/publicEgress';
import { SourceError, type SourceKeys, type SourceSpec } from './providers';

export type Transport = (url: string, init: PinnedInit) => Promise<Response>;

export type ListedObject = { key: string; etag: string; size: number; lastModified: Date | null };
export type HeadResult = {
  etag: string; size: number; lastModified: Date | null; meta: Record<string, string>;
  contentType?: string | null; contentDisposition?: string | null;
};

/** Object metadata an export writes, so a restarted export can tell its own copy. */
export const META_FILE_MTIME = 'pt-file-mtime';

/** A list response is small XML (1000 keys); anything far larger is not one. */
const MAX_LIST_BODY_BYTES = 8 * 1024 * 1024;
const REQUEST_TIMEOUT_MS = 30_000;
/** A single GET/PUT of one object streams for at most this long. */
const TRANSFER_TIMEOUT_MS = 15 * 60_000;

const unquote = (s: string | null | undefined) => (s ?? '').trim().replace(/^W\//, '').replace(/^"|"$/g, '');

function xmlText(s: string): string {
  return s.replace(/&(lt|gt|amp|quot|apos|#(\d+)|#x([0-9a-fA-F]+));/g, (_m, n: string, d?: string, h?: string) => {
    if (d) return String.fromCodePoint(Number(d));
    if (h) return String.fromCodePoint(parseInt(h, 16));
    return ({ lt: '<', gt: '>', amp: '&', quot: '"', apos: "'" } as Record<string, string>)[n] ?? '';
  });
}
const tag = (xml: string, name: string): string | null => {
  const m = xml.match(new RegExp(`<${name}>([\\s\\S]*?)</${name}>`));
  return m ? m[1]! : null;
};

/** Parse one ListObjectsV2 page. Exported for tests. */
export function parseListPage(xml: string): { objects: ListedObject[]; next: string | null } {
  const urlEncoded = (tag(xml, 'EncodingType') ?? '').trim() === 'url';
  const objects: ListedObject[] = [];
  for (const m of xml.matchAll(/<Contents>([\s\S]*?)<\/Contents>/g)) {
    const block = m[1]!;
    const rawKey = tag(block, 'Key');
    if (rawKey === null) continue;
    let key = xmlText(rawKey);
    if (urlEncoded) {
      try { key = decodeURIComponent(key.replace(/\+/g, '%20')); } catch { continue; }
    }
    const lm = tag(block, 'LastModified');
    const t = lm ? Date.parse(lm.trim()) : NaN;
    objects.push({
      key, etag: unquote(xmlText(tag(block, 'ETag') ?? '')), size: Number(tag(block, 'Size') ?? 0),
      lastModified: Number.isFinite(t) ? new Date(t) : null,
    });
  }
  const truncated = (tag(xml, 'IsTruncated') ?? '').trim() === 'true';
  const token = tag(xml, 'NextContinuationToken');
  return { objects, next: truncated && token ? xmlText(token) : null };
}

/** The public error for an S3 answer that is not a success. */
export function bucketError(status: number, code: string | null): SourceError {
  if (status >= 300 && status < 400) {
    return new SourceError(502, 'source_unreachable', 'the endpoint redirected the request; check the region or endpoint (redirects are not followed)');
  }
  switch (code) {
    case 'AccessDenied': case 'InvalidAccessKeyId': case 'SignatureDoesNotMatch': case 'InvalidToken':
    case 'ExpiredToken': case 'AccountProblem': case 'AllAccessDisabled': case 'InvalidSecurity':
      return new SourceError(403, 'source_access_denied', 'the bucket refused these keys: check the access key, the secret and the bucket policy');
    case 'NoSuchBucket':
      return new SourceError(404, 'source_bucket_not_found', 'no bucket of that name at this endpoint');
    case 'NoSuchKey':
      return new SourceError(404, 'source_object_gone', 'the object is gone from the bucket (deleted or expired since it was listed)');
    case 'InvalidArgument':
      return new SourceError(400, 'source_bad_argument', 'the bucket refused an argument of the request');
    case 'AuthorizationHeaderMalformed': case 'PermanentRedirect': case 'IllegalLocationConstraintException':
      return new SourceError(400, 'source_unreachable', 'the bucket is in another region: set the region it was created in');
  }
  if (status === 401 || status === 403) return new SourceError(403, 'source_access_denied', 'the bucket refused these keys: check the access key, the secret and the bucket policy');
  if (status === 404) return new SourceError(404, 'source_bucket_not_found', 'no bucket of that name at this endpoint');
  return new SourceError(502, 'source_unreachable', `the bucket answered ${status}`);
}

async function readCapped(res: Response, max: number): Promise<string> {
  const reader = res.body?.getReader();
  if (!reader) return '';
  const parts: Uint8Array[] = [];
  let n = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    n += value.byteLength;
    if (n > max) { await reader.cancel().catch(() => {}); throw new SourceError(502, 'source_unreachable', 'the bucket sent a listing far larger than one page'); }
    parts.push(value);
  }
  return Buffer.concat(parts).toString('utf8');
}

async function errorCode(res: Response): Promise<string | null> {
  let code: string | null = null;
  try { code = tag(await readCapped(res, 64 * 1024), 'Code'); } catch { /* the status is enough */ }
  return code ? code.trim() : null;
}

async function errorOf(res: Response): Promise<SourceError> {
  return bucketError(res.status, await errorCode(res));
}

/** A transport failure, in public words; the address and keys are never in it. */
export function transportError(e: unknown): SourceError {
  if (e instanceof SourceError) return e;
  if (e instanceof EgressRefused) {
    return e.reason === 'unresolvable'
      ? new SourceError(502, 'source_unreachable', 'the endpoint does not resolve')
      : new SourceError(400, 'source_endpoint_not_allowed', e.reason === 'bad_url' ? e.message : 'the endpoint is not on the public internet');
  }
  const name = String((e as any)?.name ?? '');
  const code = String((e as any)?.code ?? '');
  if (name === 'TimeoutError' || name === 'AbortError') return new SourceError(504, 'source_unreachable', 'the bucket did not answer in time');
  if (/CERT|TLS|SSL/i.test(code)) return new SourceError(502, 'source_unreachable', 'the endpoint\'s TLS certificate is not valid for its name');
  return new SourceError(502, 'source_unreachable', 'the endpoint could not be reached');
}

export class BucketClient {
  constructor(private spec: Pick<SourceSpec, 'endpoint' | 'region' | 'bucket'>, private keys: SourceKeys, private transport: Transport = pinnedFetch) {}

  private objectUrl(key?: string): URL {
    const enc = (k: string) => k.split('/').map((s) => encodeURIComponent(s)).join('/');
    return new URL(`${this.spec.endpoint}/${encodeURIComponent(this.spec.bucket)}${key === undefined ? '' : `/${enc(key)}`}`);
  }

  private async send(method: string, url: URL, headers: Record<string, string>, body?: ReadableStream<Uint8Array> | Uint8Array, timeoutMs = REQUEST_TIMEOUT_MS): Promise<Response> {
    const signed = await new AwsV4Signer({
      method, url: url.toString(), headers, service: 's3', region: this.spec.region,
      accessKeyId: this.keys.accessKeyId, secretAccessKey: this.keys.secretAccessKey,
      ...(this.keys.sessionToken ? { sessionToken: this.keys.sessionToken } : {}),
    }).sign();
    try {
      return await this.transport(signed.url.toString(), { method, headers: signed.headers, body, timeoutMs });
    } catch (e) {
      throw transportError(e);
    }
  }

  /**
   * One page of keys under `prefix`, in key order: after `token` (a
   * continuation token), else after `startAfter` (a key), else from the start.
   */
  async list(prefix: string, token: string | null, maxKeys = 1000, startAfter?: string | null): Promise<{ objects: ListedObject[]; next: string | null }> {
    const u = this.objectUrl();
    u.searchParams.set('list-type', '2');
    u.searchParams.set('encoding-type', 'url');
    u.searchParams.set('max-keys', String(maxKeys));
    if (prefix) u.searchParams.set('prefix', prefix);
    if (token) u.searchParams.set('continuation-token', token);
    else if (startAfter) u.searchParams.set('start-after', startAfter);
    const res = await this.send('GET', u, {});
    if (!res.ok) throw await errorOf(res);
    return parseListPage(await readCapped(res, MAX_LIST_BODY_BYTES));
  }

  /** The object's state, or null when there is none. */
  async head(key: string): Promise<HeadResult | null> {
    const res = await this.send('HEAD', this.objectUrl(key), {});
    if (res.status === 404) return null;
    if (!res.ok) throw bucketError(res.status, null);
    const meta: Record<string, string> = {};
    res.headers.forEach((v, k) => { if (k.toLowerCase().startsWith('x-amz-meta-')) meta[k.toLowerCase().slice(11)] = v; });
    const lm = Date.parse(res.headers.get('last-modified') ?? '');
    return { etag: unquote(res.headers.get('etag')), size: Number(res.headers.get('content-length') ?? 0), lastModified: Number.isFinite(lm) ? new Date(lm) : null, meta,
      contentType: res.headers.get('content-type'), contentDisposition: res.headers.get('content-disposition') };
  }

  /**
   * The object's bytes, streamed. `ifMatch` pins the version: an object
   * replaced since it was listed answers 412 (SourceError 'source_changed').
   * An object deleted since (a lifecycle rule expired it) is
   * 'source_object_gone', not a missing bucket: the run reports that key and
   * goes on.
   */
  async get(key: string, opts: { ifMatch?: string; range?: [number, number] } = {}): Promise<Response> {
    const h: Record<string, string> = {};
    if (opts.ifMatch) h['if-match'] = `"${opts.ifMatch}"`;
    if (opts.range) h.range = `bytes=${opts.range[0]}-${opts.range[1]}`;
    const res = await this.send('GET', this.objectUrl(key), h, undefined, TRANSFER_TIMEOUT_MS);
    if (res.status === 412) { await res.body?.cancel().catch(() => {}); throw new SourceError(409, 'source_changed', 'the object changed while it was copied'); }
    if (!res.ok) {
      const code = await errorCode(res);
      // A 404 on a key is the key's, unless the answer says it is the bucket.
      throw bucketError(res.status, res.status === 404 && code !== 'NoSuchBucket' ? 'NoSuchKey' : code);
    }
    return res;
  }

  /**
   * Write one object. `ifNoneMatch` creates it only where none exists;
   * `ifMatch` replaces only that version. A refused precondition is
   * SourceError 'source_changed' and nothing was written.
   */
  async put(key: string, body: ReadableStream<Uint8Array> | Uint8Array, opts: { size: number; ifMatch?: string; ifNoneMatch?: boolean; meta?: Record<string, string> }): Promise<{ etag: string }> {
    const h: Record<string, string> = { 'content-length': String(opts.size), 'content-type': 'application/octet-stream' };
    if (opts.ifMatch) h['if-match'] = `"${opts.ifMatch}"`;
    if (opts.ifNoneMatch) h['if-none-match'] = '*';
    for (const [k, v] of Object.entries(opts.meta ?? {})) h[`x-amz-meta-${k}`] = v;
    const res = await this.send('PUT', this.objectUrl(key), h, body, TRANSFER_TIMEOUT_MS);
    if (res.status === 412 || res.status === 409) { await res.body?.cancel().catch(() => {}); throw new SourceError(409, 'source_changed', 'the object changed in the bucket'); }
    if (!res.ok) throw await errorOf(res);
    await res.body?.cancel().catch(() => {});
    return { etag: unquote(res.headers.get('etag')) };
  }

  /** Test connection: the keys may list under the prefix. */
  async probe(prefix: string): Promise<{ sampleCount: number; truncated: boolean }> {
    const page = await this.list(prefix, null, 10);
    return { sampleCount: page.objects.length, truncated: page.next !== null };
  }
}
