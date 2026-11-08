// /v1/inference — OpenAI-compatible inference.
//
// Two paths:
//
//   * NAMED MODELS (inferenceModels.ts): POST /chat/completions whose `model` is
//     in the registry goes through that model's upstream chain (routeModel
//     below). The caller sees the public model id and Platinum's price as
//     `usage.cost` (USD), never the upstream's.
//   * The self-hosted GPU box (TabbyAPI / ExLlamaV3): every other request is
//     proxied to PT_INFERENCE_UPSTREAM_URL as before.
//
//   * The namespace is gated by inferenceEnabled(org) (server.ts): the global
//     flags.inference_enabled, or a per-org `inference` override. OFF ⇒ 404,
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
import { creditGateBlockReason, liveFlags, type GateFlags } from '../billingGate';
import { inferencePaidFor } from '../inferencePaid';
import { namedInferenceAllowed, orgMayUseInferenceModel } from '../config';
import { noteUpstreamUse } from '../inferenceWarm';
import { breakerAllows, breakerRecord, breakerRelease, breakerState } from '../inferenceBreaker';
import { suspendedResponse } from '../orgSuspension';
import { captureMessage } from '../observability';
import { sql } from 'drizzle-orm';
import { usageMicros, usageWindow } from '../usageSource';
import { chargeMicros } from '../meterCharge';
import { errorClassOf, recordInferenceRequest, type Attempt, type AttemptOutcome, type InferenceRequestRecord, type RequestStatus } from '../inferenceRequests';
import {
  acquireSlot, routeOrder, selfSteps,
  costMicros, INFERENCE_MODELS, inferenceModel, tokenCounts, upstreamAccess, upstreamRequest, upstreamSession,
  AUDIO_MODELS, audioModel, upstreamAuth,
  type AudioModel, type InferenceModel, type TokenCounts, type UpstreamRequest,
} from '../inferenceModels';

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
//
// The write is RETRIED in process (METER_ATTEMPTS, backing off), because the
// upstream has already done the work and there is no other record of it. The
// row ids are minted once, before the first attempt, so an attempt whose commit
// landed but whose acknowledgement was lost replays as a primary-key conflict
// and stops, rather than writing the tokens twice. Only after the last attempt
// is the usage given up on, loudly.
const METER_ATTEMPTS = 4;
const METER_BACKOFF_MS = [250, 1_000, 4_000];
export type MeterLine = { sizeClass: string; quantity: number; unitPriceMicros: number };

export async function meterTokens(orgId: string, userId: string | null, model: string | null, usage: unknown): Promise<void> {
  const u = usage as { prompt_tokens?: unknown; completion_tokens?: unknown } | null | undefined;
  const inTok = Math.max(0, Math.floor(Number(u?.prompt_tokens ?? 0)) || 0);
  const outTok = Math.max(0, Math.floor(Number(u?.completion_tokens ?? 0)) || 0);
  await meterLines(orgId, userId, model, () => [
    { sizeClass: 'input_tokens', quantity: inTok, unitPriceMicros: price(K.INPUT_TOKENS_PRICE) },
    { sizeClass: 'output_tokens', quantity: outTok, unitPriceMicros: price(K.OUTPUT_TOKENS_PRICE) },
  ], { inputTokens: inTok, outputTokens: outTok });
}

/**
 * Meter one request: a billing_events row per non-zero line, and the settlement
 * rows its µ$ owe. `lines` is called only once config is loaded (a price read
 * before then would freeze the shipped defaults). A line's µ$ use the same
 * size_class divisor every usage reader uses (chargeMicros).
 */
export async function meterLines(orgId: string, userId: string | null, model: string | null,
  lines: () => MeterLine[], metadata: Record<string, unknown>, debitFlags?: GateFlags): Promise<void> {
  // Same rule as reserveRequest: never freeze the shipped defaults as a price.
  if (!configLoaded()) {
    console.error(`[inference] config not loaded yet; tokens not metered org=${orgId}`);
    return;
  }
  const sinks = billingSinks();
  if (!sinks.metering) return;
  const priced = lines().filter((l) => l.quantity > 0);
  if (!priced.length) return;
  let micros = 0;
  for (const l of priced) micros += chargeMicros(l.quantity, l.unitPriceMicros, l.sizeClass);
  if (!Number.isSafeInteger(micros)) throw new Error('inference charge exceeds safe integer range');
  const ts = new Date();
  const period = new Date(Date.UTC(ts.getUTCFullYear(), ts.getUTCMonth(), 1)).toISOString();
  const base = { orgId, sandboxId: null, userId, eventType: 'inference.tokens', storageTier: model, ts };
  const rows = priced.map((l) => ({ ...base, id: `bill_${ulid()}`, sizeClass: l.sizeClass, quantity: l.quantity, unitPriceMicros: l.unitPriceMicros }));
  const key = `inference:${rows[0].id}`;
  let keys: string[] = [];
  for (let attempt = 1; ; attempt++) {
    try {
      // Resolved before the transaction opens (see debitEnabledFor), and inside
      // the retry: a scope lookup that fails is retried like the write.
      let enforced = micros > 0 && await debitEnabledFor(orgId, debitFlags);
      if (enforced && !(await ledgerDedupReady())) {
        console.error(`[inference] not debiting org=${orgId} micros=${micros}: the credit_ledger dedup guard is NOT `
          + 'enforcing, so a replayed debit could charge twice; usage is still recorded and accrued');
        enforced = false;
      }
      const owed: SettlementRow[] = [];
      if (sinks.accumulators && micros > 0) {
        owed.push({ key: `${key}#org`, kind: 'inference', target: 'org', orgId, periodStart: period, micros });
        if (userId) owed.push({ key: `${key}#user`, kind: 'inference', target: 'user', orgId, userId, periodStart: period, micros });
      }
      if (enforced) {
        owed.push({ key, kind: 'inference', target: 'debit', orgId, periodStart: period, micros,
          bumpDebited: sinks.accumulators, metadata: { model, ...metadata, period } });
      }
      keys = await db.transaction(async (tx) => {
        await tx.insert(billingEvents).values(rows);
        return recordSettlementRows(tx, owed);
      });
      break;
    } catch (e: any) {
      // An earlier attempt committed and only its reply was lost: the rows are
      // in, and their settlement rows are in the outbox for the shipper loop.
      if (attempt > 1 && (e?.code === '23505' || e?.cause?.code === '23505')) return;
      if (attempt >= METER_ATTEMPTS) {
        const msg = `inference usage LOST after ${attempt} attempts: tokens served but not metered`;
        console.error(`[inference] ${msg} org=${orgId} model=${model ?? '-'} lines=${JSON.stringify(priced)} `
          + `micros=${micros}: ${e?.message ?? e}`);
        captureMessage(msg, 'error', { alertKey: 'inference.metering_lost', orgId, model, lines: priced, micros });
        return;
      }
      console.warn(`[inference] metering attempt ${attempt} failed org=${orgId}, retrying: ${e?.message ?? e}`);
      await Bun.sleep(METER_BACKOFF_MS[attempt - 1] ?? METER_BACKOFF_MS[METER_BACKOFF_MS.length - 1]);
    }
  }
  // Committed. Anything that does not ship now stays in the outbox for the
  // shipper loop.
  if (keys.length) await shipKeys(keys);
}

function meterInBackground(orgId: string, userId: string | null, model: string | null, usage: unknown): void {
  void meterTokens(orgId, userId, model, usage).catch((e) =>
    console.error(`[inference] token metering failed org=${orgId}: ${(e as Error)?.message ?? e}`));
}

