// THE DURABLE OBJECT BEHIND A KV NAMESPACE.
//
// celld gives us Durable Objects with SQLite and refuses `kv_namespaces`
// outright, so KV is not something to wait for — it is something to build on
// the primitive that is already there.
//
// ONE DURABLE OBJECT PER NAMESPACE, deliberately. Sharding by key hash would
// scale further, but `list` has to return keys in order across the whole
// namespace, and merging ordered pages from N shards on every call costs more
// than it buys at the sizes a self-hosted fleet sees. The consequence is worth
// stating plainly: this is STRONGLY consistent where Cloudflare's KV is
// eventually consistent, and it does not have Cloudflare's edge cache. Reads
// are correct rather than fast-everywhere.
const TABLE = `CREATE TABLE IF NOT EXISTS kv (
  key        TEXT PRIMARY KEY,
  value      BLOB,
  binary     INTEGER DEFAULT 0,
  metadata   TEXT,
  expires_at INTEGER
)`;

/** The first string that sorts after every string starting with `prefix`, or null when there is none. */
export function prefixEnd(prefix) {
  const cps = [...prefix];
  for (let i = cps.length - 1; i >= 0; i--) {
    const cp = cps[i].codePointAt(0);
    if (cp === 0x10ffff) continue; // already the maximum: carry into the character before it
    // U+D800..U+DFFF are surrogates and never appear on their own in text.
    const next = cp + 1 >= 0xd800 && cp + 1 <= 0xdfff ? 0xe000 : cp + 1;
    return cps.slice(0, i).join("") + String.fromCodePoint(next);
  }
  return null; // an empty prefix, or one that is all U+10FFFF: nothing bounds it above
}

/** The four shapes of the listing query, spelled out rather than concatenated. */
function listQuery(bounded, paged) {
  const where = ["key >= ?", ...(bounded ? ["key < ?"] : []), ...(paged ? ["key > ?"] : [])].join(" AND ");
  return [`SELECT key, expires_at, metadata FROM kv WHERE ${where} ORDER BY key LIMIT ?`];
}

export class KVStore {
  constructor(state, env) {
    this.state = state;
    this.env = env;
    this.sql = state.storage.sql;
    this.ready = false;
  }

  init() {
    if (this.ready) return;
    this.sql.exec(TABLE);
    this.sql.exec("CREATE INDEX IF NOT EXISTS kv_expires ON kv(expires_at)");
    this.ready = true;
  }

  /** Expired keys are invisible immediately and swept lazily, as Cloudflare's are. */
  sweep(now) {
    this.sql.exec("DELETE FROM kv WHERE expires_at IS NOT NULL AND expires_at <= ?", now);
  }

  async fetch(req) {
    this.init();
    const url = new URL(req.url);
    const now = Date.now();
    const body = req.method === "POST" ? await req.json() : {};

    if (url.pathname === "/get") {
      this.sweep(now);
      // Bulk get is one round trip in Cloudflare too; doing it key-by-key here
      // would make the bulk form slower than the loop it replaces.
      const keys = body.keys ?? [];
      const out = {};
      for (const k of keys) {
        const rows = [...this.sql.exec("SELECT value, binary, metadata FROM kv WHERE key = ?", k)];
        out[k] = rows.length
          ? { value: rows[0].value, binary: !!rows[0].binary, metadata: rows[0].metadata ?? null }
          : null;
      }
      return Response.json({ values: out });
    }

    if (url.pathname === "/put") {
      this.sql.exec(
        "INSERT OR REPLACE INTO kv(key, value, binary, metadata, expires_at) VALUES (?, ?, ?, ?, ?)",
        body.key, body.value, body.binary ? 1 : 0, body.metadata ?? null, body.expiresAt ?? null,
      );
      return Response.json({ ok: true });
    }

    if (url.pathname === "/delete") {
      this.sql.exec("DELETE FROM kv WHERE key = ?", body.key);
      return Response.json({ ok: true });
    }

    if (url.pathname === "/list") {
      this.sweep(now);
      const prefix = body.prefix ?? "";
      const limit = body.limit;
      // The cursor is the last key of the previous page. Cloudflare's is opaque
      // and so is this one to the caller — it is base64 at the shim — but
      // keying on the last name is what makes a page boundary stable when keys
      // are inserted or deleted between calls.
      const after = body.after ?? null;
      // The upper bound of the prefix range, and the reason it is computed
      // rather than written as `prefix + "\uffff"`.
      //
      // SQLite compares TEXT as UTF-8 bytes. In UTF-8 the order of bytes is the
      // order of code points, and U+FFFF is not the largest one — every astral
      // character is above it. So `key < prefix + "\uffff"` silently drops any
      // key whose next character is an emoji, or anything else outside the BMP.
      // Measured: six keys put under one prefix, four listed. `list()` with no
      // prefix returned all six, so the data was there and only the prefix
      // listing lost it.
      //
      // It reads as correct in JS, which is why it survived: JS compares UTF-16
      // code units, where "a\u{1F30D}" < "a\uffff" is true. SQLite disagrees.
      //
      // Incrementing the last code point gives the first string that sorts after
      // every extension of the prefix — exactly, for any prefix.
      const end = prefixEnd(prefix);
      const rows = [...this.sql.exec(
        ...listQuery(end !== null, after !== null),
        ...[prefix, ...(end === null ? [] : [end]), ...(after === null ? [] : [after]), limit + 1],
      )];
      const complete = rows.length <= limit;
      const page = complete ? rows : rows.slice(0, limit);
      return Response.json({
        keys: page.map((r) => ({
          name: r.key,
          expiration: r.expires_at ? Math.floor(r.expires_at / 1000) : undefined,
          metadata: r.metadata ?? undefined,
        })),
        complete,
        last: page.length ? page[page.length - 1].key : null,
      });
    }

    return new Response("not found", { status: 404 });
  }
}
