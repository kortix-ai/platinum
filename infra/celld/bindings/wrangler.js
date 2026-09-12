// A CLOUDFLARE WRANGLER CONFIG, MADE DEPLOYABLE ON PLATINUM.
//
// The goal is not "a config that looks like Wrangler's". It is that the file a
// developer already has — the one they deploy to Cloudflare — deploys here
// unchanged. celld refuses `kv_namespaces`, `r2_buckets` and `queues` outright,
// so something has to stand between the two, and this is it.
//
// The translation is mechanical and total:
//
//   kv_namespaces   -> a Durable Object per namespace, plus a manifest entry
//   queues          -> a Durable Object per queue, plus a manifest entry
//   r2_buckets      -> S3 credentials from the platform, plus a manifest entry
//   everything else -> passed through untouched
//
// The manifest rides in `vars` as one JSON string, because vars are the only
// channel celld gives a Worker that celld itself does not interpret. At startup
// the generated entry reads it and builds `env.MY_KV`, `env.MY_BUCKET`,
// `env.MY_QUEUE` — so the user's code sees exactly the bindings its wrangler
// config declared, under exactly the names it declared them.
export const MANIFEST_VAR = "__PLATINUM_BINDINGS";
export const STORE_BINDING = "__PT_STORE";
// The Worker's binding to ITSELF, which is how a queue reaches its consumer.
export const SELF_BINDING = "__PT_SELF";

/** Config keys celld accepts as they are. */
const PASSTHROUGH = new Set([
  "name", "main", "compatibility_date", "compatibility_flags", "account_id",
  "durable_objects", "migrations", "d1_databases", "vars", "services",
  "assets", "site", "define", "alias", "keep_vars", "workers_dev", "observability",
  "limits", "placement", "tail_consumers", "dispatch_namespaces", "version_metadata",
]);

/** Keys celld refuses, which this translates rather than drops. */
const TRANSLATED = new Set(["kv_namespaces", "r2_buckets", "queues"]);

/** Keys that are meaningful on Cloudflare and have no equivalent here. */
const UNSUPPORTED = new Set([
  "routes", "route", "triggers", "crons", "ai", "vectorize", "hyperdrive",
  "analytics_engine_datasets", "browser", "mtls_certificates", "send_email",
  "pipelines", "workflows", "images", "ratelimits",
]);

/**
 * The three sets, exported so their DISJOINTNESS can be claimed.
 *
 * The order they are tested in only stops mattering while no key is in two of
 * them; a key listed in both PASSTHROUGH and UNSUPPORTED would be passed
 * through with its warning silently dropped.
 */
export const KEY_SETS = { PASSTHROUGH, TRANSLATED, UNSUPPORTED };

/**
 * Translate a Wrangler config into one celld will accept, plus the manifest the
 * runtime needs to rebuild the bindings.
 *
 * Returns `{ config, manifest, warnings }`. Warnings name every key that could
 * not be carried across — silence there would mean a Worker that deploys and
 * then fails at the first use of a binding nobody said was missing.
 */
