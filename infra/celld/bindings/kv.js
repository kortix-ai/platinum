// A KV NAMESPACE, 1:1 WITH CLOUDFLARE'S.
//
// The shape is not approximately Cloudflare's; it is Cloudflare's, including
// the parts that are easy to get subtly wrong and that a "close enough" version
// hides until someone ports real code:
//
//   • get() defaults to "text" and returns NULL for a missing key, never throws
//   • get() takes "json" | "arrayBuffer" | "stream" as a bare string OR as
//     {type}, because both forms are in Cloudflare's own docs and in the wild
//   • getWithMetadata() returns {value, metadata}, both null when absent
//   • the bulk get form returns a MAP, not an object
//   • put() accepts string, ArrayBuffer/view or ReadableStream
//   • expirationTtl is SECONDS and has a 60-second floor; expiration is an
//     absolute UNIX time in seconds. Cloudflare rejects both violations, so
//     this does too — silently accepting a 5-second ttl and never expiring is
//     worse than an error
//   • list() paginates with an opaque cursor and reports list_complete
//
// The limits are Cloudflare's, enforced here rather than discovered in
// production: 512-byte keys, 25 MB values, 1024-byte metadata, 1000-key pages.
const MAX_KEY = 512;
const MAX_VALUE = 25 * 1024 * 1024;
const MAX_METADATA = 1024;
const MAX_LIST = 1000;
const MIN_TTL = 60;

const enc = new TextEncoder();
const dec = new TextDecoder();

const b64 = {
  from: (u8) => { let s = ""; for (const b of u8) s += String.fromCharCode(b); return btoa(s); },
  to: (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0)),
};

function checkKey(key) {
  if (typeof key !== "string" || key === "") throw new TypeError("Key name cannot be empty");
  if (key === "." || key === "..") throw new TypeError('Illegal key name "' + key + '"');
  if (enc.encode(key).length > MAX_KEY) throw new TypeError(`Key name is longer than the limit of ${MAX_KEY} bytes`);
  return key;
}

/** Cloudflare's two spellings of the same argument. `get(k, "json")` and `get(k, {type:"json"})`. */
const typeOf = (options) => (typeof options === "string" ? options : options?.type) ?? "text";

async function toStored(value) {
  if (typeof value === "string") return { value, binary: false };
  if (value instanceof ArrayBuffer) return { value: b64.from(new Uint8Array(value)), binary: true };
  if (ArrayBuffer.isView(value)) return { value: b64.from(new Uint8Array(value.buffer, value.byteOffset, value.byteLength)), binary: true };
  if (value && typeof value.getReader === "function") {
    const chunks = [];
    const reader = value.getReader();
    for (;;) { const { done, value: c } = await reader.read(); if (done) break; chunks.push(c); }
    const total = chunks.reduce((n, c) => n + c.length, 0);
    const flat = new Uint8Array(total);
    let at = 0;
    for (const c of chunks) { flat.set(c, at); at += c.length; }
    return { value: b64.from(flat), binary: true };
  }
  throw new TypeError("KV put() value must be a string, ArrayBuffer, ArrayBufferView or ReadableStream");
}

// Called only with a row that exists: all four call sites read
// `rows[k] ? fromStored(...) : null`, because "the key is missing" is a
// different answer from "the value decoded to null" and the Map has to carry
// both. It used to open with `if (!row) return null` as well, which no path
// could reach — a guard that cannot fire is not a guard, it is a second place
// for the missing-key answer to live and drift.
function fromStored(row, type) {
  const bytes = row.binary ? b64.to(row.value) : null;
  switch (type) {
    case "text": return row.binary ? dec.decode(bytes) : row.value;
    case "json": return JSON.parse(row.binary ? dec.decode(bytes) : row.value);
    case "arrayBuffer": {
      const u8 = row.binary ? bytes : enc.encode(row.value);
      // A copy, not a view onto a larger buffer: handing back the subarray's
      // .buffer would leak neighbouring bytes to the caller.
      return u8.slice().buffer;
    }
    case "stream": {
      const u8 = row.binary ? bytes : enc.encode(row.value);
      return new ReadableStream({ start(c) { c.enqueue(u8); c.close(); } });
    }
    default: throw new TypeError(`Unknown response type. Possible types are "text", "arrayBuffer", "json", and "stream".`);
  }
}

/**
 * Build a KVNamespace over a Durable Object namespace.
 *
 * `ns` is the DO binding, `name` the namespace — so two KV namespaces in one
 * Worker are two Durable Objects and cannot see each other's keys.
 */
