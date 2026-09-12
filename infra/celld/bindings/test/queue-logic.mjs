// A QUEUE THAT LOSES MESSAGES IS WORSE THAN NO QUEUE.
//
// The Cloudflare semantics that matter are not send and receive. They are what
// happens when the consumer misbehaves:
//
//   a consumer that RETURNS normally implicitly acks everything it did not
//   explicitly retry — so a handler that forgets to ack does not loop forever
//
//   a consumer that THROWS retries everything it did not explicitly ack — so a
//   crash is not silent data loss
//
// Backwards, either one is a data-loss bug that only appears under failure,
// which is the condition nobody tests by hand. Both directions are claimed here.
// EXPECTED_PASSES is read by test/all.sh. A suite's own tail line catches a
// section that ran and produced nothing; it cannot catch an exit partway
// through, because that skips the tail. This is the other half, and the shell
// suites already declared it — the .mjs ones did not.
// EXPECTED_PASSES=71   // +1 on 2026-09-05: a WRONG delivery token is not a delivery (the count guard caught the drift first — INCOMPLETE: 71 of 70)

import { DELIVERY_HEADER, handleQueueDelivery, queueProducer } from "../queue.js";
import { MANIFEST_VAR } from "../wrangler.js";
import { QueueStore } from "../queue-store.js";
import { makeNamespace } from "./do-harness.mjs";
import { watchClaims } from "../../tools/crash-reporter.mjs";

let bad = 0, claims = 0;
const check = watchClaims((n, c, d = "") => { claims++; if (c) console.log(`  ok    ${n}`); else { console.log(`  FAIL  ${n}${d ? `\n          ${d}` : ""}`); bad++; } });
const threw = async (fn) => { try { await fn(); return null; } catch (e) { return String(e?.message ?? e); } };

// The consumer under test is swapped per scenario; SELF routes deliveries to it
// exactly as a service binding would.
let consumer = async () => {};
let seen = [];
const env = { [MANIFEST_VAR]: JSON.stringify({ token: "unit-token" }) };
const self = {
  fetch: async (url, init) =>
    (await handleQueueDelivery(new Request(url, init), (batch, e, c) => consumer(batch, e, c), env, {}))
    ?? new Response("not found", { status: 404 }),
};
// The store reaches its consumer through env.SELF, so the namespace is built
// with the Worker in that slot.
const nsWithSelf = makeNamespace(QueueStore, { SELF: self, ...env });
const Q = queueProducer(nsWithSelf, "jobs", { maxBatchSize: 10, maxRetries: 3 });
const store = () => nsWithSelf.get(nsWithSelf.idFromName("queue:jobs"));
const peek = async () => await (await store().fetch("http://queue/peek", { method: "POST", headers: { "content-type": "application/json" }, body: "{}" })).json();
const deliver = async (now = Date.now()) =>
  await (await store().fetch("http://queue/deliver", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ now }) })).json();

// ── the round trip, and the batch's shape ───────────────────────────────────
consumer = async (batch) => { seen.push(batch); };
await Q.send({ job: "resize", id: 1 });
check("a send returns before delivery — the message is queued, not called",
  seen.length === 0 && (await peek()).depth === 1);
await deliver();
check("the message is delivered to the queue() handler", seen.length === 1, JSON.stringify(seen.length));
const b = seen[0];
check("the batch carries the queue name", b.queue === "jobs", b.queue);
check("the body round-trips as a structured value, not a string",
  b.messages[0].body.job === "resize" && b.messages[0].body.id === 1, JSON.stringify(b.messages[0].body));
check("ATTEMPTS STARTS AT 1 on first delivery, not 0", b.messages[0].attempts === 1, String(b.messages[0].attempts));
check("timestamp is a Date, not a string", b.messages[0].timestamp instanceof Date, typeof b.messages[0].timestamp);
check("each message has an id", typeof b.messages[0].id === "string" && b.messages[0].id.length > 0);
check("a handler that returned normally leaves the queue empty", (await peek()).depth === 0);

