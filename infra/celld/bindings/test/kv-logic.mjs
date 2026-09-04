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
// EXPECTED_PASSES is read by test/all.sh. A suite's own tail line catches a
// section that ran and produced nothing; it cannot catch an exit partway
// through, because that skips the tail. This is the other half, and the shell
// suites already declared it — the .mjs ones did not.
// EXPECTED_PASSES=68

import { kvNamespace } from "../kv.js";
import { KVStore, prefixEnd } from "../kv-store.js";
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
// METADATA AT EXACTLY THE LIMIT, for the same reason as the key length above.
{
  const pad = "x".repeat(1024 - JSON.stringify({ a: "" }).length);
  const meta = { a: pad };
  const metaErr = await threw(() => KV.put("meta-edge", "v", { metadata: meta }));
  const got = metaErr === null ? await KV.getWithMetadata("meta-edge") : {};
  check("metadata of EXACTLY 1024 bytes is accepted and comes back intact",
    metaErr === null && JSON.stringify(meta).length === 1024 && got.metadata?.a === pad,
    `${JSON.stringify(meta).length} bytes, ${metaErr ?? "no throw"}`);
}
check("a key over 512 bytes is rejected", /512/.test(await threw(() => KV.put("k".repeat(513), "x")) ?? ""));
// AT the limit, not over it. Every limit claim in this file used to test only
// the rejecting side, so `> MAX_KEY` could have been `>=` and nothing would
// fail — a Worker whose key is exactly 512 bytes runs on Cloudflare and would
// have thrown here. The boundary auditor found this; the claim pins it.
await KV.put("k".repeat(512), "at-limit");
check("a key of EXACTLY 512 bytes is accepted, as it is on Cloudflare",
  (await KV.get("k".repeat(512))) === "at-limit");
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
// AND EXACTLY 60 IS ACCEPTED. `ttl < MIN_TTL` could have been `<=` — every
// claim here tested only the rejecting side, so Cloudflare's documented minimum
// would have been off by one and the smallest legal TTL unusable.
// Written through threw() rather than as a bare put: under the mutation the put
// throws, and a bare one takes the whole suite down before it prints a single
// claim — the runner then reports "no claims" instead of naming what broke. A
// claim has to FAIL, not crash.
const floorErr = await threw(() => KV.put("floor", "v", { expirationTtl: 60 }));
check("and an expirationTtl of EXACTLY 60 is accepted — the floor is inclusive",
  floorErr === null && (await KV.get("floor")) === "v", String(floorErr));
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
// A LAST PAGE THAT IS EXACTLY FULL IS STILL THE LAST PAGE. The store reads
// limit + 1 rows and calls the page complete when it got no more than limit;
// `rows.length <= limit` could have been `<` and every claim above stayed green,
// because no page in them ends exactly on the limit. A caller would then be
// handed a cursor for a page that does not exist and paginate into nothing.
for (const n of ["a", "b", "c"]) await KV.put(`exact:${n}`, "v");
const exact = await KV.list({ prefix: "exact:", limit: 3 });
check("a page holding EXACTLY the limit is complete, not a cursor into nothing",
  exact.list_complete === true && exact.keys.length === 3, JSON.stringify(exact));
check("and OMITS the cursor rather than sending null", !("cursor" in p3), JSON.stringify(Object.keys(p3)));
check("keys come back in lexicographic order", 
  (await KV.list({ prefix: "page:" })).keys.map((k) => k.name).join(",") ===
  ["00","01","02","03","04","05","06"].map((n) => `page:${n}`).join(","));
check("a prefix only matches that prefix", (await KV.list({ prefix: "page:0" })).keys.length === 7);

