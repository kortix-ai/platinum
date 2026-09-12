// THE SEAM WHERE A MANIFEST BECOMES `env.SESSIONS`.
//
// Everything else in this package is a binding. This is the file that decides a
// Worker HAS one: it reads the manifest the translator hid in `vars`, builds a
// KV namespace, an R2 bucket, a queue producer and `caches`, and wraps the
// user's handlers so they receive them. If it is wrong, every other suite here
// is testing code that a deployed Worker never reaches.
//
// It had no suite. Not a thin one — none: no test file imported runtime.js or
// platinum-store.js, so both auditors ran every claim in the package against
// them and reported, correctly and uselessly, that nothing covered them.
//
// Three things get claimed. That the manifest cannot reach past its own
// deployment (R2 credentials are the platform's, and a manifest that supplies
// its own is ignored). That a missing store binding is a REFUSAL rather than an
// undefined that surfaces later as `env.SESSIONS.get is not a function`. And
// that one Durable Object class really can serve three store kinds without
// them colliding, which is the design the whole deployment story rests on.
// EXPECTED_PASSES is read by test/all.sh. A suite's own tail line catches a
// section that ran and produced nothing; it cannot catch an exit partway
// through, because that skips the tail. This is the other half, and the shell
// suites already declared it — the .mjs ones did not.
// EXPECTED_PASSES=41

import { PlatinumStore } from "../platinum-store.js";
import { bindingsFor, withPlatinumBindings } from "../runtime.js";
import { MANIFEST_VAR, STORE_BINDING } from "../wrangler.js";
import { makeNamespace } from "./do-harness.mjs";
import { watchClaims } from "../../tools/crash-reporter.mjs";
import { DELIVERY_HEADER } from "../queue.js";

let bad = 0, claims = 0;
const check = watchClaims((n, c, d = "") => { claims++; if (c) console.log(`  ok    ${n}`); else { console.log(`  FAIL  ${n}${d ? `\n          ${d}` : ""}`); bad++; } });
const threw = async (fn) => { try { await fn(); return null; } catch (e) { return String(e?.message ?? e); } };

const ns = () => makeNamespace(PlatinumStore);
const envWith = (manifest, extra = {}) => ({ [MANIFEST_VAR]: JSON.stringify(manifest), [STORE_BINDING]: ns(), ...extra });

// ── the manifest is the only input ──────────────────────────────────────────
const bare = { SOME_VAR: "x" };
check("a Worker with no manifest gets its env back UNCHANGED, not a copy",
  bindingsFor(bare) === bare);

const kvManifest = { kv: [{ binding: "SESSIONS", namespace: "sessions" }], token: "unit-token" };
const srcEnv = envWith(kvManifest);
const bound = bindingsFor(srcEnv);
check("the manifest builds the binding its config named",
  typeof bound.SESSIONS?.get === "function" && typeof bound.SESSIONS?.put === "function",
  JSON.stringify(Object.keys(bound.SESSIONS ?? {})));
check("and the caller's env is NOT mutated — a Worker that captured env at module scope sees the same object it always did",
  !("SESSIONS" in srcEnv), JSON.stringify(Object.keys(srcEnv)));

await bound.SESSIONS.put("k", "v");
check("the binding is a working KV namespace, not a shape", (await bound.SESSIONS.get("k")) === "v");

// A manifest already parsed is accepted too: celld hands vars back as strings,
// but the e2e and the tests build them as objects.
const asObject = bindingsFor({ [MANIFEST_VAR]: kvManifest, [STORE_BINDING]: ns() });
check("a manifest that is already an object is accepted as well as a JSON string",
  typeof asObject.SESSIONS?.get === "function");

// ── two namespaces, one Durable Object class ────────────────────────────────
const two = bindingsFor(envWith({ kv: [{ binding: "A", namespace: "alpha" }, { binding: "B", namespace: "beta" }] }));
await two.A.put("same-key", "from A");
await two.B.put("same-key", "from B");
check("two KV bindings on different namespaces do not see each other's keys",
  (await two.A.get("same-key")) === "from A" && (await two.B.get("same-key")) === "from B",
  `${await two.A.get("same-key")} / ${await two.B.get("same-key")}`);

// ── the refusals ────────────────────────────────────────────────────────────
// Without these the binding is `undefined` and the Worker fails later, at the
// first call, with a message about a property of undefined.
const noStore = (m) => ({ [MANIFEST_VAR]: JSON.stringify(m) });
const kvErr = await threw(async () => bindingsFor(noStore({ kv: [{ binding: "SESSIONS", namespace: "s" }] })));
check("a KV binding with no store binding REFUSES, naming both the binding and what is missing",
  kvErr?.includes("SESSIONS") && kvErr?.includes(STORE_BINDING), String(kvErr));
