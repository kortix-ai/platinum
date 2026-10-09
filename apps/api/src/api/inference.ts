// /v1/inference — OpenAI-compatible reverse proxy to a self-hosted GPU host
// (TabbyAPI / ExLlamaV3 serving a quantized model). Minimal v0:
//
//   * The namespace is gated by flags.inference_enabled (server.ts): OFF ⇒ 404,
//     hidden from the SDK/OpenAPI and the dashboard, no code path runs.
//   * The `inference` scope is enforced by the generic /v1 gate in server.ts
//     (inference:read on GET, inference:write on POST) — no per-handler check.
//   * The upstream endpoint and its bearer live in ENV, never in a caller's key.
//     A caller's pt_live_ key is authenticated and metered HERE; a DIFFERENT
//     credential (the box's own token) is what reaches the GPU host, so the box
//     never sees a Platinum key and a Platinum key never sees the box.
//   * Usage is metered as billing_events rows (input/output tokens), priced at
//     the frozen config rate — 0 by default, i.e. recorded but financially inert
//     until pricing.*_tokens_micros is set and the credit debit is wired.
//
// When a second box appears this env pointer becomes an inference_endpoints
// table with heartbeat + weighted routing; the handler and meter do not change.

import { Hono } from 'hono';
import { ulid } from 'ulid';
import type { AuthCtx } from '../auth';
import { db } from '../db/client';
import { billingEvents } from '../db/schema';
import { billingSinks, cfgNumber, K } from '../config';

const upstreamBase = () => (process.env.PT_INFERENCE_UPSTREAM_URL ?? '').replace(/\/+$/, '');
const upstreamToken = () => process.env.PT_INFERENCE_UPSTREAM_TOKEN ?? '';

// Request headers we must not forward verbatim: hop-by-hop, the inbound host,
// and the caller's own Authorization (replaced by the box's bearer below).
const STRIP_REQ = new Set(['host', 'authorization', 'content-length', 'connection',
  'accept-encoding', 'cf-connecting-ip', 'x-forwarded-for', 'x-forwarded-proto', 'x-real-ip']);
// Response headers we re-derive rather than echo (fetch already decoded the body).
const STRIP_RES = new Set(['content-encoding', 'content-length', 'transfer-encoding', 'connection']);

const price = (key: string): number => Math.max(0, Math.round(cfgNumber(key)));

// Two immutable billing_events rows for one request (input + output tokens),
// at the frozen config price. No RequestBuffer/settlement: an inference request
// is a single synchronous event metered exactly once, not a cumulative counter.
// No credit debit at v0 — at price 0 the rows are inert; the drawdown is the
// follow-up. Fire-and-forget and swallow errors: metering never breaks a serve.
function meterTokens(orgId: string, userId: string | null, model: string | null, usage: unknown): void {
  try {
    if (!billingSinks().rows) return;
    const u = usage as { prompt_tokens?: unknown; completion_tokens?: unknown } | null | undefined;
    const inTok = Math.max(0, Math.floor(Number(u?.prompt_tokens ?? 0)) || 0);
    const outTok = Math.max(0, Math.floor(Number(u?.completion_tokens ?? 0)) || 0);
    if (!inTok && !outTok) return;
    const ts = new Date();
    const base = { orgId, sandboxId: null, userId, eventType: 'inference.tokens', storageTier: model, ts };
    const rows: Array<typeof base & { id: string; sizeClass: string; quantity: number; unitPriceMicros: number }> = [];
    if (inTok) rows.push({ ...base, id: `bill_${ulid()}`, sizeClass: 'input_tokens', quantity: inTok, unitPriceMicros: price(K.INPUT_TOKENS_PRICE) });
    if (outTok) rows.push({ ...base, id: `bill_${ulid()}`, sizeClass: 'output_tokens', quantity: outTok, unitPriceMicros: price(K.OUTPUT_TOKENS_PRICE) });
    void db.insert(billingEvents).values(rows).catch(() => {});
  } catch { /* metering must never break a served inference */ }
}

