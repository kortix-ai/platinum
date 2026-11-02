// The parity Worker. Every route under /t/ runs checks INSIDE the runtime and
// answers {ok, checks:[{name, ok, detail?}]}, so a verdict never depends on how
// the caller parses a body. Keys carry the caller's ?run= id, so two runs
// against one deployment never read each other's state.
import { DurableObject, WorkerEntrypoint, WorkflowEntrypoint } from "cloudflare:workers";
import { connect } from "cloudflare:sockets";
import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import path from "node:path";
import util from "node:util";
// (module (func (export "add") (param i32 i32) (result i32) local.get 0 local.get 1 i32.add))
import addModule from "./add.wasm";

function suite() {
  const checks = [];
  const check = (name, cond, detail) =>
    checks.push(cond ? { name, ok: true } : { name, ok: false, detail: String(detail ?? "") });
  // A throw inside one probe is that probe's failure, not the route's 500.
  const step = async (name, fn) => {
    try { await fn(); } catch (e) { checks.push({ name, ok: false, detail: `threw: ${e?.stack ?? e}` }); }
  };
  const done = (extra = {}) => Response.json({ ok: checks.every((c) => c.ok), checks, ...extra });
  return { check, step, done };
}

const hex = (buf) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
const sha256 = async (data) => hex(await crypto.subtle.digest("SHA-256", typeof data === "string" ? new TextEncoder().encode(data) : data));
const bytes = (n, seed = 7) => { const b = new Uint8Array(n); for (let i = 0; i < n; i++) b[i] = (i * 31 + seed) & 255; return b; };
const streamOf = (buf, chunk = 64 * 1024) => new ReadableStream({
  start(c) { for (let o = 0; o < buf.length; o += chunk) c.enqueue(buf.subarray(o, o + chunk)); c.close(); },
});

// ---------------------------------------------------------------- KV
async function testKV(env, run) {
  const { check, step, done } = suite();
  const k = (s) => `kv/${run}/${s}`;
  await step("put/get text", async () => {
    await env.KV.put(k("a"), "1");
    check("get returns the value", (await env.KV.get(k("a"))) === "1");
  });
  await step("metadata", async () => {
    await env.KV.put(k("m"), "v", { metadata: { region: "eu", n: 3 } });
    const r = await env.KV.getWithMetadata(k("m"));
    check("getWithMetadata value", r.value === "v", JSON.stringify(r));
    check("getWithMetadata metadata", r.metadata?.region === "eu" && r.metadata?.n === 3, JSON.stringify(r.metadata));
  });
  await step("types", async () => {
    await env.KV.put(k("j"), JSON.stringify({ x: [1, 2] }));
    check("json type", (await env.KV.get(k("j"), "json"))?.x?.[1] === 2);
    check("json options form", (await env.KV.get(k("j"), { type: "json" }))?.x?.[0] === 1);
    await env.KV.put(k("bin"), bytes(300));
    const ab = await env.KV.get(k("bin"), "arrayBuffer");
    check("arrayBuffer round-trip", ab && (await sha256(ab)) === (await sha256(bytes(300))));
    const st = await env.KV.get(k("bin"), "stream");
    check("stream type", st && (await sha256(await new Response(st).arrayBuffer())) === (await sha256(bytes(300))));
  });
  await step("list + cursor", async () => {
    for (const s of ["l1", "l2", "l3"]) await env.KV.put(k(s), s);
    const all = await env.KV.list({ prefix: k("l") });
    check("list by prefix sorted", all.keys.map((x) => x.name).join() === [k("l1"), k("l2"), k("l3")].join(), JSON.stringify(all.keys));
    const p1 = await env.KV.list({ prefix: k("l"), limit: 2 });
    check("first page is limited", p1.keys.length === 2 && p1.list_complete === false && !!p1.cursor, JSON.stringify(p1));
    const p2 = await env.KV.list({ prefix: k("l"), cursor: p1.cursor });
    check("cursor continues", p2.keys.length === 1 && p2.keys[0].name === k("l3") && p2.list_complete === true, JSON.stringify(p2));
  });
  await step("expiration", async () => {
    await env.KV.put(k("ttl"), "x", { expirationTtl: 600 });
    const l = await env.KV.list({ prefix: k("ttl") });
    const exp = l.keys[0]?.expiration;
    const now = Math.floor(Date.now() / 1000);
    check("list reports expiration", exp >= now + 590 && exp <= now + 610, JSON.stringify(l.keys));
  });
  await step("delete", async () => {
    await env.KV.delete(k("a"));
    check("deleted key reads null", (await env.KV.get(k("a"))) === null);
  });
  // > 1 MiB leaves the namespace cell and goes to the fleet bucket (kv/blobs-v2),
  // i.e. through Platinum's on-host S3 gateway.
  await step("value above 1 MiB", async () => {
    const big = bytes(2 * 1024 * 1024 + 17, 3);
    await env.KV.put(k("big"), big);
    const back = await env.KV.get(k("big"), "arrayBuffer");
    check("2 MiB value round-trips through the bucket", back && (await sha256(back)) === (await sha256(big)), back?.byteLength);
    await env.KV.delete(k("big"));
    check("2 MiB value deletes", (await env.KV.get(k("big"))) === null);
  });
  await step("ReadableStream value", async () => {
    await env.KV.put(k("st"), streamOf(bytes(200 * 1024, 9)));
    const back = await env.KV.get(k("st"), "arrayBuffer");
    check("stream put round-trips", back && (await sha256(back)) === (await sha256(bytes(200 * 1024, 9))));
  });
  return done();
}