// The prepaid gate every other spend-starting path asks (sandbox create, volume
// writes), asked BEFORE the provider is contacted. Only when tokens are priced:
// at the shipped price of 0 a request costs nothing, and nothing changes. With a
// price, an empty wallet in an enforced org used to be served and then debited
// below zero, one request at a time. Same answers and shapes as the sandbox path.
// Inference is billed by the same system as every other meter (owner,
// 2026-10-22): debited and gated exactly when billing enforcement covers the
// org (billing.enforced + allowlist; internal orgs exempt). While enforcement
// is off, inference is metered (billing_events, inference_requests) and not
// debited, like sandboxes.
async function inferenceSpendGate(c: any, auth: AuthCtx, priced: boolean): Promise<Response | null> {
  if (auth.role === 'admin') return null;
  // No database round trip when billing cannot refuse this org (enforcement
  // off, or the org outside the enforcement allowlist): a deleted or suspended
  // org was already refused by the /v1 write gate in server.ts.
  const flags: GateFlags = liveFlags();
  if (!flags.enforced || (Array.isArray(flags.allowlist) && flags.allowlist.length > 0 && !flags.allowlist.includes(auth.orgId))) return null;
  // Free orgs (never paid cash) are compute-only: their trial and promotion
  // credit does not buy tokens, priced or not (inferencePaid.ts).
  let paid: boolean;
  try { paid = await inferencePaidFor(auth.orgId); }
  catch { return c.json({ error: 'billing is temporarily unavailable — try again shortly', code: 'billing_unavailable' }, 503); }
  if (!paid) {
    return c.json({
      error: 'inference needs a paid account: trial and promotion credit cover sandboxes only. Add credits by card to use inference.',
      code: 'payment_required',
    }, 402);
  }
  if (!priced) return null;
  const reason = await creditGateBlockReason(auth.orgId, undefined, flags);
  if (reason === 'org_deleted') return c.json({ error: 'this organization has been deleted', code: 'organization_deleted' }, 410);
  if (reason === 'org_suspended') return suspendedResponse(c, auth.orgId);
  if (reason === 'insufficient_credits') {
    return c.json({ error: 'insufficient credits — add credits to use inference', code: 'insufficient_credits' }, 402);
  }
  return null;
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
//
// The usage seen so far is reported EXACTLY ONCE however the stream ends: at
// its end, on an upstream error, or when the client goes away. Reporting only
// at a clean end dropped every token of a stream that errored after its usage
// chunk had already arrived.
function sniffUsageStream(body: ReadableStream<Uint8Array>, stripUsage: boolean,
  onUsage: (usage: unknown, model: string | null) => void): ReadableStream<Uint8Array> {
  const dec = new TextDecoder();
  const enc = new TextEncoder();
  const SEP = /\r?\n\r?\n/;
  let tail = '';
  let usage: unknown = null;
  let model: string | null = null;
  let reported = false;
  const report = () => {
    if (reported) return;
    reported = true;
    if (usage) onUsage(usage, model);
  };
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
  const reader = body.getReader();
  return new ReadableStream<Uint8Array>({
    async pull(ctrl) {
      let r: Awaited<ReturnType<typeof reader.read>>;
      try {
        r = await reader.read();
      } catch (e) {
        // Upstream failed mid-stream. Whatever usage it already sent is owed.
        if (tail) scan(tail);
        report();
        ctrl.error(e);
        return;
      }
      if (r.done) {
        tail += dec.decode();
        if (tail) {
          const usageOnly = scan(tail);
          if (stripUsage && !usageOnly) ctrl.enqueue(enc.encode(tail));
        }
        report();
        ctrl.close();
        return;
      }
      const chunk = r.value;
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
    cancel(reason) {
      // The client went away: bill what upstream already reported, stop upstream.
      report();
      return reader.cancel(reason).catch(() => {});
    },
  });
}


// ── Named models ────────────────────────────────────────────────────────────

// Statuses that say "this upstream cannot serve now", so the next one may.
// Anything else in 4xx (400 context_length_exceeded, 413, 422) is about the
// request and would repeat on every upstream: it goes straight to the caller.
const FAILOVER_STATUS = (s: number) => s >= 500 || [401, 402, 403, 404, 408, 409, 425, 429].includes(s);

/**
 * How long a stream may send only SSE comments before it is committed anyway.
 * OpenRouter answers 200 at once and reports an endpoint's rejection as the
 * first `data:` frame; an error there served nothing, so it fails over.
 */
export const STREAM_COMMIT_MS = 10_000;

/**
 * How long a streamed request waits for an upstream's response headers before
 * trying the next upstream. Streams answer headers before the prefill, so a
 * silent upstream is a hung one. The last upstream has no limit: the caller's
 * own timeout governs it (the Kortix gateway waits 90 s for headers).
 */
const streamHeaderTimeoutMs = () => Number(process.env.PT_INFERENCE_STREAM_HEADER_TIMEOUT_MS) || 30_000;
const STREAM_PEEK_MAX_CHARS = 64 * 1024;

/**
 * Hedged failover for streamed requests (docs/internal/inference-router.md,
 * "Hedging"). An attempt that has run alone for this many ms without a first
 * `data:` frame gets the next step started beside it; the first non-error
 * first frame wins and the other attempt is aborted. Unset, 0 or invalid: off,
 * the chain is tried strictly in sequence.
 */
const hedgeMs = () => Math.max(0, Math.floor(Number(process.env.PT_INFERENCE_HEDGE_MS))) || 0;

// Bun's reader type, whatever the body's element type is declared as.
type Reader = ReadableStreamDefaultReader<Uint8Array>;
type ReadResult = Awaited<ReturnType<Reader['read']>>;

type Settled = { tokens: TokenCounts; chargeMicros: number; upstreamCostMicros: number; estimated?: boolean };

// A served response that never reported usage (the caller aborted a stream
// before the final usage chunk, an upstream error mid-stream, an upstream that
// omits usage) still cost tokens. It is billed once from an estimate: about 4
// characters per token, input from the request, output from what was actually
// delivered. Flagged `estimated` in the settlement metadata and the log.
const CHARS_PER_TOKEN = 4;
export const promptChars = (body: Record<string, any>) =>
  JSON.stringify(body.messages ?? '').length + (body.tools ? JSON.stringify(body.tools).length : 0);
/** Characters of model output in one choice delta or message. */
function outputChars(part: any): number {
  if (!part || typeof part !== 'object') return 0;
  let n = 0;
  for (const k of ['content', 'reasoning_content', 'reasoning']) if (typeof part[k] === 'string') n += part[k].length;
  if (Array.isArray(part.tool_calls)) for (const t of part.tool_calls) n += String(t?.function?.name ?? '').length + String(t?.function?.arguments ?? '').length;
  return n;
}
function estimatedSettle(model: InferenceModel, req: UpstreamRequest, inChars: number, outChars: number): Settled | null {
  const s = settleUsage({
    prompt_tokens: Math.ceil(inChars / CHARS_PER_TOKEN),
    completion_tokens: Math.ceil(outChars / CHARS_PER_TOKEN),
  }, model, req);
  return s && { ...s, estimated: true };
}

/** Platinum's price on `usage` (`usage.cost`, USD); upstream-only fields removed. */
function settleUsage(usage: Record<string, any>, model: InferenceModel, req: UpstreamRequest): Settled | null {
  const tokens = tokenCounts(usage);
  const step = req.step;
  const reported = typeof usage.cost === 'number' ? usage.cost * 1_000_000 : null;
  delete usage.cost; delete usage.cost_details; delete usage.is_byok;
  if (!tokens) return null;
  const charge = costMicros(tokens, model.price);
  usage.cost = Number((charge / 1_000_000).toFixed(9));
  const upstreamCostMicros = 'cost' in step ? costMicros(tokens, step.cost) : reported ?? 0;
  return { tokens, chargeMicros: charge, upstreamCostMicros };
}

/** One response object as the caller sees it: public model id, Platinum price, no upstream identity. */
// Upstream names that must never reach a caller. Platinum Inference is the
// provider; which vendor served a request is internal (logged, never returned).
const UPSTREAM_NAMES = /\b(open ?router|morph(?:llm)?|open ?code(?: zen)?|zen|deep ?infra|fireworks(?:\.ai)?|together(?:\.ai)?|parasail|modal|crusoe|novita|silicon ?flow|inference\.net|near ?ai|prime ?intellect|venice|makora|wafer|cloudflare|z\.ai|zhipu|deepseek platform|groq|inworld|google ?vertex|google ai studio|generativelanguage(?:\.googleapis\.com)?|gemini api)\b/gi;
export const scrubUpstreamNames = (text: string) => text.replace(UPSTREAM_NAMES, 'the provider');

/**
 * One response object as the caller sees it: Platinum's response id, the
 * public model id, Platinum's price, and nothing that names the upstream
 * (provider fields, upstream ids and fingerprints, error metadata).
 */
function rewriteObject(j: any, model: InferenceModel, req: UpstreamRequest, responseId: string): Settled | null {
  if (!j || typeof j !== 'object' || Array.isArray(j)) return null;
  if ('model' in j) j.model = model.id;
  if ('id' in j) j.id = responseId;
  delete j.provider; delete j.system_fingerprint;
  if (Array.isArray(j.choices)) for (const choice of j.choices) if (choice && typeof choice === 'object') delete choice.native_finish_reason;
  if (j.error && typeof j.error === 'object') {
    delete j.error.metadata;
    if (typeof j.error.message === 'string') j.error.message = scrubUpstreamNames(j.error.message);
  }
  return j.usage && typeof j.usage === 'object' ? settleUsage(j.usage, model, req) : null;
}

function meterRouted(orgId: string, userId: string | null, model: InferenceModel, req: UpstreamRequest,
  s: Settled, attempts: number): void {
  const p = model.price;
  void meterLines(orgId, userId, model.id, () => [
    { sizeClass: 'input_mtok', quantity: s.tokens.input, unitPriceMicros: p.input },
    { sizeClass: 'cached_input_mtok', quantity: s.tokens.cachedInput, unitPriceMicros: p.cachedInput },
    { sizeClass: 'output_mtok', quantity: s.tokens.output, unitPriceMicros: p.output },
  ], {
    upstream: req.upstream, attempts, inputTokens: s.tokens.input, cachedInputTokens: s.tokens.cachedInput,
    outputTokens: s.tokens.output, upstreamCostMicros: Math.round(s.upstreamCostMicros),
    ...(s.estimated ? { estimated: true } : {}),
  }).catch((e) => console.error(`[inference] token metering failed org=${orgId}: ${(e as Error)?.message ?? e}`));
  console.log(`[inference] served org=${orgId} model=${model.id} upstream=${req.upstream} attempts=${attempts} `
    + `in=${s.tokens.input} cached=${s.tokens.cachedInput} out=${s.tokens.output} `
    + `charge_micros=${s.chargeMicros.toFixed(3)} upstream_cost_micros=${s.upstreamCostMicros.toFixed(3)}`
    + (s.estimated ? ' estimated=true' : ''));
}

/**
 * Reads a stream up to its first `data:` frame, for at most STREAM_COMMIT_MS.
 * Returns the bytes read (to replay) and whether that frame was an error.
 */
async function peekFirstFrame(reader: Reader, signal: AbortSignal):
  Promise<{ read: Uint8Array[]; error: { status: number; body: string } | null; pending: Promise<ReadResult> | null }> {
  const dec = new TextDecoder();
  const read: Uint8Array[] = [];
  let text = '';
  let timer: ReturnType<typeof setTimeout> | undefined;
  const commit = new Promise<'commit'>((resolve) => {
    timer = setTimeout(() => resolve('commit'), signal.aborted ? 0 : STREAM_COMMIT_MS);
    signal.addEventListener('abort', () => resolve('commit'), { once: true });
  });
  try {
    while (text.length <= STREAM_PEEK_MAX_CHARS) {
      const reading = reader.read();
      const next = await Promise.race([reading, commit]);
      if (next === 'commit') return { read, error: null, pending: reading };
      if (next.done) break;
      read.push(next.value);
      text += dec.decode(next.value, { stream: true });
      const line = text.slice(0, text.lastIndexOf('\n') + 1).split('\n').find((l) => l.startsWith('data:'));
      if (!line) continue;
      const payload = line.slice(5).trim();
      let error: { code?: unknown } | undefined;
      try { error = (JSON.parse(payload) as { error?: { code?: unknown } }).error; } catch { /* [DONE] or not JSON */ }
      if (error && typeof error === 'object') {
        const code = Number(error.code);
        return { read, error: { status: code >= 400 && code <= 599 ? code : 502, body: payload }, pending: null };
      }
      break;
    }
  } finally {
    clearTimeout(timer);
  }
  return { read, error: null, pending: null };
}

/**
 * The caller's stream: the peeked bytes, then the rest, one SSE event at a time
 * with the public model id and Platinum's `usage.cost`. With `stripUsage` the
 * usage-only event (added by our include_usage) is dropped. The usage is
 * metered exactly once however the stream ends.
 */
function relayStream(reader: Reader, peeked: Uint8Array[],
  pending: Promise<ReadResult> | null, stripUsage: boolean,
  model: InferenceModel, req: UpstreamRequest, responseId: string, inChars: number,
  onEnd: (s: Settled | null, how: 'done' | 'error' | 'cancel') => void): ReadableStream<Uint8Array> {
  const dec = new TextDecoder();
  const enc = new TextEncoder();
  const SEP = /\r?\n\r?\n/;
  let tail = '';
  let settled: Settled | null = null;
  let outChars = 0;
  let reported = false;
  const report = (how: 'done' | 'error' | 'cancel') => {
    if (reported) return;
    reported = true;
    onEnd(settled ?? estimatedSettle(model, req, inChars, outChars), how);
  };
  const queue = [...peeked];
  // One SSE event → the text to forward, or null to drop it.
  const rewrite = (event: string): string | null => {
    const lines = event.split(/\r?\n/);
    const data = lines.filter((l) => l.startsWith('data:')).map((l) => l.slice(5).trim()).join('\n');
    // Upstream SSE comments can name the upstream (": OPENROUTER PROCESSING"):
    // a comment-only event becomes a neutral keepalive.
    if (!data) return ': keepalive';
    if (data === '[DONE]') return 'data: [DONE]';
    let j: any;
    try { j = JSON.parse(data); } catch { return event; }
    const s = rewriteObject(j, model, req, responseId);
    if (s) settled = s;
    if (Array.isArray(j?.choices)) for (const choice of j.choices) outChars += outputChars(choice?.delta);
    if (stripUsage && j?.usage && Array.isArray(j.choices) && j.choices.length === 0) return null;
    return `data: ${JSON.stringify(j)}`;
  };
  // Returns whether anything was enqueued.
  const push = (ctrl: ReadableStreamDefaultController<Uint8Array>, chunk: string, final: boolean): boolean => {
    tail += chunk;
    let m: RegExpExecArray | null;
    let out = '';
    while ((m = SEP.exec(tail))) {
      const event = tail.slice(0, m.index);
      tail = tail.slice(m.index + m[0].length);
      const kept = rewrite(event);
      if (kept !== null) out += `${kept}\n\n`;
    }
    if (final && tail.trim()) {
      const kept = rewrite(tail);
      if (kept !== null) out += kept;
      tail = '';
    }
    if (out) ctrl.enqueue(enc.encode(out));
    return out !== '';
  };
  return new ReadableStream<Uint8Array>({
    // Reads until something is enqueued or the stream ends. A pull that
    // returns having enqueued nothing (a chunk that ends mid-event) is never
    // called again, and the stream stalls until the load balancer cuts it.
    async pull(ctrl) {
      for (;;) {
        const first = queue.shift();
        if (first) {
          if (push(ctrl, dec.decode(first, { stream: true }), false)) return;
          continue;
        }
        let r: ReadResult;
        try {
          r = await (pending ?? reader.read());
          pending = null;
        } catch (e) {
          report('error');
          ctrl.error(e);
          return;
        }
        if (r.done) {
          push(ctrl, dec.decode(), true);
          report('done');
          ctrl.close();
          return;
        }
        if (push(ctrl, dec.decode(r.value, { stream: true }), false)) return;
      }
    },
    cancel(reason) {
      report('cancel');
      return reader.cancel(reason).catch(() => {});
    },
  });
}

/** The upstream's error message without its identity, in the OpenAI error shape. */
/**
 * The caller's error, in the OpenAI shape. A request error (400/413/422) keeps
 * the upstream's explanation — the caller needs it (e.g. context_length_exceeded)
 * — with upstream names scrubbed. Anything else is Platinum's own message.
 */
function errorBody(status: number, raw: string, requestError = false): string {
  let message: string;
  if (requestError) {
    message = raw.slice(0, 2_000);
    try {
      const j = JSON.parse(raw) as any;
      const m = j?.error?.message ?? j?.message ?? j?.error;
      if (typeof m === 'string') message = m;
    } catch { /* not JSON: keep the text */ }
    message = scrubUpstreamNames(message);
  } else {
    message = status === 429 ? 'The model is busy. Retry shortly.' : 'The model is temporarily unavailable. Retry shortly.';
  }
  return JSON.stringify({ error: { message, type: status === 429 ? 'rate_limit_error' : requestError ? 'invalid_request_error' : 'upstream_error', code: status } });
}

/**
 * Where a named-model request spends its time before the caller's first byte,
 * in ms from arrival (internal only: logged and stored on inference_requests,
 * never returned). `middleware` covers auth and every /v1 gate.
 */
export type Phases = {
  middleware?: number; parse?: number; gate?: number; prep?: number;
  upstreamHeaders?: number; peek?: number; ttft?: number;
  /** A hedge attempt was started (PT_INFERENCE_HEDGE_MS). upstreamHeaders and peek are the winner's. */
  hedged?: boolean;
};
const round1 = (n: number) => Math.round(n * 10) / 10;

const isObject = (v: unknown) => typeof v === 'object' && v !== null && !Array.isArray(v);

/** Why `messages` is not a well-formed chat history, or null. Entries are never dropped: the caller fixes the request. */
export function malformedMessages(messages: unknown): string | null {
  if (messages === undefined) return null;
  if (!Array.isArray(messages)) return "'messages' must be an array of message objects";
  for (let i = 0; i < messages.length; i++) {
    const m = messages[i];
    if (!isObject(m)) return `'messages[${i}]' must be an object`;
    if (Array.isArray(m.content)) {
      for (let j = 0; j < m.content.length; j++) {
        if (!isObject(m.content[j])) return `'messages[${i}].content[${j}]' must be an object`;
      }
    }
  }
  return null;
}

async function routeModel(c: any, auth: AuthCtx, model: InferenceModel, body: Record<string, any>,
  phases: Phases = {}): Promise<Response> {
  const t0 = Date.now();
  const reqStart: number = c.get('reqStart') ?? performance.now();
  const tPrep = performance.now();
  const stream = body.stream === true;
  const responseId = `chatcmpl-${ulid().toLowerCase()}`;
  const stripUsage = stream && body.stream_options?.include_usage !== true;
  const payload = stream ? { ...body, stream_options: { ...(body.stream_options ?? {}), include_usage: true } } : body;
  // Derive the upstream session server-side from the authenticated orgId so a
  // tenant cannot set another org's session id: the raw x-platinum-session (or
  // the per-user default) is namespaced + HMAC'd per (org, client session), so
  // it stays stable for cache locality within the org but never collides across
  // orgs and is not tenant-forgeable (inferenceModels.ts upstreamSession).
  const session = upstreamSession(auth.orgId, c.req.header('x-platinum-session') || (auth.userId ?? 'key'));
  const today = new Date().toISOString().slice(0, 10);
  const signal: AbortSignal = c.req.raw.signal;
  const orgId = auth.orgId;
  const userId = auth.userId ?? null;
  // The internal record of this request (inferenceRequests.ts), finished once.
  const trail: Attempt[] = [];
  const record = (status: RequestStatus, httpStatus: number, extra: Partial<InferenceRequestRecord> = {}) =>
    recordInferenceRequest({
      orgId, userId, apiKeyId: auth.apiKeyId ?? null, model: model.id, stream, status, httpStatus, upstream: null, trail,
      ttftMs: null, totalMs: Date.now() - t0, inputTokens: 0, cachedInputTokens: 0, outputTokens: 0, estimated: false,
      chargeMicros: 0, upstreamCostMicros: 0, session, errorClass: null, phases, ...extra,
    });
  const served = (req: UpstreamRequest, s: Settled | null, attempts: number, ttftMs: number, how: 'done' | 'error' | 'cancel' = 'done') => {
    if (s) meterRouted(orgId, userId, model, req, s, attempts);
    record(how === 'done' ? 'served' : how === 'cancel' ? 'aborted' : 'failed', 200, {
      upstream: req.upstream, ttftMs, errorClass: how === 'error' ? 'stream_error' : null,
      inputTokens: s?.tokens.input ?? 0, cachedInputTokens: s?.tokens.cachedInput ?? 0, outputTokens: s?.tokens.output ?? 0,
      estimated: Boolean(s?.estimated), chargeMicros: s?.chargeMicros ?? 0, upstreamCostMicros: s?.upstreamCostMicros ?? 0,
    });
  };

  const malformed = malformedMessages(body.messages);
  if (malformed) {
    record('request_error', 400, { errorClass: 'invalid_request' });
    return c.json({ error: { message: malformed, type: 'invalid_request_error', code: 'invalid_messages' } }, 400);
  }

  const requests = routeOrder(model, session).map((step) => upstreamRequest(step, payload, session, today))
    .filter((r): r is UpstreamRequest => r !== null);
  if (!requests.length) {
    record('unavailable', 503);
    return c.json({ error: { message: `${model.id} is not available right now`, type: 'upstream_error', code: 'model_unavailable' } }, 503);
  }
  phases.prep = round1(performance.now() - tPrep);
  // Circuit breakers (inferenceBreaker.ts): a step whose breaker is open is
  // skipped. When every step is open the breakers are ignored for this
  // request — they reorder work, they never refuse it.
  const breakersOn = requests.some((r) => breakerState(r.upstream, model.id) !== 'open');
  // Hedging (PT_INFERENCE_HEDGE_MS): streamed requests with at least two steps
  // only. 0 = the chain is tried strictly in sequence, as it always was.
  const hedgeAfter = stream && requests.length >= 2 ? hedgeMs() : 0;
  let last = { status: 502, body: '' };
  // The caller's error is the failure of the LATEST STEP IN CHAIN ORDER, as in
  // the sequential loop, whatever order concurrent attempts failed in.
  let lastFrom = -1;
  let lastEntry = null as Attempt | null;
  let attempts = 0;
  let next = 0;
  // Set once an attempt has ended the request (served, request error, client
  // abort): nothing new starts after it.
  let ended = false;

  // One attempt on one step. `closed` once its trail entry is written, by the
  // attempt itself (failed, served) or by `drop` (no longer needed).
  type Run = {
    i: number; req: UpstreamRequest; hedge: boolean; ta: number; ctl: AbortController; reader: Reader | null;
    seen: Pick<Phases, 'upstreamHeaders' | 'peek'>; closed: boolean;
    release: () => void; health: (ok: boolean, reason?: string) => void;
  };
  // Attempts whose result the router has not consumed yet: at most two (a
  // step and its hedge) by construction.
  const inFlight = new Map<Run, Promise<Response | null>>();

  const entry = (run: Run, outcome: AttemptOutcome, status?: number): Attempt => {
    const a: Attempt = { upstream: run.req.upstream, outcome, ...(status ? { status } : {}), ms: Date.now() - run.ta,
      ...(run.hedge ? { hedge: true } : {}) };
    trail.push(a);
    return a;
  };
  /**
   * Ends an attempt the request no longer needs: aborts its fetch and its
   * stream and frees its slot. Not a fault: its breaker records neither
   * success nor failure (a held half-open probe is freed).
   */
  const drop = (run: Run, outcome: 'hedge_lost' | 'unreachable') => {
    if (run.closed) return;
    run.closed = true;
    run.ctl.abort();
    void run.reader?.cancel().catch(() => {});
    run.release();
    entry(run, outcome);
  };
  /** `run` ends the request: every other attempt still in flight is dropped. */
  const end = (run: Run, others: 'hedge_lost' | 'unreachable' = 'hedge_lost') => {
    ended = true;
    for (const o of inFlight.keys()) if (o !== run) drop(o, others);
  };

  // One step's attempt. Returns the caller's response when this attempt ends
  // the request, null when it failed over or was dropped. Every await is
  // followed by a `closed` check: a dropped attempt does nothing more.
  const attempt = async (run: Run): Promise<Response | null> => {
    const { req } = run;
    const fail = (outcome: AttemptOutcome, status?: number): Attempt => {
      // A request error (400/413/422) is the caller's: the upstream answered.
      if (outcome === 'status' && status && !FAILOVER_STATUS(status)) run.health(true);
      else if (!signal.aborted) run.health(false, status ? `${outcome} ${status}` : outcome);
      run.closed = true;
      run.release();
      Object.assign(phases, run.seen);
      return entry(run, outcome, status);
    };
    const failOver = (a: Attempt, err: { status: number; body: string }) => {
      if (run.i < lastFrom) return;
      lastFrom = run.i; last = err; lastEntry = a;
    };
    let res: Response;
    const headerTimer = stream && run.i < requests.length - 1 ? new AbortController() : null;
    const timer = headerTimer ? setTimeout(() => headerTimer.abort(), streamHeaderTimeoutMs()) : undefined;
    // Exactly the sequential loop's signal unless this request may hedge.
    const signals = [signal, ...(hedgeAfter ? [run.ctl.signal] : []), ...(headerTimer ? [headerTimer.signal] : [])];
    const tFetch = performance.now();
    try {
      res = await fetch(req.url, { method: 'POST', headers: req.headers, body: JSON.stringify(req.body),
        signal: signals.length > 1 ? AbortSignal.any(signals) : signal });
      run.seen.upstreamHeaders = round1(performance.now() - tFetch);
      noteUpstreamUse(req.upstream);
    } catch (e) {
      if (run.closed) return null;
      if (signal.aborted) {
        fail('unreachable');
        end(run, 'unreachable');
        record('aborted', 499);
        return c.json({ error: { message: 'client closed request', code: 499 } }, 499);
      }
      if (headerTimer?.signal.aborted) {
        failOver(fail('header_timeout'), { status: 504, body: `no response headers in ${streamHeaderTimeoutMs()} ms` });
        console.warn(`[inference] ${model.id} upstream=${req.upstream} header timeout, failing over`);
        return null;
      }
      const err = { status: 502, body: `upstream unreachable: ${(e as Error)?.message ?? e}` };
      failOver(fail('unreachable'), err);
      console.warn(`[inference] ${model.id} upstream=${req.upstream} unreachable, failing over: ${err.body}`);
      return null;
    } finally {
      clearTimeout(timer);
    }
    if (run.closed) { void res.body?.cancel().catch(() => {}); return null; }
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      if (run.closed) return null;
      const a = fail('status', res.status);
      if (!FAILOVER_STATUS(res.status)) {
        end(run);
        record('request_error', res.status);
        return new Response(errorBody(res.status, text, true), { status: res.status, headers: { 'content-type': 'application/json' } });
      }
      failOver(a, { status: res.status, body: text });
      console.warn(`[inference] ${model.id} upstream=${req.upstream} status=${res.status}, failing over`);
      return null;
    }
    const ct = res.headers.get('content-type') ?? '';
    if (stream && ct.includes('text/event-stream') && res.body) {
      const reader = res.body.getReader() as unknown as Reader;
      run.reader = reader;
      const tPeek = performance.now();
      let peek: Awaited<ReturnType<typeof peekFirstFrame>>;
      try {
        peek = await peekFirstFrame(reader, hedgeAfter ? AbortSignal.any([signal, run.ctl.signal]) : signal);
      } catch (e) {
        // A dropped attempt's read is aborted under it. Any other read error
        // propagates exactly as it always has.
        if (run.closed) return null;
        throw e;
      }
      run.seen.peek = round1(performance.now() - tPeek);
      if (run.closed) { void peek.pending?.catch(() => {}); return null; }
      if (peek.error) {
        await reader.cancel().catch(() => {});
        if (run.closed) return null;
        failOver(fail('error_frame', peek.error.status), peek.error);
        console.warn(`[inference] ${model.id} upstream=${req.upstream} error frame ${peek.error.status}, failing over`);
        return null;
      }
      // The first non-error first frame wins: the other attempt is dropped,
      // and only this one is relayed and metered.
      end(run);
      const ttftMs = Date.now() - t0;
      run.health(true);
      run.closed = true;
      Object.assign(phases, run.seen);
      phases.ttft = round1(performance.now() - reqStart);
      logPhases(model.id, req.upstream, phases);
      entry(run, 'served');
      const out = relayStream(reader, peek.read, peek.pending, stripUsage, model, req, responseId, promptChars(body),
        (s, how) => { run.release(); served(req, s, attempts, ttftMs, how); });
      return new Response(out, { status: 200, headers: { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' } });
    }
    const text = await res.text().catch(() => '');
    if (run.closed) return null;
    let j: any;
    try { j = JSON.parse(text); } catch {
      failOver(fail('bad_body'), { status: 502, body: text });
      return null;
    }
    if (j?.error && !j?.choices) {
      const status = Number(j.error.code) >= 400 ? Number(j.error.code) : 502;
      failOver(fail('status', status), { status, body: text });
      return null;
    }
    end(run);
    run.health(true);
    run.closed = true;
    run.release();
    Object.assign(phases, run.seen);
    phases.ttft = round1(performance.now() - reqStart);
    logPhases(model.id, req.upstream, phases);
    entry(run, 'served');
    const s = rewriteObject(j, model, req, responseId)
      ?? estimatedSettle(model, req, promptChars(body),
        (Array.isArray(j?.choices) ? j.choices : []).reduce((n: number, c: any) => n + outputChars(c?.message), 0));
    served(req, s, attempts, Date.now() - t0);
    return c.json(j, 200);
  };

  /**
   * Starts the next step that can take the request now. Full and open steps
   * are recorded and passed over exactly as the sequential loop does. An
   * attempt started while another is in flight is a hedge.
   */
  const launch = (): Run | null => {
    while (next < requests.length) {
      const i = next++;
      const req = requests[i]!;
      // Own GPUs are capacity-limited: a full box is skipped (spill to the next step).
      const slot = acquireSlot(req.upstream, req.capacity);
      if (!slot) { trail.push({ upstream: req.upstream, outcome: 'full', ms: 0 }); continue; }
      if (breakersOn && !breakerAllows(req.upstream, model.id)) {
        slot();
        trail.push({ upstream: req.upstream, outcome: 'skipped_open', ms: 0 });
        continue;
      }
      let settled = false;
      attempts += 1;
      const run: Run = {
        i, req, hedge: [...inFlight.keys()].some((r) => !r.closed), ta: Date.now(), ctl: new AbortController(), reader: null, seen: {}, closed: false,
        release: () => { slot(); if (!settled) { settled = true; breakerRelease(req.upstream, model.id); } },
        health: (ok, reason) => { settled = true; breakerRecord(req.upstream, model.id, ok, reason); },
      };
      if (run.hedge) phases.hedged = true;
      inFlight.set(run, attempt(run));
      return run;
    }
    return null;
  };

  // The chain. Hedge off: one attempt at a time, the next step after each
  // failure — the sequential loop. Hedge on: an attempt alone in flight that
  // has no first frame `hedgeAfter` ms after it started gets the next step
  // started beside it; a failure starts the next step beside whatever is
  // still in flight; the first attempt to end the request wins.
  try {
    launch();
    while (inFlight.size) {
      const solo = hedgeAfter && !ended && inFlight.size === 1 && next < requests.length ? [...inFlight.keys()][0]! : null;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const due = solo ? [new Promise<'hedge'>((r) => { timer = setTimeout(() => r('hedge'), solo.ta + hedgeAfter - Date.now()); })] : [];
      const settled = await Promise.race([
        ...[...inFlight].map(([run, result]) => result.then((res) => ({ run, res }))),
        ...due,
      ]);
      clearTimeout(timer);
      if (settled === 'hedge') {
        if (ended) continue;
        const hedge = launch();
        if (hedge && solo) {
          console.log(`[inference] ${model.id} hedge: started ${hedge.req.upstream} after ${Date.now() - solo.ta} ms `
            + `(no first frame from ${solo.req.upstream})`);
        }
        continue;
      }
      inFlight.delete(settled.run);
      if (settled.res) return settled.res;
      if (!ended) launch();
    }
  } finally {
    // Attempts left here were dropped by the one that ended the request, or
    // one threw: none may keep its slot or its breaker probe.
    for (const run of inFlight.keys()) drop(run, 'hedge_lost');
  }
  // 401/402/403/404 from an upstream are Platinum's own credential or balance
  // problems, never the caller's: they surface as 503.
  const status = last.status === 429 ? 429 : last.status >= 500 ? last.status : 503;
  // Hedged attempts can fail out of chain order: classify the failure the
  // caller's status came from, not the last trail entry.
  record('failed', status, phases.hedged && lastEntry ? { errorClass: errorClassOf([lastEntry], 'failed') } : {});
  return new Response(errorBody(status, last.body), { status, headers: { 'content-type': 'application/json' } });
}

function logPhases(model: string, upstream: string, p: Phases): void {
  // The proxy's own share of time-to-first-token: everything but the upstream.
  const own = (p.middleware ?? 0) + (p.parse ?? 0) + (p.gate ?? 0) + (p.prep ?? 0);
  console.log(`[inference-timing] model=${model} upstream=${upstream} own=${round1(own)} mw=${p.middleware} parse=${p.parse} `
    + `gate=${p.gate} prep=${p.prep} headers=${p.upstreamHeaders} peek=${p.peek ?? '-'} ttft=${p.ttft}`
    + (p.hedged ? ' hedged=true' : ''));
}

// The GPU box's own model list, cached per process. It is the same for every
// caller (one global upstream, one global token), so one fetch serves them all.
// The request path never waits on the box: it answers from the cache and, when
// the cache is older than BOX_FRESH_MS, starts one background refresh (at most
// one in flight, at most one try per BOX_RETRY_MS). A failed refresh keeps the
// last good list until it is BOX_MAX_STALE_MS old; past that the box's models
// drop out, as they do when the box is down.
const BOX_FRESH_MS = 60_000;
const BOX_RETRY_MS = 15_000;
const BOX_MAX_STALE_MS = 10 * 60_000;
type BoxCache = { base: string; data: unknown[]; at: number };
let boxCache: BoxCache | null = null;
let boxRefresh: Promise<void> | null = null;
let boxTriedAt = 0;

async function fetchBoxModels(base: string): Promise<void> {
  try {
    // Bounded: a box that does not answer must not hold a refresh open.
    const r = await fetch(`${base}/v1/models`, {
      headers: upstreamToken() ? { authorization: `Bearer ${upstreamToken()}` } : {},
      signal: AbortSignal.timeout(3_000),
    });
    const j = await r.json() as { data?: unknown[] };
    if (r.ok && Array.isArray(j?.data)) boxCache = { base, data: j.data, at: Date.now() };
  } catch { /* the box is down: keep the last good list */ }
}

/** Fetch the box's /v1/models once (single-flight); keep the previous list on any failure. */
export function refreshBoxModels(): Promise<void> {
  if (boxRefresh) return boxRefresh;
  const base = upstreamBase();
  if (!base) return Promise.resolve();
  boxTriedAt = Date.now();
  const run: Promise<void> = fetchBoxModels(base).finally(() => { if (boxRefresh === run) boxRefresh = null; });
  boxRefresh = run;
  return run;
}

/** The box's models from the cache, refreshing in the background when due. Never waits. */
function boxModels(now = Date.now()): unknown[] {
  const base = upstreamBase();
  if (!base) return [];
  const cached = boxCache?.base === base ? boxCache : null;
  if ((!cached || now - cached.at >= BOX_FRESH_MS) && now - boxTriedAt >= BOX_RETRY_MS) void refreshBoxModels();
  return cached && now - cached.at < BOX_MAX_STALE_MS ? cached.data : [];
}

export function __resetBoxModelsForTest(): void {
  boxCache = null;
  boxRefresh = null;
  boxTriedAt = 0;
}

/** OpenAI's model list: the named models, then whatever the GPU box serves. */
async function listModels(c: any): Promise<Response> {
  const auth = c.get('auth') as AuthCtx;
  const admin = auth.role === 'admin';
  const named = (admin || namedInferenceAllowed(auth.orgId) ? INFERENCE_MODELS : [])
    .filter((m) => admin || orgMayUseInferenceModel(auth.orgId, m))
    .filter((m) => selfSteps(m.id).length > 0 || m.chain.some((s) => s.upstream !== 'self' && upstreamAccess(s.upstream)))
    .map((m) => ({
      id: m.id, object: 'model', owned_by: 'platinum', name: m.name,
      context_length: m.contextLength, max_output_tokens: m.maxOutputTokens,
      modalities: { input: m.vision ? ['text', 'image'] : ['text'], output: ['text'] },
      capabilities: { tools: true, reasoning: m.reasoningEfforts.length > 0 },
      reasoning_efforts: m.reasoningEfforts,
      // Every upstream in every public chain is zero-data-retention
      // (inferenceModels.ts): Morph and Zen by contract, OpenRouter by its
      // ZDR-only pool. A private model may name its upstream's own (`zdr: false`).
      zdr: m.zdr !== false,
      ...(m.zdr !== false ? { data_collection: 'deny' } : {}),
      // USD per 1M tokens.
      pricing: { input: m.price.input / 1e6, cached_input: m.price.cachedInput / 1e6, output: m.price.output / 1e6 },
      ...(m.private ? { private: true } : {}),
    }));
  // Audio models carry no token price, so a token-priced lineup reader (Kortix's
  // managed models) skips them; their own unit is in `pricing`.
  const audio = (admin || namedInferenceAllowed(auth.orgId) ? AUDIO_MODELS : [])
    .filter((m) => admin || orgMayUseInferenceModel(auth.orgId, m))
    .filter((m) => upstreamAccess(m.upstream))
    .map((m) => ({
      id: m.id, object: 'model', owned_by: 'platinum', name: m.name, private: true,
      modalities: m.kind === 'transcription' ? { input: ['audio'], output: ['text'] } : { input: ['text'], output: ['audio'] },
      // USD per hour of audio (at least min_seconds a request) or per 1M input characters.
      pricing: m.kind === 'transcription'
        ? { audio_hour: m.pricePerHour / 1e6, min_seconds: m.minSeconds }
        : { characters_million: m.pricePerMillionChars / 1e6 },
    }));
  return c.json({ object: 'list', data: [...boxModels(), ...named, ...audio] });
}

type UsageTotals = { requests: number; input_tokens: number; cached_input_tokens: number; output_tokens: number; cost_usd: number };
type ModelUsage = UsageTotals & { model: string };
type BucketUsage = UsageTotals & { start: string };

/**
 * The org's inference usage over the last `hours` (1–2160): totals, per model,
 * and a series in hourly (≤ 48 h) or daily buckets, from the same
 * billing_events rows and µ$ expression every usage reader sums. One request
 * writes one row per token class, so requests = the larger of its input and
 * output row counts.
 */
export async function inferenceUsage(orgId: string, hours: number): Promise<{
  hours: number; days: number; bucket: 'hour' | 'day'; totals: UsageTotals; models: ModelUsage[]; series: BucketUsage[];
}> {
  const bucket: 'hour' | 'day' = hours <= 48 ? 'hour' : 'day';
  const since = new Date(Date.now() - hours * 3_600_000).toISOString();
  const rows = await db.execute(sql`
    SELECT COALESCE(storage_tier, 'unknown') AS model, size_class,
           date_trunc(${bucket}, ts AT TIME ZONE 'UTC') AS b,
           SUM(quantity)::float8 AS q, SUM(${usageMicros()})::float8 AS micros, COUNT(*)::int AS n
      FROM ${usageWindow(new Date(since))} usage_events
     WHERE org_id = ${orgId} AND event_type = 'inference.tokens'
     GROUP BY 1, 2, 3`) as unknown as Array<{ model: string; size_class: string; b: string | Date; q: number; micros: number; n: number }>;
  type Acc = UsageTotals & { inRows: number; outRows: number };
  const blank = (): Acc => ({ requests: 0, input_tokens: 0, cached_input_tokens: 0, output_tokens: 0, cost_usd: 0, inRows: 0, outRows: 0 });
  const add = (a: Acc, cls: string, q: number, micros: number, n: number) => {
    if (cls === 'input_tokens') { a.input_tokens += q; a.inRows += n; }
    else if (cls === 'cached_input_tokens') a.cached_input_tokens += q;
    else if (cls === 'output_tokens') { a.output_tokens += q; a.outRows += n; }
    // An audio request writes one row (seconds or characters): it counts as one request.
    else if (cls === 'audio_seconds' || cls === 'tts_mchars') { a.inRows += n; a.outRows += n; }
    a.cost_usd += micros / 1e6;
  };
  const done = ({ inRows, outRows, ...a }: Acc): UsageTotals => ({ ...a, requests: Math.max(inRows, outRows), cost_usd: Number(a.cost_usd.toFixed(9)) });
  const byModel = new Map<string, Acc>(), byBucket = new Map<string, Acc>(), total = blank();
  for (const r of rows) {
    const cls = r.size_class.replace(/_mtok$/, '_tokens');
    const key = new Date(typeof r.b === 'string' ? r.b + 'Z' : r.b).toISOString();
    for (const [map, k] of [[byModel, r.model], [byBucket, key]] as const) {
      const a = map.get(k) ?? blank(); add(a, cls, Number(r.q), Number(r.micros), r.n); map.set(k, a);
    }
    add(total, cls, Number(r.q), Number(r.micros), r.n);
  }
  // Every bucket in the window, empty ones included, so a chart has no gaps.
  const step = bucket === 'hour' ? 3_600_000 : 86_400_000;
  const first = new Date(since); bucket === 'hour' ? first.setUTCMinutes(0, 0, 0) : first.setUTCHours(0, 0, 0, 0);
  const series: BucketUsage[] = [];
  for (let t = first.getTime(); t <= Date.now(); t += step) {
    const k = new Date(t).toISOString();
    series.push({ start: k, ...done(byBucket.get(k) ?? blank()) });
  }
  const models = [...byModel].map(([model, a]) => ({ model, ...done(a) })).sort((a, b) => b.cost_usd - a.cost_usd);
  return { hours, days: Math.round(hours / 24), bucket, totals: done(total), models, series };
}

// ── Audio: /audio/transcriptions, /audio/speech, /audio/voices ──
// OpenAI-shaped, private models only (inferenceModels.ts AUDIO_MODELS). One
// upstream each (Groq, Inworld): no chain to fail over to, so an upstream error
// is the caller's answer, scrubbed of the vendor's name like every other.

const modelNotFound = (id: string) =>
  ({ error: { message: `The model ${id.slice(0, 64)} does not exist`, type: 'invalid_request_error', code: 'model_not_found' } });
const badAudioRequest = (message: string) => ({ error: { message, type: 'invalid_request_error', code: 'invalid_request' } });
const AUDIO_TIMEOUT_MS = 60_000;

/** The audio model a request names, if this org may use it; else the refusal to send. */
async function admitAudio<K extends AudioModel['kind']>(c: any, auth: AuthCtx, id: unknown, kind: K):
  Promise<{ model: Extract<AudioModel, { kind: K }>; access: { url: string; key: string } } | Response> {
  const model = audioModel(id, kind) as Extract<AudioModel, { kind: K }> | undefined;
  if (!model || (auth.role !== 'admin' && !orgMayUseInferenceModel(auth.orgId, model))) {
    return c.json(modelNotFound(typeof id === 'string' ? id : ''), 404);
  }
  if (auth.role !== 'admin' && !namedInferenceAllowed(auth.orgId)) {
    return c.json({ error: { message: `${model.id} is not enabled for this organization`, type: 'permission_error', code: 'inference_not_enabled' } }, 403);
  }
  const blocked = await inferenceSpendGate(c, auth, true);
  if (blocked) return blocked;
  const access = upstreamAccess(model.upstream);
  if (!access) return c.json({ error: { message: `${model.id} is not configured`, type: 'upstream_error', code: 'not_configured' } }, 503);
  noteUpstreamUse(model.upstream);
  return { model, access };
}

function meterAudio(auth: AuthCtx, model: AudioModel, quantity: number): void {
  const line: MeterLine = model.kind === 'transcription'
    ? { sizeClass: 'audio_seconds', quantity, unitPriceMicros: model.pricePerHour }
    : { sizeClass: 'tts_mchars', quantity, unitPriceMicros: model.pricePerMillionChars };
  void meterLines(auth.orgId, auth.userId ?? null, model.id, () => [line], { upstream: model.upstream }).catch((e) =>
    console.error(`[inference] audio metering failed org=${auth.orgId} model=${model.id}: ${(e as Error)?.message ?? e}`));
}

/** USD a line costs, as `usage.cost` and x-platinum-cost report it. */
const audioCostUsd = (model: AudioModel, quantity: number) =>
  chargeMicros(quantity, model.kind === 'transcription' ? model.pricePerHour : model.pricePerMillionChars,
    model.kind === 'transcription' ? 'audio_seconds' : 'tts_mchars') / 1e6;

/**
 * An audio request that got no answer from its upstream. Logged with its cause:
 * prod 2026-11-04, 25 transcription 502s in 40 minutes (14-85 ms) left no line
 * saying why. A caller that went away is 499, as on the chat path, not a 502
 * of ours; a timeout and a refused connection are named.
 */
function audioFailed(c: any, orgId: string, what: string, model: string, e: unknown): Response {
  if (c.req.raw.signal?.aborted) {
    console.warn(`[inference] ${what} org=${orgId} model=${model}: client closed request`);
    return c.json({ error: { message: 'client closed request', code: 499 } }, 499);
  }
  const err = e as { name?: string; message?: string; code?: string; cause?: { code?: string; message?: string } } | null;
  const why = err?.name === 'TimeoutError' ? `no answer in ${AUDIO_TIMEOUT_MS} ms`
    : `${err?.name ?? 'Error'}: ${err?.message ?? String(e)}${err?.code ? ` code=${err.code}` : ''}${err?.cause ? ` cause=${err.cause.code ?? err.cause.message}` : ''}`;
  console.warn(`[inference] ${what} failed org=${orgId} model=${model}: ${why}`.slice(0, 400));
  return new Response(errorBody(502, ''), { status: 502, headers: { 'content-type': 'application/json' } });
}

/** An upstream that answered with an error: the status and the start of its body. */
function noteAudioRefusal(orgId: string, what: string, model: string, status: number, raw: string): void {
  console.warn(`[inference] ${what} upstream status=${status} org=${orgId} model=${model}: ${raw.replace(/\s+/g, ' ').slice(0, 200)}`);
}

// Whisper on Groq. The upstream always answers verbose_json (its `duration` is
// what is billed: whole seconds, at least the model's minimum, as Groq bills);
// the caller gets the format it asked for, with `usage` on the JSON ones.
async function transcription(c: any): Promise<Response> {
  const auth = c.get('auth') as AuthCtx;
  let form: FormData;
  try { form = await c.req.raw.formData(); }
  catch { return c.json(badAudioRequest('expected a multipart/form-data body with `file` and `model`'), 400); }
  const admitted = await admitAudio(c, auth, form.get('model'), 'transcription');
  if (admitted instanceof Response) return admitted;
  const { model, access } = admitted;
  if (!(form.get('file') instanceof Blob)) return c.json(badAudioRequest('`file` is required'), 400);
  const wanted = String(form.get('response_format') ?? 'json');
  if (!['json', 'verbose_json', 'text'].includes(wanted)) return c.json(badAudioRequest('response_format must be json, verbose_json or text'), 400);
  const out = new FormData();
  form.forEach((v, k) => { if (k !== 'model' && k !== 'response_format') out.append(k, v); });
  out.set('model', model.model);
  out.set('response_format', 'verbose_json');
  let res: Response;
  try {
    res = await fetch(`${access.url}/audio/transcriptions`, {
      method: 'POST', headers: { authorization: upstreamAuth(model.upstream, access.key) }, body: out,
      signal: AbortSignal.any([c.req.raw.signal, AbortSignal.timeout(AUDIO_TIMEOUT_MS)]),
    });
  } catch (e) {
    return audioFailed(c, auth.orgId, 'transcription', model.id, e);
  }
  let raw: string;
  try { raw = await res.text(); } catch (e) { return audioFailed(c, auth.orgId, 'transcription', model.id, e); }
  if (!res.ok) {
    noteAudioRefusal(auth.orgId, 'transcription', model.id, res.status, raw);
    const requestError = res.status >= 400 && res.status < 500 && res.status !== 429;
    return new Response(errorBody(res.status, raw, requestError), { status: res.status, headers: { 'content-type': 'application/json' } });
  }
  let j: Record<string, any>;
  try { j = JSON.parse(raw); } catch {
    noteAudioRefusal(auth.orgId, 'transcription', model.id, res.status, `not JSON (${raw.length} bytes)`);
    return new Response(errorBody(502, ''), { status: 502, headers: { 'content-type': 'application/json' } });
  }
  const seconds = Math.max(model.minSeconds, Math.ceil(Number(j.duration) || 0));
  meterAudio(auth, model, seconds);
  if (wanted === 'text') return new Response(String(j.text ?? ''), { headers: { 'content-type': 'text/plain; charset=utf-8' } });
  const usage = { type: 'duration', seconds, cost: audioCostUsd(model, seconds) };
  if (wanted === 'json') return c.json({ text: j.text ?? '', usage });
  const { x_groq: _vendor, ...verbose } = j;
  return c.json({ ...verbose, usage });
}

// Inworld TTS. Its stream is lines of JSON carrying base64 audio; the caller
// gets the audio itself, streamed: raw 16-bit PCM (mono, `sample_rate`, default
// 24000) or MP3. Billed per input character once the first audio has come.
const SPEECH_FORMATS: Record<string, { encoding: string; type: string }> = {
  pcm: { encoding: 'PCM', type: 'audio/pcm' },
  mp3: { encoding: 'MP3', type: 'audio/mpeg' },
};
const SPEECH_MAX_CHARS = 4_096;

async function speech(c: any): Promise<Response> {
  const auth = c.get('auth') as AuthCtx;
  let body: Record<string, any>;
  try { body = await c.req.json(); } catch { return c.json(badAudioRequest('expected a JSON body'), 400); }
  const admitted = await admitAudio(c, auth, body?.model, 'speech');
  if (admitted instanceof Response) return admitted;
  const { model, access } = admitted;
  const input = typeof body.input === 'string' ? body.input : '';
  if (!input.trim() || input.length > SPEECH_MAX_CHARS) return c.json(badAudioRequest(`input must be 1-${SPEECH_MAX_CHARS} characters`), 400);
  if (typeof body.voice !== 'string' || !body.voice.trim()) return c.json(badAudioRequest('voice is required'), 400);
  const format = SPEECH_FORMATS[String(body.response_format ?? 'pcm')];
  if (!format) return c.json(badAudioRequest('response_format must be pcm or mp3'), 400);
  const rate = Number(body.sample_rate ?? 24_000);
  if (!Number.isInteger(rate) || rate < 8_000 || rate > 48_000) return c.json(badAudioRequest('sample_rate must be 8000-48000'), 400);
  const speed = body.speed === undefined ? 1 : Number(body.speed);
  if (!(speed >= 0.5 && speed <= 1.5)) return c.json(badAudioRequest('speed must be 0.5-1.5'), 400);
  let res: Response;
  try {
    res = await fetch(`${access.url}/tts/v1/voice:stream`, {
      method: 'POST',
      headers: { authorization: upstreamAuth(model.upstream, access.key), 'content-type': 'application/json' },
      body: JSON.stringify({
        text: input, voiceId: body.voice.trim(), modelId: model.model,
        audioConfig: { audioEncoding: format.encoding, sampleRateHertz: rate, ...(speed !== 1 ? { speakingRate: speed } : {}) },
      }),
      signal: AbortSignal.any([c.req.raw.signal, AbortSignal.timeout(AUDIO_TIMEOUT_MS)]),
    });
  } catch (e) {
    return audioFailed(c, auth.orgId, 'speech', model.id, e);
  }
  if (!res.ok || !res.body) {
    const raw = await res.text().catch(() => '');
    noteAudioRefusal(auth.orgId, 'speech', model.id, res.status, raw || '(no body)');
    const requestError = res.status >= 400 && res.status < 500 && res.status !== 429;
    return new Response(errorBody(res.status || 502, raw, requestError), { status: res.ok ? 502 : res.status, headers: { 'content-type': 'application/json' } });
  }
  const reader = res.body.getReader();
  const dec = new TextDecoder();
  let buf = '';
  let metered = false;
  const chunk = (line: string): Uint8Array | undefined => {
    const m = JSON.parse(line) as { result?: { audioContent?: string }; error?: { message?: string } };
    if (m.error) throw new Error(scrubUpstreamNames(m.error.message ?? 'speech failed'));
    const b64 = m.result?.audioContent;
    if (!b64) return undefined;
    if (!metered) { metered = true; meterAudio(auth, model, input.length); }
    return new Uint8Array(Buffer.from(b64, 'base64'));
  };
  const audio = new ReadableStream<Uint8Array>({
    async pull(ctl) {
      for (;;) {
        const i = buf.indexOf('\n');
        if (i >= 0) {
          const line = buf.slice(0, i).trim();
          buf = buf.slice(i + 1);
          const bytes = line ? chunk(line) : undefined;
          if (bytes?.length) return ctl.enqueue(bytes);
          continue;
        }
        const { value, done } = await reader.read();
        if (done) {
          const bytes = buf.trim() ? chunk(buf.trim()) : undefined;
          buf = '';
          if (bytes?.length) ctl.enqueue(bytes);
          return ctl.close();
        }
        buf += dec.decode(value, { stream: true });
      }
    },
    cancel: () => void reader.cancel().catch(() => {}),
  });
  return new Response(audio, { headers: {
    'content-type': format.type, 'x-platinum-cost': String(audioCostUsd(model, input.length)),
    ...(format.encoding === 'PCM' ? { 'x-sample-rate': String(rate) } : {}),
  } });
}

// The voices a speech model can take: id, name, a few words about it, languages.
async function voices(c: any): Promise<Response> {
  const auth = c.get('auth') as AuthCtx;
  const model = AUDIO_MODELS.find((m) => m.kind === 'speech' && (auth.role === 'admin' || orgMayUseInferenceModel(auth.orgId, m)));
  if (!model) return c.json(modelNotFound('speech'), 404);
  const access = upstreamAccess(model.upstream);
  if (!access) return c.json({ error: { message: 'speech is not configured', type: 'upstream_error', code: 'not_configured' } }, 503);
  let res: Response;
  try {
    res = await fetch(`${access.url}/tts/v1/voices`, {
      headers: { authorization: upstreamAuth(model.upstream, access.key) },
      signal: AbortSignal.any([c.req.raw.signal, AbortSignal.timeout(10_000)]),
    });
  } catch (e) {
    return audioFailed(c, auth.orgId, 'voices', model.id, e);
  }
  if (!res.ok) {
    noteAudioRefusal(auth.orgId, 'voices', model.id, res.status, await res.text().catch(() => ''));
    return new Response(errorBody(res.status, ''), { status: res.status, headers: { 'content-type': 'application/json' } });
  }
  const j = (await res.json().catch(() => ({}))) as { voices?: Array<Record<string, any>> };
  const data = (j.voices ?? []).filter((v) => typeof v?.voiceId === 'string').map((v) => ({
    id: v.voiceId, name: typeof v.displayName === 'string' ? v.displayName : v.voiceId,
    description: typeof v.description === 'string' ? v.description : '',
    languages: Array.isArray(v.languages) ? v.languages : [], tags: Array.isArray(v.tags) ? v.tags : [],
  }));
  return c.json({ object: 'list', data });
}

export const inferenceRoute = new Hono<{ Variables: { auth: AuthCtx } }>()
  .get('/models', (c) => listModels(c))
  .get('/usage', async (c) => {
    // ?hours=24 or ?days=30 (legacy); 1 h to 90 days.
    const hours = Number(c.req.query('hours')) || (Number(c.req.query('days')) || 30) * 24;
    return c.json(await inferenceUsage(c.get('auth').orgId, Math.min(2160, Math.max(1, Math.floor(hours)))));
  })
  // Before the catch-all: an audio request never reaches the GPU-box proxy.
  .post('/audio/transcriptions', (c) => transcription(c))
  .post('/audio/speech', (c) => speech(c))
  .get('/audio/voices', (c) => voices(c))
  .all('/*', async (c) => {
    const auth = c.get('auth');
    if (c.req.method === 'POST' && c.req.path.endsWith('/chat/completions')) {
      const tEntry = performance.now();
      const phases: Phases = { middleware: round1(tEntry - ((c as any).get('reqStart') ?? tEntry)) };
      let parsed: any = null;
      try { parsed = await c.req.raw.clone().json(); } catch { /* not JSON: the box answers it */ }
      phases.parse = round1(performance.now() - tEntry);
      const tGate = performance.now();
      const model = inferenceModel(parsed?.model);
      if (model && auth.role !== 'admin' && !orgMayUseInferenceModel(auth.orgId, model)) {
        return c.json(modelNotFound(model.id), 404);
      }
      if (model) {
        if (auth.role !== 'admin' && !namedInferenceAllowed(auth.orgId)) {
          return c.json({ error: { message: `${model.id} is not enabled for this organization`, type: 'permission_error', code: 'inference_not_enabled' } }, 403);
        }
        const blocked = await inferenceSpendGate(c, auth, true);
        if (blocked) return blocked;
        phases.gate = round1(performance.now() - tGate);
        return routeModel(c, auth, model, parsed, phases);
      }
    }

    const base = upstreamBase();
    if (!base) return c.json({ error: 'inference upstream not configured', code: 'not_configured' }, 503);

    const url = new URL(c.req.url);
    // Mounted at /v1/inference; forward the remainder under the upstream's /v1
    // (TabbyAPI serves /v1/chat/completions, /v1/completions, /v1/models, …).
    const sub = url.pathname.replace(/^\/v1\/inference/, '') || '/';
    const target = `${base}/v1${sub}${url.search}`;

    const headers = new Headers();
    for (const [k, v] of c.req.raw.headers) if (!STRIP_REQ.has(k.toLowerCase())) headers.set(k, v);
    if (upstreamToken()) headers.set('authorization', `Bearer ${upstreamToken()}`);

    const method = c.req.method;
    if (method !== 'GET' && method !== 'HEAD') {
      const blocked = await inferenceSpendGate(c, auth,
        price(K.INPUT_TOKENS_PRICE) > 0 || price(K.OUTPUT_TOKENS_PRICE) > 0);
      if (blocked) return blocked;
    }
    const { body, stripUsage } = requestStreamUsage(
      method === 'GET' || method === 'HEAD' ? undefined : await c.req.raw.arrayBuffer());

    // The box must answer with headers in 30 s; a dead box used to hold the
    // caller's request open forever. The timer stops once headers arrive.
    const headerTimer = new AbortController();
    const timer = setTimeout(() => headerTimer.abort(), 30_000);
    let upstream: Response;
    try {
      upstream = await fetch(target, { method, headers, body, signal: AbortSignal.any([c.req.raw.signal, headerTimer.signal]) });
    } catch (e) {
      if (headerTimer.signal.aborted) {
        return c.json({ error: 'inference upstream did not answer in 30 s', code: 'gateway_timeout' }, 504);
      }
      return c.json({ error: 'inference upstream unreachable', code: 'bad_gateway',
        detail: String((e as Error)?.message ?? e) }, 502);
    } finally {
      clearTimeout(timer);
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