function passHeaders(h: Headers): Headers {
  const out = new Headers();
  for (const [k, v] of h) if (!STRIP_RES.has(k.toLowerCase())) out.set(k, v);
  return out;
}

// Tee an SSE body, enqueueing every chunk untouched while scanning complete
// `data:` lines for the final one carrying `usage` (OpenAI/TabbyAPI put it on
// the last chunk before [DONE], and only when the client set
// stream_options.include_usage — absent that there is simply nothing to meter).
function sniffUsageStream(body: ReadableStream<Uint8Array>,
  onUsage: (usage: unknown, model: string | null) => void): ReadableStream<Uint8Array> {
  const dec = new TextDecoder();
  let tail = '';
  let usage: unknown = null;
  let model: string | null = null;
  return body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, ctrl) {
      ctrl.enqueue(chunk);
      tail += dec.decode(chunk, { stream: true });
      let nl: number;
      while ((nl = tail.indexOf('\n')) >= 0) {
        const line = tail.slice(0, nl).trim();
        tail = tail.slice(nl + 1);
        if (!line.startsWith('data:')) continue;
        const payload = line.slice(5).trim();
        if (!payload || payload === '[DONE]') continue;
        try {
          const j = JSON.parse(payload) as { usage?: unknown; model?: string };
          if (j?.usage) usage = j.usage;
          if (j?.model) model = j.model;
        } catch { /* a partial or non-JSON data line — ignore */ }
      }
    },
    flush() { if (usage) onUsage(usage, model); },
  }));
}

export const inferenceRoute = new Hono<{ Variables: { auth: AuthCtx } }>()
  .all('/*', async (c) => {
    const base = upstreamBase();
    if (!base) return c.json({ error: 'inference upstream not configured', code: 'not_configured' }, 503);

    const auth = c.get('auth');
    const url = new URL(c.req.url);
    // Mounted at /v1/inference; forward the remainder under the upstream's /v1
    // (TabbyAPI serves /v1/chat/completions, /v1/completions, /v1/models, …).
    const sub = url.pathname.replace(/^\/v1\/inference/, '') || '/';
    const target = `${base}/v1${sub}${url.search}`;

    const headers = new Headers();
    for (const [k, v] of c.req.raw.headers) if (!STRIP_REQ.has(k.toLowerCase())) headers.set(k, v);
    if (upstreamToken()) headers.set('authorization', `Bearer ${upstreamToken()}`);

    const method = c.req.method;
    const body = method === 'GET' || method === 'HEAD' ? undefined : await c.req.raw.arrayBuffer();

    let upstream: Response;
    try {
      upstream = await fetch(target, { method, headers, body });
    } catch (e) {
      return c.json({ error: 'inference upstream unreachable', code: 'bad_gateway',
        detail: String((e as Error)?.message ?? e) }, 502);
    }

    const orgId = auth.orgId;
    const userId = auth.userId ?? null;
    const ct = upstream.headers.get('content-type') ?? '';

    // Non-streamed: buffer, meter from the usage object, return unchanged.
    if (!ct.includes('text/event-stream') || !upstream.body) {
      const text = await upstream.text();
      try {
        const j = JSON.parse(text) as { model?: string; usage?: unknown };
        meterTokens(orgId, userId, j?.model ?? null, j?.usage);
      } catch { /* non-JSON (an error page, /models text) — nothing to meter */ }
      return new Response(text, { status: upstream.status, headers: passHeaders(upstream.headers) });
    }

    // Streamed SSE: pass through, metering the final usage chunk if present.
    const metered = sniffUsageStream(upstream.body, (usage, mdl) => meterTokens(orgId, userId, mdl, usage));
    return new Response(metered, { status: upstream.status, headers: passHeaders(upstream.headers) });
  });
