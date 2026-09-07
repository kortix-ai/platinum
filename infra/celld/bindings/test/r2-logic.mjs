// R2, AGAINST A REAL S3.
//
// Not a mock. These claims run against the MinIO the celld fleet already uses,
// which means the SigV4 signing is exercised for real: a canonical request that
// is wrong by one character is a 403 with no explanation, and no amount of
// unit-testing the shim's shape would catch it.
//
// The R2 API is not the S3 API, and the differences are the point:
//   a missing object is NULL, not a thrown 404
//   get() has a body, head() does not, and both carry the same metadata
//   `uploaded` is a Date, `etag` is unquoted and `httpEtag` is quoted
//   list() reports `truncated` and `delimitedPrefixes`, not S3's spelling
// EXPECTED_PASSES is read by test/all.sh. A suite's own tail line catches a
// section that ran and produced nothing; it cannot catch an exit partway
// through, because that skips the tail. This is the other half, and the shell
// suites already declared it — the .mjs ones did not.
// EXPECTED_PASSES=98

import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { r2Bucket } from "../r2.js";
import { signRequest } from "../sigv4.js";
import { watchClaims } from "../../tools/crash-reporter.mjs";

const ENDPOINT = process.env.S3_ENDPOINT ?? "http://127.0.0.1:19000";
const BUCKET = process.env.R2_TEST_BUCKET ?? "r2test";
const KEY = process.env.AWS_ACCESS_KEY_ID ?? "celldev";
const SECRET = process.env.AWS_SECRET_ACCESS_KEY;

let bad = 0, claims = 0;
const check = watchClaims((n, c, d = "") => { claims++; if (c) console.log(`  ok    ${n}`); else { console.log(`  FAIL  ${n}${d ? `\n          ${d}` : ""}`); bad++; } });

const R2 = r2Bucket({ endpoint: ENDPOINT, bucket: BUCKET, accessKeyId: KEY, secretAccessKey: SECRET, region: "us-east-1" });

// THE BUCKET IS THIS SUITE'S TO MAKE.
//
// On a machine that has never run these tests there is no r2test bucket, and
// every claim below died on `404 NoSuchBucket` — as a THROW on the third claim,
// so the first thing a new developer saw was a stack trace rather than a setup
// step. Measured by removing the bucket: the suite crashed after "head on a
// missing key is NULL too".
//
// R2 has no create-bucket call and should not grow one — a Cloudflare bucket is
// made out of band, and the shim's job is to be R2, not to be more than R2. So
// the SUITE creates it, with a plain signed S3 PUT, which is what a fresh
// checkout needs and what the shim must never do.
{
  const url = `${ENDPOINT}/${BUCKET}`;
  const signed = await signRequest({ method: "PUT", url, headers: {}, accessKeyId: KEY, secretAccessKey: SECRET, region: "us-east-1", service: "s3" });
  const made = await fetch(url, { method: "PUT", headers: signed });
  // 200 created it; 409 BucketAlreadyOwnedByYou means it was already there.
  check("the suite makes its own bucket, so a fresh checkout needs no setup step",
    made.ok || made.status === 409, `${made.status} ${(await made.text()).slice(0, 120)}`);
}

// A clean prefix per run, so a failed run cannot poison the next one.
const P = `run-${Date.now().toString(36)}/`;

// ── the null contract ───────────────────────────────────────────────────────
// The single most important difference from S3. Every caller writes
// `const o = await bucket.get(k); if (!o) ...` and a throwing get breaks them.
// Caught, not awaited bare: a get that THROWS on a missing key ends the process
// without printing a failure, so the regression this claim exists to catch
// would look like a crash instead of a failing claim. Verified by mutation —
// removing the 404 branch fails HERE rather than aborting the run.
const quiet = async (fn) => { try { return await fn(); } catch (e) { return { threw: String(e?.message ?? e) }; } };
check("get on a missing key is NULL, not a thrown 404",
  (await quiet(() => R2.get(`${P}absent`))) === null, JSON.stringify(await quiet(() => R2.get(`${P}absent`))));
check("head on a missing key is NULL too",
  (await quiet(() => R2.head(`${P}absent`))) === null, JSON.stringify(await quiet(() => R2.head(`${P}absent`))));

// ── put / get round trip ────────────────────────────────────────────────────
const put = await R2.put(`${P}hello.txt`, "hello r2");
check("put returns an R2Object with the key and size", put.key === `${P}hello.txt` && put.size === 8, JSON.stringify({ k: put.key, s: put.size }));
const got = await R2.get(`${P}hello.txt`);
check("get returns the bytes as text", (await got.text()) === "hello r2");
check("and as an ArrayBuffer of the same length", (await (await R2.get(`${P}hello.txt`)).arrayBuffer()).byteLength === 8);
check("and as a stream", typeof got.body?.getReader === "function");
await R2.put(`${P}doc.json`, JSON.stringify({ ok: true, n: 5 }));
check("json() parses", (await (await R2.get(`${P}doc.json`)).json()).n === 5);

