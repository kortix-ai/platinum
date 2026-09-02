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
      const rows = [...this.sql.exec(
        after === null
          ? "SELECT key, expires_at, metadata FROM kv WHERE key >= ? AND key < ? ORDER BY key LIMIT ?"
          : "SELECT key, expires_at, metadata FROM kv WHERE key >= ? AND key < ? AND key > ? ORDER BY key LIMIT ?",
        ...(after === null
          ? [prefix, `${prefix}￿`, limit + 1]
          : [prefix, `${prefix}￿`, after, limit + 1]),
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
