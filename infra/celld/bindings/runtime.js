// WHAT TURNS A TRANSLATED CONFIG BACK INTO BINDINGS.
//
// The user's Worker expects `env.SESSIONS.get(...)` because its wrangler config
// said `kv_namespaces: [{binding: "SESSIONS", ...}]`. celld never saw that key,
// so nothing built the binding. This does, from the manifest the translator put
// in vars — which is why the user writes no shim code and changes no imports.
//
// It also mounts the queue delivery route, so a Worker with a `queue()` handler
// receives batches the way it does on Cloudflare, without knowing that a
// Durable Object is calling it back through a service binding.
import { makeCaches } from "./cache.js";
import { HTMLRewriter } from "./html-rewriter.js";
import { kvNamespace } from "./kv.js";
import { queueProducer } from "./queue.js";
import { handleQueueDelivery } from "./queue.js";
import { r2Bucket } from "./r2.js";
import { MANIFEST_VAR, STORE_BINDING } from "./wrangler.js";

/** A namespace view whose object names are prefixed, so one DO class serves every store kind. */
function scoped(ns, kind) {
  return {
    idFromName: (name) => ns.idFromName(name),
    get: (id) => {
      const stub = ns.get(id);
      return {
        fetch: (url, init) => {
          const u = new URL(url);
          // The kind becomes the first path segment; PlatinumStore routes on it.
          return stub.fetch(`${u.origin}/${kind}${u.pathname}${u.search}`, init);
        },
      };
    },
  };
}

/**
 * Build every binding the manifest declares and return a NEW env.
 *
 * The user's env is not mutated: a Worker that captured `env` at module scope
 * and one that receives it per request must see the same thing, and mutating a
 * frozen runtime object is not something to rely on.
 */
export function bindingsFor(env) {
  const raw = env[MANIFEST_VAR];
  if (!raw) return env;
  const manifest = typeof raw === "string" ? JSON.parse(raw) : raw;
  const store = env[STORE_BINDING];
  const out = { ...env };

  for (const kv of manifest.kv ?? []) {
    if (!store) throw new Error(`KV binding ${kv.binding} needs the ${STORE_BINDING} Durable Object binding`);
    out[kv.binding] = kvNamespace(scoped(store, "kv"), kv.namespace);
  }

  for (const b of manifest.r2 ?? []) {
    // R2 credentials are the PLATFORM's, not the user's: a Worker never sees an
    // access key, and a bucket name in a config cannot reach outside the
    // deployment's own storage identity.
    // Inside a cell the platform hands the Worker its storage identity as
    // PT_S3_* (the host sets CELLD_VAR_PT_S3_*): one real bucket, and a folder
    // for R2 — PT_S3_PREFIX + <bucket name>/ — so a config's bucket name is a
    // folder under this deployment, never a bucket of someone else's.
    out[b.binding] = r2Bucket({
      endpoint: env.PT_S3_ENDPOINT,
      bucket: env.PT_S3_BUCKET || b.bucket,
      prefix: env.PT_S3_BUCKET ? `${env.PT_S3_PREFIX ?? ""}${b.bucket}/` : "",
      accessKeyId: env.PT_S3_ACCESS_KEY_ID,
      secretAccessKey: env.PT_S3_SECRET_ACCESS_KEY,
      region: env.PT_S3_REGION || "us-east-1",
    });
  }
  // The R2 bindings above hold the platform's credentials; the Worker's code
  // must not. Stripped from the copy user code receives — until this line the
  // comment above promised it and nothing enforced it (env.PT_S3_SECRET_ACCESS_KEY
  // was readable from any handler).
  for (const k of Object.keys(out)) if (k.startsWith("PT_S3_")) delete out[k];

  for (const p of manifest.queues?.producers ?? []) {
    if (!store) throw new Error(`Queue binding ${p.binding} needs the ${STORE_BINDING} Durable Object binding`);
    const consumer = (manifest.queues?.consumers ?? []).find((c) => c.queue === p.queue) ?? {};
    out[p.binding] = queueProducer(scoped(store, "queue"), p.queue, {
      maxBatchSize: consumer.maxBatchSize,
      maxRetries: consumer.maxRetries,
      retryDelaySeconds: consumer.retryDelaySeconds,
    });
  }

  if (store) out.caches = makeCaches(scoped(store, "cache"));
  return out;
}

/**
 * Wrap a Worker's default export so its handlers receive the bindings its
 * config declared.
 *
 * `fetch`, `queue` and `scheduled` are all forwarded, so a Worker keeps every
 * handler it had. The delivery route is intercepted BEFORE the user's fetch
 * sees it — a Worker on Cloudflare never receives a request at /__queue, and it
 * must not start receiving one here.
 */
export function withPlatinumBindings(worker) {
  return {
    ...worker,

    async fetch(request, env, ctx) {
      const bound = bindingsFor(env);
      // `caches` is a global on Cloudflare, not a binding. Installed here so
      // user code that says `caches.default` finds it, which is the whole point
      // of being 1:1 rather than merely equivalent.
      if (bound.caches && !globalThis.caches) {
        try { Object.defineProperty(globalThis, "caches", { value: bound.caches, configurable: true }); } catch { /* frozen realm */ }
      }
      // HTMLRewriter is a global on Cloudflare too, and undefined in celld.
      // Installed unconditionally: it needs no binding and no storage, so a
      // Worker that only rewrites HTML should not have to declare anything.
      if (!globalThis.HTMLRewriter) {
        try { Object.defineProperty(globalThis, "HTMLRewriter", { value: HTMLRewriter, configurable: true }); } catch { /* frozen realm */ }
      }
      if (worker.queue) {
        // The RAW env: the token is derived from PT_S3_SECRET_ACCESS_KEY, which
        // bindingsFor strips from the copy user code (and `bound`) receives.
        const delivered = await handleQueueDelivery(request, (batch) => worker.queue(batch, bound, ctx), env, ctx);
        if (delivered) return delivered;
      }
      if (!worker.fetch) return new Response("no fetch handler", { status: 404 });
      return await worker.fetch(request, bound, ctx);
    },

    ...(worker.queue ? { async queue(batch, env, ctx) { return await worker.queue(batch, bindingsFor(env), ctx); } } : {}),
    ...(worker.scheduled ? { async scheduled(event, env, ctx) { return await worker.scheduled(event, bindingsFor(env), ctx); } } : {}),
  };
}
