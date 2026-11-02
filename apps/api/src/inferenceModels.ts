import { createHmac } from 'node:crypto';

// The models /v1/inference serves by name, and the upstream chain behind each.
//
// A caller names a model ("deepseek-v4.1-flash"); Platinum picks the upstream.
// Each model lists its upstreams in order. The router (api/inference.ts) tries
// them in that order and moves to the next one on a network error, a retryable
// HTTP status, or an error frame before the first token. The caller always sees
// the public model id and Platinum's own price, never the upstream's.
//
// One fixed price per model, whichever upstream serves the request: the model
// maker's standard list price (no peak/off-peak split), with zero data
// retention guaranteed (owner's call, 2026-10-21). What each upstream actually cost is recorded per request
// (upstreamCostMicros). Prices are µ$ per 1M tokens (whole numbers). Billing
// rows carry them under the *_mtok size classes, whose divisor is 1M
// (usageSource.ts USAGE_DIVISORS).
//
// Data protection: every upstream here is zero-data-retention. OpenRouter is
// confined to an explicit endpoint pool (`only`, `zdr`, `data_collection:
// 'deny'`), and a pool member is used only from the day its host may receive
// customer data (`from`, the end of the 30-day subprocessor notice plus 7 days
// to ship). A host with no notice is not in the pool at all.

/** µ$ per 1M tokens. `cachedInput` applies to prompt tokens the upstream served from its cache. */
export type TokenPrice = { input: number; cachedInput: number; output: number };

export type UpstreamName = 'morph' | 'zen' | 'openrouter';

/**
 * Our own inference (a GPU box serving an OpenAI-compatible API), configured,
 * not coded: PT_INFERENCE_SELF_UPSTREAMS (see selfUpstreams). `capacity` is the
 * concurrent requests ONE control-plane node may send it; `cost` is what a
 * token costs us there (amortized GPU cost, USD per 1M; default 0).
 */
export type SelfStep = {
  upstream: 'self'; name: string; url: string; key: string; model: string; capacity: number; cost: TokenPrice;
};

export type ChainStep =
  | SelfStep
  /** Morph direct. `cost` is what Morph charges; it bills from this table. */
  | { upstream: 'morph'; model: string; cost: TokenPrice }
  /** OpenCode Zen. Serves the public id unchanged; reports no cost. */
  | { upstream: 'zen'; cost: TokenPrice }
  /** OpenRouter, confined to `pool`. Reports its own `usage.cost`. */
  | {
    upstream: 'openrouter';
    model: string;
    pool: ReadonlyArray<{ tag: string; from?: string }>;
    maxPrice: { prompt: number; completion: number };
  };

export type InferenceModel = {
  id: string;
  name: string;
  contextLength: number;
  maxOutputTokens: number;
  /** Reads images in user messages. */
  vision: boolean;
  /** `reasoning_effort` values the model accepts, in order. Empty: no effort control. */
  reasoningEfforts: readonly string[];
  price: TokenPrice;
  chain: readonly ChainStep[];
};

const USD = (perMillion: number) => Math.round(perMillion * 1_000_000);
const price = (input: number, cachedInput: number, output: number): TokenPrice =>
  ({ input: USD(input), cachedInput: USD(cachedInput), output: USD(output) });

// Subprocessor notice for the hosts added 2026-10-18 (Deep Infra, Together,
// Parasail, Modal): 2026-10-18 + 30 + 7 days.
const NOTICE_2026_10_18 = '2026-11-24';

