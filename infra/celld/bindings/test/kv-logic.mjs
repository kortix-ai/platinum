// IS THIS ACTUALLY CLOUDFLARE'S KV, OR SOMETHING SHAPED LIKE IT?
//
// celld refuses `kv_namespaces` outright, so KV here is built on the Durable
// Object primitive it does have. That only helps if the API is the real one:
// the point of 1:1 is that code written against Cloudflare runs unchanged, and
// the things that break a port are never the happy path. They are the return
// type of a bulk get, whether a missing key throws or returns null, whether a
// ttl below the floor is rejected or silently ignored, and whether
// list_complete is spelled the way the caller destructures it.
//
// Every claim below is a documented Cloudflare behaviour, not an invention.
import { kvNamespace } from "../kv.js";
import { KVStore } from "../kv-store.js";
import { makeNamespace } from "./do-harness.mjs";
import { watchClaims } from "../../tools/crash-reporter.mjs";

let bad = 0, claims = 0;
const check = watchClaims((n, c, d = "") => { claims++; if (c) console.log(`  ok    ${n}`); else { console.log(`  FAIL  ${n}${d ? `\n          ${d}` : ""}`); bad++; } });
const threw = async (fn) => { try { await fn(); return null; } catch (e) { return String(e?.message ?? e); } };

const ns = makeNamespace(KVStore);
const KV = kvNamespace(ns, "main");

// ── the basics, with the return values Cloudflare specifies ─────────────────
check("a missing key is null, not an error", (await KV.get("nope")) === null);
await KV.put("greeting", "hello");
check("get returns the value, defaulting to text", (await KV.get("greeting")) === "hello");
await KV.put("obj", JSON.stringify({ a: 1, b: [2, 3] }));
check('get(key, "json") parses, given as a bare string', (await KV.get("obj", "json")).b[1] === 3);
check('get(key, {type:"json"}) parses too — both spellings are in the docs',
  (await KV.get("obj", { type: "json" })).a === 1);
const ab = await KV.get("greeting", "arrayBuffer");
check("arrayBuffer returns an ArrayBuffer of the right length",
  ab instanceof ArrayBuffer && ab.byteLength === 5, `${ab?.constructor?.name} ${ab?.byteLength}`);
const st = await KV.get("greeting", "stream");
check("stream returns a ReadableStream", typeof st?.getReader === "function");
check("and it yields the bytes", new TextDecoder().decode((await st.getReader().read()).value) === "hello");
const badType = await threw(() => KV.get("greeting", "yaml"));
check("an unknown type is rejected with Cloudflare's own message",
  /Possible types are/.test(badType ?? ""), String(badType));

// ── binary round trips ──────────────────────────────────────────────────────
const bytes = new Uint8Array([0, 1, 250, 255, 128]);
await KV.put("bin", bytes);
const back = new Uint8Array(await KV.get("bin", "arrayBuffer"));
check("a typed array round-trips byte for byte", back.length === 5 && back[3] === 255 && back[0] === 0,
  JSON.stringify([...back]));
// A bare ArrayBuffer, not a view of one. Both are documented and only the view
// was ever exercised — found by npm run conditions.
// Caught, not awaited bare: without the ArrayBuffer branch this throws, and an
// uncaught throw ends the process without printing a failure — the regression
// would look like a crash rather than a failing claim.
const rawBuf = new Uint8Array([5, 6, 7]).buffer;
const rawPut = await threw(() => KV.put("rawbuf", rawBuf));
const rawGot = rawPut ? null : [...new Uint8Array(await KV.get("rawbuf", "arrayBuffer"))].join(",");
check("put accepts a bare ArrayBuffer, not only a view of one",
  rawPut === null && rawGot === "5,6,7", rawPut ?? String(rawGot));

await KV.put("streamed", new ReadableStream({ start(c) { c.enqueue(new Uint8Array([7, 8, 9])); c.close(); } }));
check("put accepts a ReadableStream", [...new Uint8Array(await KV.get("streamed", "arrayBuffer"))].join(",") === "7,8,9");

