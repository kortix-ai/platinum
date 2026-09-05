// THE TRANSLATION IS THE PROMISE.
//
// "The wrangler.jsonc you deploy to Cloudflare deploys here unchanged" is only
// true if the translation is total: every key celld refuses is handled, every
// key it accepts survives, and anything that cannot be carried across is said
// out loud rather than dropped. A silent drop is the worst outcome — the Worker
// deploys and then fails at the first use of a binding nobody said was missing.
// EXPECTED_PASSES is read by test/all.sh. A suite's own tail line catches a
// section that ran and produced nothing; it cannot catch an exit partway
// through, because that skips the tail. This is the other half, and the shell
// suites already declared it — the .mjs ones did not.
// EXPECTED_PASSES=44

import { KEY_SETS, MANIFEST_VAR, SELF_BINDING, STORE_BINDING, translate } from "../wrangler.js";
import { parseJsonc } from "../build.mjs";
import { watchClaims } from "../../tools/crash-reporter.mjs";

let bad = 0, claims = 0;
const check = watchClaims((n, c, d = "") => { claims++; if (c) console.log(`  ok    ${n}`); else { console.log(`  FAIL  ${n}${d ? `\n          ${d}` : ""}`); bad++; } });
const threw = (fn) => { try { fn(); return null; } catch (e) { return String(e?.message ?? e); } };

const base = { name: "app", main: "src/index.js", compatibility_date: "2025-01-01" };

// ── the keys celld refuses are removed, and their meaning is kept ───────────
const kv = translate({ ...base, kv_namespaces: [{ binding: "SESSIONS", id: "ns-1" }] });
check("kv_namespaces is removed from the config celld sees", !("kv_namespaces" in kv.config));
check("and preserved in the manifest under its binding name",
  kv.manifest.kv[0].binding === "SESSIONS" && kv.manifest.kv[0].namespace === "ns-1", JSON.stringify(kv.manifest.kv));
check("a KV namespace adds the store Durable Object",
  kv.config.durable_objects.bindings.some((b) => b.name === STORE_BINDING), JSON.stringify(kv.config.durable_objects));
check("and a migration for it, which celld requires to create the class",
  kv.config.migrations.some((m) => (m.new_sqlite_classes ?? []).includes("PlatinumStore")), JSON.stringify(kv.config.migrations));

// Two bindings on the SAME namespace id must see the same keys, as they do on
// Cloudflare — the id is the namespace, the binding is just a name for it.
const shared = translate({ ...base, kv_namespaces: [{ binding: "A", id: "same" }, { binding: "B", id: "same" }] });
check("two bindings pointing at one namespace id resolve to one store",
  shared.manifest.kv[0].namespace === shared.manifest.kv[1].namespace, JSON.stringify(shared.manifest.kv));

const r2 = translate({ ...base, r2_buckets: [{ binding: "MEDIA", bucket_name: "assets" }] });
check("r2_buckets is removed and preserved", !("r2_buckets" in r2.config) && r2.manifest.r2[0].bucket === "assets");
check("R2 alone does NOT add a Durable Object — it has no state of its own here",
  !(r2.config.durable_objects?.bindings ?? []).some((b) => b.name === STORE_BINDING), JSON.stringify(r2.config.durable_objects ?? null));

const q = translate({ ...base, queues: {
  producers: [{ binding: "ORDERS", queue: "orders" }],
  consumers: [{ queue: "orders", max_batch_size: 5, max_retries: 7 }],
} });
check("queues is removed and preserved", !("queues" in q.config) && q.manifest.queues.producers[0].binding === "ORDERS");
check("consumer settings are carried across, renamed to the runtime's spelling",
  q.manifest.queues.consumers[0].maxBatchSize === 5 && q.manifest.queues.consumers[0].maxRetries === 7,
  JSON.stringify(q.manifest.queues.consumers));
check("A QUEUE ADDS A SERVICE BINDING BACK TO THE WORKER — without it delivery goes nowhere",
  q.config.services.some((s) => s.binding === SELF_BINDING && s.service === "app"), JSON.stringify(q.config.services));
// AND NOT WHEN THERE ARE NO QUEUES. `producers.length > 0 || consumers.length > 0`
// could have been `>= 0` — always true — and every claim stayed green: a config
// with no queues at all would silently gain a service binding pointing the
// Worker at itself. Nothing failed because nothing asked about the absence.
const noq = translate({ ...base });
check("a config with NO queues gets no self-service binding — the plumbing is not unconditional",
  !(noq.config.services ?? []).some((s) => s.binding === SELF_BINDING),
  JSON.stringify(noq.config.services ?? []));
check("consumer defaults match Cloudflare's when unspecified",
  translate({ ...base, queues: { consumers: [{ queue: "q" }] } }).manifest.queues.consumers[0].maxBatchSize === 10);
