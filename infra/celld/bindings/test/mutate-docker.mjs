#!/usr/bin/env node
// DO THE BINDINGS' SHELL SUITES PROVE WHAT THEY SAY?
//
// The same gap the agent package had, and the same answer. mutate-conditions
// and mutate-guards run the node suites; e2e-wrangler.sh and e2e-durability.sh
// need a real celld node, a bucket and a deploy, so neither auditor touches
// them — and those two are where the product promise actually lives. One takes
// a stock Cloudflare wrangler.jsonc and deploys it unchanged; the other pushes
// the stores out of memory and asks whether anything survived.
//
// Hand-checking the agent's five shell suites found three claims that could not
// fail. Nothing had checked these two at all.
//
// Each entry breaks the code one headline claim is about and asserts the suite
// NOTICES. Slow — a build, a deploy and a full suite per entry — so it is not in
// all.sh: `npm run docker-guards`.
//
// Node suites are pinned here too, for what the auditors cannot reach: an
// arithmetic constant such as the queue's 60s delivery lease is neither a
// comparison nor a guard, so no auditor ever mutated it — measured SURVIVING
// with every suite green until queue-logic gained the three lease claims.
//
// "CAUGHT" IS NOT ENOUGH ON ITS OWN. A mutation that fails to build, or that
// trips an unrelated claim in a suite with a dozen of them, prints exactly the
// same word — and then the claim this entry names has been proved by nothing.
// Each entry says which claim ought to fail, and a catch by anything else is
// reported as WRONG-CLAIM rather than counted.
//
// That is not hypothetical here. The KV durability entry reported CAUGHT while
// the KV claims PASSED: the mutation broke an unrelated queue claim, and the
// value "surviving eviction" was one an earlier run had left in the bucket.
import { execFile } from "node:child_process";
import { readFileSync } from "node:fs";
import { promisify } from "node:util";
import { verdict } from "../../tools/mutant.mjs";

const run = promisify(execFile);
const ANSI = new RegExp(String.fromCharCode(27) + "\\[[0-9;]*m", "g");
const strip = (t) => String(t ?? "").replace(ANSI, "");
const HERE = new URL("..", import.meta.url).pathname;
const CELLD = new URL("../..", import.meta.url).pathname;

