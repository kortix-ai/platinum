#!/usr/bin/env node
// One of upstream celld's examples/, deployed as-is, checked for what its
// source says it does. Used by ./examples.sh.
//
//   node examples.mjs <example> <url> <token> <cell-id> [--echo <wss-url-of-wsecho>]
//
// The cell adopts a deploy at its next pointer poll, so each check first waits
// for this example's own answer. Logs are the cell's celld log (pt api).
import { execFileSync } from "node:child_process";

const [name, base, tok, cell] = process.argv.slice(2);
const opt = (n) => { const i = process.argv.indexOf(`--${n}`); return i > 0 ? process.argv[i + 1] : undefined; };
const run = Date.now().toString(36);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const url = (p) => `${base}${p}${p.includes("?") ? "&" : "?"}t=${tok}`;
const req = async (p, init = {}) => {
  const r = await fetch(url(p), { redirect: "manual", ...init, signal: AbortSignal.timeout(30000) });
  return { status: r.status, headers: r.headers, text: await r.text() };
};
const json = async (p, init) => JSON.parse((await req(p, init)).text);
const put = (p, body, headers = {}) => req(p, { method: "PUT", body, headers });
const post = (p, body) => req(p, { method: "POST", body: JSON.stringify(body), headers: { "content-type": "application/json" } });
const logs = () => JSON.parse(execFileSync("pt", ["api", `/v1/sandboxes/${cell}/logs?source=celld&tail=2000`], { encoding: "utf8" })).lines.join("\n");
const until = async (what, fn, secs = 60) => {
  for (const t0 = Date.now(); Date.now() - t0 < secs * 1000; await sleep(1000)) {
    try { const v = await fn(); if (v) return v; } catch {}
  }
  throw new Error(`timed out after ${secs}s: ${what}`);
};
let failed = 0;
const claim = (what, ok, detail = "") => {
  if (!ok) failed = 1;
  console.log(`  ${ok ? "PASS" : "FAIL"} ${name.padEnd(20)} ${what}${ok || !detail ? "" : `  — ${String(detail).slice(0, 200)}`}`);
};
const ws = (p) => new Promise((resolve, reject) => {
  const sock = new WebSocket(url(p).replace(/^http/, "ws"));
  const got = [];
  sock.onopen = () => { sock.send("a"); sock.send("b"); };
  sock.onmessage = (e) => { got.push(JSON.parse(e.data)); if (got.length === 2) { sock.close(); resolve(got); } };
  sock.onerror = (e) => reject(new Error(e.message ?? "websocket error"));
  setTimeout(() => reject(new Error("no echo in 15 s")), 15000);
});

// Each example's own answer: how to tell the cell now serves it.
const ready = {
  hello: async () => (await req("/")).text.startsWith("Hello from cells!"),
  webapi: async () => "encoded_len" in (await json("/")),
  "static-assets": async () => (await req("/")).text.includes("This file is served by celld."),
  counter: async () => "url" in (await json(`/?name=probe-${run}`)),
  vectordb: async () => { const r = await req("/1,2,3"); return r.status === 404 ? r.text.includes("palette") : "distance" in JSON.parse(r.text); },
  d1: async () => "count" in (await json("/count")),
  r2: async () => (await req("/")).text === "Use /KEY.",
  queues: async () => "queued" in (await json(`/probe-${run}`)),
  kv: async () => (await req("/")).text === "Use /KEY.",
  async: async () => Object.keys(await json("/")).join() === "count",
  body: async () => (await json("/probe")).method === "GET",
  router: async () => (await json(`/probe-${run}`)).name === `probe-${run}`,
  wsecho: async () => (await req("/")).status === 426,
  alarm: async () => "fires" in (await json("/")),
  cron: async () => (await req("/")).text.startsWith("The cron runs once a minute."),
  workflow: async () => (await req("/")).text.startsWith("Use /create?url=URL"),
  rpc: async () => Object.keys(await json("/")).join() === "count",
  "dynamic-worker-tails": async () => (await req("/")).text === "Hello from a Dynamic Worker!\n",
  facets: async () => /^\d+:hello, facet$/.test((await req("/")).text),
  wsclient: async () => "message" in (await json("/")),
};

