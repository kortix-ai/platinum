// The three CacheService v2 methods GitHub's toolkit calls, in both Twirp
// encodings: JSON (what @actions/cache sends) and protobuf (go-actions-cache,
// BuildKit `type=gha`). Every answer is `{ok:false}` on failure, in whichever
// encoding the request used.
//
// Field numbers are from github.actions.results.api.v1 (cache.proto), as
// compiled into @actions/cache/lib/generated/results/api/v1/cache.js:
//   CreateCacheEntryRequest          1 metadata, 2 key, 3 version
//   CreateCacheEntryResponse         1 ok, 2 signed_upload_url, 3 message
//   FinalizeCacheEntryUploadRequest  1 metadata, 2 key, 3 size_bytes, 4 version
//   FinalizeCacheEntryUploadResponse 1 ok, 2 entry_id, 3 message
//   GetCacheEntryDownloadURLRequest  1 metadata, 2 key, 3 restore_keys, 4 version
//   GetCacheEntryDownloadURLResponse 1 ok, 2 signed_download_url, 3 matched_key

export const SERVICE = 'github.actions.results.api.v1.CacheService';
export const TWIRP_PREFIX = `/twirp/${SERVICE}/`;
export const METHODS = ['CreateCacheEntry', 'FinalizeCacheEntryUpload', 'GetCacheEntryDownloadURL'] as const;
export type Method = (typeof METHODS)[number];
export const isMethod = (m: string): m is Method => (METHODS as readonly string[]).includes(m);

export type CreateReq = { key: string; version: string };
export type CreateRes = { ok: boolean; signedUploadUrl: string; message: string };
export type FinalizeReq = { key: string; version: string; sizeBytes: number };
export type FinalizeRes = { ok: boolean; entryId: string; message: string };
export type GetReq = { key: string; restoreKeys: string[]; version: string };
export type GetRes = { ok: boolean; signedDownloadUrl: string; matchedKey: string };

export type Req = { CreateCacheEntry: CreateReq; FinalizeCacheEntryUpload: FinalizeReq; GetCacheEntryDownloadURL: GetReq };
export type Res = { CreateCacheEntry: CreateRes; FinalizeCacheEntryUpload: FinalizeRes; GetCacheEntryDownloadURL: GetRes };

export type Encoding = 'json' | 'protobuf';
export const encodingOf = (contentType: string | null): Encoding =>
  /protobuf/i.test(contentType ?? '') ? 'protobuf' : 'json';
export const contentTypeOf = (e: Encoding) => (e === 'protobuf' ? 'application/protobuf' : 'application/json');

// ─── protobuf wire format (only what these six messages need) ──────────────

type Field = { no: number; wire: number; varint?: bigint; bytes?: Uint8Array };

function readVarint(buf: Uint8Array, pos: { i: number }): bigint {
  let shift = 0n, out = 0n;
  for (;;) {
    if (pos.i >= buf.length) throw new Error('protobuf: truncated varint');
    const b = buf[pos.i++]!;
    out |= BigInt(b & 0x7f) << shift;
    if ((b & 0x80) === 0) return out;
    shift += 7n;
    if (shift > 70n) throw new Error('protobuf: varint too long');
  }
}

export function decodeFields(buf: Uint8Array): Field[] {
  const out: Field[] = [];
  const pos = { i: 0 };
  while (pos.i < buf.length) {
    const tag = Number(readVarint(buf, pos));
    const no = tag >>> 3, wire = tag & 7;
    if (wire === 0) out.push({ no, wire, varint: readVarint(buf, pos) });
    else if (wire === 2) {
      const len = Number(readVarint(buf, pos));
      if (pos.i + len > buf.length) throw new Error('protobuf: truncated field');
      out.push({ no, wire, bytes: buf.subarray(pos.i, pos.i + len) });
      pos.i += len;
    } else if (wire === 1) pos.i += 8;
    else if (wire === 5) pos.i += 4;
    else throw new Error(`protobuf: unsupported wire type ${wire}`);
  }
  return out;
}

function varint(n: bigint): number[] {
  const out: number[] = [];
  let v = BigInt.asUintN(64, n);
  while (v >= 0x80n) { out.push(Number(v & 0x7fn) | 0x80); v >>= 7n; }
  out.push(Number(v));
  return out;
}

const te = new TextEncoder(), td = new TextDecoder();

class Writer {
  parts: number[] = [];
  str(no: number, s: string) {
    if (!s) return this;
    const b = te.encode(s);
    this.parts.push(...varint(BigInt((no << 3) | 2)), ...varint(BigInt(b.length)));
    for (const x of b) this.parts.push(x);
    return this;
  }
  bool(no: number, v: boolean) { if (v) this.parts.push(...varint(BigInt(no << 3)), 1); return this; }
  int(no: number, v: bigint) { if (v) this.parts.push(...varint(BigInt(no << 3)), ...varint(v)); return this; }
  done() { return new Uint8Array(this.parts); }
}

const str = (fs: Field[], no: number) => {
  const f = fs.findLast(f => f.no === no && f.bytes);
  return f ? td.decode(f.bytes) : '';
};
const strs = (fs: Field[], no: number) => fs.filter(f => f.no === no && f.bytes).map(f => td.decode(f.bytes));
const int = (fs: Field[], no: number) => fs.findLast(f => f.no === no && f.varint !== undefined)?.varint ?? 0n;

// ─── requests ──────────────────────────────────────────────────────────────

type J = Record<string, unknown>;
const jstr = (o: J, ...names: string[]) => {
  for (const n of names) if (typeof o[n] === 'string') return o[n] as string;
  return '';
};

