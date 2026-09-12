// THE CACHE API, 1:1 WITH CLOUDFLARE'S.
//
// `caches` is undefined in celld (measured with a probe Worker), so this
// provides it. The parts that matter are the refusals: Cloudflare's cache.put
// THROWS for things that must not be cached, and a version that quietly accepts
// them produces a cache that serves one user's Set-Cookie to another.
//
//   • a non-GET request                    -> TypeError
//   • a 206 Partial Content response       -> TypeError
//   • `Vary: *`                            -> TypeError
//   • a response carrying Set-Cookie       -> TypeError, unless the response
//                                             says Cache-Control: private=Set-Cookie
//
// `match` returns UNDEFINED for a miss, not null — `if (res)` works either way,
// but code that compares against null does not.
const NOT_CACHEABLE_STATUS = new Set([206]);

const enc = new TextEncoder();
const b64 = {
  from: (u8) => { let s = ""; for (const b of u8) s += String.fromCharCode(b); return btoa(s); },
  to: (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0)),
};

const asRequest = (input) => (typeof input === "string" ? new Request(input) : input);

/** Cloudflare keys the cache on the request URL. Method is checked, not keyed. */
const keyFor = (request) => new URL(request.url).toString();

/** Freshness from Cache-Control, then Expires. Absent means "no expiry of its own". */
function expiryOf(headers, now) {
  const cc = headers.get("cache-control") ?? "";
  const sMaxAge = /s-maxage=(\d+)/i.exec(cc);
  const maxAge = /(?:^|[,\s])max-age=(\d+)/i.exec(cc);
  // s-maxage wins for a shared cache, which is what this is.
  const seconds = sMaxAge ? Number(sMaxAge[1]) : maxAge ? Number(maxAge[1]) : null;
  if (seconds !== null) return now + seconds * 1000;
  const expires = headers.get("expires");
  if (expires) {
    const at = Date.parse(expires);
    if (!Number.isNaN(at)) return at;
  }
  return null;
}

function cacheFor(ns, name) {
  const stub = () => ns.get(ns.idFromName(`cache:${name}`));
  const call = async (path, body) => {
    // No `/cache` prefix here: the runtime's scoped namespace adds the store
    // kind, exactly as it does for KV and queues. Spelling it twice routed to
    // /cache/cache/match, which PlatinumStore answered with a 404.
    const res = await stub().fetch(`http://cache${path}`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
    });
    if (!res.ok) throw new Error(`cache ${path}: ${res.status}`);
    return await res.json();
  };

  return {
    async put(request, response) {
      const req = asRequest(request);
      // The refusals, in Cloudflare's order and with its reasons.
      if (req.method !== "GET") throw new TypeError("Cannot cache response for non-GET request.");
      if (NOT_CACHEABLE_STATUS.has(response.status)) throw new TypeError("Cannot cache response to a range request (206).");
      if ((response.headers.get("vary") ?? "").trim() === "*") throw new TypeError("Cannot cache response with Vary: *.");
      const cc = response.headers.get("cache-control") ?? "";
      if (response.headers.has("set-cookie") && !/private=.*set-cookie/i.test(cc)) {
        throw new TypeError("Cannot cache response with Set-Cookie header.");
      }
      // What a shared cache may not keep. Cloudflare stores neither: put
      // resolves and the next match misses. `private=Set-Cookie` is not
      // `private` — the lookahead keeps the exemption above intact.
      if (/(?:^|[,\s])(?:no-store|private)(?=$|[,\s])/i.test(cc)) return;

      const bytes = new Uint8Array(await response.clone().arrayBuffer());
      // Set-Cookie only reaches here under private=Set-Cookie, and Cloudflare
      // strips it on the way in: the body is everyone's, the cookie was not.
      const headers = [...response.headers.entries()].filter(([k]) => k.toLowerCase() !== "set-cookie");
      const now = Date.now();
      await call("/put", {
        key: keyFor(req),
        status: response.status,
        statusText: response.statusText,
        headers: JSON.stringify(headers),
        body: b64.from(bytes),
        expiresAt: expiryOf(response.headers, now),
        now,
      });
    },

    async match(request, options = {}) {
      const req = asRequest(request);
      // Cloudflare only matches GET unless ignoreMethod is set.
      if (req.method !== "GET" && !options.ignoreMethod) return undefined;
      const r = await call("/match", { key: keyFor(req), now: Date.now() });
      if (!r.hit) return undefined;
      const headers = new Headers(JSON.parse(r.entry.headers));
      // Age is what tells a downstream cache how long this has been held, and
      // Cloudflare adds it on the way out. Seconds, floored.
      headers.set("age", String(Math.max(0, Math.floor((Date.now() - r.entry.stored_at) / 1000))));
      return new Response(b64.to(r.entry.body), {
        status: r.entry.status,
        statusText: r.entry.status_text ?? "",
        headers,
      });
    },

    async delete(request, options = {}) {
      const req = asRequest(request);
      if (req.method !== "GET" && !options.ignoreMethod) return false;
      return (await call("/delete", { key: keyFor(req) })).deleted;
    },
  };
}

/** The `caches` global: a default cache plus named ones, as Cloudflare exposes it. */
export function makeCaches(ns) {
  const named = new Map();
  return {
    default: cacheFor(ns, "default"),
    async open(name) {
      if (typeof name !== "string" || name === "") throw new TypeError("Cache name must be a non-empty string");
      // "default" is reserved in Cloudflare — caches.open("default") is an error
      // there, because the default cache is reached as caches.default.
      if (name === "default") throw new TypeError('"default" is a reserved cache name; use caches.default');
      if (!named.has(name)) named.set(name, cacheFor(ns, `named:${name}`));
      return named.get(name);
    },
  };
}