// ── put() returns an R2Object, get() an R2ObjectBody ────────────────────────
// The difference is easy to erase by reusing one constructor for both, and a
// Worker that does `(await bucket.put(...)).text()` on Cloudflare gets a
// TypeError — so a version that helpfully returns a body here would let code
// pass locally and fail in production.
{
  const written = await R2.put(`${P}shape.txt`, "shape");
  check("put() returns an object with NO body — that is R2Object, not R2ObjectBody",
    written.body === undefined && typeof written.text !== "function", JSON.stringify(Object.keys(written)));
  check("but it still carries the metadata a caller needs",
    written.key === `${P}shape.txt` && written.size === 5 && written.uploaded instanceof Date,
    JSON.stringify({ key: written.key, size: written.size }));
  const read = await R2.get(`${P}shape.txt`);
  check("get() DOES return a body, which is the whole distinction",
    typeof read.text === "function" && read.body !== undefined && (await read.text()) === "shape");
  // And the round trip: put's own key reads back.
  const viaPutKey = await R2.get(written.key);
  check("put()'s returned key reads back", (await viaPutKey.text()) === "shape");
}

// ── a body is read ONCE, as Cloudflare's is ─────────────────────────────────
// This implementation used to hand back a fresh copy on every call and leave
// bodyUsed permanently false — more permissive than production. `text()` then
// `json()` worked here and throws on Cloudflare, so a Worker could pass locally
// and fail in the only place that matters.
{
  await R2.put(`${P}once.json`, JSON.stringify({ n: 1 }));
  const o = await R2.get(`${P}once.json`);
  check("bodyUsed is false before anything reads it", o.bodyUsed === false, String(o.bodyUsed));
  const first = await o.text();
  check("the first read works", first.includes('"n":1'), first);
  check("and bodyUsed flips to true", o.bodyUsed === true, String(o.bodyUsed));
  let second = null;
  try { await o.text(); } catch (e) { second = String(e?.message ?? e); }
  check("A SECOND READ THROWS rather than quietly succeeding",
    /already been used/.test(second ?? ""), String(second));
  // Across methods too: text() then json() is the shape that bites, because it
  // looks like reading two different things.
  const o2 = await R2.get(`${P}once.json`);
  await o2.arrayBuffer();
  let mixed = null;
  try { await o2.json(); } catch (e) { mixed = String(e?.message ?? e); }
  check("arrayBuffer() then json() throws too — it is one body, not one per method",
    /already been used/.test(mixed ?? ""), String(mixed));
  // Accessing .body is not reading it.
  const o3 = await R2.get(`${P}once.json`);
  void o3.body;
  check("touching .body does not consume it", o3.bodyUsed === false && (await o3.text()).includes('"n":1'),
    String(o3.bodyUsed));
}

// ── the metadata shapes ─────────────────────────────────────────────────────
const head = await R2.head(`${P}hello.txt`);
check("head returns an object with NO body", head !== null && head.body === undefined, JSON.stringify(Object.keys(head)));
check("uploaded is a Date", head.uploaded instanceof Date, typeof head.uploaded);
check("etag is UNQUOTED and httpEtag is QUOTED — both exist because both get used",
  !head.etag.startsWith('"') && head.httpEtag === `"${head.etag}"`, `${head.etag} / ${head.httpEtag}`);
check("size is a number", typeof head.size === "number" && head.size === 8, String(head.size));

// ── custom and http metadata ────────────────────────────────────────────────
await R2.put(`${P}meta.txt`, "with metadata", {
  httpMetadata: { contentType: "text/plain; charset=utf-8", cacheControl: "max-age=60" },
  customMetadata: { owner: "platinum", tier: "gold" },
});
const withMeta = await R2.head(`${P}meta.txt`);
check("httpMetadata comes back as R2's field names", withMeta.httpMetadata.contentType?.startsWith("text/plain"),
  JSON.stringify(withMeta.httpMetadata));
check("cacheControl survives the round trip", withMeta.httpMetadata.cacheControl === "max-age=60", JSON.stringify(withMeta.httpMetadata));
check("customMetadata rides as x-amz-meta-* and comes back keyed plainly",
  withMeta.customMetadata.owner === "platinum" && withMeta.customMetadata.tier === "gold", JSON.stringify(withMeta.customMetadata));