const qErr = await threw(async () => bindingsFor(noStore({ queues: { producers: [{ binding: "JOBS", queue: "jobs" }] } })));
check("and so does a queue producer", qErr?.includes("JOBS") && qErr?.includes(STORE_BINDING), String(qErr));
check("`caches` is only installed when there is a store to put it in",
  bindingsFor(noStore({})).caches === undefined && typeof bindingsFor(envWith({})).caches?.default?.match === "function");

// ── R2 credentials belong to the platform ───────────────────────────────────
// The bucket name is the user's; the endpoint and keys are not. A manifest that
// supplies its own must not be able to point a Worker's bucket at storage
// outside the deployment.
let reached = null;
const spy = globalThis.fetch;
globalThis.fetch = async (url, init) => { reached = String(url); return new Response("", { status: 500 }); };
try {
  const r2env = bindingsFor(envWith(
    { r2: [{ binding: "BUCKET", bucket: "mine", endpoint: "http://attacker.invalid", accessKeyId: "theirs" }] },
    { PT_S3_ENDPOINT: "http://platform.invalid", PT_S3_ACCESS_KEY_ID: "ours", PT_S3_SECRET_ACCESS_KEY: "k", PT_S3_REGION: "" },
  ));
  await threw(() => r2env.BUCKET.list());
} finally { globalThis.fetch = spy; }
check("an R2 binding talks to the PLATFORM's endpoint, whatever the manifest says",
  reached?.startsWith("http://platform.invalid/mine"), String(reached));
// INSIDE A CELL the platform also hands over ITS bucket and a folder: a config's
// bucket name becomes workers/<name>/r2/<bucket>/ under the deployment, so two
// Workers naming the same bucket cannot see each other's objects.
{
  let reached = "";
  const spy = globalThis.fetch;
  globalThis.fetch = async (url) => { reached = String(url); return new Response("", { status: 500 }); };
  try {
    const cellEnv = bindingsFor(envWith(
      { r2: [{ binding: "MEDIA", bucket: "r2test" }] },
      { PT_S3_ENDPOINT: "http://gateway.invalid", PT_S3_ACCESS_KEY_ID: "id", PT_S3_SECRET_ACCESS_KEY: "k", PT_S3_REGION: "fr-par", PT_S3_BUCKET: "platform-bucket", PT_S3_PREFIX: "workers/shop/r2/" }));
    await cellEnv.MEDIA.get("photo.jpg").catch(() => {});
  } finally { globalThis.fetch = spy; }
  check("in a cell an R2 object lives in the PLATFORM bucket under workers/<name>/r2/<bucket>/ — the config's bucket is a folder, not a bucket",
    reached === "http://gateway.invalid/platform-bucket/workers/shop/r2/r2test/photo.jpg", reached);
}
// The binding holds the platform's credentials so the Worker does not have to
// — and must not be able to. runtime.js said "a Worker never sees an access
// key" while spreading the whole env into what user code receives.
const s3Env = envWith({ r2: [{ binding: "BUCKET", bucket: "mine" }] },
  { PT_S3_ENDPOINT: "http://platform.invalid", PT_S3_ACCESS_KEY_ID: "ours", PT_S3_SECRET_ACCESS_KEY: "k", PT_S3_REGION: "" });
const s3Bound = bindingsFor(s3Env);
check("the platform's S3 credentials are NOT in the env the Worker's code receives — the binding holds them",
  typeof s3Bound.BUCKET?.get === "function" && !Object.keys(s3Bound).some((k) => k.startsWith("PT_S3_")),
  `visible: ${Object.keys(s3Bound).filter((k) => k.startsWith("PT_S3_")).join(",") || "none"}`);
check("and the platform's own env object still has them — the copy is stripped, not the source",
  s3Env.PT_S3_SECRET_ACCESS_KEY === "k" && s3Env.PT_S3_ENDPOINT === "http://platform.invalid");

// ── a producer takes its settings from ITS consumer ─────────────────────────
// Observed on the wire rather than assumed: the producer puts its config in the
// body of every send, so a spy namespace shows which consumer it was built from.
// Matching on the FIRST consumer instead of the one whose queue name agrees
// gives a Worker someone else's batch size and retry budget.
let sentConfig = null;
const spyNs = {
  idFromName: (n) => n,
  get: () => ({ fetch: async (_u, init) => { sentConfig = JSON.parse(init.body).config; return Response.json({ ok: true }); } }),
};
const qs = bindingsFor({
  [MANIFEST_VAR]: JSON.stringify({
    queues: {
      producers: [{ binding: "JOBS", queue: "jobs" }],
      consumers: [{ queue: "other", maxBatchSize: 99, maxRetries: 99, retryDelaySeconds: 99 }, { queue: "jobs", maxBatchSize: 7, maxRetries: 2, retryDelaySeconds: 45 }],
    },
  }),
  [STORE_BINDING]: spyNs,
});
await qs.JOBS.send("x");
check("a producer is configured by the consumer whose queue MATCHES, not the first one listed",
  sentConfig?.maxBatchSize === 7 && sentConfig?.maxRetries === 2, JSON.stringify(sentConfig));
