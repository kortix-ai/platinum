// The smallest thing that exercises what a cell IS: a named isolate with a
// private SQLite database whose writes must survive the node that made them.
export class Counter {
  constructor(state) { this.state = state; }
  async fetch(req) {
    const url = new URL(req.url);
    if (url.pathname === "/inc") {
      // blockConcurrencyWhile: the input gate is released across an await on
      // anything that is not storage, which is the trap documented in
      // infra/celld/README.md. Held here so N concurrent increments give N.
      let n = 0;
      await this.state.blockConcurrencyWhile(async () => {
        n = (await this.state.storage.get("n")) ?? 0;
        n += 1;
        await this.state.storage.put("n", n);
      });
      return Response.json({ n });
    }
    return Response.json({ n: (await this.state.storage.get("n")) ?? 0 });
  }
}
export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    // EGRESS. A pi worker's whole job is calling a model gateway, so "can a
    // cell reach the network at all" is not a detail — it is the difference
    // between a harness and a demo. Reports the outcome rather than throwing,
    // because a DENIED egress is a legitimate answer worth seeing.
    if (url.pathname === "/egress") {
      const target = url.searchParams.get("u") ?? "https://example.com/";
      const t0 = Date.now();
      try {
        const r = await fetch(target, { method: "GET" });
        return Response.json({ ok: true, status: r.status, ms: Date.now() - t0 });
      } catch (e) {
        return Response.json({ ok: false, error: String(e), ms: Date.now() - t0 });
      }
    }
    const cell = url.searchParams.get("c") ?? "default";
    return env.COUNTER.get(env.COUNTER.idFromName(cell)).fetch(req);
  },
};