// METADATA A HEADER CANNOT CARRY. On R2 the binding stores these directly, so
// whatever string goes in comes back out. Here it crosses the S3 wire, and
// measured against MinIO before this was handled: two spaces, a tab, or any
// non-ASCII character in a value answered 403 SignatureDoesNotMatch — which
// reads as "your credentials are wrong" and says nothing about metadata. A
// mixed-case key came back lowercased; a key with a space threw from fetch.
{
  const awkward = {
    "two  spaces": "a  b",
    "a\ttab": "x\ty",
    "non-ASCII": "café \u{1F30D}",
    "kept spaces": "  hi  ",
    "empty": "",
    "MixedCaseKey": "v",
    "a key with spaces": "v",
    "unicode-key-café": "v",
  };
  await R2.put(`${P}awkward`, "V", { customMetadata: awkward });
  const back = await R2.head(`${P}awkward`);
  const differs = Object.entries(awkward).filter(([k, v]) => back.customMetadata[k] !== v);
  check("every customMetadata key and value round-trips EXACTLY, whatever is in it",
    differs.length === 0, `differed: ${JSON.stringify(differs.map(([k]) => [k, back.customMetadata[k]]))}`);
  const got = await R2.get(`${P}awkward`);
  check("and get() reports the same metadata as head()",
    JSON.stringify(got.customMetadata) === JSON.stringify(back.customMetadata),
    `${JSON.stringify(got.customMetadata)} vs ${JSON.stringify(back.customMetadata)}`);
  check("the header carrying them does not leak in as a metadata key of its own",
    !Object.keys(back.customMetadata).some((k) => k.includes("platinum-meta")),
    JSON.stringify(Object.keys(back.customMetadata)));
}

// An httpMetadata field is a REAL header, so it has two jobs at once: the
// binding must hand back the exact string, and what S3 serves to a browser must
// still be a valid ASCII header rather than raw UTF-8 bytes.
{
  const cd = 'attachment; filename="café.pdf"';
  await R2.put(`${P}disp`, "V", { httpMetadata: { contentDisposition: cd, contentType: "text/plain" } });
  const back = await R2.head(`${P}disp`);
  check("a non-ASCII contentDisposition round-trips through the binding exactly",
    back.httpMetadata.contentDisposition === cd, JSON.stringify(back.httpMetadata.contentDisposition));
  const url = `${ENDPOINT}/${BUCKET}/${P}disp`;
  const signed = await signRequest({ method: "HEAD", url, headers: {}, accessKeyId: KEY, secretAccessKey: SECRET, region: "us-east-1", service: "s3" });
  const wire = await fetch(url, { method: "HEAD", headers: signed });
  const served = wire.headers.get("content-disposition") ?? "";
  check("and what S3 serves is ASCII, so the header itself stays valid",
    /^[\x20-\x7e]*$/.test(served) && served.includes("filename="), JSON.stringify(served));
  check("a header-safe value still crosses as a plain x-amz-meta-*, readable by any S3 client",
    wire.headers.get("content-type") === "text/plain", JSON.stringify(wire.headers.get("content-type")));
}

// SIGNING, one level below the shim. The pack means R2 no longer puts an
// awkward value in a header at all, so nothing above would notice if the
// canonical request went back to signing header values verbatim. It matters
// anyway: SigV4 says collapse sequential whitespace in a header value, S3 does,
// and a signer that does not sends one string and is checked against another.
// The failure is a bare 403 SignatureDoesNotMatch — the message that already
// cost this repo two cycles when the real cause was clock skew.
{
  const url = `${ENDPOINT}/${BUCKET}/${P}sig`;
  const send = async (value) => {
    const headers = { "x-amz-meta-t": value, "content-length": "1" };
    const signed = await signRequest({ method: "PUT", url, headers, body: new TextEncoder().encode("V"),
      accessKeyId: KEY, secretAccessKey: SECRET, region: "us-east-1", service: "s3" });
    return (await fetch(url, { method: "PUT", headers: signed, body: "V" })).status;
  };
  check("a raw signed request with two spaces in a header value is accepted, not 403",
    (await send("a  b")) === 200, `status ${await send("a  b")}`);
  check("and one with a tab is too", (await send("a\tb")) === 200, `status ${await send("a\tb")}`);
}

// The pack is a marker, not always-on decoding: an object written by anything
// else has no pack header and must come back byte for byte — including a value
// that merely LOOKS urlencoded.
{
  await R2.put(`${P}foreign`, "V", { customMetadata: { note: "a%20b+c" } });
  check("a plain value that looks urlencoded is NOT decoded",
    (await R2.head(`${P}foreign`)).customMetadata.note === "a%20b+c",
    JSON.stringify((await R2.head(`${P}foreign`)).customMetadata));
}

// cacheExpiry: an `expires` header parsed into a Date on read, and written back
// out by writeHttpMetadata. Both branches were unexercised — found by
// npm run conditions.
{
  const when = new Date(Date.now() + 3600_000);
  await R2.put(`${P}expiring.txt`, "later", { httpMetadata: { cacheExpiry: when } });
  const back = await R2.head(`${P}expiring.txt`);
  check("an Expires header comes back as a cacheExpiry Date",
    back.httpMetadata.cacheExpiry instanceof Date &&
      Math.abs(back.httpMetadata.cacheExpiry.getTime() - when.getTime()) < 2000,
    String(back.httpMetadata.cacheExpiry));
  const h2 = new Headers();
  back.writeHttpMetadata(h2);
  check("and writeHttpMetadata writes it back out as an HTTP date",
    !Number.isNaN(Date.parse(h2.get("expires") ?? "")), h2.get("expires"));
}