const CHECKS = [
  { claim: "env.SESSIONS round-trips a value", expect: new RegExp("/session after eviction|session returned"), suite: "e2e-wrangler.sh", file: "kv-store.js",
    from: '        body.key, body.value, body.binary ? 1 : 0, body.metadata ?? null, body.expiresAt ?? null,',
    to: '        body.key, "", body.binary ? 1 : 0, body.metadata ?? null, body.expiresAt ?? null,' },
  { claim: "and its metadata, stored beside it", expect: new RegExp("metadata|session returned"), suite: "e2e-wrangler.sh", file: "kv-store.js",
    from: '        body.key, body.value, body.binary ? 1 : 0, body.metadata ?? null, body.expiresAt ?? null,',
    to: '        body.key, body.value, body.binary ? 1 : 0, null, body.expiresAt ?? null,' },
  { claim: "env.MEDIA reads an object back through SigV4", expect: new RegExp("/media returned"), suite: "e2e-wrangler.sh", file: "r2.js",
    from: "      const res = await call(\"GET\", objectUrl(key), { headers });", to: "      const res = { status: 404 };" },
  { claim: "a missing object is null, not a thrown 404", expect: new RegExp("/media returned"), suite: "e2e-wrangler.sh", file: "r2.js",
    from: "      if (res.status === 404) return null;\n      // 304 and 412 are", to: "      // 304 and 412 are" },
  { claim: "fetch() reaches queue() through a service binding", expect: new RegExp("never delivered"), suite: "e2e-wrangler.sh",
    file: "queue-store.js", from: "this.self().fetch(",
    to: 'Promise.reject(new Error("no consumer")) || this.self().fetch(' },
  { claim: "caches.default missed then hit", expect: new RegExp("cache went"), suite: "e2e-wrangler.sh", file: "cache-store.js",
    from: "    if (this.ready) return;", to: "    this.sql.exec(\"DELETE FROM cache\"); if (false) return;" },
  { claim: "a global HTMLRewriter rewrote the page", expect: new RegExp("/rewrite returned"), suite: "e2e-wrangler.sh", file: "runtime.js",
    from: "      if (!globalThis.HTMLRewriter) {", to: "      if (false) {" },
  { claim: "KV survives being pushed out of memory", expect: new RegExp("/session after eviction"), suite: "e2e-durability.sh", file: "kv-store.js",
    from: '      this.sql.exec(\n        "INSERT OR REPLACE INTO kv(key, value, binary, metadata, expires_at) VALUES (?, ?, ?, ?, ?)",',
    to: '      if (false) this.sql.exec(\n        "INSERT OR REPLACE INTO kv(key, value, binary, metadata, expires_at) VALUES (?, ?, ?, ?, ?)",' },
  // The alarm that wakes an evicted cell is armed by the SEND, not by the
  // re-arm at the end of deliver — breaking the latter proved nothing, which
  // the tool said plainly rather than pretending.
  { claim: "a queued message survives eviction and is still delivered", expect: new RegExp("QUEUE DROPPED"), suite: "e2e-durability.sh",
    file: "queue-store.js",
    from: '      if (body.config) this.setCfg("config", body.config);\n      await this.rearm();',
    to: '      if (body.config) this.setCfg("config", body.config);' },
  // THE USER'S OWN VARS, WHICH NOTHING PINNED.
  //
  // Eight of the sixteen headline claims in these two suites had no entry, and
  // this is the one that matters most: the translator merges the manifest into
  // `vars`, and dropping the spread keeps every binding working while silently
  // deleting every var the Worker's own config declared. Bindings resolve, the
  // Worker serves, and `env.SHOP` is undefined — in a real isolate, on a real
  // node, with the whole suite otherwise green.
  // MUTATED IN THE RUNTIME, NOT THE TRANSLATOR. Dropping the spread in
  // wrangler.js is caught first by the static "generated config is wrong"
  // claim, which never deploys anything — so it pins the translator and says
  // nothing about what the Worker actually receives. bindingsFor's `{ ...env }`
  // is the runtime end of the same wire: the generated config stays correct,
  // celld starts, the Worker serves, and env holds the bindings but none of the
  // user's own vars.
  { claim: "a Worker's own vars reach it at runtime", expect: new RegExp("vars did not survive"),
    suite: "e2e-wrangler.sh", file: "runtime.js",
    from: "  const out = { ...env };", to: "  const out = { [MANIFEST_VAR]: env[MANIFEST_VAR], [STORE_BINDING]: env[STORE_BINDING] };" },
  // CLOUDFLARE'S DELIVERY SHAPE, BY VALUE. The e2e claim used to grep
  // /processed for "attempts":1 — and /processed is a KV key in the shop DO,
  // replicated to cells/shop, so across direct runs it accumulated and the grep
  // matched history: attempts off by one AND a wrong queue name both survived
  // it. The suite now wipes the DO state at the start and checks this run's
  // single entry by value; these two entries keep it that way.
  { claim: "a delivered message carries attempts=1, not one more", expect: new RegExp("batch shape wrong"),
    suite: "e2e-wrangler.sh", file: "queue-store.js",
    from: "        attempts: m.attempts + 1,", to: "        attempts: m.attempts + 2," },
  { claim: "and the queue name Cloudflare hands a consumer", expect: new RegExp("batch shape wrong"),
    suite: "e2e-wrangler.sh", file: "queue-store.js",
    from: "      queue: name,", to: '      queue: "not-the-queue",' },
  { claim: "a batch in the consumer's hands is not handed out again — the delivery lease", expect: new RegExp("not handed out again"),
    suite: "queue-logic.mjs", file: "queue-store.js",
    from: "now + 60_000, m.id", to: "now, m.id" },
  { claim: "and the lease ENDS — a hung consumer's batch is redelivered as attempt 2", expect: new RegExp("lease expires"),
    suite: "queue-logic.mjs", file: "queue-store.js",
    from: "now + 60_000, m.id", to: "now + 6e9, m.id" },
  { claim: "a throwing consumer waits the consumer's retry_delay before it is re-run — not a hot loop", expect: new RegExp("finds nothing due"),
    suite: "queue-logic.mjs", file: "queue-store.js",
    from: "const defaultDelay = config.retryDelaySeconds ?? 0;", to: "const defaultDelay = 0;" },
  { claim: "retry() with no delaySeconds defers to retry_delay — an omitted delay is not zero", expect: new RegExp("omitted delay is not a zero delay"),
    suite: "queue-logic.mjs", file: "queue.js",
    from: "retried.set(m.id, checkDelay(options.delaySeconds));", to: "retried.set(m.id, checkDelay(options.delaySeconds) ?? 0);" },
  { claim: "retryAll() with no delaySeconds defers to retry_delay as well — the batch-level path", expect: new RegExp("retryAll\\(\\) without delaySeconds"),
    suite: "queue-logic.mjs", file: "queue.js",
    from: "retryAllDelay = checkDelay(options.delaySeconds);", to: "retryAllDelay = checkDelay(options.delaySeconds) ?? 0;" },
  { claim: "list({ include }) fills metadata on listed objects — the S3 listing never carries it", expect: new RegExp("carries the customMetadata and httpMetadata"),
    suite: "r2-logic.mjs", file: "r2.js",
    from: 'if (include.has("httpMetadata") || include.has("customMetadata")) {', to: 'if (false) {' },
  { claim: "a prefixed R2 binding scopes every key to its folder — the Worker's bucket name is a folder inside the deployment", expect: new RegExp("writes under its folder"),
    suite: "r2-logic.mjs", file: "r2.js",
    from: 'const scoped = (key) => `${prefix}${key}`;', to: 'const scoped = (key) => key;' },
  { claim: "in a cell the R2 binding is built on the platform bucket and the worker folder", expect: new RegExp("the config's bucket is a folder"),
    suite: "runtime-logic.mjs", file: "runtime.js",
    from: 'prefix: env.PT_S3_BUCKET ? `${env.PT_S3_PREFIX ?? ""}${b.bucket}/` : "",', to: 'prefix: "",' },
  { claim: "wrangler's retry_delay reaches the manifest", expect: new RegExp("retry_delay is carried"),
    suite: "wrangler-logic.mjs", file: "wrangler.js",
    from: "retryDelaySeconds: c.retry_delay ?? 0,", to: "retryDelaySeconds: 0," },
  { claim: "the runtime hands the consumer's retry_delay to the producer — the leg between translator and store", expect: new RegExp("retry_delay travels with it"),
    suite: "runtime-logic.mjs", file: "runtime.js",
    from: "      retryDelaySeconds: consumer.retryDelaySeconds,\n", to: "" },
  { claim: "a forged POST to /__queue from outside is not a delivery", expect: new RegExp("FORGED batch was processed"),
    suite: "e2e-wrangler.sh", file: "queue.js",
    from: "  if (!token || req.headers.get(DELIVERY_HEADER) !== token) return null;", to: "  if (false) return null;" },
  { claim: "the platform's S3 credentials are not in the Worker's env", expect: new RegExp("READABLE from the Worker's env"),
    suite: "e2e-wrangler.sh", file: "runtime.js",
    from: '  for (const k of Object.keys(out)) if (k.startsWith("PT_S3_")) delete out[k];', to: '  for (const k of Object.keys(out)) if (false) delete out[k];' },
  { claim: "Cache-Control: no-store and private are not stored", expect: new RegExp("no-store is not stored"),
    suite: "cache-logic.mjs", file: "cache.js",
    from: "(?:no-store|private)(?=$|[,\\s])/i.test(cc)) return;", to: "(?:no-store|private)(?=$|[,\\s])/i.test(cc)) {}" },
  { claim: "a private=Set-Cookie response is stored without its cookie", expect: new RegExp("carries NO Set-Cookie"),
    suite: "cache-logic.mjs", file: "cache.js",
    from: '.filter(([k]) => k.toLowerCase() !== "set-cookie")', to: "" },
  { claim: "an R2 object carries checksums.md5, the MD5 of its bytes", expect: new RegExp("checksums.md5"),
    suite: "r2-logic.mjs", file: "r2.js",
    from: "    checksums: checksumsOf(etag),\n    /** Write", to: "    checksums: {},\n    /** Write" },
  { claim: "and so does a listed R2 object", expect: new RegExp("listed object carries"),
    suite: "r2-logic.mjs", file: "r2.js",
    from: "          checksums: checksumsOf(etag),", to: "          checksums: {}," },
];