// A value KV cannot store is refused with a TypeError, as Cloudflare refuses it.
// Found by test/mutate-guards.mjs: removing this throw broke no claim, which
// means a caller passing a number or an object silently stored "[object Object]".
check("put() refuses a value that is not a string, buffer or stream",
  /must be a string, ArrayBuffer/.test(await threw(() => KV.put("bad", { a: 1 })) ?? ""),
  String(await threw(() => KV.put("bad", { a: 1 }))));
check("and refuses a number, which is the easiest one to pass by accident",
  /must be a string, ArrayBuffer/.test(await threw(() => KV.put("bad", 42)) ?? ""));

// ── metadata ────────────────────────────────────────────────────────────────
await KV.put("withmeta", "v", { metadata: { owner: "platinum", n: 3 } });
const wm = await KV.getWithMetadata("withmeta");
check("getWithMetadata returns {value, metadata}", wm.value === "v" && wm.metadata.owner === "platinum", JSON.stringify(wm));
const wmMissing = await KV.getWithMetadata("absent");
check("and both are null for a missing key, rather than the call throwing",
  wmMissing.value === null && wmMissing.metadata === null, JSON.stringify(wmMissing));
check("a value stored without metadata reports null metadata",
  (await KV.getWithMetadata("greeting")).metadata === null);

// ── metadata survives a read/write round trip ───────────────────────────────
// A Worker updating a value while keeping its metadata reads it, then writes it
// back. If getWithMetadata returns a shape put() does not accept, that loses the
// metadata silently — the write succeeds and the metadata is gone.
{
  await KV.put("rt:meta", "v1", { metadata: { owner: "platinum", tags: ["a", "b"], n: 3 } });
  const first = await KV.getWithMetadata("rt:meta");
  await KV.put("rt:meta", "v2", { metadata: first.metadata });
  const second = await KV.getWithMetadata("rt:meta");
  check("metadata read from getWithMetadata can be written straight back",
    second.value === "v2" && second.metadata?.owner === "platinum" && second.metadata?.n === 3,
    JSON.stringify(second));
  check("and nested structure survives the trip, not just scalars",
    Array.isArray(second.metadata?.tags) && second.metadata.tags.join(",") === "a,b",
    JSON.stringify(second.metadata));
}

// ── the bulk form returns a MAP ─────────────────────────────────────────────
// A plain object here is the classic "shaped like it" failure: `.get(k)` on it
// is a TypeError in the caller's code, far from this file.
const many = await KV.get(["greeting", "nope", "obj"]);
check("a bulk get returns a Map", many instanceof Map, many?.constructor?.name);
check("with a null entry for the missing key, and the key still present",
  many.has("nope") && many.get("nope") === null && many.get("greeting") === "hello");
const bulkMeta = await KV.getWithMetadata(["withmeta", "absent"]);
check("bulk getWithMetadata is a Map of {value, metadata}",
  bulkMeta instanceof Map && bulkMeta.get("withmeta").metadata.n === 3 && bulkMeta.get("absent").value === null);

// ── limits, enforced here rather than discovered in production ──────────────
check("an empty key is rejected", /cannot be empty/.test(await threw(() => KV.get("")) ?? ""));
check('"." is an illegal key name, as it is in Cloudflare', /Illegal key/.test(await threw(() => KV.put(".", "x")) ?? ""));
check("a key over 512 bytes is rejected", /512/.test(await threw(() => KV.put("k".repeat(513), "x")) ?? ""));
// The 25 MB value limit, documented and never exercised. Checked at the
// boundary rather than with a token oversized value, so an off-by-one in the
// comparison is visible.
{
  const MAX = 25 * 1024 * 1024;
  const justOver = "x".repeat(MAX + 1);
  check("a value over 25 MB is rejected, naming the limit",
    /exceeds limit of 26214400/.test(await threw(() => KV.put("toobig", justOver)) ?? ""),
    String(await threw(() => KV.put("toobig", justOver))).slice(0, 90));
  // And exactly at the limit is accepted — a `>=` here would reject a legal value.
  check("a value of exactly 25 MB is accepted", (await threw(() => KV.put("atlimit", "y".repeat(MAX)))) === null,
    String(await threw(() => KV.put("atlimit", "y".repeat(MAX)))).slice(0, 90));
  await KV.delete("atlimit");
}

check("metadata over 1024 bytes is rejected",
  /1024/.test(await threw(() => KV.put("big", "v", { metadata: { pad: "x".repeat(2000) } })) ?? ""));