const hdrs = new Headers();
withMeta.writeHttpMetadata(hdrs);
check("writeHttpMetadata writes real HTTP headers", hdrs.get("content-type")?.startsWith("text/plain") && hdrs.get("cache-control") === "max-age=60",
  JSON.stringify([...hdrs]));

// ── binary ──────────────────────────────────────────────────────────────────
const raw = new Uint8Array([0, 1, 127, 128, 255]);
await R2.put(`${P}bin`, raw);
const gotBin = new Uint8Array(await (await R2.get(`${P}bin`)).arrayBuffer());
check("binary round-trips byte for byte", gotBin.length === 5 && gotBin[4] === 255 && gotBin[0] === 0, JSON.stringify([...gotBin]));
await R2.put(`${P}streamed`, new ReadableStream({ start(c) { c.enqueue(new Uint8Array([9, 8, 7])); c.close(); } }));
check("put accepts a ReadableStream", [...new Uint8Array(await (await R2.get(`${P}streamed`)).arrayBuffer())].join(",") === "9,8,7");

// Found by mutate-guards: removing this throw broke no claim, so an object or a
// number passed as a body was being stored as whatever TextEncoder made of it.
{
  const bad = await quiet(() => R2.put(`${P}bad`, { a: 1 }));
  check("put() refuses a value that is not a string, buffer, blob or stream",
    /must be a string, ArrayBuffer/.test(bad?.threw ?? ""), JSON.stringify(bad).slice(0, 140));
}

// ── ranged reads ────────────────────────────────────────────────────────────
await R2.put(`${P}long.txt`, "0123456789");
check("a range read returns just that range",
  (await (await R2.get(`${P}long.txt`, { range: { offset: 2, length: 3 } })).text()) === "234");
check("a suffix range returns the last N bytes",
  (await (await R2.get(`${P}long.txt`, { range: { suffix: 3 } })).text()) === "789");

// ── conditional reads ───────────────────────────────────────────────────────
const cond = await R2.head(`${P}long.txt`);
const same = await R2.get(`${P}long.txt`, { onlyIf: { etagDoesNotMatch: cond.etag } });
check("a failed precondition yields an object with NO body rather than a throw",
  same !== null && same.body === undefined, JSON.stringify(same === null ? null : Object.keys(same)));
const matched = await R2.get(`${P}long.txt`, { onlyIf: { etagMatches: cond.etag } });
check("a satisfied precondition yields the body", (await matched.text()) === "0123456789");

// ── keys that exercise the signature ────────────────────────────────────────
// A canonical request encodes the path segment by segment and leaves the
// slashes alone. Get that wrong and S3 answers 403 with no explanation — which
// no amount of testing the shim's SHAPE would catch, only a real request with a
// key that needs encoding.
await R2.put(`${P}with space/and+plus.txt`, "encoded");
check("a key with a space and a plus signs correctly and round-trips",
  (await (await R2.get(`${P}with space/and+plus.txt`)).text()) === "encoded");
await R2.put(`${P}unicode/\u00e9\u2014\u65e5.txt`, "utf8 key");
check("a key with non-ASCII characters signs correctly",
  (await (await R2.get(`${P}unicode/\u00e9\u2014\u65e5.txt`)).text()) === "utf8 key");

// The list response is XML, so a key is not the text between the tags. These
// six characters are the ones S3 has to escape, and a caller that lists and
// then gets is the most ordinary thing an R2 user writes:
//
//     for (const o of (await bucket.list()).objects) await bucket.get(o.key)
//
// Before this was fixed, four of these eight came back as `a&amp;b.txt` and
// friends, and get() answered null for every one of them — no error, no 404 in
// a log, just objects that quietly stopped existing to anyone using list().
const ESCAPED = ["amp&sand", "lt<gt>", "quote'single", 'quote"double', "nl\nbreak", "plain-ok"];
for (const k of ESCAPED) await R2.put(`${P}xml/${k}`, "x");
const xmlList = await R2.list({ prefix: `${P}xml/` });
const wrong = ESCAPED.filter((k) => !xmlList.objects.some((o) => o.key === `${P}xml/${k}`));
check("list decodes XML character references, so a listed key IS the key that was put",
  wrong.length === 0, `not returned verbatim: ${JSON.stringify(wrong)}`);
const gettable = [];
for (const o of xmlList.objects) if (await R2.get(o.key)) gettable.push(o.key);
check("and every key list returns can be fed straight back to get()",
  gettable.length === xmlList.objects.length,
  `${gettable.length}/${xmlList.objects.length}; dead: ${JSON.stringify(xmlList.objects.map((o) => o.key).filter((k) => !gettable.includes(k)))}`);