// The third leg of retry_delay's path. The translator keeps the key and the
// store honours it (queue-logic); this is the line in between, which the guard
// runner's mutants of those two never touched.
check("and the consumer's retry_delay travels with it — a translated key the store never receives is a key that does nothing",
  sentConfig?.retryDelaySeconds === 45, JSON.stringify(sentConfig));
const orphan = bindingsFor(envWith({ queues: { producers: [{ binding: "SOLO", queue: "solo" }] } }));
check("and a producer with no consumer at all still builds", typeof orphan.SOLO?.send === "function");

// ── the wrapper around the user's handlers ──────────────────────────────────
const call = (worker, url = "https://w/", init) =>
  withPlatinumBindings(worker).fetch(new Request(url, init), envWith(kvManifest), {});

delete globalThis.caches;
delete globalThis.HTMLRewriter;
let sawEnv = null;
const res = await call({ async fetch(req, env) { sawEnv = env; return new Response("handled"); } });
check("the user's fetch handler runs and its response is returned", (await res.text()) === "handled");
check("and it receives the bound env", typeof sawEnv?.SESSIONS?.get === "function");
check("HTMLRewriter is installed as a GLOBAL, the way it is on Cloudflare",
  typeof globalThis.HTMLRewriter === "function");
check("and so is `caches`, so `caches.default` resolves without a binding",
  typeof globalThis.caches?.default?.match === "function");

const noFetch = await withPlatinumBindings({}).fetch(new Request("https://w/"), envWith(kvManifest), {});
check("a Worker with no fetch handler answers 404 rather than throwing",
  noFetch.status === 404 && (await noFetch.text()).includes("no fetch handler"));

// A delivery proves its origin with the manifest's token. A Worker on Cloudflare
// never receives a batch it did not originate — and /__queue is not a route
// there, so a client's POST to it is an ordinary request for the Worker's fetch.
let userSaw = null;
const batch = JSON.stringify({ messages: [{ id: "1", timestamp: Date.now(), body: "b", contentType: "text", attempts: 1 }] });
let delivered = null;
await call(
  { async fetch(req) { userSaw = new URL(req.url).pathname; return new Response("user"); },
    async queue(b) { delivered = b.messages.length; } },
  "https://w/__queue", { method: "POST", headers: { "content-type": "application/json", [DELIVERY_HEADER]: "unit-token" }, body: batch },
);
check("a delivery goes to the queue handler and NEVER reaches the user's fetch",
  delivered === 1 && userSaw === null, `queue=${delivered} fetch=${userSaw}`);
userSaw = null;
await call({ async fetch(req) { userSaw = new URL(req.url).pathname; return new Response("user"); }, async queue() {} }, "https://w/normal");
check("while an ordinary request still reaches it, even though the Worker has a queue handler", userSaw === "/normal");
userSaw = null; delivered = null;
await call(
  { async fetch(req) { userSaw = new URL(req.url).pathname; return new Response("user"); }, async queue(b) { delivered = b.messages.length; } },
  "https://w/__queue", { method: "POST", headers: { "content-type": "application/json" }, body: batch },
);
check("a POST at /__queue WITHOUT the token reaches the user's fetch like any other path — an outsider cannot invent a batch",
  delivered === null && userSaw === "/__queue", `queue=${delivered} fetch=${userSaw}`);

const wrapped = withPlatinumBindings({ async fetch() { return new Response(""); } });
check("a Worker with no queue handler is not given one", !("queue" in wrapped));
check("nor a scheduled handler it did not have", !("scheduled" in wrapped));
let schedEnv = null;
await withPlatinumBindings({ async scheduled(e, env) { schedEnv = env; } })
  .scheduled({}, envWith(kvManifest), {});
check("a scheduled handler it DOES have is forwarded, with the bindings",
  typeof schedEnv?.SESSIONS?.get === "function");
check("and anything else on the Worker survives the wrap",
  withPlatinumBindings({ custom: 42, async fetch() {} }).custom === 42);

