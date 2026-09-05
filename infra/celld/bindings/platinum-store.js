// ONE DURABLE OBJECT CLASS FOR EVERY KV NAMESPACE, QUEUE AND CACHE.
//
// Not three classes, and this is a deploy-time constraint rather than a
// preference: celld's `migrations` are a contract, and a new class needs a new
// migration tag. Three classes would make "add a KV namespace" a schema
// migration for the user. One class with many named objects — which is what
// idFromName is for — makes it a config line.
//
// The object's NAME carries which store it is: `kv:sessions`, `queue:jobs`,
// `cache:default`. Two stores of different kinds can never collide, because a
// Durable Object name is its identity and these are different names, so they
// are different objects with different SQLite.
import { CacheStore } from "./cache-store.js";
import { KVStore } from "./kv-store.js";
import { QueueStore } from "./queue-store.js";

export class PlatinumStore {
  constructor(state, env) {
    this.state = state;
    this.env = env;
    // Constructed lazily: an object that is only ever a KV namespace should not
    // pay for a queue's tables, and celld charges for what a cell writes.
    this.impl = null;
  }

  kind(pathname) {
    // The first segment of the path names the store kind, because a Durable
    // Object does not get to see its own name in celld and the caller does.
    return pathname.split("/")[1] ?? "";
  }

  forKind(kind) {
    if (this.impl?.kind === kind) return this.impl.store;
    const Class = kind === "kv" ? KVStore : kind === "queue" ? QueueStore : kind === "cache" ? CacheStore : null;
    if (!Class) return null;
    // SELF is forwarded because a queue reaches its consumer through it.
    this.impl = { kind, store: new Class(this.state, this.env) };
    return this.impl.store;
  }

  async fetch(req) {
    const url = new URL(req.url);
    const kind = this.kind(url.pathname);
    const store = this.forKind(kind);
    if (!store) return new Response(`unknown store kind: ${kind}`, { status: 404 });
    // The kind prefix is stripped before the store sees it, so each store keeps
    // the routes it was written with and knows nothing about this dispatch.
    const inner = new Request(
      `${url.origin}${url.pathname.slice(kind.length + 1)}${url.search}`,
      { method: req.method, headers: req.headers, body: req.method === "POST" ? await req.text() : undefined },
    );
    return await store.fetch(inner);
  }

  async alarm() {
    // Only a queue arms alarms. Reconstructed on wake because a Durable Object
    // that was evicted comes back with no memory of which kind it was.
    const q = new QueueStore(this.state, this.env);
    await q.alarm();
  }
}