// ---------------------------------------------------------------- R2
async function testR2(env, run) {
  const { check, step, done } = suite();
  const k = (s) => `r2/${run}/${s}`;
  await step("put/head/get", async () => {
    const put = await env.R2.put(k("hello.txt"), "hello parity", {
      httpMetadata: { contentType: "text/plain", cacheControl: "max-age=60" },
      customMetadata: { owner: "parity", n: "1" },
    });
    check("put returns an object", put && put.size === 12 && !!put.etag, JSON.stringify(put));
    const h = await env.R2.head(k("hello.txt"));
    check("head size/etag", h?.size === 12 && h.etag === put.etag, JSON.stringify(h));
    check("head httpMetadata", h?.httpMetadata?.contentType === "text/plain" && h.httpMetadata.cacheControl === "max-age=60", JSON.stringify(h?.httpMetadata));
    check("head customMetadata", h?.customMetadata?.owner === "parity", JSON.stringify(h?.customMetadata));
    const g = await env.R2.get(k("hello.txt"));
    check("get body", (await g.text()) === "hello parity");
    const hdr = new Headers(); g.writeHttpMetadata(hdr);
    check("writeHttpMetadata", hdr.get("content-type") === "text/plain");
    check("httpEtag is quoted", g.httpEtag === `"${g.etag}"`, g.httpEtag);
  });
  await step("a stored Content-Encoding", async () => {
    // Metadata, not a transport: R2 hands back the bytes it stored. A gateway
    // that lets its HTTP client gunzip on the way answers with other bytes.
    const gz = Uint8Array.from(atob("H4sIAAAAAAAC/8tIzcnJV0iv4soYOgwAi39ZYrQAAAA="), (c) => c.charCodeAt(0));
    await env.R2.put(k("enc.gz"), gz, { httpMetadata: { contentType: "text/plain", contentEncoding: "gzip" } });
    const g = await env.R2.get(k("enc.gz"));
    const back = new Uint8Array(await g.arrayBuffer());
    check("get returns the stored bytes", (await sha256(back)) === (await sha256(gz)), `${back.length} bytes back, ${gz.length} stored`);
    check("contentEncoding round-trips", g.httpMetadata?.contentEncoding === "gzip", JSON.stringify(g.httpMetadata));
  });
  await step("ranges", async () => {
    const r = await env.R2.get(k("hello.txt"), { range: { offset: 6, length: 3 } });
    check("offset+length", (await r.text()) === "par");
    const s = await env.R2.get(k("hello.txt"), { range: { suffix: 6 } });
    check("suffix", (await s.text()) === "parity");
  });
  await step("conditional get", async () => {
    const miss = await env.R2.get(k("hello.txt"), { onlyIf: { etagMatches: "nope" } });
    check("failed precondition returns no body", miss !== null && !("body" in miss && miss.body), JSON.stringify(miss));
  });
  await step("keys", async () => {
    for (const key of [k("dir/sp ace/ü~*.txt"), k("a//b"), k("a/b"), k("trail/")]) {
      await env.R2.put(key, key);
      const back = await env.R2.get(key);
      check(`key round-trips: ${JSON.stringify(key.slice(k("").length))}`, back && (await back.text()) === key);
    }
  });
  await step("list", async () => {
    const l = await env.R2.list({ prefix: k("a/"), include: ["customMetadata", "httpMetadata"] });
    check("list prefix", l.objects.some((o) => o.key === k("a/b")), JSON.stringify(l.objects.map((o) => o.key)));
    const d = await env.R2.list({ prefix: k(""), delimiter: "/" });
    check("delimiter groups prefixes", d.delimitedPrefixes.includes(k("dir/")), JSON.stringify(d.delimitedPrefixes));
    const m = await env.R2.list({ prefix: k("hello"), include: ["customMetadata"] });
    check("list include customMetadata", m.objects[0]?.customMetadata?.owner === "parity", JSON.stringify(m.objects[0]));
  });
  await step("multipart", async () => {
    const up = await env.R2.createMultipartUpload(k("mp.bin"), { httpMetadata: { contentType: "application/x-parity" } });
    const a = bytes(5 * 1024 * 1024, 1), b = bytes(1234, 2);
    const p1 = await up.uploadPart(1, a);
    const p2 = await up.uploadPart(2, b);
    const obj = await up.complete([p1, p2]);
    check("complete size", obj.size === a.length + b.length, obj.size);
    const back = await env.R2.get(k("mp.bin"));
    const all = new Uint8Array(await back.arrayBuffer());
    check("multipart content", all.length === a.length + b.length && (await sha256(all.subarray(0, a.length))) === (await sha256(a)));
    check("multipart httpMetadata", back.httpMetadata?.contentType === "application/x-parity", JSON.stringify(back.httpMetadata));
  });
  // A streamed body above 8 MiB becomes a multipart upload inside celld.
  await step("streamed 9 MiB put", async () => {
    const big = bytes(9 * 1024 * 1024, 5);
    await env.R2.put(k("big.bin"), streamOf(big));
    const back = await env.R2.get(k("big.bin"));
    check("9 MiB streamed put round-trips", (await sha256(await back.arrayBuffer())) === (await sha256(big)));
  });
  // Single deletes are DELETE; delete([...]) is S3 DeleteObjects (POST ?delete).
  await step("delete one", async () => {
    await env.R2.delete(k("a/b"));
    check("single delete", (await env.R2.head(k("a/b"))) === null);
  });
  await step("delete many", async () => {
    await env.R2.delete([k("hello.txt"), k("enc.gz"), k("mp.bin"), k("big.bin"), k("a//b"), k("trail/"), k("dir/sp ace/ü~*.txt")]);
    const left = await env.R2.list({ prefix: k("") });
    check("batch delete empties the prefix", left.objects.length === 0, JSON.stringify(left.objects.map((o) => o.key)));
  });
  return done();
}

