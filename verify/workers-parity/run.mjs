#!/usr/bin/env node
// Drives the parity Worker (./app) and prints one line per claim.
//
//   node verify/workers-parity/run.mjs <base-url> [--token T] [--run ID] [--only a,b]
//
// <base-url> is wherever the deployed app answers: `celld dev` on a laptop, or
// a cell's exposed :8080 through the Platinum edge (pass the preview token with
// --token; it rides as ?t= on every request, the edge's own form).
// Exit 0 only when every claim that ran passed. A skipped area is printed and
// counted, never folded into a pass.
const args = process.argv.slice(2);
const base = (args.find((a) => !a.startsWith("--")) ?? "").replace(/\/$/, "");
const opt = (name) => { const i = args.indexOf(`--${name}`); return i >= 0 ? args[i + 1] : undefined; };
if (!base) { console.error("usage: run.mjs <base-url> [--token T] [--run ID] [--only areas]"); process.exit(64); }
const token = opt("token");
const run = opt("run") ?? `r${Date.now().toString(36)}`;
const only = opt("only")?.split(",");

const u = (p, q = {}) => {
  const url = new URL(base + p);
  url.searchParams.set("run", run);
  for (const [k, v] of Object.entries(q)) url.searchParams.set(k, v);
  if (token) url.searchParams.set("t", token);
  return url.toString();
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let pass = 0, fail = 0;
const results = [];
const claim = (area, name, ok, detail) => {
  ok ? pass++ : fail++;
  results.push({ area, name, ok, detail });
  console.log(`  ${ok ? "\x1b[32mPASS\x1b[0m" : "\x1b[31mFAIL\x1b[0m"} ${area.padEnd(8)} ${name}${ok || !detail ? "" : `  — ${String(detail).slice(0, 400)}`}`);
};
async function getJSON(p, q, init) {
  const r = await fetch(u(p, q), init);
  const text = await r.text();
  try { return { status: r.status, body: JSON.parse(text) }; } catch { return { status: r.status, body: null, text }; }
}
async function poll(fn, ms, every = 1000) {
  const end = Date.now() + ms; let last;
  while (Date.now() < end) { last = await fn(); if (last?.done) return last; await sleep(every); }
  return last;
}
const want = (area) => !only || only.includes(area);

async function inRuntime(area, p) {
  if (!want(area)) return;
  const t0 = Date.now();
  try {
    const { status, body, text } = await getJSON(p, {}, { method: "POST" });
    if (!body?.checks) return claim(area, `route answered checks (${Date.now() - t0} ms)`, false, `${status} ${text ?? JSON.stringify(body)}`);
    for (const c of body.checks) claim(area, c.name, c.ok, c.detail);
  } catch (e) { claim(area, "route reachable", false, e); }
}

console.log(`\n  parity run ${run} against ${base}\n`);

if (want("health")) {
  const h = await getJSON("/.well-known/celld/health");
  claim("health", "/.well-known/celld/health is {ok:true}", h.body?.ok === true, `${h.status} ${h.text ?? JSON.stringify(h.body)}`);
  const asset = await fetch(u("/hello.txt"));
  claim("assets", "a static asset is served without the Worker", asset.status === 200 && (await asset.text()).trim() === "hello from a static asset", asset.status);
  const url = await getJSON("/t/url");
  console.log(`         request.url inside the Worker: ${url.body?.url}  host: ${url.body?.host}`);
  // Behind a proxy that rewrites Host (the Platinum edge), request.url must
  // still be the URL the client used — Cloudflare's semantics.
  if (!/^https?:\/\/(127\.0\.0\.1|localhost)[:/]/.test(base)) {
    claim("url", "request.url is the public URL the client used", String(url.body?.url ?? "").startsWith(base + "/t/url"), url.body?.url);
  }
}

for (const [area, p] of [["kv", "/t/kv"], ["r2", "/t/r2"], ["d1", "/t/d1"], ["do", "/t/do"], ["loader", "/t/loader"], ["web", "/t/web"], ["net", "/t/net"]]) {
  await inRuntime(area, p);
}

if (want("alarm")) {
  const armed = await getJSON("/t/alarm/arm");
  claim("alarm", "setAlarm returns the armed time", typeof armed.body?.armed === "number", JSON.stringify(armed.body));
  const st = await poll(async () => { const s = await getJSON("/t/alarm/state"); return { ...s.body, done: s.body?.fires >= 1 }; }, 30000);
  claim("alarm", "the alarm fires and clears", st?.fires >= 1 && st?.pending === null, JSON.stringify(st));
}

if (want("loader")) {
  const tail = await poll(async () => { const t = await getJSON("/t/tail"); return { ...t.body, done: !!t.body?.outcome }; }, 15000);
  claim("loader", "the Tail Worker received the invocation and its log", tail?.outcome === "ok" && tail.logged.includes("dyn-log"), JSON.stringify(tail));
}

if (want("queue")) {
  await getJSON("/t/q/send", { n: "5", fail: "1" });
  const st = await poll(async () => {
    const s = (await getJSON("/t/q/status")).body ?? {};
    return { ...s, done: s.delivered?.length === 5 && s.dead?.length === 1 };
  }, 90000, 2000);
  claim("queue", "every good message is delivered exactly once", JSON.stringify(st?.delivered) === JSON.stringify(["1", "2", "3", "4", "5"]), JSON.stringify(st));
  claim("queue", "a message that keeps failing lands in the dead-letter queue", JSON.stringify(st?.dead) === JSON.stringify(["0"]), JSON.stringify(st));
}

if (want("workflow")) {
  const c = await getJSON("/t/wf/create");
  const st = await poll(async () => { const s = (await getJSON("/t/wf/status", { id: c.body?.id })).body; return { ...s, done: s?.status === "complete" || s?.status === "errored" }; }, 90000, 2000);
  claim("workflow", "an instance with a sleep completes", st?.status === "complete", JSON.stringify(st));
  claim("workflow", "its steps' results compose", st?.output?.a === 5 && st?.output?.b === 50, JSON.stringify(st?.output));
  // Events, pause, terminate, restart: upstream's "events, pause and restart".
  const status = async (id) => (await getJSON("/t/wf/status", { id })).body;
  const until = (id, want, ms = 60000) => poll(async () => { const s = await status(id); return { ...s, done: want.includes(s?.status) }; }, ms, 1000);
  const op = (id, o, v) => getJSON("/t/wf/op", { id, op: o, ...(v === undefined ? {} : { v }) });
  const w = (await getJSON("/t/wf/create", { wait: "1" })).body?.id;
  claim("workflow", "waitForEvent waits for its event", (await until(w, ["waiting"]))?.status === "waiting");
  await op(w, "event", "42");
  const ev = await until(w, ["complete", "errored"]);
  claim("workflow", "sendEvent delivers its payload", ev?.status === "complete" && ev?.output?.approved === 42, JSON.stringify(ev));
  await op(w, "restart");
  claim("workflow", "restart runs it again from the start (waiting for its event again)", (await until(w, ["waiting"]))?.status === "waiting");
  await op(w, "terminate");
  claim("workflow", "terminate stops it", (await until(w, ["terminated"]))?.status === "terminated");
  const p = (await getJSON("/t/wf/create", { nap: "6 seconds" })).body?.id;
  await op(p, "pause");
  claim("workflow", "pause pauses it", (await until(p, ["paused"]))?.status === "paused");
  await sleep(9000);
  claim("workflow", "a paused instance does not run on", (await status(p))?.status === "paused");
  await op(p, "resume");
  const r = await until(p, ["complete", "errored"], 90000);
  claim("workflow", "resume finishes it", r?.status === "complete" && r?.output?.b === 50, JSON.stringify(r));
}

if (want("waituntil")) {
  await fetch(u("/t/waituntil"));
  const st = await poll(async () => { const t = await (await fetch(u("/t/waituntil/state"))).text(); return { t, done: t === "done" }; }, 15000, 500);
  claim("ctx", "ctx.waitUntil work finishes after the response", st?.t === "done", st?.t);
}

if (want("stream")) {
  const t0 = Date.now();
  const r = await fetch(u("/t/stream", { n: "50" }));
  const lines = (await r.text()).trim().split("\n");
  claim("stream", `a 50-chunk streamed response arrives whole (${Date.now() - t0} ms)`, lines.length === 50 && lines[49] === "chunk-49", lines.length);
}

if (want("body")) {
  const buf = new Uint8Array(5 * 1024 * 1024).map((_, i) => (i * 7) & 255);
  const want = Buffer.from(await crypto.subtle.digest("SHA-256", buf)).toString("hex");
  const r = await getJSON("/t/echo-hash", {}, { method: "POST", body: buf });
  claim("body", "a 5 MiB request body reaches the Worker intact", r.body?.sha256 === want, JSON.stringify(r.body ?? r.text));
}

if (want("ws")) {
  const wsURL = u("/t/ws").replace(/^http/, "ws");
  const got = await new Promise((resolve) => {
    const out = []; let sock;
    const t = setTimeout(() => { try { sock.close(); } catch {} resolve(out); }, 20000);
    try { sock = new WebSocket(wsURL); } catch (e) { clearTimeout(t); return resolve([`ctor: ${e}`]); }
    sock.addEventListener("open", () => { for (const m of ["a", "b", "c"]) sock.send(m); });
    sock.addEventListener("message", (ev) => { out.push(JSON.parse(ev.data)); if (out.length === 3) { clearTimeout(t); sock.close(1000, "done"); resolve(out); } });
    sock.addEventListener("error", (e) => { out.push(`error: ${e.message ?? e.type}`); });
  });
  claim("ws", "a hibernatable WebSocket echoes in order with durable counts", got.length === 3 && got.map((m) => `${m.echo}${m.count}`).join() === "a1,b2,c3", JSON.stringify(got));
}

if (want("cron")) {
  const st = await poll(async () => { const c = (await getJSON("/t/cron")).body; return { ...c, done: c && c.last > 0 && c.now - c.last < 130000 }; }, 130000, 5000);
  claim("cron", "the * * * * * trigger ran within the last two minutes", st?.done === true, JSON.stringify(st));
}

// Durability across whatever happened between two invocations: `persist-write`
// prints the marker, a later `--only persist-read --marker <v>` checks every
// store still holds it.
if (only?.includes("persist-write")) {
  const w = await getJSON("/t/persist/write");
  claim("persist", "a marker was written to KV, R2, D1 and a Durable Object", w.body?.ok === true, JSON.stringify(w.body ?? w.text));
  console.log(`         marker: ${w.body?.v}`);
}
if (only?.includes("persist-read")) {
  const r = await getJSON("/t/persist/read", { v: opt("marker") ?? "" }, { method: "POST" });
  for (const c of r.body?.checks ?? [{ name: "route answered", ok: false, detail: r.text }]) claim("persist", c.name, c.ok, c.detail);
}

console.log(`\n  ${pass} passed, ${fail} failed  (run ${run})\n`);
if (opt("json")) (await import("node:fs")).writeFileSync(opt("json"), JSON.stringify({ run, base, pass, fail, results }, null, 2));
process.exit(fail === 0 && pass > 0 ? 0 : 1);
