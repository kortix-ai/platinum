// A QUEUE, 1:1 WITH CLOUDFLARE'S — both ends of it.
//
// The producer is a binding with send/sendBatch. The consumer is a `queue()`
// handler that receives a MessageBatch. Cloudflare wires the two together in
// the platform; here the Durable Object calls back through a SERVICE BINDING,
// which celld does support, to a path the Worker mounts.
//
// The semantics that matter are the ones nobody notices until something fails:
//
//   • a consumer that RETURNS normally implicitly acks every message it did not
//     explicitly retry
//   • a consumer that THROWS retries every message it did not explicitly ack
//   • `attempts` starts at 1 on first delivery, not 0
//   • `timestamp` is a Date
//   • delaySeconds is capped at 12 hours, as Cloudflare caps it
//
// Getting the first two backwards turns a crashing consumer into silent data
// loss, which is the single worst thing a queue can do.
import { MANIFEST_VAR } from "./wrangler.js";

const MAX_MESSAGE_BYTES = 128 * 1024;
const MAX_BATCH_MESSAGES = 100;
const MAX_DELAY_SECONDS = 43_200; // 12 hours

const enc = new TextEncoder();

function encodeBody(body, contentType) {
  const type = contentType ?? "json";
  switch (type) {
    case "text":
      if (typeof body !== "string") throw new TypeError('Message body must be a string when contentType is "text"');
      return { body, contentType: "text" };
    case "bytes": {
      if (!(body instanceof ArrayBuffer) && !ArrayBuffer.isView(body)) {
        throw new TypeError('Message body must be an ArrayBuffer or view when contentType is "bytes"');
      }
      const u8 = body instanceof ArrayBuffer ? new Uint8Array(body) : new Uint8Array(body.buffer, body.byteOffset, body.byteLength);
      let s = ""; for (const b of u8) s += String.fromCharCode(b);
      return { body: btoa(s), contentType: "bytes" };
    }
    case "json":
    // "v8" is Cloudflare's default and means structured-clone. There is no
    // structured-clone wire format available here, so it is served by JSON and
    // said so rather than silently accepting values JSON cannot carry.
    case "v8":
      return { body: JSON.stringify(body), contentType: "json" };
    default:
      throw new TypeError(`Unsupported contentType: ${type}`);
  }
}

function decodeBody(body, contentType) {
  if (contentType === "text") return body;
  if (contentType === "bytes") return Uint8Array.from(atob(body), (c) => c.charCodeAt(0)).buffer;
  return JSON.parse(body);
}

function checkDelay(delaySeconds) {
  if (delaySeconds === undefined) return undefined;
  const d = Number(delaySeconds);
  if (!Number.isFinite(d) || d < 0) throw new TypeError(`Invalid delaySeconds of ${delaySeconds}.`);
  if (d > MAX_DELAY_SECONDS) throw new TypeError(`delaySeconds must not exceed ${MAX_DELAY_SECONDS} (12 hours).`);
  return d;
}

const newId = () =>
  (globalThis.crypto?.randomUUID?.() ?? `${Date.now().toString(36)}${Math.random().toString(36).slice(2)}`).replace(/-/g, "");

/**
 * The producer binding: `send` and `sendBatch`, as Cloudflare defines them.
 *
 * `config` is the consumer configuration a Wrangler `queues.consumers` entry
 * would carry — maxBatchSize, maxRetries — and rides along with the send so the
 * Durable Object has it without a separate deploy step.
 */