export function decodeRequest<M extends Method>(method: M, body: Uint8Array, enc: Encoding): Req[M] {
  if (enc === 'protobuf') {
    const f = decodeFields(body);
    switch (method) {
      case 'CreateCacheEntry': return { key: str(f, 2), version: str(f, 3) } as Req[M];
      case 'FinalizeCacheEntryUpload': return { key: str(f, 2), sizeBytes: Number(int(f, 3)), version: str(f, 4) } as Req[M];
      default: return { key: str(f, 2), restoreKeys: strs(f, 3), version: str(f, 4) } as Req[M];
    }
  }
  const o = (body.length ? JSON.parse(td.decode(body)) : {}) as J;
  if (typeof o !== 'object' || o === null) throw new Error('twirp: body is not an object');
  switch (method) {
    case 'CreateCacheEntry': return { key: jstr(o, 'key'), version: jstr(o, 'version') } as Req[M];
    case 'FinalizeCacheEntryUpload': {
      const s = o.size_bytes ?? o.sizeBytes ?? 0;
      return { key: jstr(o, 'key'), sizeBytes: Number(s), version: jstr(o, 'version') } as Req[M];
    }
    default: {
      const rk = o.restore_keys ?? o.restoreKeys ?? [];
      return {
        key: jstr(o, 'key'), version: jstr(o, 'version'),
        restoreKeys: Array.isArray(rk) ? rk.filter((x): x is string => typeof x === 'string') : [],
      } as Req[M];
    }
  }
}

export function encodeRequest<M extends Method>(method: M, r: Req[M], enc: Encoding): Uint8Array {
  if (enc === 'json') {
    const o: J = { key: r.key, version: r.version };
    if (method === 'FinalizeCacheEntryUpload') o.size_bytes = String((r as FinalizeReq).sizeBytes);
    if (method === 'GetCacheEntryDownloadURL') o.restore_keys = (r as GetReq).restoreKeys;
    return te.encode(JSON.stringify(o));
  }
  const w = new Writer().str(2, r.key);
  if (method === 'CreateCacheEntry') return w.str(3, r.version).done();
  if (method === 'FinalizeCacheEntryUpload') return w.int(3, BigInt((r as FinalizeReq).sizeBytes)).str(4, r.version).done();
  for (const k of (r as GetReq).restoreKeys) w.str(3, k);
  return w.str(4, r.version).done();
}

// ─── responses ─────────────────────────────────────────────────────────────

export function encodeResponse<M extends Method>(method: M, r: Res[M], enc: Encoding): Uint8Array {
  if (enc === 'json') {
    let o: J;
    if (method === 'CreateCacheEntry') {
      const x = r as CreateRes; o = { ok: x.ok, signed_upload_url: x.signedUploadUrl, message: x.message };
    } else if (method === 'FinalizeCacheEntryUpload') {
      const x = r as FinalizeRes; o = { ok: x.ok, entry_id: x.entryId || '0', message: x.message };
    } else {
      const x = r as GetRes; o = { ok: x.ok, signed_download_url: x.signedDownloadUrl, matched_key: x.matchedKey };
    }
    return te.encode(JSON.stringify(o));
  }
  if (method === 'CreateCacheEntry') {
    const x = r as CreateRes; return new Writer().bool(1, x.ok).str(2, x.signedUploadUrl).str(3, x.message).done();
  }
  if (method === 'FinalizeCacheEntryUpload') {
    const x = r as FinalizeRes; return new Writer().bool(1, x.ok).int(2, BigInt(x.entryId || 0)).str(3, x.message).done();
  }
  const x = r as GetRes; return new Writer().bool(1, x.ok).str(2, x.signedDownloadUrl).str(3, x.matchedKey).done();
}

export function decodeResponse<M extends Method>(method: M, body: Uint8Array, enc: Encoding): Res[M] {
  if (enc === 'protobuf') {
    const f = decodeFields(body);
    const ok = int(f, 1) !== 0n;
    if (method === 'CreateCacheEntry') return { ok, signedUploadUrl: str(f, 2), message: str(f, 3) } as Res[M];
    if (method === 'FinalizeCacheEntryUpload') return { ok, entryId: String(int(f, 2)), message: str(f, 3) } as Res[M];
    return { ok, signedDownloadUrl: str(f, 2), matchedKey: str(f, 3) } as Res[M];
  }
  const o = JSON.parse(td.decode(body)) as J;
  const ok = o.ok === true;
  if (method === 'CreateCacheEntry') return { ok, signedUploadUrl: jstr(o, 'signed_upload_url', 'signedUploadUrl'), message: jstr(o, 'message') } as Res[M];
  if (method === 'FinalizeCacheEntryUpload') return { ok, entryId: String(o.entry_id ?? o.entryId ?? '0'), message: jstr(o, 'message') } as Res[M];
  return { ok, signedDownloadUrl: jstr(o, 'signed_download_url', 'signedDownloadUrl'), matchedKey: jstr(o, 'matched_key', 'matchedKey') } as Res[M];
}

/** The degraded answer for every method: a cache miss / a skipped save. */
export function notOk<M extends Method>(method: M, message = ''): Res[M] {
  if (method === 'CreateCacheEntry') return { ok: false, signedUploadUrl: '', message } as Res[M];
  if (method === 'FinalizeCacheEntryUpload') return { ok: false, entryId: '0', message } as Res[M];
  return { ok: false, signedDownloadUrl: '', matchedKey: '' } as Res[M];
}

export function twirpResponse<M extends Method>(method: M, r: Res[M], enc: Encoding, headers: Record<string, string> = {}): Response {
  return new Response(encodeResponse(method, r, enc) as BodyInit, {
    status: 200, headers: { 'content-type': contentTypeOf(enc), ...headers },
  });
}