// retry_delay was DROPPED here until 2026-09-04: the store then read a field
// nothing set, and every retried message came back immediately.
check("a consumer's retry_delay is carried into the manifest — a retried message waits that long, as on Cloudflare",
  translate({ ...base, queues: { consumers: [{ queue: "q", retry_delay: 45 }] } }).manifest.queues.consumers[0].retryDelaySeconds === 45);
check("and defaults to 0, which is Cloudflare's default too",
  translate({ ...base, queues: { consumers: [{ queue: "q" }] } }).manifest.queues.consumers[0].retryDelaySeconds === 0);

// ── everything else survives untouched ──────────────────────────────────────
const full = translate({
  ...base,
  vars: { API_URL: "https://example.com" },
  durable_objects: { bindings: [{ name: "COUNTER", class_name: "Counter" }] },
  migrations: [{ tag: "v1", new_sqlite_classes: ["Counter"] }],
  d1_databases: [{ binding: "DB", database_name: "app", database_id: "x" }],
  services: [{ binding: "AUTH", service: "auth-worker" }],
  compatibility_flags: ["nodejs_compat"],
  kv_namespaces: [{ binding: "KV", id: "k" }],
  queues: { producers: [{ binding: "Q", queue: "q" }] },
});
check("the user's own vars survive", full.config.vars.API_URL === "https://example.com");
check("the user's own Durable Objects survive alongside the store",
  full.config.durable_objects.bindings.some((b) => b.class_name === "Counter") &&
  full.config.durable_objects.bindings.some((b) => b.name === STORE_BINDING),
  JSON.stringify(full.config.durable_objects.bindings));
check("the user's own migration tag is kept, not replaced",
  full.config.migrations.some((m) => m.tag === "v1"), JSON.stringify(full.config.migrations));
check("D1 passes through — celld supports it natively", full.config.d1_databases[0].binding === "DB");
check("the user's own service bindings survive next to the generated one",
  full.config.services.some((s) => s.binding === "AUTH") && full.config.services.some((s) => s.binding === SELF_BINDING),
  JSON.stringify(full.config.services));
check("compatibility_flags pass through", full.config.compatibility_flags[0] === "nodejs_compat");
check("the manifest travels as one var", typeof full.config.vars[MANIFEST_VAR] === "string");

// ── what cannot be carried is SAID, not dropped ─────────────────────────────
const unsupported = translate({ ...base, routes: ["example.com/*"], ai: { binding: "AI" }, vectorize: [{ binding: "V" }] });
check("an unsupported key is removed from the config", !("routes" in unsupported.config) && !("ai" in unsupported.config));
check("AND WARNED ABOUT — a silent drop deploys a Worker that fails at first use",
  unsupported.warnings.length === 3 && unsupported.warnings.every((w) => /not supported/.test(w)),
  JSON.stringify(unsupported.warnings));
check("a clean config produces no warnings", translate(base).warnings.length === 0, JSON.stringify(translate(base).warnings));
check("$schema is dropped silently — it is a hint to editors, not a binding",
  !("$schema" in translate({ ...base, $schema: "node_modules/wrangler/config-schema.json" }).config));

// ── malformed input fails loudly at build time ──────────────────────────────
check("a KV entry with no binding is rejected", /binding/.test(threw(() => translate({ ...base, kv_namespaces: [{ id: "x" }] })) ?? ""));
check("an R2 entry with no bucket_name is rejected", /bucket_name/.test(threw(() => translate({ ...base, r2_buckets: [{ binding: "B" }] })) ?? ""));
check("a producer with no queue is rejected", /queue/.test(threw(() => translate({ ...base, queues: { producers: [{ binding: "Q" }] } })) ?? ""));
// The other half of each pair. An entry missing the OTHER required field is a
// different branch, and a config that half-declares a binding must fail at
// build time — not deploy as a Worker whose env is missing a name it uses.
check("an R2 entry with a bucket but no binding is rejected too",
  /binding/.test(threw(() => translate({ ...base, r2_buckets: [{ bucket_name: "b" }] })) ?? ""),
  String(threw(() => translate({ ...base, r2_buckets: [{ bucket_name: "b" }] }))));
check("and a CONSUMER with no queue, which is what tells a producer its batch size",
  /queue/.test(threw(() => translate({ ...base, queues: { consumers: [{ max_batch_size: 5 }] } })) ?? ""),
  String(threw(() => translate({ ...base, queues: { consumers: [{ max_batch_size: 5 }] } }))));