// ── the two failure rules ───────────────────────────────────────────────────
seen = [];
consumer = async () => { throw new Error("consumer exploded"); };
await Q.send({ job: "boom" });
await deliver();
check("A CONSUMER THAT THROWS DOES NOT LOSE THE MESSAGE", (await peek()).depth === 1, JSON.stringify(await peek()));
check("and the retry counts as an attempt", (await peek()).messages[0].attempts === 1);

consumer = async (batch) => { batch.messages[0].ack(); throw new Error("exploded after acking"); };
await deliver();
check("a message explicitly acked before a throw is NOT retried", (await peek()).depth === 0, JSON.stringify(await peek()));

// The other direction: returning normally without acking must not loop.
seen = [];
consumer = async () => { /* touches nothing */ };
await Q.send({ job: "implicit" });
await deliver();
check("a handler that returns without acking implicitly acks — no infinite loop",
  (await peek()).depth === 0, JSON.stringify(await peek()));

// ── explicit retry, with a delay ────────────────────────────────────────────
let attemptsSeen = [];
consumer = async (batch) => { attemptsSeen.push(batch.messages[0].attempts); batch.messages[0].retry({ delaySeconds: 30 }); };
await Q.send({ job: "retry-me" });
const t0 = Date.now();
await deliver(t0);
check("an explicitly retried message stays queued", (await peek()).depth === 1);
const afterRetry = await peek();
check("and becomes invisible for the delay it asked for",
  afterRetry.messages[0].visible_at >= t0 + 30_000, `visible_at ${afterRetry.messages[0].visible_at - t0}ms out`);
await deliver(t0 + 1000);
check("so a delivery before the delay elapses does not see it", attemptsSeen.length === 1, JSON.stringify(attemptsSeen));
await deliver(t0 + 31_000);
check("and one after it does", attemptsSeen.length === 2, JSON.stringify(attemptsSeen));
check("with attempts incremented", attemptsSeen[1] === 2, JSON.stringify(attemptsSeen));

// ── max retries, then dead-lettered rather than dropped ─────────────────────
consumer = async (batch) => { batch.retryAll(); };
// THREE DELIVERIES FOR maxRetries: 3, AND EXACTLY THREE. This ran four times and
// asserted `attempts >= 3`, which is true after four attempts as well — so the
// `attempts >= maxRetries` boundary could have been `>`, giving every message
// one extra delivery, with both claims below still green. A consumer that is
// slow or expensive gets billed for that extra attempt, and a non-idempotent
// one runs again. The boundary auditor found it; the count is exact now.
let now = Date.now() + 1e6;
for (let i = 0; i < 3; i++) { await deliver(now); now += 1000; }
const dl = await peek();
check("a message that exhausts its retries leaves the queue", dl.depth === 0, JSON.stringify(dl.messages));
check("AND IS RECORDED AS DEAD, not silently dropped — 'where did it go' has an answer",
  dl.dead.length >= 1, JSON.stringify(dl.dead));
check("after EXACTLY maxRetries attempts, not one more — the extra delivery is billed and re-runs the consumer",
  dl.dead[0]?.attempts === 3, JSON.stringify(dl.dead));

// ── batching, ordering and ackAll ───────────────────────────────────────────
seen = [];
consumer = async (batch) => { seen.push(batch.messages.map((m) => m.body.n)); batch.ackAll(); };
await Q.sendBatch(Array.from({ length: 12 }, (_, n) => ({ body: { n } })));
await deliver();
check("a batch is capped at maxBatchSize", seen[0].length === 10, String(seen[0].length));
check("messages arrive in the order they were sent", seen[0].join(",") === "0,1,2,3,4,5,6,7,8,9", seen[0].join(","));
await deliver();
check("the remainder arrives in the next batch", seen[1].join(",") === "10,11", (seen[1] ?? []).join(","));
check("ackAll clears the queue", (await peek()).depth === 0);

