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
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { verdict } from "../../tools/mutant.mjs";

const run = promisify(execFile);
const HERE = new URL("..", import.meta.url).pathname;
const CELLD = new URL("../..", import.meta.url).pathname;

const CHECKS = [
  { claim: "env.SESSIONS round-trips a value", suite: "e2e-wrangler.sh", file: "kv-store.js",
    from: '        body.key, body.value, body.binary ? 1 : 0, body.metadata ?? null, body.expiresAt ?? null,',
    to: '        body.key, "", body.binary ? 1 : 0, body.metadata ?? null, body.expiresAt ?? null,' },
  { claim: "and its metadata, stored beside it", suite: "e2e-wrangler.sh", file: "kv-store.js",
    from: '        body.key, body.value, body.binary ? 1 : 0, body.metadata ?? null, body.expiresAt ?? null,',
    to: '        body.key, body.value, body.binary ? 1 : 0, null, body.expiresAt ?? null,' },
  { claim: "env.MEDIA reads an object back through SigV4", suite: "e2e-wrangler.sh", file: "r2.js",
    from: "      const res = await call(\"GET\", objectUrl(key), { headers });", to: "      const res = { status: 404 };" },
  { claim: "a missing object is null, not a thrown 404", suite: "e2e-wrangler.sh", file: "r2.js",
    from: "      if (res.status === 404) return null;\n      // 304 and 412 are", to: "      // 304 and 412 are" },
  { claim: "fetch() reaches queue() through a service binding", suite: "e2e-wrangler.sh",
    file: "queue-store.js", from: "this.self().fetch(",
    to: 'Promise.reject(new Error("no consumer")) || this.self().fetch(' },
  { claim: "caches.default missed then hit", suite: "e2e-wrangler.sh", file: "cache-store.js",
    from: "    if (this.ready) return;", to: "    this.sql.exec(\"DELETE FROM cache\"); if (false) return;" },
  { claim: "a global HTMLRewriter rewrote the page", suite: "e2e-wrangler.sh", file: "runtime.js",
    from: "      if (!globalThis.HTMLRewriter) {", to: "      if (false) {" },
  { claim: "KV survives being pushed out of memory", suite: "e2e-durability.sh", file: "kv-store.js",
    from: '      this.sql.exec(\n        "INSERT OR REPLACE INTO kv(key, value, binary, metadata, expires_at) VALUES (?, ?, ?, ?, ?)",',
    to: '      if (false) this.sql.exec(\n        "INSERT OR REPLACE INTO kv(key, value, binary, metadata, expires_at) VALUES (?, ?, ?, ?, ?)",' },
  // The alarm that wakes an evicted cell is armed by the SEND, not by the
  // re-arm at the end of deliver — breaking the latter proved nothing, which
  // the tool said plainly rather than pretending.
  { claim: "a queued message survives eviction and is still delivered", suite: "e2e-durability.sh",
    file: "queue-store.js",
    from: '      if (body.config) this.setCfg("config", body.config);\n      await this.rearm();',
    to: '      if (body.config) this.setCfg("config", body.config);' },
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

const bad = [];
for (const c of CHECKS) {
  await resetFixtureStore();
  process.stdout.write(`  ${c.claim.padEnd(56)} `);
  let out = "", code = 0;
  try {
    const r = await run(process.execPath, [
      `${CELLD}tools/mutate.mjs`, "--file", `${HERE}${c.file}`, "--from", c.from, "--to", c.to,
      "--", "sh", "-c", `cd ${HERE} && ./test/${c.suite}`,
    ], { cwd: HERE, maxBuffer: 64 * 1024 * 1024, timeout: 900_000, env: process.env });
    out = `${r.stdout ?? ""}${r.stderr ?? ""}`;
  } catch (e) {
    out = `${e.stdout ?? ""}${e.stderr ?? ""}`;
    code = typeof e.code === "number" ? e.code : 1;
  }
  const v = verdict({ code, output: out });
  console.log(`${v.outcome.toUpperCase().padEnd(9)} ${c.suite}`);
  if (v.outcome !== "caught") bad.push({ ...c, v });
}

await resetFixtureStore();

console.log("");
if (bad.length === 0) console.log(`  every one of the ${CHECKS.length} headline claims noticed its mutation.`);
else {
  console.log("  NOT PROVEN — these claims did not notice the code they are about changing:\n");
  for (const b of bad) console.log(`    ${b.suite}: ${b.claim}\n      ${b.v.outcome}: ${b.v.detail}`);
}
process.exit(bad.length ? 1 : 0);