export function kvNamespace(ns, name = "default") {
  const stub = () => ns.get(ns.idFromName(`kv:${name}`));
  const call = async (path, body) => {
    const res = await stub().fetch(`http://kv${path}`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
    });
    if (!res.ok) throw new Error(`KV ${path} failed: ${res.status}`);
    return await res.json();
  };

  const getRows = async (keys) => (await call("/get", { keys })).values;

  return {
    async get(key, options) {
      const type = typeOf(options);
      // The bulk form. Cloudflare returns a Map, and a caller that does
      // `result.get(k)` on a plain object gets a TypeError rather than a value.
      if (Array.isArray(key)) {
        if (key.length > 100) throw new TypeError("Bulk get supports a maximum of 100 keys");
        key.forEach(checkKey);
        const rows = await getRows(key);
        const out = new Map();
        for (const k of key) out.set(k, rows[k] ? fromStored(rows[k], type) : null);
        return out;
      }
      checkKey(key);
      const rows = await getRows([key]);
      return rows[key] ? fromStored(rows[key], type) : null;
    },

    async getWithMetadata(key, options) {
      const type = typeOf(options);
      if (Array.isArray(key)) {
        key.forEach(checkKey);
        const rows = await getRows(key);
        const out = new Map();
        for (const k of key) {
          out.set(k, rows[k]
            ? { value: fromStored(rows[k], type), metadata: rows[k].metadata ? JSON.parse(rows[k].metadata) : null }
            : { value: null, metadata: null });
        }
        return out;
      }
      checkKey(key);
      const rows = await getRows([key]);
      const row = rows[key];
      return row
        ? { value: fromStored(row, type), metadata: row.metadata ? JSON.parse(row.metadata) : null }
        : { value: null, metadata: null };
    },

    async put(key, value, options = {}) {
      checkKey(key);
      const stored = await toStored(value);
      const size = stored.binary ? Math.ceil(stored.value.length * 3 / 4) : enc.encode(stored.value).length;
      if (size > MAX_VALUE) throw new TypeError(`Value length of ${size} exceeds limit of ${MAX_VALUE}`);

      let metadata = null;
      if (options.metadata !== undefined && options.metadata !== null) {
        metadata = JSON.stringify(options.metadata);
        if (enc.encode(metadata).length > MAX_METADATA) {
          throw new TypeError(`Metadata length of ${enc.encode(metadata).length} exceeds limit of ${MAX_METADATA}`);
        }
      }

      // SECONDS, both of them, and both validated. A ttl below the floor that
      // is quietly accepted becomes a key that never expires.
      let expiresAt = null;
      if (options.expirationTtl !== undefined) {
        const ttl = Number(options.expirationTtl);
        if (!Number.isFinite(ttl) || ttl < MIN_TTL) {
          throw new TypeError(`Invalid expiration_ttl of ${options.expirationTtl}. Expiration TTL must be at least ${MIN_TTL}.`);
        }
        expiresAt = Date.now() + ttl * 1000;
      } else if (options.expiration !== undefined) {
        const at = Number(options.expiration) * 1000;
        if (!Number.isFinite(at) || at <= Date.now()) {
          throw new TypeError(`Invalid expiration of ${options.expiration}. Please specify integer greater than the current number of seconds since the UNIX epoch.`);
        }
        expiresAt = at;
      }

      await call("/put", { key, value: stored.value, binary: stored.binary, metadata, expiresAt });
    },

    async delete(key) {
      checkKey(key);
      await call("/delete", { key });
    },

    async list(options = {}) {
      const limit = options.limit === undefined ? MAX_LIST : Number(options.limit);
      if (!Number.isFinite(limit) || limit < 1 || limit > MAX_LIST) {
        throw new TypeError(`Invalid limit of ${options.limit}. Please specify an integer between 1 and ${MAX_LIST}.`);
      }
      // The cursor is the last key of the page, base64'd — via UTF-8, not
      // btoa'd directly. btoa takes a byte string, so any key holding a
      // character above U+00FF made it THROW InvalidCharacterError: a listing
      // that paginated over a key with an emoji in it crashed the caller
      // instead of returning a page. Found by listing a prefix range that
      // contained one.
      const after = options.cursor ? dec.decode(b64.to(options.cursor)) : null;
      const r = await call("/list", { prefix: options.prefix ?? "", limit, after });
      const keys = r.keys.map((k) => ({
        name: k.name,
        ...(k.expiration === undefined ? {} : { expiration: k.expiration }),
        ...(k.metadata === undefined ? {} : { metadata: JSON.parse(k.metadata) }),
      }));
      // Cloudflare's shape exactly: list_complete with an underscore, and the
      // cursor ABSENT rather than null when the listing is done.
      return r.complete
        ? { keys, list_complete: true, cacheStatus: null }
        : { keys, list_complete: false, cursor: b64.from(enc.encode(r.last)), cacheStatus: null };
    },
  };
}