// ── the file is JSONC, and both of its passes must respect a string ─────────
// Wrangler allows comments and trailing commas, so the reader strips them. The
// hazard is that a `,` or a `//` inside a string value is not syntax, and a
// stripper that does not know the difference edits the user's data. The
// trailing-comma pass used to do exactly that, and the damage was invisible:
// a regex quantifier `{2,}` came out as `{2}` — still valid JSON, still a
// deployable config, matching something else entirely in production.
const jvar = (src) => Object.values(parseJsonc(src).vars)[0];
check("a regex quantifier in a var keeps its comma: {2,} does not become {2}",
  jvar(String.raw`{"vars":{"RE":"^\\d{2,}$"}}`) === String.raw`^\d{2,}$`,
  JSON.stringify(jvar(String.raw`{"vars":{"RE":"^\\d{2,}$"}}`)));
check("a string value ending in a comma and a bracket is left alone",
  jvar(`{"vars":{"L":"a,b, ]"}}`) === "a,b, ]", JSON.stringify(jvar(`{"vars":{"L":"a,b, ]"}}`)));
check("an escaped quote does not end the string early",
  jvar(`{"vars":{"Q":"say \\"hi\\",}"}}`) === `say "hi",}`, JSON.stringify(jvar(`{"vars":{"Q":"say \\"hi\\",}"}}`)));
check("a URL keeps its //, which is not a comment",
  parseJsonc(`{"main":"https://e.com/x"}`).main === "https://e.com/x");
check("and a // that is genuinely inside a string survives",
  jvar(`{"vars":{"C":"not // a comment"}}`) === "not // a comment");

// The features it is actually there for, so the fix above cannot have cost them.
check("a trailing comma in an object is still stripped",
  JSON.stringify(parseJsonc(`{"main":"a.js", }`)) === `{"main":"a.js"}`);
check("a trailing comma in an array is still stripped",
  JSON.stringify(parseJsonc(`{"x":[1,2, ]}`)) === `{"x":[1,2]}`);
check("a trailing comma with a comment after it is stripped — comments go first for this reason",
  JSON.stringify(parseJsonc(`{"main":"a.js", // note\n}`)) === `{"main":"a.js"}`);
check("a block comment containing a comma and a bracket is removed whole",
  JSON.stringify(parseJsonc(`{ /* x, ] */ "main":"a.js" }`)) === `{"main":"a.js"}`);

// ── the four key sets, and why one of them cannot be mutation-tested ────────
// A key is passed through, translated, warned about, dropped ($schema) or
// copied. The passthrough branch reads first, and disabling it changes nothing
// today — an unrecognised key falls to the same `config[k] = v` at the end. It
// is not dead: it is correct only while the sets stay DISJOINT, and the day
// someone lists a key in both PASSTHROUGH and UNSUPPORTED the order decides
// whether a config silently loses a warning. So the invariant is claimed
// instead of the branch.
{
  const pass = translate({ ...base, vars: { A: "1" }, compatibility_flags: ["nodejs_compat"], observability: { enabled: true } });
  check("a passthrough key reaches celld untouched",
    pass.config.compatibility_flags?.[0] === "nodejs_compat" && pass.config.observability?.enabled === true,
    JSON.stringify(pass.config));
  const withEnv = translate({ ...base, env: { staging: { vars: { A: "2" } } } });
  check("`env` is WARNED about, not silently applied — a per-environment override that vanished would deploy the wrong config",
    withEnv.warnings.some((w) => w.startsWith("env:")) && !("env" in withEnv.config),
    JSON.stringify(withEnv.warnings));
  const seen = new Map();
  const overlap = [];
  for (const [setName, keys] of Object.entries(KEY_SETS)) {
    for (const k of keys) {
      if (seen.has(k)) overlap.push(`${k} is in both ${seen.get(k)} and ${setName}`);
      seen.set(k, setName);
    }
  }
  check("no key appears in two of PASSTHROUGH / TRANSLATED / UNSUPPORTED, which is what makes their order irrelevant",
    overlap.length === 0, overlap.join("; "));
}

// A VERSION'S CONFIG IS DETERMINISTIC. The platform names a version by its
// bundle and refuses the same bundle with a different manifest (409); a fresh
// random delivery token per translation made the SECOND deploy of unchanged
// code fail every time (dev, 2026-09-05). Two translations, one manifest.
{
  const cfg = { ...base, kv_namespaces: [{ binding: "S", id: "s" }], queues: { producers: [{ binding: "Q", queue: "q" }], consumers: [{ queue: "q" }] } };
  const a = JSON.stringify(translate(cfg).manifest), b = JSON.stringify(translate(cfg).manifest);
  check("translating the same config twice yields the same manifest — nothing random rides in a version's config", a === b, `${a}\n          ${b}`);
  check("and it carries no delivery token at all — that is derived at runtime from the deployment's secret", !("token" in translate(cfg).manifest));
}

console.log(bad ? `\n  ${bad} failure(s) of ${claims}` : `\n  the translation is total: ${claims} claims`);
process.exit(bad ? 1 : 0);
