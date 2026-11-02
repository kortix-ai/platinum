// The same Worker on Platinum and on Cloudflare, for ../bench.mjs: no binding
// either side lacks, so the numbers compare the platforms, not the code.
//   /v        a response from the Worker alone
//   /r?o=     a read of Durable Object o (its row count)
//   /w?o=     a durable write to o: the reply waits until it is durable
import { DurableObject } from "cloudflare:workers";

export class Obj extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    ctx.storage.sql.exec("CREATE TABLE IF NOT EXISTS log (n INTEGER PRIMARY KEY AUTOINCREMENT)");
  }
  read() { return this.ctx.storage.sql.exec("SELECT count(*) AS n FROM log").one().n; }
  write() {
    this.ctx.storage.sql.exec("INSERT INTO log DEFAULT VALUES");
    return this.read();
  }
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url), o = url.searchParams.get("o") ?? "o";
    switch (url.pathname) {
      case "/v": return new Response("ok");
      case "/r": return new Response(`ok ${await env.OBJ.getByName(o).read()}`);
      case "/w": return new Response(`ok ${await env.OBJ.getByName(o).write()}`);
      default: return new Response("bench: unknown route", { status: 404 });
    }
  },
};
