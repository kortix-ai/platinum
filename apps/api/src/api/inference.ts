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
//     the frozen config rate — 0 by default, i.e. recorded but financially inert.
//     A non-zero price accrues and debits through the settlement outbox like
//     request usage does.
//
// When a second box appears this env pointer becomes an inference_endpoints
// table with heartbeat + weighted routing; the handler and meter do not change.

import { Hono } from 'hono';
import { ulid } from 'ulid';
import type { AuthCtx } from '../auth';
import { db } from '../db/client';
import { billingEvents } from '../db/schema';
import { billingSinks, cfgNumber, configLoaded, K } from '../config';
import { debitEnabledFor } from '../billingFinalize';
import { ledgerDedupReady } from '../billingGuard';
import { recordSettlementRows, shipKeys, type SettlementRow } from '../billingSettlementShip';

const upstreamBase = () => (process.env.PT_INFERENCE_UPSTREAM_URL ?? '').replace(/\/+$/, '');
const upstreamToken = () => process.env.PT_INFERENCE_UPSTREAM_TOKEN ?? '';

// Request headers we must not forward verbatim: hop-by-hop, the inbound host,
// and the caller's own Authorization (replaced by the box's bearer below).
const STRIP_REQ = new Set(['host', 'authorization', 'content-length', 'connection',
  'accept-encoding', 'cf-connecting-ip', 'x-forwarded-for', 'x-forwarded-proto', 'x-real-ip']);
// Response headers we re-derive rather than echo (fetch already decoded the body).
const STRIP_RES = new Set(['content-encoding', 'content-length', 'transfer-encoding', 'connection']);

const price = (key: string): number => Math.max(0, Math.round(cfgNumber(key)));

// One request's tokens, settled exactly once in a single transaction: two
// immutable billing_events rows (input + output) at the frozen config price,
// plus — when that price is non-zero — the same settlement rows the request
// meter owes (period accrual under the accumulator sink, the credit debit when
// enforcement covers the org), shipped right after commit.
//
// The raw rows are written in EVERY metering mode but 'disabled'. They are not
// the uptime row sink that billing.write_mode switches off: like sandbox.create
// they are discrete events nothing folds into a segment, and every usage
// reader (usageSource.ts rawSide) counts them on either side of the coverage
// boundary. Gating them on sinks.rows dropped every token under 'accumulators'.
//
// No buffer/watermark: an inference request is a single synchronous event,
// metered once, not a cumulative counter. Off the response path; a failure is
// logged, never thrown at the caller.
export async function meterTokens(orgId: string, userId: string | null, model: string | null, usage: unknown): Promise<void> {
  // Same rule as reserveRequest: never freeze the shipped defaults as a price.
  if (!configLoaded()) {
    console.error(`[inference] config not loaded yet; tokens not metered org=${orgId}`);
    return;
  }
  const sinks = billingSinks();
  if (!sinks.metering) return;
  const u = usage as { prompt_tokens?: unknown; completion_tokens?: unknown } | null | undefined;
  const inTok = Math.max(0, Math.floor(Number(u?.prompt_tokens ?? 0)) || 0);
  const outTok = Math.max(0, Math.floor(Number(u?.completion_tokens ?? 0)) || 0);
  if (!inTok && !outTok) return;
  const inPrice = price(K.INPUT_TOKENS_PRICE), outPrice = price(K.OUTPUT_TOKENS_PRICE);
  const micros = inTok * inPrice + outTok * outPrice;
  if (!Number.isSafeInteger(micros)) throw new Error('inference charge exceeds safe integer range');
  // Resolved before the transaction opens (see debitEnabledFor).
  let enforced = micros > 0 && await debitEnabledFor(orgId);
  if (enforced && !(await ledgerDedupReady())) {
    console.error(`[inference] not debiting org=${orgId} micros=${micros}: the credit_ledger dedup guard is NOT `
      + 'enforcing, so a replayed debit could charge twice; usage is still recorded and accrued');
    enforced = false;
  }
  const ts = new Date();
  const period = new Date(Date.UTC(ts.getUTCFullYear(), ts.getUTCMonth(), 1)).toISOString();
  const base = { orgId, sandboxId: null, userId, eventType: 'inference.tokens', storageTier: model, ts };
  const rows: Array<typeof base & { id: string; sizeClass: string; quantity: number; unitPriceMicros: number }> = [];
  if (inTok) rows.push({ ...base, id: `bill_${ulid()}`, sizeClass: 'input_tokens', quantity: inTok, unitPriceMicros: inPrice });
  if (outTok) rows.push({ ...base, id: `bill_${ulid()}`, sizeClass: 'output_tokens', quantity: outTok, unitPriceMicros: outPrice });
  const key = `inference:${rows[0].id}`;
  const owed: SettlementRow[] = [];
  if (sinks.accumulators && micros > 0) {
    owed.push({ key: `${key}#org`, kind: 'inference', target: 'org', orgId, periodStart: period, micros });
    if (userId) owed.push({ key: `${key}#user`, kind: 'inference', target: 'user', orgId, userId, periodStart: period, micros });
  }
  if (enforced) {
    owed.push({ key, kind: 'inference', target: 'debit', orgId, periodStart: period, micros,
      bumpDebited: sinks.accumulators, metadata: { model, inputTokens: inTok, outputTokens: outTok, period } });
  }
  const keys = await db.transaction(async (tx) => {
    await tx.insert(billingEvents).values(rows);
    return recordSettlementRows(tx, owed);
  });
  // Committed. Anything that does not ship now stays in the outbox for the
  // shipper loop.
  if (keys.length) await shipKeys(keys);
}

