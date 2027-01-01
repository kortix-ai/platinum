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
import { discardUnreadBody } from '../drainBody';
import { inferenceJsonMaxBytes, readBytesCapped } from '../jsonBodyCap';
import { namedInferenceAllowed, orgMayUseInferenceModel } from '../config';
import { noteUpstreamUse } from '../inferenceWarm';
import { breakerAllows, breakerRecord, breakerRelease, breakerState } from '../inferenceBreaker';
import { suspendedResponse } from '../orgSuspension';
import { captureMessage } from '../observability';
import { sql } from 'drizzle-orm';
import { usageMicros, usageWindow } from '../usageSource';
import { chargeMicros } from '../meterCharge';
import { recordInferenceRequest, type Attempt, type AttemptOutcome, type InferenceRequestRecord, type RequestStatus } from '../inferenceRequests';
import {
  acquireSlot, routeOrder, selfSteps, vendorSteps,
  costMicros, inferenceModel, namedInferenceModels, tokenCounts, upstreamAccess, upstreamRequest, upstreamSession,
  AUDIO_MODELS, audioModel, upstreamAuth,
  type AudioModel, type InferenceModel, type TokenCounts, type UpstreamRequest,
} from '../inferenceModels';

const upstreamBase = () => (process.env.PT_INFERENCE_UPSTREAM_URL ?? '').replace(/\/+$/, '');
const upstreamToken = () => process.env.PT_INFERENCE_UPSTREAM_TOKEN ?? '';

// Request headers we must not forward verbatim: hop-by-hop, the inbound host,
// the caller's own Authorization (replaced by the box's bearer below) and
// every other credential the caller's browser attaches. The playground calls
// this route with credentials:'include', and the upstream is a GPU box we may
// reach over plain http: forwarding `cookie` handed it the visitor's
// pt.session_token. Origin/Referer/Sec-Fetch-* say nothing it needs.
const STRIP_REQ = new Set(['host', 'authorization', 'content-length', 'connection',
  'accept-encoding', 'cf-connecting-ip', 'x-forwarded-for', 'x-forwarded-proto', 'x-real-ip',
  'cookie', 'proxy-authorization', 'origin', 'referer', 'x-api-key', 'x-pt-api-key',
  'sec-fetch-site', 'sec-fetch-mode', 'sec-fetch-dest', 'sec-fetch-user']);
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
/** idle_in_transaction_session_timeout of a metering transaction (ms); PT_INFERENCE_IDLE_TX_MS for tests. */
const inferenceIdleTxMs = () => Math.max(100, Number(process.env.PT_INFERENCE_IDLE_TX_MS) || 30_000);
const METER_BACKOFF_MS = [250, 1_000, 4_000];
type MeterLine = { sizeClass: string; quantity: number; unitPriceMicros: number };