// ── retryAll after a partial ack ────────────────────────────────────────────
seen = [];
consumer = async (batch) => { batch.messages[0].ack(); batch.retryAll(); };
await Q.sendBatch([{ body: { n: 1 } }, { body: { n: 2 } }]);
await deliver();
check("retryAll overrides an earlier ack — the last call wins, as in Cloudflare",
  (await peek()).depth === 2, JSON.stringify(await peek()));
consumer = async (batch) => { batch.ackAll(); };
await deliver(Date.now() + 1);

// ── delays on send ──────────────────────────────────────────────────────────
seen = [];
consumer = async (batch) => { seen.push(batch.messages.map((m) => m.body.n)); batch.ackAll(); };
const t1 = Date.now();
await Q.send({ n: "later" }, { delaySeconds: 60 });
await deliver(t1);
check("a delayed message is not delivered early", seen.length === 0, JSON.stringify(seen));
await deliver(t1 + 61_000);
check("and is delivered once its delay elapses", seen.length === 1, JSON.stringify(seen));

// ── the in-flight lease ─────────────────────────────────────────────────────
// deliver() hides a batch for 60s BEFORE the consumer sees it. Without that, a
// second delivery — an alarm racing an operator's /deliver, or two nodes — hands
// the same rows out again while the first consumer is still running them.
// Nothing above could see this: every consumer returned before the next
// deliver() began. The harness does not serialize requests, and neither does a
// Durable Object while it awaits a subrequest.
seen = [];
let release; const gate = new Promise((r) => { release = r; });
consumer = async (batch) => {
  seen.push(batch.messages.map((m) => m.attempts));
  if (batch.messages[0].attempts === 1) await gate;   // attempt 1 hangs; a later attempt returns
  batch.ackAll();
};
const t2 = Date.now() + 2e6;
await Q.send({ n: "slow" });
const first = deliver(t2);                     // still inside the consumer
// RACED, NOT AWAITED BARE. Without the lease, the second delivery hands the
// same batch to the consumer that is still hanging on attempt 1, and this
// await never returns — the suite hangs instead of failing (measured under
// exactly that mutant, 2026-09-05: 27 claims, then silence). A delivery that
// has not answered in 5 s is the failure, stated as one.
const bounded = (p, ms = 5000) => Promise.race([p, new Promise((r) => setTimeout(() => r({ timedOut: ms }), ms))]);
const second = await bounded(deliver(t2 + 1));
check("a batch still in the consumer's hands is not handed out again",
  !second.timedOut && second.delivered === 0 && seen.length === 1, JSON.stringify({ second, seen }));
const third = await bounded(deliver(t2 + 60_001));
check("and IS handed out again once its lease expires, as attempt 2 — a hung consumer is a crash, not a hold",
  !third.timedOut && third.delivered === 1 && seen.length === 2 && seen[1][0] === 2, JSON.stringify({ third, seen }));
release(); await first;
check("the late ack from attempt 1 neither duplicates nor resurrects the message",
  (await peek()).depth === 0 && seen.length === 2, JSON.stringify(await peek()));

// ── content types ───────────────────────────────────────────────────────────
seen = [];
consumer = async (batch) => { seen.push(batch.messages[0]); batch.ackAll(); };
await Q.send("plain words", { contentType: "text" });
await deliver();
check('contentType "text" round-trips a string', seen[0].body === "plain words", JSON.stringify(seen[0].body));
await Q.send(new Uint8Array([1, 2, 250]).buffer, { contentType: "bytes" });
await deliver(Date.now() + 1);
check('contentType "bytes" round-trips an ArrayBuffer',
  seen[1].body instanceof ArrayBuffer && new Uint8Array(seen[1].body)[2] === 250, String(seen[1].body?.constructor?.name));

// ── the limits Cloudflare enforces ──────────────────────────────────────────
// The limit is reported in BYTES, as Cloudflare reports it — 131072, not "128 KB".
check("a message over 128 KB is rejected",
  /exceeds limit of 131072 bytes/.test(await threw(() => Q.send({ pad: "x".repeat(200_000) })) ?? ""));