// Listed in order of preference: a caller with no default takes the first.
export const INFERENCE_MODELS: readonly InferenceModel[] = [
  {
    id: 'deepseek-v4.1-flash',
    name: 'DeepSeek V4.1 Flash',
    contextLength: 1_000_000,
    maxOutputTokens: 65_536,
    vision: true,
    reasoningEfforts: ['none', 'low', 'high', 'max'],
    price: price(0.3, 0.006, 1.2),
    chain: [
      { upstream: 'morph', model: 'morph-dsv41flash-1017', cost: price(0.15, 0.003, 0.6) },
      // Zen's public price (opencode.ai/docs/zen, 2026-10-21).
      { upstream: 'zen', cost: price(0.3, 0.006, 1.2) },
      {
        upstream: 'openrouter',
        model: 'deepseek/deepseek-v4.1-flash-1017',
        pool: [
          { tag: 'deepinfra/fp8', from: NOTICE_2026_10_18 },
          { tag: 'deepinfra/fp8/priority', from: NOTICE_2026_10_18 },
        ],
        maxPrice: { prompt: 0.3, completion: 1.2 },
      },
    ],
  },
  {
    id: 'glm-5.3-flash',
    name: 'GLM 5.3 Flash',
    contextLength: 1_000_000,
    maxOutputTokens: 65_536,
    vision: true,
    // `none` returns 400 upstream, so GLM has no off switch.
    reasoningEfforts: ['low', 'high', 'max'],
    price: price(0.15, 0.03, 0.5),
    // Zen first (benchmark 2026-10-22, docs/internal/inference-benchmarks-2026-10-22.md):
    // Morph's GLM spent the whole 1,000-token budget reasoning on a short task
    // (0/6 answered) and fell to 27 tok/s at 32 concurrent; Zen held 154 tok/s.
    // Zen's price equals ours, so Zen-served GLM is margin-neutral by design.
    chain: [
      // Zen's public price (opencode.ai/docs/zen, 2026-10-21).
      { upstream: 'zen', cost: price(0.15, 0.03, 0.5) },
      { upstream: 'morph', model: 'morph-glm53flash', cost: price(0.1, 0.02, 0.35) },
      {
        upstream: 'openrouter',
        model: 'z-ai/glm-5.3-flash',
        pool: [
          // Full-precision endpoints only: no fp4 quantization. `fireworks`
          // (global) answered 429 to 8/8 on 2026-10-22; `fireworks/us` held.
          { tag: 'fireworks/us' },
          { tag: 'together', from: NOTICE_2026_10_18 },
        ],
        // fireworks/us lists 0.225 / 0.75: the last fallback may cost more than
        // the sell price, so availability beats margin on this step.
        maxPrice: { prompt: 0.25, completion: 0.8 },
      },
    ],
  },
];

const BY_ID = new Map(INFERENCE_MODELS.map((m) => [m.id, m] as const));

export function inferenceModel(id: unknown): InferenceModel | undefined {
  return typeof id === 'string' ? BY_ID.get(id) : undefined;
}

const UPSTREAM_DEFAULT_URL: Record<UpstreamName, string> = {
  morph: 'https://api.morphllm.com/v1',
  zen: 'https://opencode.ai/zen/v1',
  openrouter: 'https://openrouter.ai/api/v1',
};

/** Base URL + key of an upstream. Read per request, so a key rotation needs no restart. */
export function upstreamAccess(name: UpstreamName): { url: string; key: string } | null {
  const env = `PT_INFERENCE_${name.toUpperCase()}`;
  const key = process.env[`${env}_API_KEY`] ?? '';
  if (!key) return null;
  const url = (process.env[`${env}_URL`] || UPSTREAM_DEFAULT_URL[name]).replace(/\/+$/, '');
  return { url, key };
}

// OpenRouter extensions a strict OpenAI-schema upstream (OpenCode Zen) answers
// with 400 "Extra inputs are not permitted".
const NON_OPENAI_BODY_FIELDS = ['reasoning', 'usage', 'provider', 'transforms', 'verbosity', 'modalities', 'safety_identifier'];

/** A request body Zen accepts: OpenAI fields only, prior reasoning as `reasoning_content`. */
export function toStrictChat(body: Record<string, any>): Record<string, unknown> {
  const out = { ...body };
  if (out.reasoning_effort === undefined && typeof out.reasoning?.effort === 'string') out.reasoning_effort = out.reasoning.effort;
  for (const field of NON_OPENAI_BODY_FIELDS) delete out[field];
  if (!Array.isArray(out.messages)) return out;
  out.messages = out.messages.map((original: Record<string, any>) => {
    // The route rejects non-object messages (malformedMessages); an internal caller gets them back untouched.
    if (typeof original !== 'object' || original === null) return original;
    const { reasoning, reasoning_details, annotations, ...message } = original;
    const details = Array.isArray(reasoning_details) ? reasoning_details.map((d) => d?.text ?? '').join('') : '';
    const prior = details || (typeof reasoning === 'string' ? reasoning : '');
    if (message.reasoning_content === undefined && prior) message.reasoning_content = prior;
    if (Array.isArray(message.content)) message.content = message.content.map((part: any) => (typeof part === 'object' && part !== null ? (({ cache_control, ...rest }) => rest)(part) : part));
    return message;
  });
  return out;
}

/**
 * `upstream` is the label metrics and logs use: 'morph' | 'zen' | 'openrouter'
 * | 'self:<name>'. Internal only: no caller ever sees it.
 */
export type UpstreamRequest = {
  upstream: string; step: ChainStep; capacity?: number;
  url: string; headers: Record<string, string>; body: Record<string, unknown>;
};