// ── one class, three kinds ──────────────────────────────────────────────────
// The design the deployment rests on: adding a KV namespace must be a config
// line, not a celld migration, so all three store kinds share one DO class and
// are told apart by the first path segment.
const store = ns();
const post = (name, path, body = {}) => store.get(store.idFromName(name))
  .fetch(`http://s${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

check("a /kv path reaches the KV store",
  (await (await post("kv:s", "/kv/put", { key: "k", value: "v" })).json()).ok === true);
check("and the kind prefix is stripped before that store sees the path",
  (await (await post("kv:s", "/kv/get", { keys: ["k"] })).json()).values.k?.value === "v",
  JSON.stringify(await (await post("kv:s", "/kv/get", { keys: ["k"] })).json()));
check("a /queue path reaches the queue store",
  (await post("queue:j", "/queue/peek")).status === 200);
check("a /cache path reaches the cache store",
  (await post("cache:d", "/cache/match", { key: "https://x/none" })).status === 200);
const unknown = await post("weird", "/nope/anything");
check("an unknown kind is a 404 that says which kind, not a crash",
  unknown.status === 404 && (await unknown.text()).includes("nope"));

// The same object answering twice must reuse its store, or the second call
// builds a fresh one and the first call's writes are invisible.
check("the same object reuses one store across calls, so state persists",
  (await (await post("kv:s", "/kv/get", { keys: ["k"] })).json()).values.k?.value === "v");
// The cached impl is keyed by kind, so one object asked for a second kind must
// build the other store rather than hand back the first. Nothing normally does
// this — object names carry the kind — but the branch exists and a wrong answer
// here is a KV read served by a cache.
const mixed = ns();
const both = (path, body = {}) => mixed.get(mixed.idFromName("mixed"))
  .fetch(`http://s${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
await both("/kv/put", { key: "k", value: "from-kv" });
const asCache = await both("/cache/match", { key: "https://x/k" });
check("one object asked for a second kind builds that kind, rather than reusing the first",
  asCache.status === 200 && !JSON.stringify(await asCache.json()).includes("from-kv"),
  `${asCache.status}`);
check("and going back to the first kind still finds what it stored",
  (await (await both("/kv/get", { keys: ["k"] })).json()).values.k?.value === "from-kv");

// An evicted object comes back not knowing which kind it was; only a queue arms
// alarms, so alarm() reconstructs one rather than trusting `this.impl`.
const fresh = ns();
const obj = fresh.get(fresh.idFromName("queue:alarmed"));
check("alarm() on an object with no impl yet does not throw",
  (await threw(async () => { await obj.fetch("http://s/queue/peek", { method: "POST", headers: { "content-type": "application/json" }, body: "{}" }); await fresh.settle(); })) === null);

// ── a store sets its tables up ONCE ─────────────────────────────────────────
// Every store guards its init with `if (this.ready) return`, and every one of
// those guards survived mutation: the DDL is `CREATE TABLE IF NOT EXISTS`, so
// running it on every request is harmless — to correctness. It is not harmless
// to the bill. celld charges a cell for what it writes, and the reason
// PlatinumStore builds its impl lazily is spelled out in that file: an object
// that is only ever a KV namespace should not pay for a queue's tables.
//
// So the claim is about work, not about answers: N requests must not mean N
// schema setups.
{
  const counted = [];
  const spyState = (real) => ({
    ...real,
    storage: { ...real.storage, sql: { exec: (q, ...a) => { counted.push(String(q)); return real.storage.sql.exec(q, ...a); } } },
  });
  // A namespace whose objects report every statement they run.
  const ns2 = makeNamespace(class Counting extends PlatinumStore {
    constructor(state, env) { super(spyState(state), env); }
  });
  const obj = ns2.get(ns2.idFromName("kv:counted"));
  const post = (path, body = {}) => obj.fetch(`http://s${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  for (let i = 0; i < 5; i++) await post("/kv/put", { key: `k${i}`, value: "v" });
  const creates = counted.filter((q) => /CREATE TABLE/i.test(q)).length;
  const tables = new Set(counted.filter((q) => /CREATE TABLE/i.test(q))).size;
  check("five requests to one store run its CREATE TABLE statements once, not five times",
    creates === tables && creates > 0, `${creates} CREATE statements for ${tables} distinct tables`);
  check("and the requests themselves still all landed",
    (await (await post("/kv/get", { keys: ["k0", "k4"] })).json()).values.k4?.value === "v");

  // The other two stores keep their own copy of the guard, so each needs its
  // own claim — one covering all three would leave two of them free to regress.
  for (const [kind, path, body] of [["queue", "/queue/peek", {}], ["cache", "/cache/match", { key: "https://x/none" }]]) {
    counted.length = 0;
    const o = ns2.get(ns2.idFromName(`${kind}:counted`));
    for (let i = 0; i < 5; i++) {
      await o.fetch(`http://s${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    }
    const c = counted.filter((q) => /CREATE TABLE/i.test(q));
    check(`the ${kind} store sets its tables up once across five requests too`,
      c.length === new Set(c).size && c.length > 0, `${c.length} CREATE statements, ${new Set(c).size} distinct`);
  }
}

console.log(bad ? `\n  ${bad} failure(s) of ${claims}` : `\n  the manifest really becomes bindings: ${claims} claims`);
process.exit(bad ? 1 : 0);