// The same escaping applies to a delimited prefix, which is parsed by the same
// leaf reader but reached through CommonPrefixes rather than Contents.
await R2.put(`${P}dir&amp/inside.txt`, "d");
const delim = await R2.list({ prefix: `${P}`, delimiter: "/" });
check("a delimitedPrefix containing & is decoded too",
  delim.delimitedPrefixes.includes(`${P}dir&amp/`),
  JSON.stringify(delim.delimitedPrefixes));

// Decoding must not run twice. `&amp;lt;` is a key holding the literal text
// `&lt;`, and a chain of replaces rather than one pass turns it into `<`.
await R2.put(`${P}xml2/looks&lt;encoded`, "y");
const twice = await R2.list({ prefix: `${P}xml2/` });
check("a key whose own text looks like an entity is decoded once, not twice",
  twice.objects[0]?.key === `${P}xml2/looks&lt;encoded`, JSON.stringify(twice.objects.map((o) => o.key)));

// ── list, with R2's spelling ────────────────────────────────────────────────
for (let i = 0; i < 5; i++) await R2.put(`${P}page/${String(i).padStart(2, "0")}`, `v${i}`);
const listed = await R2.list({ prefix: `${P}page/` });
check("list returns the objects under a prefix", listed.objects.length === 5, String(listed.objects.length));
check("in lexicographic order",
  listed.objects.map((o) => o.key.slice(-2)).join(",") === "00,01,02,03,04",
  listed.objects.map((o) => o.key).join(","));
check("each object carries size and a Date", listed.objects[0].size === 2 && listed.objects[0].uploaded instanceof Date);
check("list reports `truncated`, R2's name — not S3's IsTruncated",
  "truncated" in listed && listed.truncated === false, JSON.stringify(Object.keys(listed)));
check("and OMITS the cursor when the listing is complete", !("cursor" in listed), JSON.stringify(Object.keys(listed)));
// ── list({ include }) — metadata on listed objects, only when asked ──────────
// R2 returns httpMetadata and customMetadata on list() entries only with
// `include`; a Worker that syncs a bucket by listing relies on it. The S3
// listing never carries either, and this binding returned {} whatever was
// asked — silently, since the field existed.
await R2.put(`${P}inc/one`, "1", { httpMetadata: { contentType: "text/csv" }, customMetadata: { owner: "ops" } });
const bareList = await R2.list({ prefix: `${P}inc/` });
check("without `include`, a listed object carries no metadata — as on R2",
  Object.keys(bareList.objects[0].customMetadata).length === 0 && Object.keys(bareList.objects[0].httpMetadata).length === 0);
const listedWithMeta = await R2.list({ prefix: `${P}inc/`, include: ["customMetadata", "httpMetadata"] });
check("with `include`, the listed object carries the customMetadata and httpMetadata it was put with",
  listedWithMeta.objects[0]?.customMetadata?.owner === "ops" && listedWithMeta.objects[0]?.httpMetadata?.contentType === "text/csv",
  JSON.stringify({ c: listedWithMeta.objects[0]?.customMetadata, h: listedWithMeta.objects[0]?.httpMetadata }));
const onlyCustom = await R2.list({ prefix: `${P}inc/`, include: ["customMetadata"] });
check("and `include` is selective — asking for customMetadata alone leaves httpMetadata empty",
  onlyCustom.objects[0]?.customMetadata?.owner === "ops" && Object.keys(onlyCustom.objects[0]?.httpMetadata ?? { x: 1 }).length === 0);
// ── a PREFIXED binding: R2 as a folder inside the deployment's bucket ────────
// Inside a cell a config's bucket name is workers/<name>/r2/<bucket>/ in the
// platform bucket. The Worker must see its own keys, not the folder path.
{
  const folder = `${P}r2fold/media/`;
  const scopedBucket = r2Bucket({ endpoint: ENDPOINT, bucket: BUCKET, prefix: folder, accessKeyId: KEY, secretAccessKey: SECRET, region: "us-east-1" });
  await scopedBucket.put("img/a.png", "A");
  await scopedBucket.put("img/b.png", "B");
  check("a prefixed binding writes under its folder in the real bucket",
    (await R2.get(`${folder}img/a.png`))?.body != null && (await (await R2.get(`${folder}img/a.png`)).text()) === "A");
  check("and reads its own key back without knowing the folder", (await (await scopedBucket.get("img/a.png")).text()) === "A");
  const listed = await scopedBucket.list({ prefix: "img/" });
  check("a listing returns the Worker's keys, folder stripped — and nothing from outside the folder",
    listed.objects.map((o) => o.key).sort().join(",") === "img/a.png,img/b.png", JSON.stringify(listed.objects.map((o) => o.key)));
  const delim = await scopedBucket.list({ delimiter: "/" });
  check("delimitedPrefixes are stripped too", delim.delimitedPrefixes.includes("img/") && !delim.delimitedPrefixes.some((d) => d.startsWith(P)), JSON.stringify(delim.delimitedPrefixes));
  await scopedBucket.delete(["img/a.png", "img/b.png"]);
  check("a delete through the binding removes the folder's object", (await R2.head(`${folder}img/a.png`)) === null);
}
const page1 = await R2.list({ prefix: `${P}page/`, limit: 2 });
check("a limited list is truncated and carries a cursor",
  page1.truncated === true && typeof page1.cursor === "string", JSON.stringify({ t: page1.truncated, c: !!page1.cursor }));