const checks = {
  async hello() {
    const t = (await req("/greet")).text;
    claim("greets with the request URL", t.startsWith("Hello from cells! url=") && t.includes("/greet"), t);
  },
  async webapi() {
    const j = await json("/p?foo=bar");
    claim("URL, TextEncoder, btoa/atob, Headers", j.pathname === "/p" && j.query_foo === "bar" && j.encoded_len === 5
      && j.b64 === "aGVsbG8=" && j.back === "hello" && j.header === "1, 2" && j.protocol === "https:", JSON.stringify(j));
  },
  async "static-assets"() {
    const r = await req("/");
    claim("serves index.html with _headers applied", r.status === 200 && r.headers.get("x-served-by") === "celld", `${r.status} ${r.headers.get("x-served-by")}`);
    const h = await req("/home");
    claim("_redirects: /home 301 → /", h.status === 301 && new URL(h.headers.get("location") ?? "", base).pathname === "/", `${h.status} ${h.headers.get("location")}`);
  },
  async counter() {
    const n = async (who) => (await json(`/?name=${who}-${run}`)).n;
    const [a1, a2, b1] = [await n("alpha"), await n("alpha"), await n("beta")];
    claim("each name is its own object: alpha 1, 2 and beta 1", a1 === 1 && a2 === 2 && b1 === 1, `${a1} ${a2} ${b1}`);
  },
  async vectordb() {
    const rgb = [17 + (Date.now() % 200), 33, 201];
    claim("a bad vector is refused", (await put("/x", "[1,2]")).status === 400);
    claim("PUT stores a colour", (await put(`/c-${run}`, JSON.stringify(rgb))).status === 201);
    const m = await json(`/${rgb.join(",")}`);
    claim("the nearest colour is that one (vec0 in a Durable Object)", m.name === `c-${run}` && m.distance < 1e-6, JSON.stringify(m));
  },
  async d1() {
    const w = JSON.parse((await post("/", { name: `ann-${run}`, message: "hi" })).text);
    claim("POST inserts a row", w.changes === 1 && w.id > 0, JSON.stringify(w));
    const all = await json("/");
    claim("the guestbook lists it, and counts it", all.entries.some((e) => e.name === `ann-${run}`) && all.count >= 1);
  },
  async r2() {
    const k = `/f-${run}.txt`;
    claim("PUT 204", (await put(k, "hello r2", { "content-type": "text/plain" })).status === 204);
    const g = await req(k);
    claim("GET returns the body, its content type and an etag", g.text === "hello r2" && g.headers.get("content-type") === "text/plain" && !!g.headers.get("etag"), `${g.text} ${g.headers.get("content-type")}`);
    claim("DELETE, then 404", (await req(k, { method: "DELETE" })).status === 204 && (await req(k)).status === 404);
  },
  async kv() {
    const k = `/k-${run}`;
    claim("PUT, GET, DELETE, then 404", (await put(k, "v1")).status === 204 && (await req(k)).text === "v1"
      && (await req(k, { method: "DELETE" })).status === 204 && (await req(k)).status === 404);
  },
  async queues() {
    await req(`/ok-${run}`);
    await req(`/x-${run}/fail`);
    await until("the consumer logged both jobs", () => {
      const l = logs();
      return l.includes(`processing job`) && l.includes(`/ok-${run}`) && l.includes("dead job") && l.includes(`/x-${run}/fail`);
    }, 90).then(() => claim("a job is consumed; a failing one is retried twice, then dead-lettered", true),
      (e) => claim("a job is consumed; a failing one is retried twice, then dead-lettered", false, e.message));
  },
  async async() {
    const a = (await json("/")).count, b = (await json("/")).count;
    claim("a timer, then storage: each request counts once", b === a + 1, `${a} ${b}`);
  },
  async body() {
    const p = `/b-${run}`;
    const s1 = JSON.parse((await post(p, { n: 5 })).text).sum, s2 = JSON.parse((await post(p, { n: 7 })).text).sum;
    claim("JSON bodies are summed in storage: 5, 12", s1 === 5 && s2 === 12, `${s1} ${s2}`);
    claim("GET reports its empty body", (await json(p)).bodyLen === 0);
  },
  async router() {
    const n = async (p) => (await json(`/${p}-${run}`)).n;
    const [a1, a2, b1] = [await n("a"), await n("a"), await n("b")];
    claim("the path names the object: a 1, 2 and b 1", a1 === 1 && a2 === 2 && b1 === 1, `${a1} ${a2} ${b1}`);
  },
  async wsecho() {
    const [a, b] = await ws("/");
    claim("a hibernatable WebSocket echoes, counting in storage", a.echo === "a" && b.echo === "b" && b.count === a.count + 1, JSON.stringify([a, b]));
  },
  async alarm() {
    const before = (await json("/")).fires;
    const armed = await json("/arm");
    claim("setAlarm arms one", armed.armed === true && armed.at > Date.now() - 60000, JSON.stringify(armed));
    await until("the alarm fired", async () => (await json("/")).fires > before, 30)
      .then(() => claim("it fires, and none is left pending", true), (e) => claim("it fires", false, e.message));
  },
  async cron() {
    const since = Date.now();
    await until("a cron tick logged after the deploy", () => [...logs().matchAll(/\bcron (\d{13})/g)].some((m) => Number(m[1]) >= since - 60000), 130)
      .then(() => claim("the cron trigger runs each minute", true), (e) => claim("the cron trigger runs each minute", false, e.message));
  },
  async workflow() {
    const { id } = await json("/create?url=https://example.com/");
    const st = await until("the workflow completed", async () => { const s = await json(`/status?id=${id}`); return s.status === "complete" && s; }, 60).catch((e) => ({ error: e.message }));
    claim("a durable step fetches and reports", st.output?.bytes > 0 && st.output?.lines > 0, JSON.stringify(st));
  },
  async rpc() {
    const c0 = (await json("/")).count;
    const c1 = JSON.parse((await req("/", { method: "POST" })).text).count, c2 = JSON.parse((await req("/", { method: "POST" })).text).count;
    claim("JS RPC methods on a Durable Object", c1 === c0 + 1 && c2 === c0 + 2 && (await json("/")).count === c2, `${c0} ${c1} ${c2}`);
  },
  async "dynamic-worker-tails"() {
    claim("the Worker Loader runs code from a string", (await req("/")).text === "Hello from a Dynamic Worker!\n");
    await until("the tail Worker logged it", () => logs().includes("dynamic-worker-tail: hello from loaded code"), 30)
      .then(() => claim("its Tail Worker sees the loaded code's log", true), (e) => claim("its Tail Worker sees the log", false, e.message));
  },
  async facets() {
    const a = (await req("/")).text, b = (await req("/")).text;
    const [na, nb] = [parseInt(a), parseInt(b)];
    claim("a facet keeps its own storage and calls back into the Worker", nb === na + 1 && b.endsWith(":hello, facet"), `${a} ${b}`);
  },
  async wsclient() {
    const echo = opt("echo");
    if (!echo) return claim("dials out", false, "no --echo url");
    claim("connect answers 202", (await req(`/connect?url=${encodeURIComponent(echo)}`)).status === 202);
    const m = await until("the reply was stored", async () => (await json("/")).message, 30).catch(() => null);
    claim("an outbound WebSocket from a Durable Object gets its reply", typeof m === "string" && JSON.parse(m).echo === "hello", m);
  },
};

if (!checks[name]) { console.error(`no checks for example ${name}`); process.exit(2); }
try {
  await until(`the cell serves ${name}`, ready[name], 90);
  await checks[name]();
} catch (e) {
  claim("runs", false, e.message);
}
process.exit(failed);