// A PREFIX RANGE IS BOUNDED IN SQLITE'S ORDER, NOT JAVASCRIPT'S.
//
// The store lists a prefix as `key >= prefix AND key < <end>`. SQLite compares
// TEXT as UTF-8 bytes, where byte order is code-point order and U+FFFF is not
// the largest code point — every emoji is above it. A `prefix + "￿"` bound
// therefore drops those keys, while reading as obviously correct in JS, which
// compares UTF-16 code units and puts "\u{1F30D}" below "￿".
//
// Measured before the fix: six keys under one prefix, four listed. `list()` with
// no prefix returned all six, so the keys were stored — only the prefix listing
// lost them, silently, for exactly the users whose keys contain an emoji.
{
  const wide = ["w/plain", "w/z", "w/￾-just-below-the-old-bound", "w/é-latin", "w/\u{1F30D}-astral", "w/\u{10FFFD}-near-the-top"];
  for (const k of wide) await KV.put(k, "v");
  const names = (await KV.list({ prefix: "w/" })).keys.map((k) => k.name);
  check("a prefix listing includes keys with an astral character right after the prefix",
    wide.every((k) => names.includes(k)),
    `missing ${JSON.stringify(wide.filter((k) => !names.includes(k)))}`);
  // Sorted by CODE POINT, which is what UTF-8 byte order is — and not what JS's
  // `<` gives, since that compares UTF-16 units and puts an emoji below U+FFFE.
  // Getting this comparator wrong is the same mistake as the bound itself.
  const byCodePoint = (a, b) => {
    const A = [...a], B = [...b];
    for (let i = 0; i < Math.max(A.length, B.length); i++) {
      const x = A[i]?.codePointAt(0) ?? -1, y = B[i]?.codePointAt(0) ?? -1;
      if (x !== y) return x - y;
    }
    return 0;
  };
  const expected = [...wide].sort(byCodePoint);
  check("and lists them in SQLite's order, which is code-point order",
    names.join(",") === expected.join(","), `${JSON.stringify(names)} vs ${JSON.stringify(expected)}`);
  check("a prefix that is itself astral bounds correctly",
    (await KV.put("\u{1F30D}/one", "v"), (await KV.list({ prefix: "\u{1F30D}/" })).keys.map((k) => k.name).join(",")) === "\u{1F30D}/one",
    JSON.stringify((await KV.list({ prefix: "\u{1F30D}/" })).keys.map((k) => k.name)));
  const bounded = await KV.list({ prefix: "w/", limit: 2 });
  check("and paging through that range still terminates and reaches every key",
    bounded.keys.length === 2 && bounded.list_complete === false,
    JSON.stringify(bounded.keys.map((k) => k.name)));
  let seen = [], cur;
  for (let i = 0; i < 10; i++) {
    const pg = await KV.list({ prefix: "w/", limit: 2, ...(cur ? { cursor: cur } : {}) });
    seen.push(...pg.keys.map((k) => k.name));
    if (pg.list_complete) break;
    cur = pg.cursor;
  }
  check("paging a prefix range returns every key exactly once",
    seen.length === wide.length && wide.every((k) => seen.filter((x) => x === k).length === 1),
    JSON.stringify(seen));
  // The cursor is that last key, base64'd. btoa takes a BYTE string, so doing it
  // directly threw InvalidCharacterError the moment a page ended on a key with
  // an emoji in it — the caller got an exception, not a page.
  const mid = await KV.list({ prefix: "w/", limit: 4 });
  check("a cursor survives a page ending on a key that is not Latin-1",
    typeof mid.cursor === "string" && mid.cursor.length > 0, JSON.stringify(mid.cursor));
  check("and resuming from it returns the keys after that one, unmangled",
    (await KV.list({ prefix: "w/", cursor: mid.cursor })).keys.map((k) => k.name).join(",") ===
      expected.slice(4).join(","),
    JSON.stringify((await KV.list({ prefix: "w/", cursor: mid.cursor })).keys.map((k) => k.name)));

  // Two edges of computing that bound, both reachable because a KV key is any
  // UTF-8 string. U+D7FF is the last code point before the surrogate block, so
  // incrementing it lands in a hole where no character lives; U+10FFFF is the
  // last code point there is, so incrementing it is not a code point at all and
  // the carry has to fall back to "no upper bound".
  for (const k of ["퟿", "퟿a", "퟿\u{1F30D}"]) await KV.put(k, "v");
  check("a prefix ending just below the surrogate block lists its keys",
    (await KV.list({ prefix: "퟿" })).keys.length === 3,
    JSON.stringify((await KV.list({ prefix: "퟿" })).keys.map((k) => k.name)));
  for (const k of ["\u{10FFFF}", "\u{10FFFF}a"]) await KV.put(k, "v");
  check("and a prefix ending at the highest code point there is has no upper bound, rather than throwing",
    (await KV.list({ prefix: "\u{10FFFF}" })).keys.length === 2,
    JSON.stringify((await KV.list({ prefix: "\u{10FFFF}" })).keys.map((k) => k.name)));

  // The bound itself, checked as a value rather than through SQLite — because
  // what a storage engine does with a LONE SURROGATE is its own business, and a
  // claim that depends on that is a claim about node:sqlite rather than about
  // this code. The property is engine-independent: the bound must be a
  // well-formed string, and it must sort after every extension of the prefix in
  // code-point order. Incrementing U+D7FF lands in the surrogate block and
  // breaks the first half of that.
  const wellFormed = (x) => x === null || !/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(x);
  const above = (bound, str) => bound === null || byCodePoint(bound, str) > 0;
  const edges = ["퟿", "a", "\u{1F30D}", "", "\u{10FFFF}", "z\u{10FFFF}"];
  const illFormed = edges.filter((pre) => !wellFormed(prefixEnd(pre)));
  check("the computed bound is always a well-formed string, never a lone surrogate",
    illFormed.length === 0, `ill-formed for ${JSON.stringify(illFormed.map((p) => [p, prefixEnd(p)]))}`);
  const notAbove = edges.flatMap((pre) => ["", "a", "\u{1F30D}", "\u{10FFFF}", "￿"]
    .map((suf) => [pre, pre + suf]))
    .filter(([pre, full]) => !above(prefixEnd(pre), full));
  check("and it sorts above every extension of its prefix, in code-point order",
    notAbove.length === 0, JSON.stringify(notAbove));

  // An empty prefix has no upper bound at all, which is a different branch.
  const everything = (await KV.list({})).keys.map((k) => k.name);
  check("an unbounded listing still sees the astral keys too",
    wide.every((k) => everything.includes(k)),
    `missing ${JSON.stringify(wide.filter((k) => !everything.includes(k)))}`);
}
check("a limit outside 1..1000 is rejected", /between 1 and 1000/.test(await threw(() => KV.list({ limit: 0 })) ?? ""));
check("and the endpoints 1 and 1000 are INSIDE it — the boundary is inclusive both ways",
  Array.isArray((await KV.list({ limit: 1 })).keys) && Array.isArray((await KV.list({ limit: 1000 })).keys));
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