export function translate(input, options = {}) {
  const src = { ...input };
  const warnings = [];
  // NOTHING RANDOM RIDES HERE. This manifest is a version's config, and the
  // platform identifies a version by its bundle: an unchanged bundle re-uploaded
  // with a different manifest is refused (409 version_manifest_conflict). Until
  // 2026-09-05 a fresh crypto.randomUUID() delivery token landed in every
  // translation, so the SECOND deploy of unchanged code always failed. The queue
  // delivery token is derived at runtime from the deployment's storage secret
  // instead (queue.js deliveryToken); a `token` here is honoured only as the
  // explicit fallback for a node without one.
  const manifest = { kv: [], r2: [], queues: { producers: [], consumers: [] } };

  const config = {};
  for (const [k, v] of Object.entries(src)) {
    // AUDIT-EQUIVALENT: an unrecognised key falls to the same `config[k] = v`
    // at the end of this chain, so removing this branch changes nothing WHILE
    // the key sets stay disjoint — which wrangler-logic claims directly.
    if (PASSTHROUGH.has(k)) config[k] = v;
    else if (TRANSLATED.has(k)) continue;
    else if (UNSUPPORTED.has(k)) warnings.push(`${k}: not supported on Platinum Workers; the binding will be absent at runtime`);
    else if (k.startsWith("$")) continue; // $schema and friends
    else if (k === "env") warnings.push("env: per-environment overrides are not applied; deploy the environment you want");
    else config[k] = v;
  }

  // ── KV ────────────────────────────────────────────────────────────────────
  for (const ns of src.kv_namespaces ?? []) {
    if (!ns.binding) throw new Error("kv_namespaces entry is missing `binding`");
    // The id is what Cloudflare uses to identify the namespace, and two
    // bindings pointing at the same id must see the same keys — so the store
    // is named by id when there is one, and by binding otherwise.
    manifest.kv.push({ binding: ns.binding, namespace: ns.id ?? ns.preview_id ?? ns.binding });
  }

  // ── R2 ────────────────────────────────────────────────────────────────────
  for (const b of src.r2_buckets ?? []) {
    if (!b.binding) throw new Error("r2_buckets entry is missing `binding`");
    if (!b.bucket_name) throw new Error(`r2_buckets entry ${b.binding} is missing \`bucket_name\``);
    manifest.r2.push({ binding: b.binding, bucket: b.bucket_name });
  }

  // ── Queues ────────────────────────────────────────────────────────────────
  for (const p of src.queues?.producers ?? []) {
    if (!p.binding || !p.queue) throw new Error("queues.producers entry needs `binding` and `queue`");
    manifest.queues.producers.push({ binding: p.binding, queue: p.queue, delivery_delay: p.delivery_delay });
  }
  for (const c of src.queues?.consumers ?? []) {
    if (!c.queue) throw new Error("queues.consumers entry needs `queue`");
    manifest.queues.consumers.push({
      queue: c.queue,
      maxBatchSize: c.max_batch_size ?? 10,
      maxBatchTimeout: c.max_batch_timeout ?? 5,
      maxRetries: c.max_retries ?? 3,
      // Cloudflare's default wait before a retried message is visible again.
      retryDelaySeconds: c.retry_delay ?? 0,
      deadLetterQueue: c.dead_letter_queue,
    });
  }

  const usesQueues = manifest.queues.producers.length > 0 || manifest.queues.consumers.length > 0;
  if (usesQueues) {
    // A QUEUE NEEDS A WAY BACK INTO THE WORKER.
    //
    // Delivery runs in the Durable Object, and the consumer is the Worker's
    // queue() handler — a different isolate. A service binding pointed at this
    // same Worker is the only channel celld gives for that, so the translator
    // adds one. Without it a send succeeds, the alarm fires, and the batch goes
    // nowhere: the queue looks healthy and consumes nothing.
    const services = config.services ?? [];
    if (!services.some((s) => s.binding === SELF_BINDING)) {
      config.services = [...services, { binding: SELF_BINDING, service: src.name }];
    }
  }

  const usesStore = manifest.kv.length > 0 || manifest.queues.producers.length > 0 || manifest.queues.consumers.length > 0 || options.cache;
  if (usesStore) {
    // ONE Durable Object class serves every KV namespace, queue and cache,
    // because celld's `migrations` are a deploy-time contract: a class added
    // later needs a new migration tag, and generating one per namespace would
    // make adding a KV namespace a schema migration. One class, many named
    // objects — which is what idFromName is for.
    config.durable_objects = {
      bindings: [
        ...(config.durable_objects?.bindings ?? []).filter((b) => b.name !== STORE_BINDING),
        { name: STORE_BINDING, class_name: "PlatinumStore" },
      ],
    };
    const tags = config.migrations ?? [];
    const already = tags.some((m) => (m.new_sqlite_classes ?? []).includes("PlatinumStore") || (m.new_classes ?? []).includes("PlatinumStore"));
    config.migrations = already ? tags : [...tags, { tag: "platinum-store-v1", new_sqlite_classes: ["PlatinumStore"] }];
  }

  // R2 needs credentials, and they are the platform's, not the user's. Passed
  // as vars so a deployment carries its own storage identity, and named so a
  // reader can tell them from the user's own vars at a glance.
  const vars = { ...(config.vars ?? {}) };
  vars[MANIFEST_VAR] = JSON.stringify(manifest);
  config.vars = vars;

  return { config, manifest, warnings };
}