check("a bulk get over 100 keys is rejected",
  /100 keys/.test(await threw(() => KV.get(Array.from({ length: 101 }, (_, i) => `k${i}`))) ?? ""));

// ── expiration is SECONDS, with a floor ─────────────────────────────────────
// A ttl below the floor that is silently accepted becomes a key that never
// expires — the failure only shows up as a storage bill months later.
check("an expirationTtl below 60 seconds is REJECTED, not rounded up",
  /at least 60/.test(await threw(() => KV.put("quick", "v", { expirationTtl: 5 })) ?? ""));
check("an expiration in the past is rejected",
  /greater than the current/.test(await threw(() => KV.put("past", "v", { expiration: 1000 })) ?? ""));
await KV.put("lives", "v", { expirationTtl: 120 });
check("a valid ttl is accepted and the key is readable", (await KV.get("lives")) === "v");
const listed = await KV.list({ prefix: "lives" });
check("list reports expiration in SECONDS since the epoch, not milliseconds",
  listed.keys[0].expiration > 1e9 && listed.keys[0].expiration < 1e11, String(listed.keys[0].expiration));

// An already-expired row is invisible even before any sweep runs.
await KV.put("gone", "v", { expiration: Math.floor(Date.now() / 1000) + 120 });
ns.get(ns.idFromName("kv:main")); // same object
await (async () => {
  const stub = ns.get(ns.idFromName("kv:main"));
  await stub.fetch("http://kv/put", { method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ key: "expired", value: "v", binary: false, metadata: null, expiresAt: Date.now() - 1 }) });
})();
check("a key whose expiry has passed reads as missing", (await KV.get("expired")) === null);
check("and it does not appear in a listing", (await KV.list({ prefix: "expired" })).keys.length === 0);

// ── list, with Cloudflare's pagination shape ────────────────────────────────
for (let i = 0; i < 7; i++) await KV.put(`page:${String(i).padStart(2, "0")}`, `v${i}`);
const p1 = await KV.list({ prefix: "page:", limit: 3 });
check("a full page reports list_complete false", p1.list_complete === false && p1.keys.length === 3, JSON.stringify(p1.keys.map((k) => k.name)));
check("and carries a cursor", typeof p1.cursor === "string" && p1.cursor.length > 0);
const p2 = await KV.list({ prefix: "page:", limit: 3, cursor: p1.cursor });
check("the next page continues after the last key, with no overlap",
  p2.keys[0].name === "page:03", JSON.stringify(p2.keys.map((k) => k.name)));
const p3 = await KV.list({ prefix: "page:", limit: 3, cursor: p2.cursor });
check("the final page reports list_complete true", p3.list_complete === true, JSON.stringify(p3));
check("and OMITS the cursor rather than sending null", !("cursor" in p3), JSON.stringify(Object.keys(p3)));
check("keys come back in lexicographic order", 
  (await KV.list({ prefix: "page:" })).keys.map((k) => k.name).join(",") ===
  ["00","01","02","03","04","05","06"].map((n) => `page:${n}`).join(","));
check("a prefix only matches that prefix", (await KV.list({ prefix: "page:0" })).keys.length === 7);
check("a limit outside 1..1000 is rejected", /between 1 and 1000/.test(await threw(() => KV.list({ limit: 0 })) ?? ""));
check("list carries metadata when a key has it",
  (await KV.list({ prefix: "withmeta" })).keys[0].metadata.owner === "platinum");

// ── delete, and namespace isolation ─────────────────────────────────────────
await KV.delete("greeting");
check("delete removes the key", (await KV.get("greeting")) === null);
check("deleting a key that is not there is not an error", (await threw(() => KV.delete("never"))) === null);
const OTHER = kvNamespace(ns, "other");
await OTHER.put("greeting", "different");
check("TWO NAMESPACES DO NOT SEE EACH OTHER'S KEYS",
  (await OTHER.get("greeting")) === "different" && (await KV.get("greeting")) === null);

console.log(bad ? `\n  ${bad} failure(s) of ${claims}` : `\n  KV is Cloudflare's KV: ${claims} claims`);
process.exit(bad ? 1 : 0);