const page2 = await R2.list({ prefix: `${P}page/`, limit: 2, cursor: page1.cursor });
check("the cursor continues where the previous page stopped",
  page2.objects[0].key.endsWith("02"), page2.objects.map((o) => o.key).join(","));
const delimited = await R2.list({ prefix: P, delimiter: "/" });
check("a delimiter yields delimitedPrefixes, R2's name for CommonPrefixes",
  delimited.delimitedPrefixes.includes(`${P}page/`), JSON.stringify(delimited.delimitedPrefixes));

// ── checksums ───────────────────────────────────────────────────────────────
// R2 reports the MD5 of a single-part upload as checksums.md5 (an ArrayBuffer;
// toJSON() gives hex). S3's ETag for such an object IS that digest, so the
// value is compared against an independent MD5 of the bytes, not to itself.
const sumBytes = new TextEncoder().encode("checksum me, but honestly");
const sumHex = createHash("md5").update(sumBytes).digest("hex");
const sumPut = await R2.put(`${P}sum.bin`, sumBytes);
const hex = (b) => b instanceof ArrayBuffer ? Buffer.from(b).toString("hex") : String(b);
check("put returns checksums.md5 — an ArrayBuffer equal to the MD5 of the bytes, computed independently",
  sumPut.checksums?.md5 instanceof ArrayBuffer && hex(sumPut.checksums.md5) === sumHex, `got ${hex(sumPut.checksums?.md5)} want ${sumHex}`);
check("and checksums.toJSON() gives the hex form, as R2's R2StringChecksums does",
  sumPut.checksums?.toJSON?.().md5 === sumHex, JSON.stringify(sumPut.checksums));
const sumListed = (await R2.list({ prefix: `${P}sum.bin` })).objects[0];
check("a listed object carries the same checksums.md5",
  sumListed && hex(sumListed.checksums?.md5) === sumHex, `got ${hex(sumListed?.checksums?.md5)}`);

// A multipart ETag ends in "-N" and is not a digest of anything. MinIO never
// answers one for this client's single-part puts, so a stub does.
{
  const srv = createServer((req, res) => {
    res.writeHead(200, { etag: '"d41d8cd98f00b204e9800998ecf8427e-2"', "content-length": "0", "last-modified": new Date().toUTCString() });
    res.end();
  });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  const parts = r2Bucket({ endpoint: `http://127.0.0.1:${srv.address().port}`, bucket: BUCKET, accessKeyId: KEY, secretAccessKey: SECRET, region: "us-east-1" });
  const multi = await parts.head("k");
  srv.close();
  check("a multipart ETag ('…-2') is no digest: checksums carries no md5 rather than a wrong one",
    multi !== null && multi.checksums.md5 === undefined && JSON.stringify(multi.checksums) === "{}", JSON.stringify(multi?.checksums));
}

// ── delete ──────────────────────────────────────────────────────────────────
await R2.delete(`${P}hello.txt`);
check("delete removes the object", (await R2.head(`${P}hello.txt`)) === null);
let deleteThrew = null;
try { await R2.delete(`${P}never-existed`); } catch (e) { deleteThrew = String(e?.message ?? e); }
check("deleting something that is not there is not an error", deleteThrew === null, String(deleteThrew));
await R2.delete([`${P}doc.json`, `${P}bin`]);
check("delete takes an array of keys",
  (await R2.head(`${P}doc.json`)) === null && (await R2.head(`${P}bin`)) === null);

// Clean up the rest of the run's prefix.
const left = await R2.list({ prefix: P });
if (left.objects.length) await R2.delete(left.objects.map((o) => o.key));

// ── every type put() claims to accept ───────────────────────────────────────
// R2 takes a string, an ArrayBuffer, a view, a Blob, a ReadableStream or null.
// The string, the view and the stream were claimed; the rest were branches in
// toBytes that no claim reached, so a wrong one would ship as an object with
// the wrong bytes in it rather than as an error.
{
  const cases = {
    "a null body":       [null, ""],
    "an undefined body": [undefined, ""],
    "an ArrayBuffer":    [new TextEncoder().encode("from-arraybuffer").buffer, "from-arraybuffer"],
    "a Blob":            [new Blob(["from-blob"]), "from-blob"],
    "a Response":        [new Response("from-response"), "from-response"],
  };
  const wrong = [];
  for (const [label, [value, want]] of Object.entries(cases)) {
    const k = `${P}type/${label.replace(/\W+/g, "-")}`;
    await R2.put(k, value);
    const got = await (await R2.get(k)).text();
    if (got !== want) wrong.push(`${label}: ${JSON.stringify(got)} != ${JSON.stringify(want)}`);
  }
  check("put stores the right bytes for every body type R2 accepts",
    wrong.length === 0, wrong.join("; "));
  check("and a null body is a zero-length object, not a missing one",
    (await R2.head(`${P}type/a-null-body`))?.size === 0,
    JSON.stringify(await R2.head(`${P}type/a-null-body`)));
}