// ── when the store underneath fails ─────────────────────────────────────────
// The store is a Durable Object, and a Durable Object can be evicted mid-flight,
// throw, or answer 500. Returning undefined from get() then reads as "the key is
// not there", and a caller that writes a default has just destroyed the value.
{
  const dead = { idFromName: (n) => n, get: () => ({ fetch: async () => new Response("boom", { status: 500 }) }) };
  const sick = kvNamespace(dead, "sick");
  const errs = {
    get: await threw(() => sick.get("k")), put: await threw(() => sick.put("k", "v")),
    list: await threw(() => sick.list()), delete: await threw(() => sick.delete("k")),
  };
  check("a 500 from the store throws on every operation, rather than reading as an empty namespace",
    Object.values(errs).every((e) => e !== null), JSON.stringify(errs));
  check("and the message names the route and the status",
    Object.values(errs).every((e) => e.includes("KV /") && e.includes("500")), JSON.stringify(errs));
}

// A bulk get asks for keys that may not all be there, and Cloudflare answers
// with a Map holding null for the missing ones rather than omitting them — code
// doing `m.get(k) ?? fallback` needs the entry to exist.
{
  await KV.put("bulk-present", "here");
  const m = await KV.get(["bulk-present", "bulk-absent"]);
  check("a bulk get returns a Map with an entry for every key asked for",
    m instanceof Map && m.size === 2 && m.has("bulk-absent"), `${m?.constructor?.name} size=${m?.size}`);
  check("and the missing one is NULL, not undefined and not omitted",
    m.get("bulk-absent") === null && m.get("bulk-present") === "here",
    JSON.stringify([m.get("bulk-absent"), m.get("bulk-present")]));
  const mj = await KV.get(["bulk-absent"], "json");
  check("a missing key is null whatever type was asked for — JSON.parse never sees it",
    mj.get("bulk-absent") === null, JSON.stringify(mj.get("bulk-absent")));
}

console.log(bad ? `\n  ${bad} failure(s) of ${claims}` : `\n  KV is Cloudflare's KV: ${claims} claims`);
process.exit(bad ? 1 : 0);
