// AN R2 BUCKET, 1:1 WITH CLOUDFLARE'S, OVER S3.
//
// R2 is object storage, and object storage on Platinum is S3 — the same bucket
// celld writes its cells to. So this is a real S3 client written for a Worker:
// SigV4 with crypto.subtle, no SDK, no Node built-ins.
//
// The R2 API is not the S3 API, and the differences are the whole job:
//
//   • a missing object is NULL, not a 404 exception. Code that does
//     `const o = await bucket.get(k); if (!o) ...` is the normal shape, and a
//     throwing get breaks every caller of it
//   • get() returns an R2ObjectBody with body/text/json/arrayBuffer; head()
//     returns an R2Object with NO body. Same metadata, different object
//   • `uploaded` is a Date; `etag` is unquoted and `httpEtag` is quoted. Both
//     exist because both get used, and mixing them up breaks If-None-Match
//   • customMetadata rides as x-amz-meta-*; httpMetadata is the real HTTP
//     headers (contentType, contentLanguage, contentDisposition,
//     contentEncoding, cacheControl, cacheExpiry)
//   • list() returns `truncated` and `delimitedPrefixes`, not S3's
//     IsTruncated/CommonPrefixes
import { signRequest } from "./sigv4.js";

const enc = new TextEncoder();
const dec = new TextDecoder();

/** R2's httpMetadata field names, and the HTTP headers they are. */
const HTTP_META = [
  ["contentType", "content-type"],
  ["contentLanguage", "content-language"],
  ["contentDisposition", "content-disposition"],
  ["contentEncoding", "content-encoding"],
  ["cacheControl", "cache-control"],
];

const unquote = (etag) => String(etag ?? "").replace(/^(W\/)?"|"$/g, "");

function httpMetaFromHeaders(headers) {
  const meta = {};
  for (const [field, header] of HTTP_META) {
    const v = headers.get(header);
    if (v) meta[field] = v;
  }
  const exp = headers.get("expires");
  if (exp) meta.cacheExpiry = new Date(exp);
  return meta;
}

function customMetaFromHeaders(headers) {
  const meta = {};
  for (const [k, v] of headers.entries()) {
    if (k.toLowerCase().startsWith("x-amz-meta-")) meta[k.slice("x-amz-meta-".length)] = v;
  }
  return meta;
}

/** The common half of R2Object; `get` adds a body on top of it. */
function makeObject(key, headers, extra = {}) {
  const etag = unquote(headers.get("etag"));
  // Getters are carried separately so they survive as getters — see the note
  // where they are applied below.
  const accessors = {};
  const spreadable = {};
  for (const name of Object.keys(extra)) {
    const desc = Object.getOwnPropertyDescriptor(extra, name);
    if (desc.get || desc.set) accessors[name] = desc; else spreadable[name] = desc.value;
  }
  const obj = {
    key,
    version: headers.get("x-amz-version-id") ?? etag,
    size: Number(headers.get("content-length") ?? extra.size ?? 0),
    etag,
    // Quoted, because this is the one that goes back out in a header.
    httpEtag: `"${etag}"`,
    uploaded: new Date(headers.get("last-modified") ?? Date.now()),
    httpMetadata: httpMetaFromHeaders(headers),
    customMetadata: customMetaFromHeaders(headers),
    checksums: {},
    /** Write this object's httpMetadata into a Headers, as R2 does. */
    writeHttpMetadata(target) {
      for (const [field, header] of HTTP_META) {
        if (this.httpMetadata[field]) target.set(header, this.httpMetadata[field]);
      }
      if (this.httpMetadata.cacheExpiry) target.set("expires", this.httpMetadata.cacheExpiry.toUTCString());
    },
    ...spreadable,
  };
  // ACCESSORS ARE DEFINED, NOT SPREAD.
  //
  // Spreading an object EVALUATES its getters, so `get bodyUsed()` would become
  // a static `false` captured at construction and never change. That is the
  // second time this exact trap has bitten in this repo — HTMLRewriter's
  // `element.removed` was the first — and both times the symptom was a property
  // that reads plausibly and never updates.
  for (const [name, desc] of Object.entries(accessors)) Object.defineProperty(obj, name, desc);
  return obj;
}

/**
 * S3 answers an error as XML, and the status alone is misleading.
 *
 * A 403 reads as "bad credentials", which sent an investigation the wrong way
 * for two cycles: the real cause was RequestTimeTooSkewed — the host clock and
 * the storage node's clock had drifted, so every SigV4 signature was rejected.
 * The suite failed on an unrelated later claim and the cause was invisible.
 */
function s3Error(status, body) {
  const code = /<Code>([^<]+)<\/Code>/.exec(body)?.[1];
  const message = /<Message>([^<]+)<\/Message>/.exec(body)?.[1];
  const readable = message === undefined ? undefined : unescapeXml(message);
  if (!code) return `${status} ${String(body).slice(0, 200)}`;
  const hint = code === "RequestTimeTooSkewed"
    ? " — the signing clock and the storage node's clock have drifted apart"
    : code === "SignatureDoesNotMatch" ? " — the secret key does not match" : "";
  return `${status} ${code}: ${readable ?? ""}${hint}`;
}