export const stepLabel = (step: ChainStep) => (step.upstream === 'self' ? `self:${step.name}` : step.upstream);

type SelfConfig = {
  name: string; url: string; key?: string; capacity: number;
  /** Public model id → the id the box serves it under. */
  models: Record<string, string>;
  /** Public model id → USD per 1M tokens it costs us on this box. */
  cost?: Record<string, { input?: number; cachedInput?: number; output?: number }>;
};

let selfCache: { raw: string; parsed: SelfConfig[] } | null = null;
/**
 * Our own GPU boxes, from PT_INFERENCE_SELF_UPSTREAMS (a JSON array of
 * SelfConfig; the dotenvx profile holds it, keys included). Re-read when the
 * value changes. A malformed value serves nothing from our boxes (logged) and
 * the vendor chain carries everything.
 */
export function selfUpstreams(): SelfConfig[] {
  const raw = process.env.PT_INFERENCE_SELF_UPSTREAMS ?? '';
  if (selfCache?.raw === raw) return selfCache.parsed;
  let parsed: SelfConfig[] = [];
  if (raw.trim()) {
    try {
      const list = JSON.parse(raw);
      if (!Array.isArray(list)) throw new Error('not an array');
      parsed = list.filter((b: any) => b && typeof b.name === 'string' && typeof b.url === 'string'
        && Number(b.capacity) > 0 && b.models && typeof b.models === 'object');
    } catch (e) {
      console.error(`[inference] PT_INFERENCE_SELF_UPSTREAMS is not valid (${(e as Error).message}); own GPUs serve nothing`);
    }
  }
  selfCache = { raw, parsed };
  return parsed;
}

/** The own-GPU steps that serve `modelId`. */
export function selfSteps(modelId: string): SelfStep[] {
  return selfUpstreams().filter((b) => typeof b.models[modelId] === 'string').map((b) => {
    const c = b.cost?.[modelId] ?? {};
    return {
      upstream: 'self', name: b.name, url: b.url.replace(/\/+$/, ''), key: b.key ?? '', model: b.models[modelId]!,
      capacity: Math.floor(Number(b.capacity)), cost: price(c.input ?? 0, c.cachedInput ?? 0, c.output ?? 0),
    };
  });
}

// ── Capacity: in-flight requests per upstream, on THIS control-plane node ──
// Every node keeps its own count; capacity is configured per node, so a box
// serving N nodes sees at most N × capacity concurrent requests. Peak is kept
// since process start for the admin capacity panel.
type Load = { inFlight: number; peak: number; capacity: number | null };
const loads = new Map<string, Load>();
const load = (label: string) => {
  let l = loads.get(label);
  if (!l) { l = { inFlight: 0, peak: 0, capacity: null }; loads.set(label, l); }
  return l;
};
/**
 * Take one in-flight slot on `label`. Returns the release function, or null
 * when the upstream is at its capacity (the request spills to the next step).
 */
export function acquireSlot(label: string, capacity?: number): (() => void) | null {
  const l = load(label);
  if (capacity !== undefined) l.capacity = capacity;
  if (capacity !== undefined && l.inFlight >= capacity) return null;
  l.inFlight += 1;
  l.peak = Math.max(l.peak, l.inFlight);
  let released = false;
  return () => { if (!released) { released = true; l.inFlight = Math.max(0, l.inFlight - 1); } };
}
export function capacitySnapshot(): Array<{ upstream: string } & Load> {
  return [...loads].map(([upstream, l]) => ({ upstream, ...l }));
}
export function __resetCapacityForTest(): void { loads.clear(); selfCache = null; }

// Derive the upstream prompt-cache / affinity session id, SERVER-SIDE.
//
// The client's `x-platinum-session` (api/inference.ts) rides unverified from
// the tenant. Forwarded verbatim it became the upstream prompt-cache key
// (`x-opencode-session` on Zen, upstreamRequest below) AND the affinity key —
// so one tenant could set another org's session id, colliding on the shared
// upstream account's prompt cache (a weak cross-tenant cost/timing side channel
// and a cache-poison nuisance) and steering a conversation onto a chosen box.
// Deriving it as HMAC(serverKey, orgId + ':' + clientSession) keeps it
// deterministic per (org, client session) — a conversation still pins to one
// box and keeps its upstream cache warm (locality) — while making it
// impossible to forge or to collide across orgs: the orgId comes from the
// authenticated credential, never the request, and the HMAC also hides the raw
// client session from the shared upstream vendor. Same root-secret +
// domain-separation discipline as workerStorage.ts, so every CP node in the
// fleet derives the same value (a cache hit does not depend on which node ran).
const DEV_SESSION_ROOT = 'dev-inference-session-root-change-in-production';
function inferenceSessionKey(): Buffer {
  const s = process.env.PT_BAUTH_SECRET;
  if (s) return createHmac('sha256', s).update('platinum/inference-session/v1').digest();
  if (process.env.PT_PRODUCTION === '1') throw new Error('PT_BAUTH_SECRET is required to derive inference session keys');
  return createHmac('sha256', DEV_SESSION_ROOT).update('platinum/inference-session/v1').digest();
}
export function upstreamSession(orgId: string, clientSession: string): string {
  return createHmac('sha256', inferenceSessionKey()).update(`${orgId}:${clientSession}`).digest('hex').slice(0, 32);
}