// ---------------------------------------------------------------- D1
async function testD1(env, run) {
  const { check, step, done } = suite();
  const t = `t_${run.replace(/[^a-z0-9]/gi, "_")}`;
  await step("schema + writes", async () => {
    await env.DB.exec(`CREATE TABLE IF NOT EXISTS ${t} (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, n INTEGER)`);
    const w = await env.DB.prepare(`INSERT INTO ${t} (name, n) VALUES (?, ?)`).bind("a", 1).run();
    check("run meta.changes", w.meta.changes === 1 && w.meta.last_row_id >= 1, JSON.stringify(w.meta));
    const b = await env.DB.batch([
      env.DB.prepare(`INSERT INTO ${t} (name, n) VALUES (?, ?)`).bind("b", 2),
      env.DB.prepare(`INSERT INTO ${t} (name, n) VALUES (?, ?)`).bind("c", 3),
    ]);
    check("batch", b.length === 2 && b.every((r) => r.success), JSON.stringify(b.map((r) => r.meta)));
  });
  await step("reads", async () => {
    check("first(col)", (await env.DB.prepare(`SELECT sum(n) AS s FROM ${t}`).first("s")) === 6);
    const all = await env.DB.prepare(`SELECT name FROM ${t} ORDER BY id`).all();
    check("all()", all.results.map((r) => r.name).join() === "a,b,c", JSON.stringify(all.results));
    const raw = await env.DB.prepare(`SELECT name, n FROM ${t} ORDER BY id`).raw();
    check("raw()", JSON.stringify(raw[2]) === JSON.stringify(["c", 3]), JSON.stringify(raw));
  });
  await step("errors surface", async () => {
    let msg = "";
    try { await env.DB.prepare("SELECT * FROM no_such_table_xyz").all(); } catch (e) { msg = String(e?.message ?? e); }
    check("bad SQL rejects", /no such table/i.test(msg), msg);
  });
  return done();
}