check("a batch over 100 messages is rejected",
  /100/.test(await threw(() => Q.sendBatch(Array.from({ length: 101 }, () => ({ body: {} })))) ?? ""));
// THE ACCEPTING SIDE OF EVERY LIMIT. Each of these was `> MAX` and could have
// been `>=` with no claim failing — which would reject a batch of exactly 100,
// a 128 KiB message and a 12-hour delay, all of which Cloudflare accepts. Found
// by the boundary auditor, which shifts a comparison by one and asks who cares.
const BEFORE_LIMITS = (await peek()).depth;
check("a batch of EXACTLY 100 messages is accepted",
  (await threw(() => Q.sendBatch(Array.from({ length: 100 }, (_, i) => ({ body: { i } }))))) === null
  && (await peek()).depth === BEFORE_LIMITS + 100);
// A MESSAGE AT EXACTLY THE LIMIT. encodeBody wraps the value, so the padding is
// sized against the encoded length rather than guessed: the claim is about the
// boundary, and a claim that misses it by two bytes tests nothing.
{
  const enc = new TextEncoder();
  let pad = 128 * 1024 - enc.encode(JSON.stringify({ p: "" })).length;
  let msg = { p: "x".repeat(pad) };
  const size = enc.encode(JSON.stringify(msg)).length;
  const err = await threw(() => Q.send(msg));
  check("a message of EXACTLY 131072 bytes is accepted, the byte Cloudflare allows",
    size === 131_072 && err === null, `${size} bytes, ${err ?? "no throw"}`);
}
check("a delay of EXACTLY 43200 seconds (12 hours) is accepted",
  (await threw(() => Q.send({ x: 1 }, { delaySeconds: 43_200 }))) === null);
check("and a delay of exactly 0 is accepted, not treated as out of range",
  (await threw(() => Q.send({ x: 1 }, { delaySeconds: 0 }))) === null);
// THESE CLAIMS PUT 102 MESSAGES IN A QUEUE THE REST OF THE FILE SHARES, and the
// first version left them there: a later claim asserts the queue ends empty and
// it failed. Drained here rather than moved to the end of the file, because a
// limit claim is worth more where the other limit claims are.
consumer = async (batch) => batch.ackAll();
// A far-future clock and a LOOP: deliver() moves one batch of maxBatch (10) per
// call, and the 12-hour delay above is invisible until its visible_at passes.
// Draining with `Date.now() + 1` once left 92 of the 102 behind.
const FUTURE = Date.now() + 44_000 * 1000;
for (let i = 0; i < 20 && (await peek()).depth > BEFORE_LIMITS; i++) await deliver(FUTURE);
check("and the 102 messages those limits queued are drained again",
  (await peek()).depth === BEFORE_LIMITS, JSON.stringify((await peek()).depth));
check("a delay beyond 12 hours is rejected",
  /12 hours/.test(await threw(() => Q.send({}, { delaySeconds: 43_201 })) ?? ""));
check("a negative delay is rejected", /Invalid delaySeconds/.test(await threw(() => Q.send({}, { delaySeconds: -1 })) ?? ""));
// Found by mutate-guards: removing this throw broke nothing, so a body that is
// not a buffer was being base64'd via btoa of whatever String() produced.
check('contentType "bytes" with a non-buffer body is rejected',
  /must be an ArrayBuffer or view/.test(await threw(() => Q.send("not a buffer", { contentType: "bytes" })) ?? ""),
  String(await threw(() => Q.send("not a buffer", { contentType: "bytes" }))));
check('contentType "text" with a non-string body is rejected',
  /must be a string/.test(await threw(() => Q.send({ a: 1 }, { contentType: "text" })) ?? ""));
check('an unknown contentType is rejected', /Unsupported contentType/.test(await threw(() => Q.send({}, { contentType: "yaml" })) ?? ""));

