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
    const cell = new URL(req.url).searchParams.get("c") ?? "default";
    return env.COUNTER.get(env.COUNTER.idFromName(cell)).fetch(req);
  },
};
