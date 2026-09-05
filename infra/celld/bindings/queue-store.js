// THE DURABLE OBJECT BEHIND A QUEUE.
//
// A queue is storage with an access pattern and a clock, which is exactly what
// a Durable Object with SQLite and alarms is. celld refuses `queues` in a
// Wrangler config; it does not refuse the primitive the whole thing is built
// out of.
//
// DELIVERY IS ALARM-DRIVEN, not request-driven, and that is the point. A send
// returns as soon as the row is committed; the batch that carries it out is a
// separate, durable wake-up. If the node dies between the two, the row is still
// there and the next alarm picks it up — which is the property that makes a
// queue a queue rather than a slower function call.
import { DELIVERY_HEADER, deliveryToken } from "./queue.js";

const TABLE = `CREATE TABLE IF NOT EXISTS q (
  id           TEXT PRIMARY KEY,
  body         TEXT,
  content_type TEXT,
  visible_at   INTEGER,
  attempts     INTEGER DEFAULT 0,
  created_at   INTEGER,
  leased_until INTEGER
)`;

export class QueueStore {
  constructor(state, env) {
    this.state = state;
    this.env = env;
    this.sql = state.storage.sql;
    this.ready = false;
  }

  init() {
    if (this.ready) return;
    this.sql.exec(TABLE);
    this.sql.exec("CREATE INDEX IF NOT EXISTS q_visible ON q(visible_at)");
    this.sql.exec("CREATE TABLE IF NOT EXISTS qmeta (k TEXT PRIMARY KEY, v TEXT)");
    this.ready = true;
  }

  /** The Worker itself, reached through the service binding the build generates. */
  self() {
    const s = this.env.__PT_SELF ?? this.env.SELF;
    if (!s) throw new Error("queue delivery needs a service binding to the Worker (__PT_SELF)");
    return s;
  }

  cfg(key, fallback) {
    const rows = [...this.sql.exec("SELECT v FROM qmeta WHERE k = ?", key)];
    return rows.length ? JSON.parse(rows[0].v) : fallback;
  }

  setCfg(key, value) {
    this.sql.exec("INSERT OR REPLACE INTO qmeta(k, v) VALUES (?, ?)", key, JSON.stringify(value));
  }

  /** Wake when the next message becomes visible, and no sooner. */
  async rearm() {
    const rows = [...this.sql.exec("SELECT MIN(visible_at) AS at FROM q")];
    const at = rows.length ? rows[0].at : null;
    if (at === null || at === undefined) return;
    const current = await this.state.storage.getAlarm();
    // Never push an alarm later than one already set: a message due in a second
    // must not be delayed because a later one was just enqueued.
    if (current === null || current === undefined || at < current) await this.state.storage.setAlarm(at);
  }

  async fetch(req) {
    this.init();
    const url = new URL(req.url);
    const body = req.method === "POST" ? await req.json() : {};
    const now = Date.now();

    if (url.pathname === "/send") {
      for (const m of body.messages ?? []) {
        this.sql.exec(
          "INSERT INTO q(id, body, content_type, visible_at, attempts, created_at) VALUES (?, ?, ?, ?, 0, ?)",
          m.id, m.body, m.contentType, now + (m.delaySeconds ?? 0) * 1000, now,
        );
      }
      if (body.config) this.setCfg("config", body.config);
      await this.rearm();
      return Response.json({ ok: true, queued: (body.messages ?? []).length });
    }

    // Deliver one batch. Separate from the alarm so a test — or an operator —
    // can drive it without waiting on a clock.
    if (url.pathname === "/deliver") {
      return Response.json(await this.deliver(body.now ?? now));
    }

    if (url.pathname === "/peek") {
      return Response.json({
        depth: this.sql.exec("SELECT COUNT(*) AS n FROM q").toArray?.()?.[0]?.n
          ?? [...this.sql.exec("SELECT COUNT(*) AS n FROM q")][0].n,
        messages: [...this.sql.exec("SELECT id, body, attempts, visible_at FROM q ORDER BY visible_at, created_at")],
        dead: [...this.sql.exec("SELECT v FROM qmeta WHERE k LIKE 'dead:%'")].map((r) => JSON.parse(r.v)),
      });
    }

    return new Response("not found", { status: 404 });
  }

  async alarm() {
    this.init();
    await this.deliver(Date.now());
    await this.rearm();
  }

  async deliver(now) {
    const config = this.cfg("config", {});
    const maxBatch = config.maxBatchSize ?? 10;
    const maxRetries = config.maxRetries ?? 3;
    const name = config.name ?? "default";
    // Cloudflare's `retry_delay`: how long a retried message stays invisible when
    // the consumer gave no delay of its own — a thrown batch, or retry() bare.
    const defaultDelay = config.retryDelaySeconds ?? 0;

    const due = [...this.sql.exec(
      "SELECT id, body, content_type, attempts, created_at FROM q WHERE visible_at <= ? ORDER BY visible_at, created_at LIMIT ?",
      now, maxBatch,
    )];
    if (due.length === 0) return { delivered: 0 };

    // ATTEMPTS IS INCREMENTED BEFORE DELIVERY, so a consumer that never returns
    // — a crash, a timeout — still counts as an attempt. Counting on success
    // would let a message that kills the consumer be retried forever.
    for (const m of due) {
      this.sql.exec("UPDATE q SET attempts = attempts + 1, visible_at = ? WHERE id = ?", now + 60_000, m.id);
    }

    const batch = {
      queue: name,
      messages: due.map((m) => ({
        id: m.id,
        timestamp: new Date(m.created_at).toISOString(),
        body: m.body,
        contentType: m.content_type,
        attempts: m.attempts + 1,
      })),
    };

    let outcome;
    try {
      const res = await this.self().fetch("http://queue/__queue", {
        method: "POST", headers: { "content-type": "application/json", [DELIVERY_HEADER]: (await deliveryToken(this.env)) ?? "" }, body: JSON.stringify(batch),
      });
      outcome = res.ok ? await res.json() : { threw: `consumer returned ${res.status}` };
    } catch (e) {
      outcome = { threw: String(e?.message ?? e) };
    }

    // CLOUDFLARE'S RULE: a consumer that returns normally implicitly ACKS every
    // message it did not explicitly retry. A consumer that THROWS retries every
    // message it did not explicitly ack. Getting this backwards turns a crash
    // into silent data loss.
    const acked = new Set(outcome.acked ?? []);
    const retried = new Map((outcome.retried ?? []).map((r) => [r.id, r.delaySeconds ?? defaultDelay]));
    const threw = !!outcome.threw;

    let dead = 0;
    for (const m of due) {
      const explicitlyRetried = retried.has(m.id);
      const explicitlyAcked = acked.has(m.id);
      const keep = explicitlyRetried || (threw && !explicitlyAcked);
      if (!keep) { this.sql.exec("DELETE FROM q WHERE id = ?", m.id); continue; }
      const attempts = m.attempts + 1;
      if (attempts >= maxRetries) {
        // Out of attempts. Recorded rather than dropped, so "where did my
        // message go" has an answer.
        this.setCfg(`dead:${m.id}`, { id: m.id, body: m.body, attempts, reason: outcome.threw ?? "max retries" });
        this.sql.exec("DELETE FROM q WHERE id = ?", m.id);
        dead++;
        continue;
      }
      const delay = (explicitlyRetried ? retried.get(m.id) : defaultDelay) * 1000;
      this.sql.exec("UPDATE q SET visible_at = ? WHERE id = ?", now + delay, m.id);
    }
    await this.rearm();
    return { delivered: due.length, dead, threw: outcome.threw ?? null };
  }
}