// ---------------------------------------------------------------- Durable Objects
export class Probe extends DurableObject {
  async fetch(request) {
    const url = new URL(request.url);
    if (url.pathname === "/alarm/arm") {
      await this.ctx.storage.setAlarm(Date.now() + Number(url.searchParams.get("ms") ?? 2000));
      return Response.json({ armed: await this.ctx.storage.getAlarm() });
    }
    if (url.pathname === "/alarm/state") {
      return Response.json({ fires: (await this.ctx.storage.get("fires")) ?? 0, pending: await this.ctx.storage.getAlarm() });
    }
    return new Response("probe", { status: 404 });
  }
  async alarm() {
    await this.ctx.storage.put("fires", ((await this.ctx.storage.get("fires")) ?? 0) + 1);
  }
  // RPC: every storage surface, measured from inside the object.
  async storageChecks() {
    const out = [];
    const c = (name, ok, detail) => out.push(ok ? { name, ok: true } : { name, ok: false, detail: String(detail ?? "") });
    const s = this.ctx.storage;
    await s.put("k1", { nested: [1, 2, 3] });
    c("async put/get structured", (await s.get("k1"))?.nested?.[2] === 3);
    await s.put({ m1: 1, m2: 2 });
    const many = await s.get(["m1", "m2"]);
    c("multi get", many.get("m1") === 1 && many.get("m2") === 2);
    const listed = await s.list({ prefix: "m" });
    c("list prefix", [...listed.keys()].join() === "m1,m2", [...listed.keys()].join());
    await s.delete("m1");
    c("delete", (await s.get("m1")) === undefined);
    s.sql.exec("CREATE TABLE IF NOT EXISTS t (k TEXT PRIMARY KEY, v INTEGER)");
    s.sql.exec("INSERT OR REPLACE INTO t VALUES (?, ?)", "x", 41);
    s.sql.exec("UPDATE t SET v = v + 1 WHERE k = ?", "x");
    c("sql exec/one", s.sql.exec("SELECT v FROM t WHERE k = ?", "x").one().v === 42);
    try {
      s.transactionSync(() => { s.sql.exec("UPDATE t SET v = 0 WHERE k = 'x'"); throw new Error("rollback"); });
    } catch {}
    c("transactionSync rolls back", s.sql.exec("SELECT v FROM t WHERE k = 'x'").one().v === 42);
    await s.transaction(async (txn) => { await txn.put("tx", "committed"); });
    c("async transaction commits", (await s.get("tx")) === "committed");
    s.kv.put("synckv", 7);
    c("sync kv api", s.kv.get("synckv") === 7);
    c("sql databaseSize", s.sql.databaseSize > 0, s.sql.databaseSize);
    c("ctx.id.name", this.ctx.id.name === "parity-probe", this.ctx.id.name);
    return out;
  }
  async add(a, b) { return a + b; }
  async remember(v) { await this.ctx.storage.put("persist", v); return v; }
  async recall() { return (await this.ctx.storage.get("persist")) ?? null; }
  // FLEET (../fleet.sh). One object has one writer however many nodes serve the
  // Worker: an append answered "ok" is durable, and a tally counts deliveries.
  async append(seq) {
    this.ctx.storage.sql.exec("CREATE TABLE IF NOT EXISTS log (seq INTEGER PRIMARY KEY)");
    this.ctx.storage.sql.exec("INSERT OR IGNORE INTO log VALUES (?)", seq);
    // The row count after this write: one writer never hands out a count twice.
    return `ok ${this.ctx.storage.sql.exec("SELECT count(*) AS n FROM log").one().n}`;
  }
  async logged() {
    this.ctx.storage.sql.exec("CREATE TABLE IF NOT EXISTS log (seq INTEGER PRIMARY KEY)");
    return this.ctx.storage.sql.exec("SELECT seq FROM log ORDER BY seq").toArray().map((r) => r.seq);
  }
  async tally(key) {
    this.ctx.storage.sql.exec("CREATE TABLE IF NOT EXISTS tally (k TEXT PRIMARY KEY, n INTEGER NOT NULL)");
    this.ctx.storage.sql.exec("INSERT INTO tally VALUES (?, 1) ON CONFLICT (k) DO UPDATE SET n = n + 1", key);
  }
  async tallies() {
    this.ctx.storage.sql.exec("CREATE TABLE IF NOT EXISTS tally (k TEXT PRIMARY KEY, n INTEGER NOT NULL)");
    return Object.fromEntries(this.ctx.storage.sql.exec("SELECT k, n FROM tally ORDER BY k").toArray().map((r) => [r.k, r.n]));
  }
  // DISTRIBUTION (../dist.sh). Reads only: the rows append() wrote, so an
  // object that moved proves its state moved with it.
  async ping() { return this.ctx.storage.sql.exec("SELECT count(*) AS n FROM log").one().n; }
}

// Hibernatable WebSocket echo: the count lives in storage, so it survives the
// isolate being evicted between messages.
export class Sock extends DurableObject {
  async fetch(request) {
    if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") return new Response("upgrade required", { status: 426 });
    const pair = new WebSocketPair();
    this.ctx.acceptWebSocket(pair[0]);
    return new Response(null, { status: 101, webSocket: pair[1] });
  }
  async webSocketMessage(ws, msg) {
    const count = ((await this.ctx.storage.get("count")) ?? 0) + 1;
    await this.ctx.storage.put("count", count);
    ws.send(JSON.stringify({ echo: msg, count, sockets: this.ctx.getWebSockets().length }));
  }
  async webSocketClose(ws, code, reason) { ws.close(code, reason); }
}

const FACET_CODE = `
  import { DurableObject } from "cloudflare:workers";
  export class App extends DurableObject {
    async fetch() {
      const n = (this.ctx.storage.kv.get("n") ?? 0) + 1;
      this.ctx.storage.kv.put("n", n);
      return new Response(String(n));
    }
  }
`;
export class Supervisor extends DurableObject {
  async fetch(request) {
    const worker = this.env.LOADER.get("parity-facet-v1", () => ({
      compatibilityDate: "2026-01-01",
      mainModule: "app.js",
      modules: { "app.js": FACET_CODE },
    }));
    const facet = this.ctx.facets.get("app", () => ({ class: worker.getDurableObjectClass("App") }));
    return facet.fetch(request);
  }
}

async function testDO(env) {
  const { check, step, done } = suite();
  const stub = env.PROBE.getByName("parity-probe");
  await step("storage", async () => { for (const c of await stub.storageChecks()) check(c.name, c.ok, c.detail); });
  await step("rpc", async () => {
    check("RPC method", (await stub.add(2, 3)) === 5);
    check("idFromName is stable", env.PROBE.idFromName("x").equals(env.PROBE.idFromName("x")));
    check("newUniqueId differs", !env.PROBE.newUniqueId().equals(env.PROBE.newUniqueId()));
  });
  await step("facet", async () => {
    const sup = env.SUPERVISOR.getByName("parity");
    const a = Number(await (await sup.fetch("http://do/facet")).text());
    const b = Number(await (await sup.fetch("http://do/facet")).text());
    check("facet storage persists across calls", b === a + 1, `${a} -> ${b}`);
  });
  return done();
}