/**
 * XML character references, because a key is not the text between the tags.
 *
 * S3 answers list() in XML, so a key containing `&`, `<`, `>`, `'`, `"` or a
 * newline arrives escaped: `a&b.txt` is `<Key>a&amp;b.txt</Key>`. Returning the
 * raw text hands back a key that is not the key, and the pattern every caller
 * writes —
 *
 *     for (const o of (await bucket.list()).objects) await bucket.get(o.key)
 *
 * — then gets null for exactly those objects, silently. Measured against MinIO:
 * of eight keys put, four came back unusable.
 *
 * One pass, not a chain of replaces: `&amp;lt;` is the literal text `&lt;` and
 * must decode to `&lt;`, which decoding `&amp;` first and `&lt;` second would
 * turn into `<`.
 */
const XML_ENTITY = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };
const unescapeXml = (s) => String(s).replace(
  /&(?:#(\d+)|#[xX]([0-9a-fA-F]+)|(amp|lt|gt|quot|apos));/g,
  (whole, dec, hex, name) => {
    if (dec !== undefined) return String.fromCodePoint(Number(dec));
    if (hex !== undefined) return String.fromCodePoint(parseInt(hex, 16));
    return XML_ENTITY[name] ?? whole;
  });

const textOf = (xml, tag) => {
  const m = new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`).exec(xml);
  return m ? unescapeXml(m[1]) : null;
};
const allOf = (xml, tag) => [...xml.matchAll(new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`, "g"))].map((m) => m[1]);

/**
 * Build an R2Bucket over an S3-compatible endpoint.
 *
 * On Platinum the credentials come from the same PT_S3_* configuration the rest
 * of the platform uses, so an R2 binding and a cell's own storage are the same
 * bucket with the same policy.
 */