function meterInBackground(orgId: string, userId: string | null, model: string | null, usage: unknown): void {
  void meterTokens(orgId, userId, model, usage).catch((e) =>
    console.error(`[inference] token metering failed org=${orgId}: ${(e as Error)?.message ?? e}`));
}

function passHeaders(h: Headers): Headers {
  const out = new Headers();
  for (const [k, v] of h) if (!STRIP_RES.has(k.toLowerCase())) out.set(k, v);
  return out;
}

// Ask upstream for the usage chunk on every streamed completion. Without
// stream_options.include_usage an OpenAI-compatible server sends no token
// counts at all, so a client that never set it was served unmetered. Returns
// the body to forward and whether the client asked for usage itself (if not,
// the usage-only chunk is removed from its stream again).
function requestStreamUsage(raw: ArrayBuffer | undefined): { body: ArrayBuffer | string | undefined; stripUsage: boolean } {
  if (!raw || raw.byteLength === 0) return { body: raw, stripUsage: false };
  let j: any;
  try { j = JSON.parse(new TextDecoder().decode(raw)); } catch { return { body: raw, stripUsage: false }; }
  if (!j || typeof j !== 'object' || Array.isArray(j) || j.stream !== true) return { body: raw, stripUsage: false };
  const opts = j.stream_options;
  if (opts && typeof opts === 'object' && opts.include_usage === true) return { body: raw, stripUsage: false };
  j.stream_options = { ...(opts && typeof opts === 'object' ? opts : {}), include_usage: true };
  return { body: JSON.stringify(j), stripUsage: true };
}

// Pass an SSE body through, scanning each complete event for the final one
// carrying `usage` (OpenAI/TabbyAPI put it on the last chunk before [DONE]).
// Events are forwarded byte for byte; with `stripUsage` the usage-only event
// (empty `choices`) that include_usage adds is dropped, so a client that did
// not ask for it sees the stream it would have got without the injection.
function sniffUsageStream(body: ReadableStream<Uint8Array>, stripUsage: boolean,
  onUsage: (usage: unknown, model: string | null) => void): ReadableStream<Uint8Array> {
  const dec = new TextDecoder();
  const enc = new TextEncoder();
  const SEP = /\r?\n\r?\n/;
  let tail = '';
  let usage: unknown = null;
  let model: string | null = null;
  // One SSE event's data lines → [usage-only?]. Notes usage/model as a side effect.
  const scan = (event: string): boolean => {
    const data = event.split(/\r?\n/).filter((l) => l.startsWith('data:'))
      .map((l) => l.slice(5).trim()).join('\n');
    if (!data || data === '[DONE]') return false;
    try {
      const j = JSON.parse(data) as { usage?: unknown; model?: string; choices?: unknown };
      if (j?.usage) usage = j.usage;
      if (j?.model) model = j.model;
      return !!j?.usage && Array.isArray(j.choices) && j.choices.length === 0;
    } catch { return false; /* a non-JSON data line — ignore */ }
  };
  return body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, ctrl) {
      if (!stripUsage) ctrl.enqueue(chunk);
      tail += dec.decode(chunk, { stream: true });
      let m: RegExpExecArray | null;
      while ((m = SEP.exec(tail))) {
        const event = tail.slice(0, m.index);
        const whole = tail.slice(0, m.index + m[0].length);
        tail = tail.slice(m.index + m[0].length);
        const usageOnly = scan(event);
        if (stripUsage && !usageOnly) ctrl.enqueue(enc.encode(whole));
      }
    },
    flush(ctrl) {
      tail += dec.decode();
      if (tail) {
        const usageOnly = scan(tail);
        if (stripUsage && !usageOnly) ctrl.enqueue(enc.encode(tail));
      }
      if (usage) onUsage(usage, model);
    },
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
    const { body, stripUsage } = requestStreamUsage(
      method === 'GET' || method === 'HEAD' ? undefined : await c.req.raw.arrayBuffer());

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
        meterInBackground(orgId, userId, j?.model ?? null, j?.usage);
      } catch { /* non-JSON (an error page, /models text) — nothing to meter */ }
      return new Response(text, { status: upstream.status, headers: passHeaders(upstream.headers) });
    }

    // Streamed SSE: pass through, metering the final usage chunk.
    const metered = sniffUsageStream(upstream.body, stripUsage, (usage, mdl) => meterInBackground(orgId, userId, mdl, usage));
    return new Response(metered, { status: upstream.status, headers: passHeaders(upstream.headers) });
  });