// ---------------------------------------------------------------- Queues
async function queueSend(env, run, n, fail) {
  const msgs = Array.from({ length: n }, (_, i) => ({ body: { run, i, fail: fail && i === 0 } }));
  await env.Q.sendBatch(msgs);
  await env.Q.send({ run, i: n, fail: false }, { contentType: "json" });
  return Response.json({ ok: true, sent: n + 1 });
}
async function queueStatus(env, run) {
  const got = await env.KV.list({ prefix: `q/${run}/` });
  const dlq = await env.KV.list({ prefix: `dlq/${run}/` });
  return Response.json({ delivered: got.keys.map((k) => k.name.split("/").pop()).sort(), dead: dlq.keys.map((k) => k.name.split("/").pop()) });
}

// ---------------------------------------------------------------- Workflows
export class ParityFlow extends WorkflowEntrypoint {
  async run(event, step) {
    const a = await step.do("first", async () => event.payload.start + 1);
    await step.sleep("nap", event.payload.nap ?? "1 second");
    const b = await step.do("second", { retries: { limit: 2, delay: "1 second" } }, async () => a * 10);
    // Created with wait: then it waits for an "approve" event (run.mjs).
    const approved = event.payload.wait ? (await step.waitForEvent("approval", { type: "approve", timeout: "5 minutes" })).payload : undefined;
    return { a, b, self: typeof self, approved };
  }
}

// ---------------------------------------------------------------- Dynamic Workers
export class Tail extends WorkerEntrypoint {
  async tail(events) {
    for (const e of events) {
      const logged = e.logs.map((l) => l.message.join(" ")).join("|");
      await this.env.KV.put(`tail/${this.ctx.props.run}`, JSON.stringify({ outcome: e.outcome, logged }));
    }
  }
}
async function testLoader(env, ctx, run) {
  const { check, step, done } = suite();
  await step("load + fetch", async () => {
    const w = env.LOADER.get(`parity-dyn-${run}`, () => ({
      compatibilityDate: "2026-01-01",
      mainModule: "w.js",
      modules: {
        "w.js": `import { twice } from "./lib/m.js";
                 export default { fetch(req, env) { console.log("dyn-log"); return new Response("dyn:" + twice(21) + ":" + env.GREETING + ":" + typeof self); } };`,
        "lib/m.js": `export const twice = (x) => x * 2;`,
      },
      env: { GREETING: "hi" },
      tails: [ctx.exports.Tail({ props: { run } })],
    }));
    const r = await w.getEntrypoint().fetch("http://dyn/");
    check("dynamic worker answers with its own env and relative import", (await r.text()) === "dyn:42:hi:object");
  });
  await step("globalOutbound null blocks egress", async () => {
    const w = env.LOADER.load({
      compatibilityDate: "2026-01-01",
      mainModule: "w.js",
      modules: { "w.js": `export default { async fetch() { try { await fetch("https://example.com"); return new Response("egress"); } catch { return new Response("blocked"); } } };` },
      globalOutbound: null,
    });
    check("fetch throws with globalOutbound: null", (await (await w.getEntrypoint().fetch("http://dyn/")).text()) === "blocked");
  });
  await step("cpu limit", async () => {
    const w = env.LOADER.load({
      compatibilityDate: "2026-01-01",
      mainModule: "w.js",
      modules: { "w.js": `export default { fetch() { let x = 0; for (;;) { x++; } } };` },
      limits: { cpuMs: 50 },
    });
    let threw = false;
    try { const r = await w.getEntrypoint().fetch("http://dyn/"); threw = r.status >= 500; } catch { threw = true; }
    check("an infinite loop is stopped by limits.cpuMs", threw);
  });
  return done();
}

