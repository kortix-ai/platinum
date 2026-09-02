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

    if (url.pathname === "/rewrite") {
      // HTMLRewriter, used exactly as it is on Cloudflare — a global, no import.
      const page = new Response('<html><body><h1>Old</h1><a href="/x">go</a></body></html>',
        { headers: { "content-type": "text/html" } });
      return new HTMLRewriter()
        .on("h1", { element(el) { el.setInnerContent("New"); } })
        .on("a", { element(el) { el.setAttribute("rel", "noopener"); } })
        .transform(page);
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
