// THE CACHE API'S REFUSALS ARE THE PRODUCT.
//
// `caches` is undefined in celld (measured with a probe Worker). Providing it is
// easy; providing it correctly means refusing what Cloudflare refuses, because
// a cache that quietly accepts a response carrying Set-Cookie will serve one
// user's session to another. Every throw below is a documented Cloudflare
// behaviour.
// EXPECTED_PASSES is read by test/all.sh. A suite's own tail line catches a
// section that ran and produced nothing; it cannot catch an exit partway
// through, because that skips the tail. This is the other half, and the shell
// suites already declared it — the .mjs ones did not.
// EXPECTED_PASSES=35

import { makeCaches } from "../cache.js";
import { CacheStore } from "../cache-store.js";
import { makeNamespace } from "./do-harness.mjs";
import { watchClaims } from "../../tools/crash-reporter.mjs";

let bad = 0, claims = 0;
const check = watchClaims((n, c, d = "") => { claims++; if (c) console.log(`  ok    ${n}`); else { console.log(`  FAIL  ${n}${d ? `\n          ${d}` : ""}`); bad++; } });
const threw = async (fn) => { try { await fn(); return null; } catch (e) { return String(e?.message ?? e); } };

const ns = makeNamespace(CacheStore);
const caches = makeCaches(ns);
const cache = caches.default;
const req = (u) => new Request(u);

// ── the round trip ──────────────────────────────────────────────────────────
check("a miss is UNDEFINED, not null", (await cache.match(req("https://x/none"))) === undefined);
await cache.put(req("https://x/a"), new Response("body a", { headers: { "cache-control": "max-age=300" } }));
const hit = await cache.match(req("https://x/a"));
check("a stored response comes back", (await hit.text()) === "body a");
check("with its headers", hit.headers.get("cache-control") === "max-age=300");
check("and an Age header, which Cloudflare adds on the way out",
  hit.headers.get("age") !== null && Number(hit.headers.get("age")) >= 0, hit.headers.get("age"));
check("status and statusText survive", hit.status === 200);

// ── the refusals ────────────────────────────────────────────────────────────
check("caching a non-GET request is refused",
  /non-GET/.test(await threw(() => cache.put(new Request("https://x/p", { method: "POST" }), new Response("x"))) ?? ""));
check("a 206 Partial Content is refused",
  /206|range/i.test(await threw(() => cache.put(req("https://x/r"), new Response("x", { status: 206 }))) ?? ""));
check("Vary: * is refused",
  /Vary/.test(await threw(() => cache.put(req("https://x/v"), new Response("x", { headers: { vary: "*" } }))) ?? ""));
check("A RESPONSE CARRYING Set-Cookie IS REFUSED — this one leaks sessions between users",
  /Set-Cookie/i.test(await threw(() => cache.put(req("https://x/c"), new Response("x", { headers: { "set-cookie": "s=1" } }))) ?? ""));
check("unless the response says Cache-Control: private=Set-Cookie, as Cloudflare allows",
  (await threw(() => cache.put(req("https://x/ok"), new Response("x", {
    headers: { "set-cookie": "s=1", "cache-control": "private=Set-Cookie, max-age=60" },
  })))) === null);
// Cloudflare stores that response WITHOUT its Set-Cookie: the cookie was one
// user's, the body is everyone's. Storing the header serves the session to the
// next matcher — the exact leak the refusal above exists to prevent.
const okHit = await cache.match(req("https://x/ok"));
check("and what it stored carries NO Set-Cookie — the body is shared, the cookie was one user's",
  okHit !== undefined && !okHit.headers.has("set-cookie"), okHit ? `set-cookie: ${okHit.headers.get("set-cookie")}` : "miss");
await cache.put(req("https://x/ns"), new Response("x", { headers: { "cache-control": "no-store, max-age=60" } }));
check("Cache-Control: no-store is not stored — put resolves and the next match misses",
  (await cache.match(req("https://x/ns"))) === undefined);
await cache.put(req("https://x/pv"), new Response("x", { headers: { "cache-control": "private, max-age=60" } }));
check("nor is Cache-Control: private — a shared cache does not keep one user's response",
  (await cache.match(req("https://x/pv"))) === undefined);

// ── freshness ───────────────────────────────────────────────────────────────
// An expired entry is a MISS. Serving it and letting the caller notice would
// make every consumer responsible for freshness, which is this layer's job.
await cache.put(req("https://x/short"), new Response("stale soon", { headers: { "cache-control": "max-age=0" } }));
check("an entry whose max-age has elapsed is a miss", (await cache.match(req("https://x/short"))) === undefined);
await cache.put(req("https://x/smax"), new Response("shared", { headers: { "cache-control": "max-age=0, s-maxage=300" } }));
check("s-maxage wins over max-age for a shared cache", (await cache.match(req("https://x/smax"))) !== undefined);
await cache.put(req("https://x/exp"), new Response("gone", { headers: { expires: new Date(Date.now() - 1000).toUTCString() } }));
check("an Expires date in the past is a miss", (await cache.match(req("https://x/exp"))) === undefined);
await cache.put(req("https://x/forever"), new Response("no expiry"));
check("a response with no freshness information is kept", (await cache.match(req("https://x/forever"))) !== undefined);