// ---------------------------------------------------------------- web platform
async function testWeb(env) {
  const { check, step, done } = suite();
  await step("crypto", async () => {
    check("digest", (await sha256("abc")) === "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
    check("randomUUID", /^[0-9a-f-]{36}$/.test(crypto.randomUUID()));
    const ed = await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"]);
    const sig = await crypto.subtle.sign("Ed25519", ed.privateKey, new TextEncoder().encode("m"));
    check("Ed25519 sign/verify", await crypto.subtle.verify("Ed25519", ed.publicKey, sig, new TextEncoder().encode("m")));
    const x1 = await crypto.subtle.generateKey({ name: "X25519" }, true, ["deriveBits"]);
    const x2 = await crypto.subtle.generateKey({ name: "X25519" }, true, ["deriveBits"]);
    const s1 = await crypto.subtle.deriveBits({ name: "X25519", public: x2.publicKey }, x1.privateKey, 256);
    const s2 = await crypto.subtle.deriveBits({ name: "X25519", public: x1.publicKey }, x2.privateKey, 256);
    check("X25519 agreement", hex(s1) === hex(s2));
    const hk = await crypto.subtle.importKey("raw", new TextEncoder().encode("key"), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
    check("HMAC-SHA256 vector", hex(await crypto.subtle.sign("HMAC", hk, new TextEncoder().encode("The quick brown fox jumps over the lazy dog"))) === "f7bc83f430538424b13298e6aa6fb143ef4d59a14946175997479dbc2d1a3cd8");
    const ak = await crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const ct = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, ak, new TextEncoder().encode("secret"));
    check("AES-GCM round-trip", new TextDecoder().decode(await crypto.subtle.decrypt({ name: "AES-GCM", iv }, ak, ct)) === "secret");
    const ec = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, false, ["sign", "verify"]);
    const es = await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, ec.privateKey, new TextEncoder().encode("m"));
    check("ECDSA P-256", await crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, ec.publicKey, es, new TextEncoder().encode("m")));
    const rsa = await crypto.subtle.generateKey({ name: "RSA-OAEP", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" }, false, ["encrypt", "decrypt"]);
    const rc = await crypto.subtle.encrypt({ name: "RSA-OAEP" }, rsa.publicKey, new TextEncoder().encode("r"));
    check("RSA-OAEP", new TextDecoder().decode(await crypto.subtle.decrypt({ name: "RSA-OAEP" }, rsa.privateKey, rc)) === "r");
  });
  await step("node compat", async () => {
    check("node:buffer", Buffer.from("hi").toString("base64") === "aGk=");
    check("node:crypto createHash", createHash("sha256").update("abc").digest("hex").startsWith("ba7816bf"));
    check("node:path", path.join("/a", "b", "../c") === "/a/c");
    check("node:util format", util.format("%s-%d", "x", 5) === "x-5");
    let fired = false; const em = new EventEmitter(); em.on("e", () => { fired = true; }); em.emit("e");
    check("node:events", fired);
  });
  await step("HTMLRewriter", async () => {
    const out = await new HTMLRewriter()
      .on("h1", { element(e) { e.setInnerContent("rewritten"); } })
      .on("a[href]", { element(e) { e.setAttribute("href", "/x"); } })
      .transform(new Response('<h1>old</h1><a href="/y">l</a>')).text();
    check("rewrites elements and attributes", out === '<h1>rewritten</h1><a href="/x">l</a>', out);
  });
  // celld documents an always-miss Cache API (no shared edge cache): put()
  // consumes the response and match() answers undefined. Assert exactly that.
  await step("Cache API (documented always-miss)", async () => {
    const req = new Request("https://parity.invalid/c");
    await caches.default.put(req, new Response("x", { headers: { "cache-control": "max-age=60" } }));
    check("match is a miss", (await caches.default.match(req)) === undefined);
    check("caches.open exists", typeof (await caches.open("named")).match === "function");
  });
  await step("streams + encoding", async () => {
    const { readable, writable } = new TransformStream();
    const w = writable.getWriter(); w.write(new TextEncoder().encode("a")); w.write(new TextEncoder().encode("b")); w.close();
    check("TransformStream", (await new Response(readable).text()) === "ab");
    check("TextDecoder utf-8", new TextDecoder().decode(new Uint8Array([0xc3, 0xbc])) === "ü");
    check("structuredClone", structuredClone({ d: new Date(0) }).d.getTime() === 0);
    check("self is defined", typeof self === "object");
    check("URLPattern", typeof URLPattern === "function" ? new URLPattern({ pathname: "/u/:id" }).exec("https://x/u/7")?.pathname.groups.id === "7" : false);
  });
  // The rest of upstream's runtime-API table (docs/cloudflare-compat.md) that
  // no other check touched.
  await step("WebAssembly (an imported module, as in Wrangler)", async () => {
    check("instance runs", new WebAssembly.Instance(addModule).exports.add(2, 3) === 5);
  });
  await step("MessageChannel, AbortController, EventSource", async () => {
    const { port1, port2 } = new MessageChannel();
    const got = new Promise((r) => { port2.onmessage = (e) => r(e.data); });
    port1.postMessage({ n: 7 });
    check("MessageChannel delivers", (await got)?.n === 7);
    const ac = new AbortController(); ac.abort();
    check("AbortController aborts", ac.signal.aborted && ac.signal.reason?.name === "AbortError", ac.signal.reason?.name);
    check("AbortSignal.timeout", typeof AbortSignal.timeout === "function");
    const sse = new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode("data: hello\n\n")); c.close(); } });
    const es = EventSource.from(sse);
    const msg = await new Promise((r) => { es.onmessage = (e) => r(e.data); setTimeout(() => r(null), 2000); });
    es.close();
    check("EventSource.from reads an event", msg === "hello", msg);
  });
  await step("compression, FormData, Blob", async () => {
    const gz = new Blob(["ab".repeat(500)]).stream().pipeThrough(new CompressionStream("gzip"));
    const back = await new Response(gz.pipeThrough(new DecompressionStream("gzip"))).text();
    check("gzip round trip", back === "ab".repeat(500));
    const fd = new FormData(); fd.append("f", new Blob(["x"], { type: "text/plain" }), "x.txt"); fd.append("k", "v");
    const parsed = await new Response(fd).formData();
    check("FormData round trip", parsed.get("k") === "v" && (await parsed.get("f").text()) === "x");
    check("Blob slice", (await new Blob(["hello"]).slice(1, 3).text()) === "el");
  });
  await step("env", async () => {
    check("vars", env.PARITY_VAR === "parity-v1", env.PARITY_VAR);
    const leaked = Object.keys(env).filter((k) => /AWS_|S3_|SECRET|PT_S3/i.test(k));
    check("no platform credential reaches env", leaked.length === 0, leaked.join());
  });
  return done();
}