// A header-safe entry must still cross the wire as a plain x-amz-meta-*, or an
// object this writes stops being readable to any other S3 client. The pack is
// for what a header cannot carry, not for everything.
{
  await R2.put(`${P}plainmeta`, "v", {
    customMetadata: { owner: "platinum", note: "café" },
    httpMetadata: { contentType: "text/plain" },
  });
  const url = `${ENDPOINT}/${BUCKET}/${P}plainmeta`;
  const signed = await signRequest({ method: "HEAD", url, headers: {}, accessKeyId: KEY, secretAccessKey: SECRET, region: "us-east-1", service: "s3" });
  const wire = await fetch(url, { method: "HEAD", headers: signed });
  check("a header-safe custom metadata entry is a plain x-amz-meta-* on the wire",
    wire.headers.get("x-amz-meta-owner") === "platinum", JSON.stringify(wire.headers.get("x-amz-meta-owner")));
  check("an httpMetadata value that is already header-safe is sent as itself and NOT packed",
    wire.headers.get("content-type") === "text/plain"
      && !(wire.headers.get("x-amz-meta-platinum-meta-v1") ?? "").includes("h%3A"),
    JSON.stringify([wire.headers.get("content-type"), wire.headers.get("x-amz-meta-platinum-meta-v1")]));
  check("and only the awkward one is packed",
    wire.headers.get("x-amz-meta-note") === null && wire.headers.get("x-amz-meta-platinum-meta-v1")?.includes("caf") === true,
    JSON.stringify([wire.headers.get("x-amz-meta-note"), wire.headers.get("x-amz-meta-platinum-meta-v1")]));
}

// An error body that is not S3's XML at all — a proxy's HTML page, a gateway's
// plain text. The status alone is useless; the body has to survive into the
// message or there is nothing to debug with.
{
  const srv = createServer((req, res) => { res.writeHead(502, { "content-type": "text/plain" }); res.end("upstream connect error"); });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  const proxied = r2Bucket({ endpoint: `http://127.0.0.1:${srv.address().port}`, bucket: BUCKET, accessKeyId: KEY, secretAccessKey: SECRET, region: "us-east-1" });
  const e = await quiet(() => proxied.get("k"));
  srv.close();
  check("a non-XML error body is reported verbatim rather than swallowed for lack of a <Code>",
    e.threw?.includes("502") && e.threw?.includes("upstream connect error"), String(e.threw));
}

// STS credentials carry a session token, which must be SIGNED and not merely
// sent — an unsigned x-amz-security-token is a 403 on every temporary credential.
{
  const signed = await signRequest({
    method: "GET", url: `${ENDPOINT}/${BUCKET}`, headers: {},
    accessKeyId: KEY, secretAccessKey: SECRET, sessionToken: "FQoGZXIvYXdzEJr__TOKEN", region: "us-east-1", service: "s3",
  });
  check("a session token is sent as x-amz-security-token",
    signed["x-amz-security-token"] === "FQoGZXIvYXdzEJr__TOKEN", JSON.stringify(Object.keys(signed)));
  check("and is inside SignedHeaders, so the signature covers it",
    /SignedHeaders=[^,]*x-amz-security-token/.test(signed.authorization ?? signed.Authorization ?? ""),
    String(signed.authorization ?? signed.Authorization));
  const without = await signRequest({ method: "GET", url: `${ENDPOINT}/${BUCKET}`, headers: {}, accessKeyId: KEY, secretAccessKey: SECRET, region: "us-east-1", service: "s3" });
  check("while a request with no session token does not sign a header it never sent",
    !("x-amz-security-token" in without) && !/x-amz-security-token/.test(without.authorization ?? without.Authorization ?? ""));
}