// ── the expiry boundary, driven with an injected clock ──────────────────────
// `expires_at <= now` decides a miss, and every claim above reaches it with
// time already past: max-age=0 is checked milliseconds later, and the Expires
// date is a second in the past. So `<` passes them all, and an entry expiring
// at exactly the current instant would be served as fresh — the one moment a
// TTL is meant to end. The store takes `body.now`, so this is exact rather
// than a race.
{
  const store = ns.get(ns.idFromName("boundary"));
  const post = (path, payload) => store.fetch(`http://cache${path}`, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(payload),
  });
  const AT = 1_700_000_000_000;
  await post("/put", { key: "edge", status: 200, statusText: "OK", headers: "{}", body: "x", expiresAt: AT });
  const atExpiry = await (await post("/match", { key: "edge", now: AT })).json();
  check("an entry expiring at EXACTLY now is a miss — the instant the TTL names is over",
    atExpiry.hit === false, JSON.stringify(atExpiry));

  await post("/put", { key: "edge2", status: 200, statusText: "OK", headers: "{}", body: "x", expiresAt: AT });
  const before = await (await post("/match", { key: "edge2", now: AT - 1 })).json();
  check("and one millisecond earlier is still a hit, so the boundary is not simply always-miss",
    before.hit === true, JSON.stringify(before));
}

// ── a Response from match() can be cached again ─────────────────────────────
// Read-modify-write on a cache is ordinary: match, inspect, put back. match()
// hands out a Response whose body is a stream, and a put() that consumed it
// without cloning would store an empty entry — the second read returns nothing
// and nothing reports an error.
{
  await cache.put(req("https://x/rmw"), new Response("original", { headers: { "cache-control": "max-age=300" } }));
  const got = await cache.match(req("https://x/rmw"));
  await cache.put(req("https://x/rmw2"), got);
  const again = await cache.match(req("https://x/rmw2"));
  // Read the body ONCE into a variable. Consuming it in the condition and then
  // cloning it for the failure detail throws "Body has already been consumed",
  // and the crash reporter correctly blamed the suite rather than the cache.
  const body = again === undefined ? null : await again.text();
  check("a Response taken from the cache can be put back into it",
    body === "original", JSON.stringify({ found: again !== undefined, body }));

  // AND put() MUST NOT CONSUME THE CALLER'S RESPONSE. Cloudflare's does not —
  // it clones internally — and a Worker that caches a response and then returns
  // it is the ordinary pattern:
  //
  //     const res = await fetch(req); await cache.put(req, res); return res;
  //
  // Without the clone that returns an empty body to the user, with no error
  // anywhere. The round-trip claim above cannot see it: the first read succeeds
  // either way.
  const fresh = new Response("still readable", { headers: { "cache-control": "max-age=60" } });
  await cache.put(req("https://x/noconsume"), fresh);
  let after;
  try { after = await fresh.text(); } catch (e) { after = `THREW ${String(e?.message ?? e)}`; }
  check("put() leaves the caller's Response readable — it clones rather than consuming",
    after === "still readable", JSON.stringify(after).slice(0, 90));
}

// ── keys, methods and delete ────────────────────────────────────────────────
check("the query string is part of the key",
  (await cache.match(req("https://x/a?v=2"))) === undefined && (await cache.match(req("https://x/a"))) !== undefined);
check("matching a non-GET request returns undefined without ignoreMethod",
  (await cache.match(new Request("https://x/a", { method: "POST" }))) === undefined);
check("and returns the entry with ignoreMethod",
  (await cache.match(new Request("https://x/a", { method: "POST" }), { ignoreMethod: true })) !== undefined);
// delete honours ignoreMethod too, not only match. Documented on both, and only
// match's was exercised — found by npm run conditions.
await cache.put(req("https://x/delmethod"), new Response("d"));
check("delete on a non-GET request is a no-op without ignoreMethod",
  (await cache.delete(new Request("https://x/delmethod", { method: "POST" }))) === false &&
  (await cache.match(req("https://x/delmethod"))) !== undefined);
check("and deletes with ignoreMethod",
  (await cache.delete(new Request("https://x/delmethod", { method: "POST" }), { ignoreMethod: true })) === true &&
  (await cache.match(req("https://x/delmethod"))) === undefined);

check("delete reports true when something was removed", (await cache.delete(req("https://x/a"))) === true);
check("and false when there was nothing", (await cache.delete(req("https://x/a"))) === false);
check("a string URL works wherever a Request does",
  (await threw(() => cache.put("https://x/str", new Response("s")))) === null &&
  (await cache.match("https://x/str")) !== undefined);

// ── named caches ────────────────────────────────────────────────────────────
const other = await caches.open("images");
await other.put(req("https://x/shared"), new Response("in images"));
check("a named cache does not see the default cache's entries",
  (await cache.match(req("https://x/shared"))) === undefined && (await other.match(req("https://x/shared"))) !== undefined);
check('caches.open("default") is refused, because the default cache is caches.default',
  /reserved/.test(await threw(() => caches.open("default")) ?? ""));
check("an empty cache name is refused", /non-empty/.test(await threw(() => caches.open("")) ?? ""));

// ── when the store underneath fails ─────────────────────────────────────────
// A cache miss and a broken cache must not look the same. match() answering
// undefined on a 500 means every request is served as a miss forever, silently,
// and the only symptom is a bill.
{
  const dead = { idFromName: (n) => n, get: () => ({ fetch: async () => new Response("boom", { status: 500 }) }) };
  const sick = makeCaches(dead).default;
  const onMatch = await threw(() => sick.match(req("https://x/a")));
  const onPut = await threw(() => sick.put(req("https://x/a"), new Response("b")));
  check("a 500 from the store throws on match, rather than being indistinguishable from a miss",
    onMatch !== null, String(onMatch));
  check("and on put", onPut !== null, String(onPut));
  check("with the route and the status in the message",
    onMatch?.includes("cache /") && onMatch?.includes("500"), String(onMatch));
}

console.log(bad ? `\n  ${bad} failure(s) of ${claims}` : `\n  the cache refuses what Cloudflare refuses: ${claims} claims`);
process.exit(bad ? 1 : 0);