export function queueProducer(ns, name = "default", config = {}) {
  const stub = () => ns.get(ns.idFromName(`queue:${name}`));
  const cfg = { name, ...config };

  const post = async (messages) => {
    const res = await stub().fetch("http://queue/send", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ messages, config: cfg }),
    });
    if (!res.ok) throw new Error(`queue send failed: ${res.status}`);
  };

  const prepare = (body, options = {}) => {
    const encoded = encodeBody(body, options.contentType);
    const size = enc.encode(encoded.body).length;
    if (size > MAX_MESSAGE_BYTES) {
      throw new TypeError(`Message length of ${size} bytes exceeds limit of ${MAX_MESSAGE_BYTES} bytes`);
    }
    return { id: newId(), ...encoded, delaySeconds: checkDelay(options.delaySeconds) ?? 0 };
  };

  return {
    async send(body, options = {}) {
      await post([prepare(body, options)]);
    },
    async sendBatch(messages, options = {}) {
      const list = [...messages];
      if (list.length > MAX_BATCH_MESSAGES) {
        throw new TypeError(`Batch of ${list.length} messages exceeds limit of ${MAX_BATCH_MESSAGES}`);
      }
      const batchDelay = checkDelay(options.delaySeconds);
      const prepared = list.map((m) => {
        const one = prepare(m.body, m);
        // A per-message delay wins over the batch default, which is how
        // Cloudflare resolves the two.
        return { ...one, delaySeconds: m.delaySeconds !== undefined ? one.delaySeconds : (batchDelay ?? 0) };
      });
      await post(prepared);
    },
  };
}

/**
 * The consumer side. Mount this in the Worker's fetch handler and it turns a
 * delivery into a call to the `queue()` handler with a real MessageBatch.
 *
 * Returns null for any request that is not a delivery, so a Worker can pass
 * everything through it without a route check of its own.
 */
export const DELIVERY_HEADER = "x-pt-delivery";

/**
 * The delivery token. DERIVED from the deployment's storage secret when the
 * cell has one (PT_S3_SECRET_ACCESS_KEY, handed to the cell by the platform and
 * stripped from user code's env in runtime.js): per deployment, in no manifest,
 * unchanged by a rebuild. Else the manifest's own `token` (a node without a
 * platform secret, or a test), else null — and null means no delivery is ever
 * accepted, the same as before.
 */
export async function deliveryToken(env) {
  const secret = env?.PT_S3_SECRET_ACCESS_KEY;
  if (typeof secret === "string" && secret) {
    const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`pt-delivery:${secret}`));
    return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, "0")).join("");
  }
  const raw = env?.[MANIFEST_VAR];
  if (!raw) return null;
  try { return (typeof raw === "string" ? JSON.parse(raw) : raw).token ?? null; } catch { return null; }
}

export async function handleQueueDelivery(req, handler, env, ctx) {
  const url = new URL(req.url);
  if (url.pathname !== "/__queue") return null;
  // A DELIVERY PROVES ITS ORIGIN. Only the queue store holds the manifest's
  // token; a request from outside falls through to the Worker's own fetch, the
  // way any path does on Cloudflare — where /__queue is not a route at all and
  // a client must never be able to invent a batch.
  const token = await deliveryToken(env);
  if (!token || req.headers.get(DELIVERY_HEADER) !== token) return null;
  const raw = await req.json();

  const acked = new Set();
  const retried = new Map();
  let retryAllDelay = null;
  let ackAll = false;

  const messages = raw.messages.map((m) => ({
    id: m.id,
    // A Date, not a string. Code that does `msg.timestamp.getTime()` is common
    // and breaks silently on a string.
    timestamp: new Date(m.timestamp),
    body: decodeBody(m.body, m.contentType),
    attempts: m.attempts,
    ack() { acked.add(m.id); retried.delete(m.id); },
    // No delaySeconds is NOT zero: the store fills in the consumer's retry_delay.
    retry(options = {}) { retried.set(m.id, checkDelay(options.delaySeconds)); acked.delete(m.id); },
  }));

  const batch = {
    queue: raw.queue,
    messages,
    ackAll() { ackAll = true; for (const m of messages) acked.add(m.id); retried.clear(); },
    retryAll(options = {}) {
      retryAllDelay = checkDelay(options.delaySeconds);
      for (const m of messages) retried.set(m.id, retryAllDelay);
      acked.clear();
    },
  };

  let threw = null;
  try {
    await handler(batch, env, ctx);
  } catch (e) {
    threw = String(e?.message ?? e);
  }

  return Response.json({
    acked: [...acked],
    retried: [...retried].map(([id, delaySeconds]) => ({ id, delaySeconds })),
    ackAll,
    threw,
  });
}