/** Rendezvous hash: a stable preference of `session` over upstream names. */
function affinity(session: string, name: string): number {
  let h = 2166136261;
  for (const ch of `${session}|${name}`) { h ^= ch.charCodeAt(0); h = Math.imul(h, 16777619); }
  return h >>> 0;
}

/**
 * The order a request tries its upstreams in. "Fill first": our own GPUs with
 * a free slot on this node come first — so they run full whenever there is
 * traffic — ordered by the conversation's affinity (one conversation keeps
 * landing on the same box, which keeps its prompt cache warm). A full box is
 * skipped and the request starts at the vendor chain. Every request keeps the
 * whole vendor chain behind it as fallback. With no own GPU configured the
 * order is exactly the model's chain.
 */
export function routeOrder(model: InferenceModel, session: string): ChainStep[] {
  const free = selfSteps(model.id)
    .filter((s) => load(stepLabel(s)).inFlight < s.capacity)
    .sort((a, b) => affinity(session, b.name) - affinity(session, a.name));
  return [...free, ...model.chain];
}

/**
 * The request one chain step sends, or null when the step cannot serve now (no
 * key configured, or no pool member cleared on `today`). `session` is the
 * caller's conversation id: Zen requires it and caches prompts by it.
 */
export function upstreamRequest(
  step: ChainStep, body: Record<string, unknown>, session: string, today: string,
): UpstreamRequest | null {
  if (step.upstream === 'self') {
    const headers: Record<string, string> = { 'content-type': 'application/json' };
    if (step.key) headers.authorization = `Bearer ${step.key}`;
    return { upstream: stepLabel(step), step, capacity: step.capacity, url: `${step.url}/chat/completions`, headers, body: { ...body, model: step.model } };
  }
  const access = upstreamAccess(step.upstream);
  if (!access) return null;
  const headers: Record<string, string> = { 'content-type': 'application/json', authorization: `Bearer ${access.key}` };
  const url = `${access.url}/chat/completions`;
  switch (step.upstream) {
    case 'morph':
      return { upstream: 'morph', step, url, headers, body: { ...body, model: step.model } };
    case 'zen':
      return {
        upstream: 'zen', step, url,
        headers: { ...headers, 'x-opencode-session': session, 'user-agent': 'Platinum (https://platinum.dev)' },
        body: toStrictChat(body),
      };
    case 'openrouter': {
      const only = step.pool.filter((p) => !p.from || p.from <= today).map((p) => p.tag);
      if (!only.length) return null;
      return {
        upstream: 'openrouter', step, url,
        headers: { ...headers, 'x-title': 'Platinum', 'http-referer': 'https://platinum.dev' },
        body: {
          ...body,
          model: step.model,
          provider: { only, allow_fallbacks: true, zdr: true, data_collection: 'deny', max_price: step.maxPrice },
        },
      };
    }
  }
}

/** What one request's usage costs at `p`, in µ$ (fractional; the meter rounds per row). */
export type TokenCounts = { input: number; cachedInput: number; output: number };

export function tokenCounts(usage: unknown): TokenCounts | null {
  const u = usage as Record<string, any> | null | undefined;
  if (!u || typeof u !== 'object') return null;
  const n = (v: unknown) => Math.max(0, Math.floor(Number(v ?? 0)) || 0);
  const prompt = n(u.prompt_tokens);
  const output = n(u.completion_tokens);
  // OpenAI style first, then DeepSeek's own field.
  const cached = Math.min(prompt, n(u.prompt_tokens_details?.cached_tokens ?? u.prompt_cache_hit_tokens));
  if (!prompt && !output) return null;
  return { input: prompt - cached, cachedInput: cached, output };
}

export function costMicros(t: TokenCounts, p: TokenPrice): number {
  return (t.input * p.input + t.cachedInput * p.cachedInput + t.output * p.output) / 1_000_000;
}
