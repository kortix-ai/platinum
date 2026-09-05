// THE DURABLE OBJECT BEHIND THE CACHE API.
//
// `caches` is undefined in celld (measured), and a cache is storage keyed by
// URL with an expiry — which is a Durable Object with SQLite and nothing else.
//
// Bodies are stored base64-encoded because a cached response is bytes, not
// text: a gzipped or image response round-tripped through a string would be
// corrupted in a way that only shows up for some content types.
const TABLE = `CREATE TABLE IF NOT EXISTS entries (
  key        TEXT PRIMARY KEY,
  status     INTEGER,
  status_text TEXT,
  headers    TEXT,
  body       TEXT,
  stored_at  INTEGER,
  expires_at INTEGER
)`;

export class CacheStore {
  constructor(state, env) {
    this.state = state;
    this.env = env;
    this.sql = state.storage.sql;
    this.ready = false;
  }

  init() {
    if (this.ready) return;
    this.sql.exec(TABLE);
    this.ready = true;
  }

  async fetch(req) {
    this.init();
    const url = new URL(req.url);
    const body = await req.json();
    const now = body.now ?? Date.now();

    if (url.pathname === "/match") {
      const rows = [...this.sql.exec("SELECT * FROM entries WHERE key = ?", body.key)];
      if (rows.length === 0) return Response.json({ hit: false });
      const row = rows[0];
      // An expired entry is a MISS and is evicted on the way past. Serving it
      // and letting the caller notice would make every consumer responsible for
      // freshness, which is the job this is doing.
      if (row.expires_at !== null && row.expires_at <= now) {
        this.sql.exec("DELETE FROM entries WHERE key = ?", body.key);
        return Response.json({ hit: false });
      }
      return Response.json({ hit: true, entry: row });
    }

    if (url.pathname === "/put") {
      this.sql.exec(
        "INSERT OR REPLACE INTO entries(key, status, status_text, headers, body, stored_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
        body.key, body.status, body.statusText, body.headers, body.body, now, body.expiresAt ?? null,
      );
      return Response.json({ ok: true });
    }

    if (url.pathname === "/delete") {
      const before = [...this.sql.exec("SELECT COUNT(*) AS n FROM entries WHERE key = ?", body.key)][0].n;
      this.sql.exec("DELETE FROM entries WHERE key = ?", body.key);
      return Response.json({ deleted: before > 0 });
    }

    return new Response("not found", { status: 404 });
  }
}