// ── onlyIf: the conditional write that was not conditional ──────────────────
// put() built no precondition headers at all — get() did, put() did not — and
// yet checked for the 412 only a precondition can produce. So
// `if (res.status === 412) return null` read like the feature was there while
// every conditional write went through. Measured against MinIO: a put with a
// deliberately stale etagMatches returned an object and the value changed.
//
// That is optimistic concurrency silently not working. Two writers both
// succeed, one clobbers the other, and nothing anywhere reports it — the worst
// failure this file could have, because the caller's whole reason for using
// onlyIf is that it does not trust itself to be the only writer.
{
  const k = `${P}cas`;
  await R2.put(k, "v1");
  const live = (await R2.head(k)).etag;
  const stale = "0".repeat(32);

  const refused = await R2.put(k, "clobbered", { onlyIf: { etagMatches: stale } });
  check("a put whose etagMatches is stale is REFUSED, and reports it as null",
    refused === null, JSON.stringify(refused && Object.keys(refused)));
  check("and the value is untouched — this is the whole point of compare-and-swap",
    (await (await R2.get(k)).text()) === "v1", await (await R2.get(k)).text());

  const won = await R2.put(k, "v2", { onlyIf: { etagMatches: live } });
  check("the same put with the CURRENT etag goes through",
    won !== null && (await (await R2.get(k)).text()) === "v2");

  check("etagDoesNotMatch:* refuses to overwrite a key that exists",
    (await R2.put(k, "v3", { onlyIf: { etagDoesNotMatch: "*" } })) === null,
    await (await R2.get(k)).text());
  check("and creates one that does not — create-if-absent, the other half",
    (await R2.put(`${P}cas-new`, "created", { onlyIf: { etagDoesNotMatch: "*" } })) !== null);

  // The time conditions. They work on a conditional GET and cannot be enforced
  // on a write by S3, so the write REFUSES rather than accepting a header the
  // storage ignores — measured: a PUT carrying if-unmodified-since went through
  // and changed the value.
  const past = new Date(Date.now() - 3600_000), future = new Date(Date.now() + 3600_000);
  check("get with uploadedBefore in the future returns the body",
    (await R2.get(k, { onlyIf: { uploadedBefore: future } }))?.body !== undefined);
  check("get with uploadedBefore in the past returns an object with NO body, not a throw",
    (await R2.get(k, { onlyIf: { uploadedBefore: past } }))?.body === undefined);
  check("get with uploadedAfter in the past returns the body",
    (await R2.get(k, { onlyIf: { uploadedAfter: past } }))?.body !== undefined);
  check("get with uploadedAfter in the future returns no body",
    (await R2.get(k, { onlyIf: { uploadedAfter: future } }))?.body === undefined);
  const timed = await quiet(() => R2.put(k, "v4", { onlyIf: { uploadedBefore: past } }));
  check("a time precondition on a PUT is refused at the call site, not ignored",
    typeof timed?.threw === "string" && timed.threw.includes("uploadedBefore"), JSON.stringify(timed));
  check("and the refusal names what DOES work instead of just saying no",
    timed.threw.includes("etagMatches") && timed.threw.includes("etagDoesNotMatch"), timed.threw);
  check("the value survived the refusal", (await (await R2.get(k)).text()) === "v2");
}

// ── when S3 itself fails ────────────────────────────────────────────────────
// Every operation above has a `!res.ok` guard, and until now not one of them
// could fail: MinIO answers, so the branch was never taken. A shim that returns
// undefined instead of throwing on a 500 turns a storage outage into corrupt
// data — get() answers nothing, the caller writes a default, and the object is
// gone. So the backend is made to fail on purpose.
{
  const xml = `<?xml version="1.0"?><Error><Code>InternalError</Code><Message>We encountered an internal error</Message></Error>`;
  const srv = createServer((req, res) => { res.writeHead(500, { "content-type": "application/xml" }); res.end(xml); });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  const sick = r2Bucket({ endpoint: `http://127.0.0.1:${srv.address().port}`, bucket: BUCKET, accessKeyId: KEY, secretAccessKey: SECRET, region: "us-east-1" });
  const ops = {
    head: () => sick.head("k"), get: () => sick.get("k"), put: () => sick.put("k", "v"),
    delete: () => sick.delete("k"), list: () => sick.list(),
  };
  const errs = {};
  for (const [name, fn] of Object.entries(ops)) errs[name] = await quiet(fn);
  srv.close();
  const silent = Object.entries(errs).filter(([, e]) => !e?.threw);
  check("a 500 from S3 THROWS on every operation — none of them answers null or undefined",
    silent.length === 0, `silently returned: ${JSON.stringify(silent)}`);
  const unnamed = Object.entries(errs).filter(([name, e]) => !e.threw?.includes(name === "delete" ? "delete" : name));
  check("and the message says which operation failed",
    unnamed.length === 0, JSON.stringify(errs));
  check("get, put, delete and list carry S3's own error code, not just the status",
    ["get", "put", "delete", "list"].every((n) => errs[n].threw.includes("InternalError")), JSON.stringify(errs));
  // head is the exception, and deliberately: a HEAD response has no body, so
  // there is no error document to read a code out of. Status only, said here so
  // the asymmetry is a decision rather than an oversight.
  check("head has only the status, because a HEAD reply has no body to parse",
    errs.head.threw.includes("500") && !errs.head.threw.includes("InternalError"), errs.head.threw);
}

console.log(bad ? `\n  ${bad} failure(s) of ${claims}` : `\n  R2 over real S3: ${claims} claims`);
process.exit(bad ? 1 : 0);