/**
 * WIPE WHAT THE MUTANT DID TO THE STORE, not only to the source.
 *
 * mutate.mjs restores the file. It cannot restore a KV value the mutant wrote
 * as "" into a cell's SQLite, which LTX had already replicated to the bucket —
 * and the next e2e read that back and died on `JSON.parse("")`. Measured: 739
 * objects under cells/shop, one of them poisoned, and the suite failed for two
 * runs afterwards with nothing wrong in the tree.
 *
 * A mutation run against a stateful system has to undo the state as well as the
 * code, or the damage outlives the mutant — a worse version of leaving the
 * mutation in the working tree, because git will not show it.
 */
async function resetFixtureStore() {
  const secret = process.env.AWS_SECRET_ACCESS_KEY ?? "";
  await run("docker", ["rm", "-f", "pt-cell-shop"]).catch(() => {});
  await run("docker", ["run", "--rm", "--network", "host", "--entrypoint", "sh", "quay.io/minio/mc", "-c",
    `mc alias set m http://127.0.0.1:19000 celldev ${secret} >/dev/null 2>&1; mc rm --recursive --force m/cells/shop >/dev/null 2>&1; true`,
  ]).catch(() => {});
}

// An optional substring filter, as the agent's runner has: one entry re-verifies
// in one Docker run rather than twelve. Measured before this existed: two
// "filtered" invocations each ran the whole set — 24 entries for two answers.
const ONLY = process.argv.slice(2).filter((a) => !a.startsWith("-")).join(" ").toLowerCase();
const SELECTED = ONLY ? CHECKS.filter((c) => c.claim.toLowerCase().includes(ONLY)) : CHECKS;
if (ONLY && SELECTED.length === 0) { console.error(`no entry matches ${JSON.stringify(ONLY)}`); process.exit(2); }