export function r2Bucket({ endpoint, bucket, accessKeyId, secretAccessKey, sessionToken, region = "us-east-1" }) {
  const base = String(endpoint).replace(/\/+$/, "");
  const objectUrl = (key) => `${base}/${bucket}/${key.split("/").map(encodeURIComponent).join("/")}`;

  async function call(method, url, { headers = {}, body } = {}) {
    const signed = await signRequest({ method, url, headers, body, accessKeyId, secretAccessKey, sessionToken, region });
    return await fetch(url, { method, headers: signed, body });
  }

  async function toBytes(value) {
    if (value === null || value === undefined) return new Uint8Array(0);
    if (typeof value === "string") return enc.encode(value);
    if (value instanceof ArrayBuffer) return new Uint8Array(value);
    if (ArrayBuffer.isView(value)) return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
    if (typeof value.arrayBuffer === "function") return new Uint8Array(await value.arrayBuffer());
    if (typeof value.getReader === "function") {
      // BUFFERED, NOT STREAMED, and deliberately so: SigV4 hashes the payload,
      // and a stream cannot be hashed without consuming it. Streaming uploads
      // need chunked signing, which is a different protocol — pretending to
      // stream while buffering underneath would be the dishonest version.
      const chunks = [];
      const reader = value.getReader();
      for (;;) { const { done, value: c } = await reader.read(); if (done) break; chunks.push(c); }
      const total = chunks.reduce((n, c) => n + c.length, 0);
      const flat = new Uint8Array(total);
      let at = 0;
      for (const c of chunks) { flat.set(c, at); at += c.length; }
      return flat;
    }
    throw new TypeError("R2 put() value must be a string, ArrayBuffer, view, Blob or ReadableStream");
  }

  return {
    async head(key) {
      const res = await call("HEAD", objectUrl(key));
      if (res.status === 404) return null;
      // HEAD has no body to parse, so the status is all there is — but a GET or
      // PUT right after it will say why.
      if (!res.ok) throw new Error(`R2 head ${key}: ${res.status}`);
      return makeObject(key, res.headers);
    },

    async get(key, options = {}) {
      const headers = {};
      // R2's onlyIf maps onto conditional GET. A caller using it expects null
      // for "condition failed", not a 412 thrown at them.
      const only = options.onlyIf;
      if (only) {
        if (only.etagMatches) headers["if-match"] = `"${unquote(only.etagMatches)}"`;
        if (only.etagDoesNotMatch) headers["if-none-match"] = `"${unquote(only.etagDoesNotMatch)}"`;
        if (only.uploadedBefore) headers["if-unmodified-since"] = new Date(only.uploadedBefore).toUTCString();
        if (only.uploadedAfter) headers["if-modified-since"] = new Date(only.uploadedAfter).toUTCString();
      }
      if (options.range) {
        const r = options.range;
        headers.range = r.suffix !== undefined
          ? `bytes=-${r.suffix}`
          : `bytes=${r.offset ?? 0}-${r.length !== undefined ? (r.offset ?? 0) + r.length - 1 : ""}`;
      }
      const res = await call("GET", objectUrl(key), { headers });
      if (res.status === 404) return null;
      // 304 and 412 are "the precondition said no", which R2 reports by
      // returning an object with no body rather than by throwing.
      if (res.status === 304 || res.status === 412) return makeObject(key, res.headers);
      if (!res.ok) throw new Error(`R2 get ${key}: ${s3Error(res.status, await res.text())}`);
      const bytes = new Uint8Array(await res.arrayBuffer());
      // A BODY IS READ ONCE, as R2ObjectBody's is.
      //
      // This returned a fresh copy on every call and left bodyUsed permanently
      // false — MORE PERMISSIVE THAN PRODUCTION. `await obj.text()` followed by
      // `await obj.json()` worked here and throws on Cloudflare, so code could
      // pass locally and fail in the only place that matters. Same shape as a
      // lenient atob or a re-readable SQL cursor: the local environment forgives
      // something the real one does not.
      let used = false;
      const consume = (how) => {
        if (used) throw new TypeError(`Body has already been used. It can only be used once. Use tee() first. (${how})`);
        used = true;
        return bytes;
      };
      const stream = new ReadableStream({ start(c) { c.enqueue(bytes); c.close(); } });
      return makeObject(key, res.headers, {
        size: bytes.length,
        // Accessing `.body` does not consume it; reading the stream does, and a
        // stream can only be read once on its own account.
        get body() { return stream; },
        get bodyUsed() { return used; },
        async arrayBuffer() { return consume("arrayBuffer").slice().buffer; },
        async text() { return dec.decode(consume("text")); },
        async json() { return JSON.parse(dec.decode(consume("json"))); },
        async blob() { return new Blob([consume("blob")]); },
      });
    },

    async put(key, value, options = {}) {
      const bytes = await toBytes(value);
      const headers = {};
      for (const [field, header] of HTTP_META) {
        if (options.httpMetadata?.[field]) headers[header] = options.httpMetadata[field];
      }
      if (options.httpMetadata?.cacheExpiry) headers.expires = new Date(options.httpMetadata.cacheExpiry).toUTCString();
      for (const [k, v] of Object.entries(options.customMetadata ?? {})) headers[`x-amz-meta-${k}`] = String(v);
      headers["content-length"] = String(bytes.length);

      const res = await call("PUT", objectUrl(key), { headers, body: bytes });
      if (res.status === 412) return null; // onlyIf failed, as R2 reports it
      if (!res.ok) throw new Error(`R2 put ${key}: ${s3Error(res.status, await res.text())}`);
      return makeObject(key, res.headers, {
        size: bytes.length,
        uploaded: new Date(),
        httpMetadata: options.httpMetadata ?? {},
        customMetadata: options.customMetadata ?? {},
      });
    },

    async delete(keys) {
      // R2 takes a key OR an array; S3's batch delete is a signed POST with an
      // XML body, and doing them one at a time is both simpler and correct.
      for (const key of Array.isArray(keys) ? keys : [keys]) {
        const res = await call("DELETE", objectUrl(key));
        if (!res.ok && res.status !== 404) throw new Error(`R2 delete ${key}: ${s3Error(res.status, await res.text())}`);
      }
    },

    async list(options = {}) {
      const u = new URL(`${base}/${bucket}`);
      u.searchParams.set("list-type", "2");
      if (options.prefix) u.searchParams.set("prefix", options.prefix);
      if (options.delimiter) u.searchParams.set("delimiter", options.delimiter);
      if (options.cursor) u.searchParams.set("continuation-token", options.cursor);
      u.searchParams.set("max-keys", String(options.limit ?? 1000));

      const res = await call("GET", u.toString());
      if (!res.ok) throw new Error(`R2 list: ${s3Error(res.status, await res.text())}`);
      const xml = await res.text();

      const objects = allOf(xml, "Contents").map((c) => {
        const key = textOf(c, "Key");
        const etag = unquote(textOf(c, "ETag"));
        return {
          key,
          version: etag,
          size: Number(textOf(c, "Size") ?? 0),
          etag,
          httpEtag: `"${etag}"`,
          uploaded: new Date(textOf(c, "LastModified") ?? Date.now()),
          httpMetadata: {},
          customMetadata: {},
          checksums: {},
          writeHttpMetadata() {},
        };
      });

      const truncated = textOf(xml, "IsTruncated") === "true";
      const cursor = textOf(xml, "NextContinuationToken");
      // R2's names, not S3's: `truncated` and `delimitedPrefixes`, and the
      // cursor absent rather than null when the listing is complete.
      return {
        objects,
        truncated,
        ...(truncated && cursor ? { cursor } : {}),
        delimitedPrefixes: allOf(xml, "CommonPrefixes").map((p) => textOf(p, "Prefix")).filter(Boolean),
      };
    },
  };
}