// handleQueueDelivery must return null for anything that is not a delivery, so a
// Worker can pass every request through it without a route check of its own.
// Documented, never exercised — found by npm run conditions.
{
  // Caught: without the path check this tries to parse a non-delivery body and
  // throws, which would end the run instead of failing this claim.
  let notDelivery;
  try { notDelivery = await handleQueueDelivery(new Request("http://w/anything-else"), () => {}, {}, {}); }
  catch (e) { notDelivery = `THREW ${String(e?.message ?? e)}`; }
  check("handleQueueDelivery ignores a request that is not a delivery", notDelivery === null, String(notDelivery));
  const forged = await handleQueueDelivery(
    new Request("http://w/__queue", { method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ queue: "q", messages: [] }) }),
    () => {}, env, {});
  check("a POST at /__queue WITHOUT the delivery token is not a delivery — an outsider cannot invent a batch",
    forged === null, String(forged?.constructor?.name ?? forged));
  // PRESENCE IS NOT PROOF. The claim above passes a guard that merely checks
  // the header EXISTS; only a wrong value tells the two apart. Hand-mutated
  // 2026-09-05 to `!req.headers.get(DELIVERY_HEADER)`: the only claim that
  // failed was the secret-derivation one below (it happens to send a stale
  // value), and the e2e on a real node stayed green because its forged POST
  // carried no header at all. This names the property; the e2e now forges one.
  const wrongToken = await handleQueueDelivery(
    new Request("http://w/__queue", { method: "POST", headers: { "content-type": "application/json", [DELIVERY_HEADER]: "not-the-token" },
      body: JSON.stringify({ queue: "q", messages: [] }) }),
    () => {}, env, {});
  check("a POST at /__queue with a WRONG delivery token is not a delivery either — the value is checked, not the header's presence",
    wrongToken === null, String(wrongToken?.constructor?.name ?? wrongToken));
  const isDelivery = await handleQueueDelivery(
    new Request("http://w/__queue", { method: "POST", headers: { "content-type": "application/json", [DELIVERY_HEADER]: "unit-token" },
      body: JSON.stringify({ queue: "q", messages: [] }) }),
    () => {}, env, {});
  check("and answers one that carries it", isDelivery instanceof Response, String(isDelivery?.constructor?.name));

  // ON THE PLATFORM the token is DERIVED from the storage secret the cell was
  // handed, not read from the manifest: a rebuild cannot change it, and no
  // manifest — which any version of the bundle can read — carries it.
  const { deliveryToken } = await import("../queue.js");
  const secretEnv = { PT_S3_SECRET_ACCESS_KEY: "s3cret-of-this-deployment", [MANIFEST_VAR]: JSON.stringify({ token: "unit-token" }) };
  const derived = await deliveryToken(secretEnv);
  check("with a platform secret in the env the token is derived from it — 64 hex, not the manifest's",
    /^[0-9a-f]{64}$/.test(derived ?? "") && derived !== "unit-token", String(derived));
  check("and it is a pure function of the secret (a rebuild, a new manifest, cannot move it)",
    derived === await deliveryToken({ PT_S3_SECRET_ACCESS_KEY: "s3cret-of-this-deployment" }));
  const withManifestToken = await handleQueueDelivery(
    new Request("http://w/__queue", { method: "POST", headers: { "content-type": "application/json", [DELIVERY_HEADER]: "unit-token" },
      body: JSON.stringify({ queue: "q", messages: [] }) }), () => {}, secretEnv, {});
  check("a delivery signed with the manifest's token is NOT accepted once a secret is present", withManifestToken === null);
  const withDerived = await handleQueueDelivery(
    new Request("http://w/__queue", { method: "POST", headers: { "content-type": "application/json", [DELIVERY_HEADER]: derived },
      body: JSON.stringify({ queue: "q", messages: [] }) }), () => {}, secretEnv, {});
  check("and one signed with the derived token is", withDerived instanceof Response);
}