// r2-logic reads AWS_SECRET_ACCESS_KEY itself; all.sh exports it from env.sh's
// SECRET, and a bare runner invocation must not silently SKIP the r2 entries.
const DEV_SECRET = /SECRET="?\$\{AWS_SECRET_ACCESS_KEY:-([^}]+)\}/.exec(readFileSync(`${HERE}test/env.sh`, "utf8"))?.[1] ?? "";

const bad = [];
// The two suites here boot their own celld node from CELLD_IMAGE (test/env.sh)
// and SKIP — with a claim-less exit the verdict reports as `skipped` — when the
// image is not built. Nothing external has to be running first.

for (const c of SELECTED) {
  if (c.suite.endsWith(".sh")) await resetFixtureStore();   // a node suite has no store to poison
  process.stdout.write(`  ${c.claim.padEnd(56)} `);
  let out = "", code = 0;
  try {
    const r = await run(process.execPath, [
      `${CELLD}tools/mutate.mjs`, "--file", `${HERE}${c.file}`, "--from", c.from, "--to", c.to,
      "--", "sh", "-c", `cd ${HERE} && ${c.suite.endsWith(".mjs") ? "node " : ""}./test/${c.suite}`,
    ], { cwd: HERE, maxBuffer: 64 * 1024 * 1024, timeout: 900_000, env: { ...process.env, AWS_SECRET_ACCESS_KEY: process.env.AWS_SECRET_ACCESS_KEY ?? DEV_SECRET } });
    out = `${r.stdout ?? ""}${r.stderr ?? ""}`;
  } catch (e) {
    out = `${e.stdout ?? ""}${e.stderr ?? ""}`;
    code = typeof e.code === "number" ? e.code : 1;
  }
  const v = verdict({ code, output: out });
  const failing = strip(out).split("\n").filter((l) => /^\s{1,4}FAIL\s/.test(l)).map((l) => l.replace(/^\s*FAIL\s*/, "").trim());
  const right = v.outcome === "caught" && (!c.expect || failing.some((f) => c.expect.test(f)));
  const label = right ? "CAUGHT" : v.outcome === "caught" ? "WRONG-CLAIM" : v.outcome.toUpperCase();
  console.log(`${label.padEnd(11)} ${c.suite}  ${failing[0] ?? ""}`.trimEnd());
  if (!right) bad.push({ ...c, v, failing });
}

await resetFixtureStore();

console.log("");
if (bad.length === 0) console.log(`  every one of the ${SELECTED.length} headline claims noticed its mutation.`);
else {
  console.log("  NOT PROVEN — these claims did not notice the code they are about changing:\n");
  for (const b of bad) {
    const why = b.v.outcome !== "caught"
      ? `${b.v.outcome}: ${b.v.detail}`
      : `something failed, but not the claim this entry is about.\n      expected ${b.expect}\n      got: ${(b.failing ?? []).join(" | ") || "no named failure"}`;
    console.log(`    ${b.suite}: ${b.claim}\n      ${why}`);
  }
}
process.exit(bad.length ? 1 : 0);