async function testNet(env) {
  const { check, step, done } = suite();
  await step("outbound fetch", async () => {
    const r = await fetch("https://example.com/");
    check("https fetch 200", r.status === 200, r.status);
    check("body", (await r.text()).includes("Example Domain"));
  });
  await step("cloudflare:sockets connect()", async () => {
    const sock = connect({ hostname: "example.com", port: 80 });
    const w = sock.writable.getWriter();
    await w.write(new TextEncoder().encode("HEAD / HTTP/1.0\r\nHost: example.com\r\n\r\n"));
    const reader = sock.readable.getReader();
    const { value } = await reader.read();
    check("raw TCP answers HTTP", new TextDecoder().decode(value).startsWith("HTTP/1."));
    await sock.close();
  });
  await step("service binding", async () => {
    check("fetch through SVC", (await (await env.SVC.fetch("http://svc/ping")).text()) === "svc:/ping");
    check("RPC through SVC", (await env.SVC.add(2, 40)) === 42);
  });
  await step("assets binding", async () => {
    const r = await env.ASSETS.fetch("http://assets/hello.txt");
    check("env.ASSETS.fetch", r.status === 200 && (await r.text()).trim() === "hello from a static asset", r.status);
  });
  return done();
}

// ---------------------------------------------------------------- durability
// Written by one run, read back by a later one — across a stop/start, a node
// kill, a failover. Every store a Worker has, each with the same marker.
async function persistWrite(env, run) {
  const v = `${run}:${Date.now()}`;
  await env.KV.put(`persist/${run}`, v);
  await env.R2.put(`persist/${run}`, v);
  await env.DB.exec("CREATE TABLE IF NOT EXISTS persist (run TEXT PRIMARY KEY, v TEXT NOT NULL)");
  await env.DB.prepare("INSERT OR REPLACE INTO persist (run, v) VALUES (?, ?)").bind(run, v).run();
  await env.PROBE.getByName(`persist-${run}`).remember(v);
  return Response.json({ ok: true, v });
}
async function persistRead(env, run, want) {
  const { check, step, done } = suite();
  await step("KV", async () => check("KV value survived", (await env.KV.get(`persist/${run}`)) === want, await env.KV.get(`persist/${run}`)));
  await step("R2", async () => { const o = await env.R2.get(`persist/${run}`); check("R2 object survived", o && (await o.text()) === want); });
  await step("D1", async () => check("D1 row survived", (await env.DB.prepare("SELECT v FROM persist WHERE run = ?").bind(run).first("v")) === want));
  await step("DO", async () => check("Durable Object storage survived", (await env.PROBE.getByName(`persist-${run}`).recall()) === want));
  return done();
}