// ── the alarm is what makes it durable ──────────────────────────────────────
// Delivery is alarm-driven, not request-driven: a send commits a row and arms a
// wake-up. If it were request-driven, a node dying between send and deliver
// would lose the message.
consumer = async (batch) => { seen.push("via-alarm"); batch.ackAll(); };
seen = [];
await Q.send({ job: "alarmed" });
check("sending arms an alarm", store().alarmAt !== null, String(store().alarmAt));
await nsWithSelf.settle();
check("and the alarm alone delivers the message", seen.includes("via-alarm"), JSON.stringify(seen));
check("leaving the queue empty", (await peek()).depth === 0);

// ── the consumer's retry_delay ──────────────────────────────────────────────
// Cloudflare's `retry_delay` is the default wait before a retried message is
// visible again: for a consumer that throws, and for retry() called with no
// delaySeconds. Without it a broken consumer is re-run in a hot loop until
// max_retries burns the message. Before 2026-09-04 the translator dropped the
// key and the store read `outcome.retryDelaySeconds`, which nothing set.
{
  const Qd = queueProducer(nsWithSelf, "slow-retry", { maxBatchSize: 10, maxRetries: 10, retryDelaySeconds: 30 });
  const sd = () => nsWithSelf.get(nsWithSelf.idFromName("queue:slow-retry"));
  const post = (path, b) => sd().fetch(`http://queue${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(b) });
  const dl = async (now) => await (await post("/deliver", { now })).json();
  const pk = async () => await (await post("/peek", {})).json();
  let calls = 0;
  consumer = async () => { calls++; throw new Error("still broken"); };
  await Qd.send({ n: 1 });
  const T = Date.now() + 1_000;                           // after the send, so the row is due at T
  await dl(T);
  check("a consumer that throws is not re-run at once when retry_delay is set — a deliver 29s later finds nothing due",
    (await dl(T + 29_000)).delivered === 0 && calls === 1, `calls=${calls}`);
  await dl(T + 30_000);
  check("and one at 30s does — attempt 2 arrives after the configured delay, not before it",
    calls === 2 && (await pk()).messages[0]?.attempts === 2, `calls=${calls} ${JSON.stringify((await pk()).messages)}`);
  consumer = async (b) => { b.messages[0].retry(); };
  await dl(T + 60_000);                                   // attempt 3, retried with no delay of its own
  check("retry() without delaySeconds waits the consumer's retry_delay too — an omitted delay is not a zero delay",
    (await dl(T + 89_000)).delivered === 0 && (await dl(T + 90_000)).delivered === 1);
  consumer = async (b) => { b.retryAll(); };
  await dl(T + 120_000);                                  // attempt 5, the whole batch retried with no delay of its own
  check("retryAll() without delaySeconds waits the consumer's retry_delay too — the batch-level call has the same default as the per-message one",
    (await dl(T + 149_000)).delivered === 0 && (await dl(T + 150_000)).delivered === 1);
  consumer = async (b) => { b.messages[0].retry({ delaySeconds: 0 }); };
  await dl(T + 180_000);                                  // attempt 7, retried with an EXPLICIT zero
  check("while an explicit delaySeconds of 0 is honoured over the default — zero is a choice, not an omission",
    (await dl(T + 180_000)).delivered === 1);
  consumer = async (b) => b.ackAll();
  await dl(T + 180_000);
  check("and acking drains it", (await pk()).depth === 0, JSON.stringify(await pk()));
}

// ── when the store, or the wiring to the consumer, is not there ─────────────
{
  const dead = { idFromName: (n) => n, get: () => ({ fetch: async () => new Response("boom", { status: 500 }) }) };
  const sick = queueProducer(dead, "sick", {});
  check("a 500 on send throws — a queue that swallows a failed send loses the message",
    (await threw(() => sick.send("m"))) !== null);
  check("and sendBatch does too", (await threw(() => sick.sendBatch([{ body: "m" }]))) !== null);
  check("with a message that says the send failed and how",
    (await threw(() => sick.send("m")))?.includes("queue send failed") === true);

  // Delivery reaches the consumer through a service binding the build
  // generates. Without it there is nothing to deliver TO, and a queue that
  // quietly drops on the floor is worse than one that refuses.
  const orphan = makeNamespace(QueueStore, { SELF: undefined, __PT_SELF: undefined });
  const obj = orphan.get(orphan.idFromName("queue:orphan"));
  const post = (path, b = {}) => obj.fetch(`http://queue${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(b) });
  await post("/send", { messages: [{ id: "m1", body: "m", contentType: "text" }], config: { name: "orphan" } });
  const out = await (await post("/deliver", { now: Date.now() + 60_000 })).json();
  check("delivery with no service binding fails LOUDLY, naming what is missing",
    out.threw?.includes("__PT_SELF") === true, JSON.stringify(out));
  // And it lands on the right side of the rule above: a consumer that cannot be
  // reached is a consumer that threw, so the message is retried rather than
  // acked. The alternative — counting an undeliverable batch as delivered — is
  // silent data loss caused by a missing config line.
  const left = await (await post("/peek")).json();
  check("and the message is still queued with its attempt counted, not acked away",
    left.messages.length === 1 && left.messages[0].attempts === 1, JSON.stringify(left.messages));
}

// An empty queue arms NOTHING. MIN(visible_at) over no rows is a row holding
// null, not an absent row — so the check has to be on the value, and a store
// that armed on it would wake at the epoch and keep waking.
{
  // setAlarm CALLS are counted, not the resulting alarmAt: arming with the null
  // that MIN() over no rows returns leaves alarmAt null too, so the state cannot
  // tell "never armed" from "armed at nothing". A real Durable Object treats
  // setAlarm(null) as clearing, and a store that called it on every empty poll
  // would keep clearing an alarm another message had just set.
  const armed = [];
  class Watched extends QueueStore {
    constructor(state, env) {
      super({ ...state, storage: { ...state.storage, setAlarm: async (at) => { armed.push(at); return state.storage.setAlarm(at); } } }, env);
    }
  }
  const idle = makeNamespace(Watched, { SELF: self, ...env });
  const obj = idle.get(idle.idFromName("queue:idle"));
  const post = (path, b = {}) => obj.fetch(`http://queue${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(b) });
  const send = (id, delaySeconds) => post("/send", { messages: [{ id, body: "m", contentType: "text", delaySeconds }], config: { name: "idle" } });

  await send("a", 60);
  check("sending arms for when that message becomes due",
    armed.length === 1 && armed[0] > Date.now() + 50_000, JSON.stringify(armed));

  // A LATER message must not push the alarm out. The queue wakes for the
  // EARLIEST due message, so re-arming on every send would let one enqueued at
  // +2h delay one that is due in a second.
  await send("b", 120);
  check("a message due later does not re-arm, so it cannot delay the one already waiting",
    armed.length === 1, JSON.stringify(armed));
  await send("c", 5);
  check("while an EARLIER one does re-arm, forward to its own due time",
    armed.length === 2 && armed[1] < armed[0], JSON.stringify(armed));

  // And the empty case, which is reached after the last message is acked:
  // MIN(visible_at) over no rows is a row holding NULL, not an absent row. A
  // store that armed on it would call setAlarm(null) — which a real Durable
  // Object reads as "clear the alarm", so the next message's wake-up would be
  // thrown away by the cleanup of the previous one.
  consumer = async () => {};                       // acks everything by returning
  armed.length = 0;
  await post("/deliver", { now: Date.now() + 600_000 });
  check("draining the queue empty leaves setAlarm uncalled, rather than called with null",
    armed.length === 0, JSON.stringify(armed));
  check("and the queue really is empty, so that was the empty path",
    (await (await post("/peek")).json()).messages.length === 0);
}

console.log(bad ? `\n  ${bad} failure(s) of ${claims}` : `\n  the queue behaves like Cloudflare's: ${claims} claims`);
process.exit(bad ? 1 : 0);
