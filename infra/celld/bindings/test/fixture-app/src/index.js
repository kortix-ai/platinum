// A STOCK CLOUDFLARE WORKER. No Platinum imports, no shims — it uses env.SESSIONS,
// env.MEDIA, env.ORDERS and caches exactly as it would on Cloudflare.

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);

    if (url.pathname === "/session") {
      await env.SESSIONS.put("u1", JSON.stringify({ cart: 3 }), { metadata: { region: "eu" } });
      const { value, metadata } = await env.SESSIONS.getWithMetadata("u1", "json");
      return Response.json({ shop: env.SHOP_NAME, value, metadata });
    }

    if (url.pathname === "/media") {
      await env.MEDIA.put("logo.txt", "PLATINUM-LOGO");
      const obj = await env.MEDIA.get("logo.txt");
      const missing = await env.MEDIA.get("no-such-object");
      return Response.json({ body: await obj.text(), size: obj.size, missing });
    }

    if (url.pathname === "/order") {
      await env.ORDERS.send({ order: 42 });
      return Response.json({ queued: true });
    }

    if (url.pathname === "/processed") {
      // Read from KV, not from module state: on Cloudflare a queue consumer
      // runs in its own isolate, so anything it wrote to a module-level array
      // is invisible to a fetch handler. This is how a real Worker observes it.
      return Response.json({ processed: (await env.SESSIONS.get("processed", "json")) ?? [] });
    }

    if (url.pathname === "/cached") {
      // Keyed on the incoming query, the way a real Worker keys a cache on the
      // request it is serving. A fixed key would make the second run of a test
      // hit an entry the first one left in the cell's SQLite — which is the
      // cache working correctly and the test being wrong.
      const key = new Request(`https://shop.example/cached?v=${url.searchParams.get("v") ?? "0"}`);
      const hit = await caches.default.match(key);
      if (hit) return new Response(await hit.text(), { headers: { "x-cache": "HIT" } });
      const fresh = new Response("computed once", { headers: { "cache-control": "max-age=300" } });
      await caches.default.put(key, fresh.clone());
      return new Response(await fresh.text(), { headers: { "x-cache": "MISS" } });
    }

    if (url.pathname === "/session-read") {
      // READ ONLY. /session writes and reads in one request, so its value is
      // always fresh and a durability test against it passes even when the
      // store keeps nothing. Separating the write from the read is what makes
      // "it survived the eviction" mean anything.
      const { value, metadata } = await env.SESSIONS.getWithMetadata("u1", "json");
      return Response.json({ value, metadata });
    }

    if (url.pathname === "/twostores") {
      // ONE request, TWO Durable Objects: a KV namespace and a queue. This is
      // ordinary Worker code — read a session, enqueue work for it — and it is
      // what a resident-cell cap below 2 cannot serve.
      const session = await env.SESSIONS.get("u1", "json");
      await env.ORDERS.send({ order: 99 });
      return Response.json({ ok: true, session });
    }

    if (url.pathname === "/evict") {
      // Touch N distinct named caches. Each is its own Durable Object, so on a
      // node with a resident-cell cap this pushes every other store out of
      // memory — which is how a test forces an eviction it can then measure.
      const n = Number(url.searchParams.get("n") ?? 20);
      for (let i = 0; i < n; i++) {
        const c = await caches.open(`evict-${url.searchParams.get("tag") ?? "x"}-${i}`);
        await c.put(new Request(`https://e/${i}`), new Response("x"));
      }
      return Response.json({ touched: n });
    }

    if (url.pathname === "/rewrite") {
      // HTMLRewriter, used exactly as it is on Cloudflare — a global, no import.
      const page = new Response('<html><body><h1>Old</h1><a href="/x">go</a></body></html>',
        { headers: { "content-type": "text/html" } });
      return new HTMLRewriter()
        .on("h1", { element(el) { el.setInnerContent("New"); } })
        .on("a", { element(el) { el.setAttribute("rel", "noopener"); } })
        .transform(page);
    }

    if (url.pathname === "/d1") {
      // D1, exactly as on Cloudflare: prepare().first(). celld implements it natively.
      const row = await env.DB.prepare("SELECT 1 + 1 AS two").first();
      return Response.json({ d1: row?.two === 2 ? "ok" : "wrong", row });
    }
    if (url.pathname === "/env-keys") {
      // What user code can see. The platform's storage credentials must not be here.
      return Response.json({ keys: Object.keys(env).sort() });
    }

    return Response.json({ ok: true, shop: env.SHOP_NAME });
  },

  // A queue consumer, exactly as Cloudflare defines it.
  async queue(batch, env, ctx) {
    const seen = (await env.SESSIONS.get("processed", "json")) ?? [];
    for (const msg of batch.messages) {
      seen.push({ order: msg.body.order, attempts: msg.attempts, queue: batch.queue });
      msg.ack();
    }
    await env.SESSIONS.put("processed", JSON.stringify(seen));
  },
};