// ---------------------------------------------------------------- distribution
// (../dist.sh) Objects dist-<p>-<i>, i in [from, to), each written once, 32 at
// a time. Answers {i: id}.
async function distTouch(env, url) {
  const p = url.searchParams.get("p"), from = Number(url.searchParams.get("from") ?? 0), to = Number(url.searchParams.get("to"));
  const ids = {};
  for (let i = from; i < to; i += 32) {
    await Promise.all(Array.from({ length: Math.min(32, to - i) }, async (_, k) => {
      const name = `dist-${p}-${i + k}`;
      await env.PROBE.getByName(name).append(0);
      ids[i + k] = env.PROBE.idFromName(name).toString();
    }));
  }
  return Response.json(ids);
}
// n sequential reads of one object, timed in the calling node: no client
// network in the number. (A write timed here is not its durable latency: celld
// holds a reply for its writes only when the reply leaves the node.)
async function distLat(env, url) {
  const stub = env.PROBE.getByName(`dist-${url.searchParams.get("o")}`);
  const n = Number(url.searchParams.get("n") ?? 200), ms = [];
  for (let i = 0; i < n; i++) {
    const t = performance.now();
    await stub.ping();
    ms.push(performance.now() - t);
  }
  ms.sort((a, b) => a - b);
  const q = (f) => +ms[Math.min(n - 1, Math.floor(f * n))].toFixed(2);
  return Response.json({ n, p50: q(0.5), p90: q(0.9), p99: q(0.99), max: q(1) });
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const run = url.searchParams.get("run") ?? "default";
    switch (url.pathname) {
      case "/t/kv": return testKV(env, run);
      case "/t/r2": return testR2(env, run);
      case "/t/d1": return testD1(env, run);
      case "/t/do": return testDO(env);
      case "/t/loader": return testLoader(env, ctx, run);
      case "/t/web": return testWeb(env);
      case "/t/net": return testNet(env);
      case "/t/alarm/arm": return env.PROBE.getByName(`alarm-${run}`).fetch(`http://do/alarm/arm?ms=${url.searchParams.get("ms") ?? 2000}`);
      case "/t/alarm/state": return env.PROBE.getByName(`alarm-${run}`).fetch("http://do/alarm/state");
      case "/t/q/send": return queueSend(env, run, Number(url.searchParams.get("n") ?? 5), url.searchParams.get("fail") === "1");
      case "/t/q/status": return queueStatus(env, run);
      case "/t/wf/create": {
        const inst = await env.WF.create({ params: { start: 4, nap: url.searchParams.get("nap") ?? undefined, wait: url.searchParams.get("wait") === "1" } });
        return Response.json({ id: inst.id });
      }
      case "/t/wf/status": return Response.json(await (await env.WF.get(url.searchParams.get("id"))).status());
      case "/t/wf/op": {
        const inst = await env.WF.get(url.searchParams.get("id")), op = url.searchParams.get("op");
        if (op === "event") await inst.sendEvent({ type: "approve", payload: Number(url.searchParams.get("v")) });
        else if (["pause", "resume", "terminate", "restart"].includes(op)) await inst[op]();
        else return new Response("op is event, pause, resume, terminate or restart", { status: 400 });
        return Response.json(await inst.status());
      }
      case "/t/tail": return Response.json(JSON.parse((await env.KV.get(`tail/${run}`)) ?? "null"));
      case "/t/cron": return Response.json({ last: Number((await env.KV.get("cron/last")) ?? 0), now: Date.now() });
      case "/t/waituntil": {
        ctx.waitUntil((async () => { await new Promise((r) => setTimeout(r, 300)); await env.KV.put(`wu/${run}`, "done"); })());
        return new Response("scheduled");
      }
      case "/t/waituntil/state": return new Response((await env.KV.get(`wu/${run}`)) ?? "pending");
      case "/t/ws": return env.SOCK.getByName(`ws-${run}`).fetch(request);
      case "/t/echo-hash": return Response.json({ sha256: await sha256(await request.arrayBuffer()) });
      case "/t/stream": {
        const n = Number(url.searchParams.get("n") ?? 50);
        let i = 0;
        return new Response(new ReadableStream({
          async pull(c) {
            if (i >= n) return c.close();
            await new Promise((r) => setTimeout(r, 10));
            c.enqueue(new TextEncoder().encode(`chunk-${i++}\n`));
          },
        }), { headers: { "content-type": "text/plain" } });
      }
      case "/t/url": return Response.json({ url: request.url, host: request.headers.get("host"), cf: request.cf ?? null });
      case "/t/var": return new Response(env.PARITY_VAR);
      case "/t/persist/write": return persistWrite(env, run);
      case "/t/persist/read": return persistRead(env, run, url.searchParams.get("v"));
      case "/t/fleet/append": return new Response(await env.PROBE.getByName(`log-${url.searchParams.get("c")}`).append(Number(url.searchParams.get("seq"))));
      case "/t/fleet/logged": return Response.json(await env.PROBE.getByName(`log-${url.searchParams.get("c")}`).logged());
      case "/t/fleet/q/send": {
        const from = url.searchParams.get("from"), n = Number(url.searchParams.get("n") ?? 10);
        await env.Q.sendBatch(Array.from({ length: n }, (_, i) => ({ body: { run, i: `${from}-${i}`, fleet: true } })));
        return Response.json({ ok: true, sent: n });
      }
      case "/t/fleet/q": return Response.json(await env.PROBE.getByName(`queue-${run}`).tallies());
      case "/t/fleet/cron": return Response.json(await env.PROBE.getByName("cron").tallies());
      case "/t/dist/touch": return distTouch(env, url);
      case "/t/dist/lat": return distLat(env, url);
      case "/t/dist/ping": return new Response(`ok ${await env.PROBE.getByName(`dist-${url.searchParams.get("o")}`).ping()}`);
      default: return new Response("parity: unknown route " + url.pathname, { status: 404 });
    }
  },
  async queue(batch, env) {
    for (const m of batch.messages) {
      const { run, i, fail, fleet } = m.body;
      if (fleet) { await env.PROBE.getByName(`queue-${run}`).tally(i); m.ack(); continue; }
      if (batch.queue === "parity-dlq") {
        await env.KV.put(`dlq/${run}/${i}`, String(m.attempts));
        m.ack();
        continue;
      }
      if (fail) { m.retry({ delaySeconds: 1 }); continue; }
      await env.KV.put(`q/${run}/${i}`, String(m.attempts));
      m.ack();
    }
  },
  async scheduled(controller, env) {
    await env.KV.put("cron/last", String(controller.scheduledTime));
    // Last: a throw above retries the occurrence, and a retry is not a duplicate.
    await env.PROBE.getByName("cron").tally(String(controller.scheduledTime));
  },
};