async function meterTokens(orgId: string, userId: string | null, model: string | null, usage: unknown): Promise<void> {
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
        // A transaction that stalls between its statements is ended by Postgres
        // instead of sitting open: prod 2026-11-10, twice in 45 minutes, a
        // backend sat `idle in transaction` for 10-27 minutes after this INSERT,
        // the settlement rows and COMMIT behind it never sent. Its open xid
        // pinned the vacuum horizon (the 7-row hosts table carried 2,271 dead
        // versions after an autovacuum) and GET /v1/sandboxes/:id went to a
        // 3-5 s median until it was terminated by hand. Nothing else bounds a
        // transaction waiting on its own connection. When this fires the driver
        // rejects the transaction and the retry loop below meters it again.
        await tx.execute(sql`SELECT set_config('idle_in_transaction_session_timeout', ${String(inferenceIdleTxMs())}, true)`);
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
//
// Its paid half usually ran already, before the body was read
// (inferencePaidGate); asked again here it is a cache hit, and it still holds
// if billing coverage changed while the body was arriving.
async function inferenceSpendGate(c: any, auth: AuthCtx, priced: boolean): Promise<Response | null> {
  if (auth.role === 'admin') return null;
  const flags: GateFlags = liveFlags();
  if (!billingCovers(flags, auth.orgId)) return null;
  const unpaid = await paidGate(c, auth.orgId);
  if (unpaid) return unpaid;
  if (!priced) return null;
  const reason = await creditGateBlockReason(auth.orgId, undefined, flags);
  if (reason === 'org_deleted') return c.json({ error: 'this organization has been deleted', code: 'organization_deleted' }, 410);
  if (reason === 'org_suspended') return suspendedResponse(c, auth.orgId);
  if (reason === 'insufficient_credits') {
    return c.json({ error: 'insufficient credits — add credits to use inference', code: 'insufficient_credits' }, 402);
  }
  return null;
}

// No database round trip when billing cannot refuse this org (enforcement
// off, or the org outside the enforcement allowlist): a deleted or suspended
// org was already refused by the /v1 write gate in server.ts.
const billingCovers = (flags: GateFlags, orgId: string) =>
  flags.enforced && !(Array.isArray(flags.allowlist) && flags.allowlist.length > 0 && !flags.allowlist.includes(orgId));

// Free orgs (never paid cash) are compute-only: their trial and promotion
// credit does not buy tokens, priced or not (inferencePaid.ts).
async function paidGate(c: any, orgId: string): Promise<Response | null> {
  let paid: boolean;
  try { paid = await inferencePaidFor(orgId); }
  catch { return c.json({ error: 'billing is temporarily unavailable — try again shortly', code: 'billing_unavailable' }, 503); }
  if (paid) return null;
  return c.json({
    error: 'inference needs a paid account: trial and promotion credit cover sandboxes only. Add credits by card to use inference.',
    code: 'payment_required',
  }, 402);
}

/**
 * The half of the spend gate that needs no request body, asked BEFORE a body
 * byte is read: may this org buy tokens at all? It is the org-level answer
 * (inferencePaid.ts, cached per org: 60 s paid, 15 s not), so the model the
 * body names cannot change it. Every handler below used to parse the whole
 * body first (up to Bun's 128 MiB cap, ~3x its size on the CP's one thread)
 * and only then answer a free org 402. A refused body is read and thrown away
 * so the answer reaches the client (drainBody.ts), never buffered.
 *
 * One consequence of the order: a free org on enforced billing naming a model
 * it may not see gets the 402 rather than the 404 a paid org gets.
 */
async function inferencePaidGate(c: any, auth: AuthCtx): Promise<Response | null> {
  if (auth.role === 'admin' || !billingCovers(liveFlags(), auth.orgId)) return null;
  const refused = await paidGate(c, auth.orgId);
  if (refused) await discardUnreadBody(c.req.raw);
  return refused;
}

// The audio upload a transcription may carry. No audio limit existed: the
// multipart body was parsed whole (up to Bun's 128 MiB) before any gate.
export const INFERENCE_AUDIO_MAX_BYTES_DEFAULT = 64 * 1024 * 1024;

/** PT_V1_INFERENCE_AUDIO_MAX_BYTES; anything non-numeric or under 1 MiB is the default. */
export function inferenceAudioMaxBytes(env: NodeJS.ProcessEnv = process.env): number {
  const n = Number(env.PT_V1_INFERENCE_AUDIO_MAX_BYTES);
  return Number.isFinite(n) && n >= 1024 * 1024 ? Math.floor(n) : INFERENCE_AUDIO_MAX_BYTES_DEFAULT;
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
// the usage-only chunk is removed from its stream again). `parsed` is the body
// already parsed by the caller (null: it was not JSON), so it is not parsed twice.
function requestStreamUsage(raw: Uint8Array | undefined, parsed?: { value: unknown }): { body: Uint8Array | string | undefined; stripUsage: boolean } {
  if (!raw || raw.byteLength === 0) return { body: raw, stripUsage: false };
  let j: any;
  if (parsed) j = parsed.value;
  else try { j = JSON.parse(new TextDecoder().decode(raw)); } catch { return { body: raw, stripUsage: false }; }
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
// 424 is the upstream's own dependency failing (Ergo, 2026-12-30).
const FAILOVER_STATUS = (s: number) => s >= 500 || [401, 402, 403, 404, 408, 409, 424, 425, 429].includes(s);

/**
 * How long a stream may send only SSE comments before it is committed anyway.
 * OpenRouter answers 200 at once and reports an endpoint's rejection as the
 * first `data:` frame; an error there served nothing, so it fails over.
 */
const STREAM_COMMIT_MS = 10_000;

/**
 * A served stream whose upstream sends nothing for this long gets an SSE
 * comment, so no proxy on the way cuts it as idle: Cloudflare, in front of
 * the API, ends a response after 100 s without a byte (524). Bedrock sends
 * nothing while Ergo reasons (2026-12-02: 21 s for 9,488 reasoning tokens).
 */
const streamKeepaliveMs = () => Number(process.env.PT_INFERENCE_STREAM_KEEPALIVE_MS) || 15_000;

/**
 * How long a streamed request waits for an upstream's response headers before
 * trying the next upstream. Streams answer headers before the prefill, so a
 * silent upstream is a hung one. The last upstream has no limit: the caller's
 * own timeout governs it (the Kortix gateway waits 90 s for headers).
 */
const streamHeaderTimeoutMs = () => Number(process.env.PT_INFERENCE_STREAM_HEADER_TIMEOUT_MS) || 30_000;

/** A 400/422 whose message says the vendor does not accept a field of the request (its schema, not the caller's error). */
export const unsupportedField = (status: number, text: string) => (status === 400 || status === 422)
  && /extra inputs are not permitted|unrecognized request argument|unknown (field|parameter|argument)|unsupported (parameter|field)|additional properties are not allowed/i.test(text);

/**
 * How long a step that is not the last waits for response headers before the
 * next step is tried: the stream limit for a streamed request, the model's own
 * `failoverAfterMs` when it is shorter or the request is not streamed, else no
 * limit (undefined).
 */
export function headerDeadlineMs(stream: boolean, failoverAfterMs?: number): number | undefined {
  const own = failoverAfterMs && failoverAfterMs > 0 ? failoverAfterMs : undefined;
  if (!stream) return own;
  return own === undefined ? streamHeaderTimeoutMs() : Math.min(own, streamHeaderTimeoutMs());
}
const STREAM_PEEK_MAX_CHARS = 64 * 1024;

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
const promptChars = (body: Record<string, any>) =>
  JSON.stringify(body.messages ?? '').length + (body.tools ? JSON.stringify(body.tools).length : 0);
/** Characters of model output in one choice delta or message. */
function outputChars(part: any): number {
  if (!part || typeof part !== 'object') return 0;
  let n = 0;
  for (const k of ['content', 'reasoning_content', 'reasoning']) if (typeof part[k] === 'string') n += part[k].length;
  if (Array.isArray(part.tool_calls)) for (const t of part.tool_calls) n += String(t?.function?.name ?? '').length + String(t?.function?.arguments ?? '').length;
  return n;
}
/**
 * Why a request does not fit a step's token limits, or null. Such a step is
 * never tried: nothing is cut to fit it.
 * ponytail: a token is at least one byte, so the body's bytes bound the prompt.
 * Safe for any text, but English over ~230k tokens is kept off a step it would
 * fit; the model's tokenizer if long prompts need the fallback.
 */
function overLimit(req: UpstreamRequest, body: Record<string, any>): string | null {
  const limits = 'limits' in req.step ? req.step.limits : undefined;
  if (!limits) return null;
  const output = Math.max(Number(body.max_tokens) || 0, Number(body.max_completion_tokens) || 0) || limits.output;
  if (output > limits.output) return `at most ${limits.output} output tokens and this request asks for ${output}`;
  const total = Buffer.byteLength(JSON.stringify(body)) + output;
  return total > limits.context ? `at most ${limits.context} prompt plus output tokens and this request can need up to ${total}` : null;
}
function estimatedSettle(model: InferenceModel, req: UpstreamRequest, inChars: number, outChars: number): Settled | null {
  const s = settleUsage({
    prompt_tokens: Math.ceil(inChars / CHARS_PER_TOKEN),
    completion_tokens: Math.ceil(outChars / CHARS_PER_TOKEN),
  }, model, req);
  return s && { ...s, estimated: true };
}

// The `usage` keys a caller may see: OpenAI's, plus `cost` (Platinum's price,
// set below) and `cache_write_tokens` (billed at its own rate). Everything else
// an upstream provider adds (its own cost, account flags, a block named after
// itself) is dropped, whatever it is called.
const USAGE_KEYS = new Set(['prompt_tokens', 'completion_tokens', 'total_tokens', 'prompt_tokens_details', 'completion_tokens_details']);
const USAGE_DETAIL_KEYS: Record<string, Set<string>> = {
  prompt_tokens_details: new Set(['cached_tokens', 'audio_tokens', 'cache_write_tokens']),
  completion_tokens_details: new Set(['reasoning_tokens', 'audio_tokens', 'accepted_prediction_tokens', 'rejected_prediction_tokens']),
};

/** Keeps only the allowed `usage` keys, in place; detail objects keep only their numeric allowed keys. */
function allowListUsage(usage: Record<string, any>): void {
  for (const k of Object.keys(usage)) {
    if (!USAGE_KEYS.has(k)) { delete usage[k]; continue; }
    const allowed = USAGE_DETAIL_KEYS[k];
    if (!allowed) continue;
    const d = usage[k];
    if (!d || typeof d !== 'object' || Array.isArray(d)) { delete usage[k]; continue; }
    for (const dk of Object.keys(d)) if (!allowed.has(dk) || typeof d[dk] !== 'number') delete d[dk];
  }
}

/** Platinum's price on `usage` (`usage.cost`, USD); every key outside the allow-list removed. */
function settleUsage(usage: Record<string, any>, model: InferenceModel, req: UpstreamRequest): Settled | null {
  const tokens = tokenCounts(usage);
  const step = req.step;
  const reported = typeof usage.cost === 'number' ? usage.cost * 1_000_000 : null;
  allowListUsage(usage);
  if (!tokens) return null;
  const charge = costMicros(tokens, model.price);
  usage.cost = Number((charge / 1_000_000).toFixed(9));
  const upstreamCostMicros = 'cost' in step ? costMicros(tokens, step.cost) : reported ?? 0;
  return { tokens, chargeMicros: charge, upstreamCostMicros };
}

/** One response object as the caller sees it: public model id, Platinum price, no upstream identity. */
// Upstream names that must never reach a caller. Platinum Inference is the
// provider; which vendor served a request is internal (logged, never returned).
const UPSTREAM_NAMES = /\b(open ?router|morph(?:llm)?|open ?code(?: zen)?|zen|deep ?infra|fireworks(?:\.ai)?|together(?:\.ai)?|parasail|modal|crusoe|novita|silicon ?flow|inference\.net|near ?ai|prime ?intellect|venice|makora|wafer|cloudflare|z\.ai|zhipu|deepseek platform|groq|inworld|google ?vertex|google ai studio|generativelanguage(?:\.googleapis\.com)?|gemini api|(?:amazon )?bedrock)\b/gi;
const scrubUpstreamNames = (text: string) => text.replace(UPSTREAM_NAMES, 'the provider');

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
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          const reading = pending ?? reader.read();
          pending = reading;
          const idle = new Promise<'idle'>((resolve) => { timer = setTimeout(() => resolve('idle'), streamKeepaliveMs()); });
          const next = await Promise.race([reading, idle]);
          if (next === 'idle') {
            // Between whole events: `push` holds back a partial one in `tail`.
            ctrl.enqueue(enc.encode(': keepalive\n\n'));
            return;
          }
          r = next;
          pending = null;
        } catch (e) {
          report('error');
          ctrl.error(e);
          return;
        } finally {
          clearTimeout(timer);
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
 * — with upstream names scrubbed. Anything else is Platinum's own message, plus
 * the token limit (`unfit`, overLimit) that kept the request off a fallback.
 */
function errorBody(status: number, raw: string, requestError = false, unfit: string | null = null): string {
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
    if (unfit) message += ` Its backup was not used: it takes ${unfit}.`;
  }
  return JSON.stringify({ error: { message, type: status === 429 ? 'rate_limit_error' : requestError ? 'invalid_request_error' : 'upstream_error', code: status } });
}

/**
 * Where a named-model request spends its time before the caller's first byte,
 * in ms from arrival (internal only: logged and stored on inference_requests,
 * never returned). `middleware` covers auth and every /v1 gate.
 */
type Phases = {
  middleware?: number; parse?: number; gate?: number; prep?: number;
  upstreamHeaders?: number; peek?: number; ttft?: number;
};
const round1 = (n: number) => Math.round(n * 10) / 10;

const isObject = (v: unknown) => typeof v === 'object' && v !== null && !Array.isArray(v);

/** Why `messages` is not a well-formed chat history, or null. Entries are never dropped: the caller fixes the request. */
function malformedMessages(messages: unknown): string | null {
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

  // A step the request does not fit is dropped here, not in the loop: the step before it is then the last one.
  let unfit: string | null = null;
  // An operator can send a request to one vendor alone, to prove it before orgs are routed there.
  const pin = auth.role === 'admin' ? c.req.header('x-platinum-upstream') : undefined;
  const steps = pin ? model.chain.filter((s) => s.upstream === pin) : routeOrder(model, session, orgId);
  const requests = steps.map((step) => upstreamRequest(step, payload, session, today))
    .filter((r): r is UpstreamRequest => {
      const why = r && overLimit(r, body);
      if (why) unfit = why;
      return r !== null && !why;
    });
  if (!requests.length) {
    record('unavailable', 503);
    return c.json({ error: { message: `${model.id} is not available right now${unfit ? `: it takes ${unfit}` : ''}`, type: 'upstream_error', code: 'model_unavailable' } }, 503);
  }
  phases.prep = round1(performance.now() - tPrep);
  // Circuit breakers (inferenceBreaker.ts): a step whose breaker is open is
  // skipped. When every step is open the breakers are ignored for this
  // request — they reorder work, they never refuse it.
  const breakersOn = requests.some((r) => breakerState(r.upstream, model.id) !== 'open');
  let last = { status: 502, body: '' };
  let attempts = 0;
  for (let i = 0; i < requests.length; i++) {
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
    const release = () => { slot(); if (!settled) { settled = true; breakerRelease(req.upstream, model.id); } };
    const health = (ok: boolean, reason?: string) => { settled = true; breakerRecord(req.upstream, model.id, ok, reason); };
    attempts += 1;
    const ta = Date.now();
    const fail = (outcome: AttemptOutcome, status?: number) => {
      // A request error (400/413/422) is the caller's: the upstream answered.
      if (outcome === 'status' && status && !FAILOVER_STATUS(status)) health(true);
      else if (!signal.aborted) health(false, status ? `${outcome} ${status}` : outcome);
      release();
      trail.push({ upstream: req.upstream, outcome, ...(status ? { status } : {}), ms: Date.now() - ta });
    };
    let res: Response;
    const lastStep = i === requests.length - 1;
    const waitMs = lastStep ? undefined : headerDeadlineMs(stream, model.failoverAfterMs);
    const headerTimer = waitMs !== undefined ? new AbortController() : null;
    const timer = headerTimer ? setTimeout(() => headerTimer.abort(), waitMs) : undefined;
    const tFetch = performance.now();
    try {
      res = await fetch(req.url, { method: 'POST', headers: req.headers, body: JSON.stringify(req.body),
        signal: headerTimer ? AbortSignal.any([signal, headerTimer.signal]) : signal });
      phases.upstreamHeaders = round1(performance.now() - tFetch);
      noteUpstreamUse(req.upstream);
    } catch (e) {
      if (signal.aborted) {
        fail('unreachable');
        record('aborted', 499);
        return c.json({ error: { message: 'client closed request', code: 499 } }, 499);
      }
      if (headerTimer?.signal.aborted) {
        fail('header_timeout');
        last = { status: 504, body: `no response headers in ${waitMs} ms` };
        console.warn(`[inference] ${model.id} upstream=${req.upstream} header timeout, failing over`);
        continue;
      }
      fail('unreachable');
      last = { status: 502, body: `upstream unreachable: ${(e as Error)?.message ?? e}` };
      console.warn(`[inference] ${model.id} upstream=${req.upstream} unreachable, failing over: ${last.body}`);
      continue;
    } finally {
      clearTimeout(timer);
    }
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      fail('status', res.status);
      // A 400 that names a field the vendor does not take is that vendor's
      // schema, not the caller's request: the next step may take it (Zen
      // refused `reasoning_format` that Morph ignores, 2026-11-12). Only on a
      // step that is not the last; the last step's answer is the caller's.
      if (!lastStep && unsupportedField(res.status, text)) {
        last = { status: res.status, body: text };
        console.warn(`[inference] ${model.id} upstream=${req.upstream} refused a field (${text.replace(/\s+/g, ' ').slice(0, 160)}), failing over`);
        continue;
      }
      if (!FAILOVER_STATUS(res.status)) {
        record('request_error', res.status);
        return new Response(errorBody(res.status, text, true), { status: res.status, headers: { 'content-type': 'application/json' } });
      }
      last = { status: res.status, body: text };
      console.warn(`[inference] ${model.id} upstream=${req.upstream} status=${res.status}, failing over`);
      continue;
    }
    const ct = res.headers.get('content-type') ?? '';
    if (stream && ct.includes('text/event-stream') && res.body) {
      const reader = res.body.getReader() as unknown as Reader;
      const tPeek = performance.now();
      const peek = await peekFirstFrame(reader, signal);
      phases.peek = round1(performance.now() - tPeek);
      if (peek.error) {
        await reader.cancel().catch(() => {});
        fail('error_frame', peek.error.status);
        last = peek.error;
        console.warn(`[inference] ${model.id} upstream=${req.upstream} error frame ${peek.error.status}, failing over`);
        continue;
      }
      const ttftMs = Date.now() - t0;
      health(true);
      phases.ttft = round1(performance.now() - reqStart);
      logPhases(model.id, req.upstream, phases);
      trail.push({ upstream: req.upstream, outcome: 'served', ms: Date.now() - ta });
      const out = relayStream(reader, peek.read, peek.pending, stripUsage, model, req, responseId, promptChars(body),
        (s, how) => { release(); served(req, s, attempts, ttftMs, how); });
      return new Response(out, { status: 200, headers: { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' } });
    }
    const text = await res.text().catch(() => '');
    let j: any;
    try { j = JSON.parse(text); } catch {
      fail('bad_body');
      last = { status: 502, body: text };
      continue;
    }
    if (j?.error && !j?.choices) {
      const status = Number(j.error.code) >= 400 ? Number(j.error.code) : 502;
      fail('status', status);
      last = { status, body: text };
      continue;
    }
    health(true);
    release();
    phases.ttft = round1(performance.now() - reqStart);
    logPhases(model.id, req.upstream, phases);
    trail.push({ upstream: req.upstream, outcome: 'served', ms: Date.now() - ta });
    const s = rewriteObject(j, model, req, responseId)
      ?? estimatedSettle(model, req, promptChars(body),
        (Array.isArray(j?.choices) ? j.choices : []).reduce((n: number, c: any) => n + outputChars(c?.message), 0));
    served(req, s, attempts, Date.now() - t0);
    return c.json(j, 200);
  }
  // 401/402/403/404 from an upstream are Platinum's own credential or balance
  // problems, never the caller's: they surface as 503.
  const status = last.status === 429 ? 429 : last.status >= 500 ? last.status : 503;
  record('failed', status);
  return new Response(errorBody(status, last.body, false, unfit), { status, headers: { 'content-type': 'application/json' } });
}

function logPhases(model: string, upstream: string, p: Phases): void {
  // The proxy's own share of time-to-first-token: everything but the upstream.
  const own = (p.middleware ?? 0) + (p.parse ?? 0) + (p.gate ?? 0) + (p.prep ?? 0);
  console.log(`[inference-timing] model=${model} upstream=${upstream} own=${round1(own)} mw=${p.middleware} parse=${p.parse} `
    + `gate=${p.gate} prep=${p.prep} headers=${p.upstreamHeaders} peek=${p.peek ?? '-'} ttft=${p.ttft}`);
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
  const named = (admin || namedInferenceAllowed(auth.orgId) ? namedInferenceModels() : [])
    .filter((m) => admin || orgMayUseInferenceModel(auth.orgId, m))
    .filter((m) => selfSteps(m.id).length > 0 || vendorSteps(m, auth.orgId).some((s) => s.upstream !== 'self' && upstreamAccess(s.upstream)))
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
    // Listed while either vendor has a key: the other serves it.
    .filter((m) => upstreamAccess(m.upstream) || upstreamAccess(m.fallback.upstream))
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
// upstream, Inworld (STT 1, TTS-2): no chain to fail over to, so an upstream
// error is the caller's answer, scrubbed of the vendor's name like every other.

const modelNotFound = (id: string) =>
  ({ error: { message: `The model ${id.slice(0, 64)} does not exist`, type: 'invalid_request_error', code: 'model_not_found' } });
const badAudioRequest = (message: string) => ({ error: { message, type: 'invalid_request_error', code: 'invalid_request' } });
const AUDIO_TIMEOUT_MS = 60_000;

/** The audio model a request names, if this org may use it; else the refusal to send. */
type Access = { url: string; key: string };

/**
 * Admit an audio request: the model exists for this org, the org may use
 * named inference, its spend allows it, and at least one of the model's two
 * vendors has a key. `access` is the first vendor's, `fallback` the second's;
 * either may be null.
 */
async function admitAudio<K extends AudioModel['kind']>(c: any, auth: AuthCtx, id: unknown, kind: K):
  Promise<{ model: Extract<AudioModel, { kind: K }>; access: Access | null; fallback: Access | null } | Response> {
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
  const fallback = upstreamAccess(model.fallback.upstream);
  if (!access && !fallback) return c.json({ error: { message: `${model.id} is not configured`, type: 'upstream_error', code: 'not_configured' } }, 503);
  if (access) noteUpstreamUse(model.upstream);
  return { model, access, fallback };
}

function meterAudio(auth: AuthCtx, model: AudioModel, quantity: number, upstream: string = model.upstream): void {
  const line: MeterLine = model.kind === 'transcription'
    ? { sizeClass: 'audio_seconds', quantity, unitPriceMicros: model.pricePerHour }
    : { sizeClass: 'tts_mchars', quantity, unitPriceMicros: model.pricePerMillionChars };
  void meterLines(auth.orgId, auth.userId ?? null, model.id, () => [line], { upstream }).catch((e) =>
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

// Inworld STT takes a transcribeConfig part, then the file: the form's
// `prompt` (Whisper's comma-separated vocabulary) becomes `prompts`, its
// `language` the language hint. Built by hand to match Inworld's documented
// form exactly: a JSON part with no filename, then the audio.
const INWORLD_PROMPT_REFUSED = /[^\p{L}\p{N} .,'():!?;-]/gu;
const LANGUAGE_CODE = /^[a-z]{2,3}(-[A-Za-z0-9]{2,8})*$/;

/** Whisper's `prompt` as Inworld `prompts`: one term per comma, only the characters Inworld accepts, at most 100. */
export function inworldPrompts(prompt: unknown): string[] {
  if (typeof prompt !== 'string') return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const part of prompt.split(',')) {
    const term = part.replace(INWORLD_PROMPT_REFUSED, ' ').replace(/\s+/g, ' ').trim().slice(0, 100);
    if (!term || seen.has(term.toLowerCase())) continue;
    seen.add(term.toLowerCase());
    out.push(term);
    if (out.length === 100) break;
  }
  return out;
}

function inworldTranscribeBody(form: FormData, modelId: string): { body: Blob; contentType: string } {
  const language = String(form.get('language') ?? '').trim();
  const prompts = inworldPrompts(form.get('prompt'));
  const config = {
    modelId, audioEncoding: 'AUTO_DETECT', includeWordTimestamps: true,
    ...(LANGUAGE_CODE.test(language) ? { language } : {}),
    ...(prompts.length ? { prompts } : {}),
  };
  const file = form.get('file') as Blob;
  const name = (file instanceof File && file.name ? file.name : 'audio').replace(/["\r\n]/g, '');
  const boundary = `----platinum${crypto.randomUUID().replace(/-/g, '')}`;
  const body = new Blob([
    `--${boundary}\r\nContent-Disposition: form-data; name="transcribeConfig"\r\nContent-Type: application/json\r\n\r\n${JSON.stringify(config)}\r\n`,
    `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${name}"\r\nContent-Type: ${file.type || 'application/octet-stream'}\r\n\r\n`,
    file,
    `\r\n--${boundary}--\r\n`,
  ]);
  return { body, contentType: `multipart/form-data; boundary=${boundary}` };
}

/** Seconds of audio in a RIFF/WAVE file (its data chunk over its byte rate); undefined for anything else. */
export function wavSeconds(buf: Uint8Array): number | undefined {
  const tag = (at: number) => String.fromCharCode(...buf.subarray(at, at + 4));
  if (buf.length < 44 || tag(0) !== 'RIFF' || tag(8) !== 'WAVE') return undefined;
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  const byteRate = view.getUint32(28, true);
  if (!byteRate) return undefined;
  for (let at = 12; at + 8 <= buf.length;) {
    const size = view.getUint32(at + 4, true);
    if (tag(at) === 'data') return Math.min(size, buf.length - at - 8) / byteRate;
    at += 8 + size + (size & 1);
  }
  return undefined;
}

/**
 * Inworld's answer as Whisper's verbose_json: one segment for the whole clip.
 * Inworld reports no per-segment confidence, so the segment carries neutral
 * values (no_speech_prob 0, avg_logprob 0, compression_ratio 1); no speech is
 * an empty transcript and no segment. Duration: what Inworld says it
 * transcribed, else the WAV header, else the last word's end.
 */
function inworldVerbose(j: Record<string, any>, language: string, audio: Uint8Array): Record<string, unknown> {
  const text = String(j.transcription?.transcript ?? '').trim();
  const words = Array.isArray(j.transcription?.wordTimestamps) ? j.transcription.wordTimestamps : [];
  const lastEnd = Number(words[words.length - 1]?.endTimeMs) || 0;
  const reported = Number(j.usage?.transcribedAudioMs);
  const duration = reported > 0 ? reported / 1000 : (wavSeconds(audio) ?? lastEnd / 1000);
  return {
    task: 'transcribe',
    ...(LANGUAGE_CODE.test(language) ? { language } : {}),
    duration,
    text,
    segments: text ? [{ id: 0, seek: 0, start: 0, end: duration, text, tokens: [], temperature: 0,
      avg_logprob: 0, compression_ratio: 1, no_speech_prob: 0 }] : [],
    words: words.map((w: any) => ({ word: String(w.word ?? ''), start: (Number(w.startTimeMs) || 0) / 1000, end: (Number(w.endTimeMs) || 0) / 1000 })),
  };
}

// ── Audio failover ───────────────────────────────────────────────────────────
// Every audio model has two vendors (inferenceModels.ts AudioModel.fallback):
// Inworld, then Google. The second is tried when the first fails before it
// answered: unreachable, a timeout, a failover status (FAILOVER_STATUS), an
// unreadable answer, or a speech stream that ends or errors before its first
// audio. A request error (400/413/422) is the caller's and is answered as is; a
// caller that went away is never failed over. Each request is recorded once in
// inference_requests, like a chat request, so the admin panel and alert-cron
// see audio failures (before 2026-11-11 they left only a log line).

/** One vendor's try at an audio request: served, or the answer the caller would get and whether the next vendor may be tried. */
type AudioTry<T> =
  | { ok: true; value: T; attempt: Attempt }
  | { ok: false; response: Response; failover: boolean; attempt: Attempt };

const audioJsonError = (status: number, raw: string, requestError = false) =>
  new Response(errorBody(status, raw, requestError), { status, headers: { 'content-type': 'application/json' } });

/** A fetch to an audio upstream that threw: a closed caller (499, never failed over), else a timeout or a refused connection (502). */
function audioThrew<T>(c: any, orgId: string, what: string, model: string, upstream: string, ta: number, e: unknown): AudioTry<T> {
  const response = audioFailed(c, orgId, what, model, e);
  const timeout = (e as { name?: string } | null)?.name === 'TimeoutError';
  return { ok: false, response, failover: response.status !== 499,
    attempt: { upstream, outcome: timeout ? 'header_timeout' : 'unreachable', ms: Date.now() - ta } };
}

/**
 * An audio upstream that answered with an error status. A failover status is
 * Platinum's own problem (a dead key, an empty balance, an outage): the caller
 * gets 503, 429 or the 5xx, never the upstream's 401/402/403 as if it were
 * theirs (the chat path's rule). Anything else is the caller's request error.
 */
function audioRefused<T>(orgId: string, what: string, model: string, upstream: string, ta: number, status: number, raw: string): AudioTry<T> {
  noteAudioRefusal(orgId, what, model, status, raw || '(no body)');
  const failover = FAILOVER_STATUS(status);
  const answer = !failover ? status : status === 429 ? 429 : status >= 500 ? status : 503;
  return { ok: false, response: audioJsonError(answer, raw, !failover), failover,
    attempt: { upstream, outcome: 'status', status, ms: Date.now() - ta } };
}

/** An audio upstream that answered 200 with nothing usable. */
function audioUnusable<T>(orgId: string, what: string, model: string, upstream: string, ta: number, why: string,
  outcome: AttemptOutcome = 'bad_body'): AudioTry<T> {
  noteAudioRefusal(orgId, what, model, 200, why);
  return { ok: false, response: audioJsonError(502, ''), failover: true, attempt: { upstream, outcome, ms: Date.now() - ta } };
}

/** The request's one record (inferenceRequests.ts). Audio has no tokens; what the caller paid stands for the upstream cost too. */
function recordAudio(auth: AuthCtx, model: AudioModel, t0: number, trail: Attempt[], status: RequestStatus, httpStatus: number,
  extra: { upstream?: string | null; ttftMs?: number | null; chargeMicros?: number; errorClass?: string | null } = {}): void {
  const charge = extra.chargeMicros ?? 0;
  recordInferenceRequest({
    orgId: auth.orgId, userId: auth.userId ?? null, apiKeyId: auth.apiKeyId ?? null, model: model.id, stream: model.kind === 'speech',
    status, httpStatus, upstream: extra.upstream ?? null, trail, ttftMs: extra.ttftMs ?? null, totalMs: Date.now() - t0,
    inputTokens: 0, cachedInputTokens: 0, outputTokens: 0, estimated: false, chargeMicros: charge, upstreamCostMicros: charge,
    session: '', errorClass: extra.errorClass ?? null,
  });
}

/**
 * The answer when no vendor served: the first vendor's failure, so a caller
 * sees what it saw before there was a fallback (the fallback's own failure is
 * in the log and the trail); the fallback's when it was the only one tried.
 */
function audioGaveUp(tries: Array<AudioTry<unknown>>, model: AudioModel): Response {
  const failed = tries.find((t): t is Extract<AudioTry<unknown>, { ok: false }> => !t.ok);
  return failed?.response ?? audioJsonError(503, `${model.id} is not configured`);
}

const recordStatusOf = (r: Response): RequestStatus => (r.status === 499 ? 'aborted' : r.status >= 400 && r.status < 500 && ![401, 402, 403, 404, 408, 409, 425, 429].includes(r.status) ? 'request_error' : 'failed');

// ── Transcription ──
// Inworld STT 1 first, answered as Whisper's verbose_json (inworldVerbose).
// Google second: gemini-3.5-flash-lite reads the audio and answers a
// structured {speech, transcript, language} (geminiTranscribeBody), so a clip
// with no speech comes back empty instead of invented. `duration` is what is
// billed, whole seconds, at least the model's minimum, whichever vendor
// served. The caller gets the format it asked for, with `usage` on the JSON ones.

const GEMINI_STT_PROMPT = 'Transcribe this audio clip verbatim, in the language spoken. Silence, breathing, background noise, '
  + 'music and unintelligible sound are not speech: answer speech=false and an empty transcript. Never guess words.';
const GEMINI_STT_SCHEMA = {
  type: 'json_schema',
  json_schema: {
    name: 'transcript', strict: true,
    schema: {
      type: 'object', additionalProperties: false, required: ['speech', 'transcript', 'language'],
      properties: {
        speech: { type: 'boolean', description: 'true only if a human voice says intelligible words' },
        transcript: { type: 'string', description: 'the words spoken, verbatim; empty when speech is false' },
        language: { type: 'string', description: 'ISO 639-1 code of the spoken language; empty when speech is false' },
      },
    },
  },
} as const;

/** The container of an audio file, for Gemini's input_audio: wav or mp3 (by magic bytes, then by type), else null. */
export function audioFormatOf(audio: Uint8Array, type = ''): 'wav' | 'mp3' | null {
  const tag = String.fromCharCode(...audio.subarray(0, 4));
  if (tag === 'RIFF' && String.fromCharCode(...audio.subarray(8, 12)) === 'WAVE') return 'wav';
  if (tag.startsWith('ID3') || (audio[0] === 0xff && ((audio[1] ?? 0) & 0xe0) === 0xe0)) return 'mp3';
  if (/wav/i.test(type)) return 'wav';
  if (/mpeg|mp3/i.test(type)) return 'mp3';
  return null;
}

/** The chat request that asks Gemini for a structured transcript: the Whisper form's language and vocabulary become hints. */
export function geminiTranscribeBody(model: string, audio: Uint8Array, format: 'wav' | 'mp3', language: string, prompts: string[]): Record<string, unknown> {
  // The vocabulary is a spelling aid only: given as "words that may occur",
  // Gemini answered "Kortix" to silence, low noise and a 60 Hz hum (2/2 each,
  // 2026-11-11); as a spelling aid, noise and hum came back empty (4/4).
  const hints = [
    LANGUAGE_CODE.test(language) ? `If there is speech, it is most likely in language "${language}".` : '',
    prompts.length ? `Spelling aid, for words you actually hear and only then: ${prompts.join(', ')}. Never output a word from this aid that is not spoken.` : '',
  ].filter(Boolean).join(' ');
  return {
    model, temperature: 0, max_tokens: 8_192, reasoning_effort: 'minimal', response_format: GEMINI_STT_SCHEMA,
    messages: [{ role: 'user', content: [
      { type: 'text', text: hints ? `${GEMINI_STT_PROMPT} ${hints}` : GEMINI_STT_PROMPT },
      { type: 'input_audio', input_audio: { data: Buffer.from(audio).toString('base64'), format } },
    ] }],
  };
}

/**
 * Gemini's structured transcript as Whisper's verbose_json, the shape
 * inworldVerbose gives: one neutral segment, or none when there is no speech.
 * Duration: the WAV header, else an MP3's size at 128 kbit/s. Null when the
 * answer is not the structured transcript.
 */
export function geminiVerbose(content: unknown, language: string, audio: Uint8Array, format: 'wav' | 'mp3'): Record<string, unknown> | null {
  let j: any;
  try { j = typeof content === 'string' ? JSON.parse(content) : null; } catch { return null; }
  if (!j || typeof j !== 'object' || typeof j.speech !== 'boolean') return null;
  const text = j.speech && typeof j.transcript === 'string' ? j.transcript.trim() : '';
  const lang = typeof j.language === 'string' && LANGUAGE_CODE.test(j.language) ? j.language : language;
  const duration = wavSeconds(audio) ?? (format === 'mp3' ? (audio.length * 8) / 128_000 : 0);
  return {
    task: 'transcribe',
    ...(LANGUAGE_CODE.test(lang) ? { language: lang } : {}),
    duration,
    text,
    segments: text ? [{ id: 0, seek: 0, start: 0, end: duration, text, tokens: [], temperature: 0,
      avg_logprob: 0, compression_ratio: 1, no_speech_prob: 0 }] : [],
    words: [],
  };
}

async function inworldTranscribe(c: any, auth: AuthCtx, model: Extract<AudioModel, { kind: 'transcription' }>,
  access: { url: string; key: string }, form: FormData, audio: Uint8Array, language: string): Promise<AudioTry<Record<string, unknown>>> {
  const ta = Date.now();
  const { body, contentType } = inworldTranscribeBody(form, model.model);
  let res: Response;
  try {
    res = await fetch(`${access.url}/stt/v1/transcribe`, {
      method: 'POST', headers: { authorization: upstreamAuth(model.upstream, access.key), 'content-type': contentType }, body,
      signal: AbortSignal.any([c.req.raw.signal, AbortSignal.timeout(AUDIO_TIMEOUT_MS)]),
    });
  } catch (e) {
    return audioThrew(c, auth.orgId, 'transcription', model.id, model.upstream, ta, e);
  }
  let raw: string;
  try { raw = await res.text(); } catch (e) { return audioThrew(c, auth.orgId, 'transcription', model.id, model.upstream, ta, e); }
  if (!res.ok) return audioRefused(auth.orgId, 'transcription', model.id, model.upstream, ta, res.status, raw);
  let j: Record<string, any>;
  try { j = JSON.parse(raw); } catch {
    return audioUnusable(auth.orgId, 'transcription', model.id, model.upstream, ta, `not JSON (${raw.length} bytes)`);
  }
  return { ok: true, value: inworldVerbose(j, language, audio), attempt: { upstream: model.upstream, outcome: 'served', ms: Date.now() - ta } };
}

/**
 * Root mean square of a 16-bit PCM WAV's samples (0-32768), or undefined for
 * anything else. Under SILENT_RMS a clip is silence: Gemini invented a word
 * for digital silence even when asked for a structured answer (1 of 2 tries,
 * 2026-11-11), so a silent clip is answered "no speech" without asking it.
 */
export function wavRms(buf: Uint8Array): number | undefined {
  const tag = (at: number) => String.fromCharCode(...buf.subarray(at, at + 4));
  if (buf.length < 44 || tag(0) !== 'RIFF' || tag(8) !== 'WAVE') return undefined;
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  let pcm16 = false;
  for (let at = 12; at + 8 <= buf.length;) {
    const size = view.getUint32(at + 4, true);
    if (tag(at) === 'fmt ') pcm16 = view.getUint16(at + 8, true) === 1 && view.getUint16(at + 22, true) === 16;
    if (tag(at) === 'data') {
      if (!pcm16) return undefined;
      const end = Math.min(at + 8 + size, buf.length) & ~1;
      let sum = 0;
      let n = 0;
      for (let i = at + 8; i + 1 < end; i += 2) { const v = view.getInt16(i, true); sum += v * v; n += 1; }
      return n ? Math.sqrt(sum / n) : 0;
    }
    at += 8 + size + (size & 1);
  }
  return undefined;
}
/** ≈ -50 dBFS. Speech measured 3,114; a 10x quieter recording of it ~311. */
export const SILENT_RMS = 100;

async function geminiTranscribe(c: any, auth: AuthCtx, model: Extract<AudioModel, { kind: 'transcription' }>,
  access: { url: string; key: string }, form: FormData, audio: Uint8Array, language: string, format: 'wav' | 'mp3'): Promise<AudioTry<Record<string, unknown>>> {
  const ta = Date.now();
  const upstream = model.fallback.upstream;
  const rms = format === 'wav' ? wavRms(audio) : undefined;
  if (rms !== undefined && rms < SILENT_RMS) {
    // Served here, not by a vendor: the trail says so.
    return { ok: true, value: geminiVerbose('{"speech":false,"transcript":"","language":""}', language, audio, format)!,
      attempt: { upstream: 'platinum:silence', outcome: 'served', ms: Date.now() - ta } };
  }
  let res: Response;
  try {
    res = await fetch(`${access.url}/chat/completions`, {
      method: 'POST', headers: { authorization: upstreamAuth(upstream, access.key), 'content-type': 'application/json' },
      body: JSON.stringify(geminiTranscribeBody(model.fallback.model, audio, format, language, inworldPrompts(form.get('prompt')))),
      signal: AbortSignal.any([c.req.raw.signal, AbortSignal.timeout(AUDIO_TIMEOUT_MS)]),
    });
  } catch (e) {
    return audioThrew(c, auth.orgId, 'transcription', model.id, upstream, ta, e);
  }
  let raw: string;
  try { raw = await res.text(); } catch (e) { return audioThrew(c, auth.orgId, 'transcription', model.id, upstream, ta, e); }
  if (!res.ok) return audioRefused(auth.orgId, 'transcription', model.id, upstream, ta, res.status, raw);
  let content: unknown;
  try { content = JSON.parse(raw)?.choices?.[0]?.message?.content; } catch { content = undefined; }
  const verbose = geminiVerbose(content, language, audio, format);
  if (!verbose) return audioUnusable(auth.orgId, 'transcription', model.id, upstream, ta, `no structured transcript (${raw.length} bytes)`);
  return { ok: true, value: verbose, attempt: { upstream, outcome: 'served', ms: Date.now() - ta } };
}

/**
 * A transcription's multipart body, read capped (inferenceAudioMaxBytes) and
 * only after the paid gate: a declared Content-Length over the cap is refused
 * before a byte is buffered, a chunked one once it passes it (413
 * payload_too_large, via apiOnError). Its own function so the raw bytes are
 * garbage once the form is parsed.
 */
async function transcriptionForm(c: any, auth: AuthCtx): Promise<FormData | Response> {
  const refused = await inferencePaidGate(c, auth);
  if (refused) return refused;
  const bytes = await readBytesCapped(c.req.raw, inferenceAudioMaxBytes());
  // `any`: Bun's Response.formData() is typed with undici's FormData, not the global one.
  const parsed: any = new Response(bytes, { headers: { 'content-type': c.req.header('content-type') ?? '' } });
  try { return (await parsed.formData()) as FormData; }
  catch { return c.json(badAudioRequest('expected a multipart/form-data body with `file` and `model`'), 400); }
}

async function transcription(c: any): Promise<Response> {
  const auth = c.get('auth') as AuthCtx;
  const form = await transcriptionForm(c, auth);
  if (form instanceof Response) return form;
  const admitted = await admitAudio(c, auth, form.get('model'), 'transcription');
  if (admitted instanceof Response) return admitted;
  const { model, access, fallback } = admitted;
  const file = form.get('file');
  if (!(file instanceof Blob)) return c.json(badAudioRequest('`file` is required'), 400);
  const wanted = String(form.get('response_format') ?? 'json');
  if (!['json', 'verbose_json', 'text'].includes(wanted)) return c.json(badAudioRequest('response_format must be json, verbose_json or text'), 400);
  const t0 = Date.now();
  const language = String(form.get('language') ?? '').trim();
  const audio = new Uint8Array(await file.arrayBuffer());
  const tries: Array<AudioTry<Record<string, unknown>>> = [];
  if (access) tries.push(await inworldTranscribe(c, auth, model, access, form, audio, language));
  const first = tries[0];
  const format = audioFormatOf(audio, file.type);
  if ((!first || (!first.ok && first.failover)) && fallback && format && !c.req.raw.signal?.aborted) {
    noteUpstreamUse(model.fallback.upstream);
    tries.push(await geminiTranscribe(c, auth, model, fallback, form, audio, language, format));
  }
  const trail = tries.map((t) => t.attempt);
  const won = tries.find((t): t is Extract<AudioTry<Record<string, unknown>>, { ok: true }> => t.ok);
  if (!won) {
    const response = audioGaveUp(tries, model);
    recordAudio(auth, model, t0, trail, recordStatusOf(response), response.status);
    return response;
  }
  const j = won.value;
  const seconds = Math.max(model.minSeconds, Math.ceil(Number(j.duration) || 0));
  meterAudio(auth, model, seconds, won.attempt.upstream);
  const cost = audioCostUsd(model, seconds);
  recordAudio(auth, model, t0, trail, 'served', 200, { upstream: won.attempt.upstream, ttftMs: Date.now() - t0, chargeMicros: cost * 1e6 });
  if (wanted === 'text') return new Response(String(j.text ?? ''), { headers: { 'content-type': 'text/plain; charset=utf-8' } });
  const usage = { type: 'duration', seconds, cost };
  if (wanted === 'json') return c.json({ text: j.text ?? '', usage });
  return c.json({ ...j, usage });
}

// ── Speech ──
// Inworld TTS first. Its stream is lines of JSON carrying base64 audio; the
// caller gets the audio itself, streamed: raw 16-bit PCM (mono, `sample_rate`,
// default 24000) or MP3. Google second: Gemini TTS streams 24 kHz 16-bit mono
// PCM, so only a pcm request at 24000 Hz can fall back (the Kortix voice asks
// exactly that); its voice is the nearest of two Gemini voices by the Inworld
// voice's described gender (geminiVoiceFor). Nothing is answered until the
// first audio has come, so a vendor that fails before it can still be replaced.
// Billed per input character once the first audio has come.
const SPEECH_FORMATS: Record<string, { encoding: string; type: string }> = {
  pcm: { encoding: 'PCM', type: 'audio/pcm' },
  mp3: { encoding: 'MP3', type: 'audio/mpeg' },
};
const SPEECH_MAX_CHARS = 4_096;
const GEMINI_TTS_RATE = 24_000;

/** Audio pulled from an upstream stream, one chunk at a time: undefined at the end; throws on an error frame. */
type AudioChunks = { next: () => Promise<Uint8Array | undefined>; cancel: () => void };

/** Chunks from a stream of text lines, each line parsed by `parse` (undefined: a line without audio). */
function lineChunks(body: ReadableStream<Uint8Array>, parse: (line: string) => Uint8Array | undefined): AudioChunks {
  const reader = body.getReader() as unknown as Reader;
  const dec = new TextDecoder();
  let buf = '';
  let ended = false;
  return {
    async next() {
      for (;;) {
        const i = buf.indexOf('\n');
        if (i >= 0 || ended) {
          const line = (i >= 0 ? buf.slice(0, i) : buf).trim();
          buf = i >= 0 ? buf.slice(i + 1) : '';
          const bytes = line ? parse(line) : undefined;
          if (bytes?.length) return bytes;
          if (i < 0) return undefined;
          continue;
        }
        const { value, done } = await reader.read();
        if (done) { ended = true; continue; }
        buf += dec.decode(value, { stream: true });
      }
    },
    cancel: () => void reader.cancel().catch(() => {}),
  };
}

/** Inworld's stream: lines of JSON, `result.audioContent` base64, or `error`. */
const inworldChunks = (body: ReadableStream<Uint8Array>) => lineChunks(body, (line) => {
  const m = JSON.parse(line) as { result?: { audioContent?: string }; error?: { message?: string } };
  if (m.error) throw new Error(scrubUpstreamNames(m.error.message ?? 'speech failed'));
  return m.result?.audioContent ? new Uint8Array(Buffer.from(m.result.audioContent, 'base64')) : undefined;
});

/** Gemini's stream (server-sent events): `data:` lines carrying candidates[0].content.parts[].inlineData, or `error`. */
const geminiChunks = (body: ReadableStream<Uint8Array>) => lineChunks(body, (line) => {
  if (!line.startsWith('data:')) return undefined;
  const m = JSON.parse(line.slice(5)) as { error?: { message?: string }; candidates?: Array<{ content?: { parts?: Array<{ inlineData?: { data?: string } }> } }> };
  if (m.error) throw new Error(scrubUpstreamNames(m.error.message ?? 'speech failed'));
  const parts = (m.candidates?.[0]?.content?.parts ?? []).map((p) => p.inlineData?.data).filter((d): d is string => typeof d === 'string' && d.length > 0);
  return parts.length ? new Uint8Array(Buffer.concat(parts.map((d) => Buffer.from(d, 'base64')))) : undefined;
});

// The Inworld catalog's described gender per voice id, learned from every
// catalog read (GET /audio/voices, and a refresh at most every 6 h on speech).
// It picks the fallback's Gemini voice; while unknown, the female one (the
// Kortix voice's default, Ashley, is female).
const voiceGender = new Map<string, 'male' | 'female'>();
let voiceGenderAt = 0;
const VOICE_GENDER_REFRESH_MS = 6 * 60 * 60_000;
const GEMINI_VOICE = { female: 'Kore', male: 'Puck' } as const;

export function rememberVoiceGenders(voices: Array<Record<string, any>> | undefined): void {
  for (const v of voices ?? []) {
    if (typeof v?.voiceId !== 'string') continue;
    const about = `${v.description ?? ''}`.toLowerCase();
    const gender = /\b(female|woman|girl)\b/.test(about) ? 'female' : /\b(male|man|boy)\b/.test(about) ? 'male' : null;
    if (gender) voiceGender.set(v.voiceId.toLowerCase(), gender);
  }
  if (voices?.length) voiceGenderAt = Date.now();
}

/** The Gemini voice that stands in for an Inworld voice: Puck for a voice the catalog describes as male, else Kore. */
export const geminiVoiceFor = (inworldVoice: string): string => GEMINI_VOICE[voiceGender.get(inworldVoice.trim().toLowerCase()) ?? 'female'];

function refreshVoiceGenders(access: { url: string; key: string }): void {
  if (Date.now() - voiceGenderAt < VOICE_GENDER_REFRESH_MS) return;
  voiceGenderAt = Date.now();
  void fetch(`${access.url}/tts/v1/voices`, { headers: { authorization: upstreamAuth('inworld', access.key) }, signal: AbortSignal.timeout(10_000) })
    .then(async (r) => (r.ok ? rememberVoiceGenders(((await r.json()) as { voices?: Array<Record<string, any>> }).voices) : undefined))
    .catch(() => { voiceGenderAt = 0; });
}

type SpeechAsk = { input: string; voice: string; format: { encoding: string; type: string }; rate: number; speed: number };

/** First audio from a stream, or why there is none. */
async function firstAudio(c: any, orgId: string, model: string, upstream: string, ta: number, chunks: AudioChunks):
  Promise<AudioTry<{ first: Uint8Array; chunks: AudioChunks }>> {
  try {
    const first = await chunks.next();
    if (first?.length) return { ok: true, value: { first, chunks }, attempt: { upstream, outcome: 'served', ms: Date.now() - ta } };
    chunks.cancel();
    return audioUnusable(orgId, 'speech', model, upstream, ta, 'stream ended before any audio');
  } catch (e) {
    chunks.cancel();
    if (c.req.raw.signal?.aborted) return audioThrew(c, orgId, 'speech', model, upstream, ta, e);
    return audioUnusable(orgId, 'speech', model, upstream, ta, `error before any audio: ${(e as Error)?.message ?? e}`, 'error_frame');
  }
}

async function inworldSpeech(c: any, auth: AuthCtx, model: Extract<AudioModel, { kind: 'speech' }>, access: { url: string; key: string },
  ask: SpeechAsk): Promise<AudioTry<{ first: Uint8Array; chunks: AudioChunks }>> {
  const ta = Date.now();
  let res: Response;
  try {
    res = await fetch(`${access.url}/tts/v1/voice:stream`, {
      method: 'POST',
      headers: { authorization: upstreamAuth(model.upstream, access.key), 'content-type': 'application/json' },
      body: JSON.stringify({
        text: ask.input, voiceId: ask.voice, modelId: model.model,
        audioConfig: { audioEncoding: ask.format.encoding, sampleRateHertz: ask.rate, ...(ask.speed !== 1 ? { speakingRate: ask.speed } : {}) },
      }),
      signal: AbortSignal.any([c.req.raw.signal, AbortSignal.timeout(AUDIO_TIMEOUT_MS)]),
    });
  } catch (e) {
    return audioThrew(c, auth.orgId, 'speech', model.id, model.upstream, ta, e);
  }
  if (!res.ok || !res.body) {
    const raw = await res.text().catch(() => '');
    if (res.ok) return audioUnusable(auth.orgId, 'speech', model.id, model.upstream, ta, 'no body');
    return audioRefused(auth.orgId, 'speech', model.id, model.upstream, ta, res.status, raw);
  }
  return firstAudio(c, auth.orgId, model.id, model.upstream, ta, inworldChunks(res.body));
}

async function geminiSpeech(c: any, auth: AuthCtx, model: Extract<AudioModel, { kind: 'speech' }>, access: { url: string; key: string },
  ask: SpeechAsk): Promise<AudioTry<{ first: Uint8Array; chunks: AudioChunks }>> {
  const ta = Date.now();
  const upstream = model.fallback.upstream;
  // The native API (the OpenAI-compatible one has no speech): the configured base without its /openai suffix.
  const base = access.url.replace(/\/openai$/, '');
  let res: Response;
  try {
    res = await fetch(`${base}/models/${encodeURIComponent(model.fallback.model)}:streamGenerateContent?alt=sse`, {
      method: 'POST',
      headers: { 'x-goog-api-key': access.key, 'content-type': 'application/json' },
      body: JSON.stringify({
        contents: [{ role: 'user', parts: [{ text: ask.input }] }],
        generationConfig: { responseModalities: ['AUDIO'], speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: geminiVoiceFor(ask.voice) } } } },
      }),
      signal: AbortSignal.any([c.req.raw.signal, AbortSignal.timeout(AUDIO_TIMEOUT_MS)]),
    });
  } catch (e) {
    return audioThrew(c, auth.orgId, 'speech', model.id, upstream, ta, e);
  }
  if (!res.ok || !res.body) {
    const raw = await res.text().catch(() => '');
    if (res.ok) return audioUnusable(auth.orgId, 'speech', model.id, upstream, ta, 'no body');
    return audioRefused(auth.orgId, 'speech', model.id, upstream, ta, res.status, raw);
  }
  return firstAudio(c, auth.orgId, model.id, upstream, ta, geminiChunks(res.body));
}

async function speech(c: any): Promise<Response> {
  const auth = c.get('auth') as AuthCtx;
  const refused = await inferencePaidGate(c, auth);
  if (refused) return refused;
  const text = new TextDecoder().decode(await readBytesCapped(c.req.raw, inferenceJsonMaxBytes()));
  let body: Record<string, any>;
  try { body = JSON.parse(text); } catch { return c.json(badAudioRequest('expected a JSON body'), 400); }
  const admitted = await admitAudio(c, auth, body?.model, 'speech');
  if (admitted instanceof Response) return admitted;
  const { model, access, fallback } = admitted;
  const input = typeof body.input === 'string' ? body.input : '';
  if (!input.trim() || input.length > SPEECH_MAX_CHARS) return c.json(badAudioRequest(`input must be 1-${SPEECH_MAX_CHARS} characters`), 400);
  if (typeof body.voice !== 'string' || !body.voice.trim()) return c.json(badAudioRequest('voice is required'), 400);
  const format = SPEECH_FORMATS[String(body.response_format ?? 'pcm')];
  if (!format) return c.json(badAudioRequest('response_format must be pcm or mp3'), 400);
  const rate = Number(body.sample_rate ?? 24_000);
  if (!Number.isInteger(rate) || rate < 8_000 || rate > 48_000) return c.json(badAudioRequest('sample_rate must be 8000-48000'), 400);
  const speed = body.speed === undefined ? 1 : Number(body.speed);
  if (!(speed >= 0.5 && speed <= 1.5)) return c.json(badAudioRequest('speed must be 0.5-1.5'), 400);
  const ask: SpeechAsk = { input, voice: body.voice.trim(), format, rate, speed };
  const canFallBack = Boolean(fallback) && format.encoding === 'PCM' && rate === GEMINI_TTS_RATE;
  if (!access && !canFallBack) return audioJsonError(503, `${model.id} is not configured for this format`);
  const t0 = Date.now();
  const tries: Array<AudioTry<{ first: Uint8Array; chunks: AudioChunks }>> = [];
  if (access) {
    refreshVoiceGenders(access);
    tries.push(await inworldSpeech(c, auth, model, access, ask));
  }
  const first = tries[0];
  if ((!first || (!first.ok && first.failover)) && canFallBack && fallback && !c.req.raw.signal?.aborted) {
    noteUpstreamUse(model.fallback.upstream);
    tries.push(await geminiSpeech(c, auth, model, fallback, ask));
  }
  const trail = tries.map((t) => t.attempt);
  const won = tries.find((t): t is Extract<AudioTry<{ first: Uint8Array; chunks: AudioChunks }>, { ok: true }> => t.ok);
  if (!won) {
    const response = audioGaveUp(tries, model);
    recordAudio(auth, model, t0, trail, recordStatusOf(response), response.status);
    return response;
  }
  const upstream = won.attempt.upstream;
  const ttftMs = Date.now() - t0;
  meterAudio(auth, model, input.length, upstream);
  const cost = audioCostUsd(model, input.length);
  const { first: firstChunk, chunks } = won.value;
  let finished = false;
  const finish = (how: 'done' | 'error' | 'cancel') => {
    if (finished) return;
    finished = true;
    recordAudio(auth, model, t0, trail, how === 'cancel' ? 'aborted' : 'served', 200,
      { upstream, ttftMs, chargeMicros: cost * 1e6, errorClass: how === 'error' ? 'stream_error' : null });
  };
  const audio = new ReadableStream<Uint8Array>({
    start(ctl) { ctl.enqueue(firstChunk); },
    async pull(ctl) {
      try {
        const bytes = await chunks.next();
        if (bytes?.length) return ctl.enqueue(bytes);
        finish('done');
        ctl.close();
      } catch (e) {
        finish('error');
        ctl.error(e);
      }
    },
    cancel: () => { finish('cancel'); chunks.cancel(); },
  });
  return new Response(audio, { headers: {
    'content-type': format.type, 'x-platinum-cost': String(cost),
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
  rememberVoiceGenders(j.voices);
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
    const method = c.req.method;
    const tEntry = performance.now();
    // The body, read ONCE: after the paid gate, capped (inferenceJsonMaxBytes:
    // 413 payload_too_large past it, via apiOnError), and handed on as bytes to
    // both the named-model parse and the passthrough. It used to be cloned,
    // parsed whole and then read again for the passthrough, uncapped, before
    // any gate: up to 128 MiB, three times over, from an org about to get a 402.
    let raw: Uint8Array | undefined;
    let parsedBody: { value: unknown } | undefined;
    let paidMs = 0;
    if (method !== 'GET' && method !== 'HEAD') {
      const refused = await inferencePaidGate(c, auth);
      if (refused) return refused;
      paidMs = performance.now() - tEntry;
      raw = await readBytesCapped(c.req.raw, inferenceJsonMaxBytes());
    }
    if (method === 'POST' && c.req.path.endsWith('/chat/completions')) {
      const phases: Phases = { middleware: round1(tEntry - ((c as any).get('reqStart') ?? tEntry)) };
      let parsed: any = null;
      try { parsed = JSON.parse(new TextDecoder().decode(raw)); } catch { /* not JSON: the box answers it */ }
      parsedBody = { value: parsed };
      phases.parse = round1(performance.now() - tEntry - paidMs);
      const tGate = performance.now() - paidMs;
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

    if (method !== 'GET' && method !== 'HEAD') {
      const blocked = await inferenceSpendGate(c, auth,
        price(K.INPUT_TOKENS_PRICE) > 0 || price(K.OUTPUT_TOKENS_PRICE) > 0);
      if (blocked) return blocked;
    }
    const { body, stripUsage } = requestStreamUsage(raw, parsedBody);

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
