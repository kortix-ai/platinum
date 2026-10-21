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

export type ChainStep =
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
    chain: [
      { upstream: 'morph', model: 'morph-glm53flash', cost: price(0.1, 0.02, 0.35) },
      // Zen's public price (opencode.ai/docs/zen, 2026-10-21).
      { upstream: 'zen', cost: price(0.15, 0.03, 0.5) },
      {
        upstream: 'openrouter',
        model: 'z-ai/glm-5.3-flash',
        pool: [
          // Full-precision endpoints only: no fp4 quantization.
          { tag: 'fireworks' },
          { tag: 'together', from: NOTICE_2026_10_18 },
        ],
        maxPrice: { prompt: 0.15, completion: 0.5 },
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
  out.messages = out.messages.map(({ reasoning, reasoning_details, annotations, ...message }: Record<string, any>) => {
    const details = Array.isArray(reasoning_details) ? reasoning_details.map((d) => d?.text ?? '').join('') : '';
    const prior = details || (typeof reasoning === 'string' ? reasoning : '');
    if (message.reasoning_content === undefined && prior) message.reasoning_content = prior;
    if (Array.isArray(message.content)) message.content = message.content.map(({ cache_control, ...part }: Record<string, unknown>) => part);
    return message;
  });
  return out;
}

export type UpstreamRequest = { upstream: UpstreamName; url: string; headers: Record<string, string>; body: Record<string, unknown> };

/**
 * The request one chain step sends, or null when the step cannot serve now (no
 * key configured, or no pool member cleared on `today`). `session` is the
 * caller's conversation id: Zen requires it and caches prompts by it.
 */
export function upstreamRequest(
  step: ChainStep, body: Record<string, unknown>, session: string, today: string,
): UpstreamRequest | null {
  const access = upstreamAccess(step.upstream);
  if (!access) return null;
  const headers: Record<string, string> = { 'content-type': 'application/json', authorization: `Bearer ${access.key}` };
  const url = `${access.url}/chat/completions`;
  switch (step.upstream) {
    case 'morph':
      return { upstream: 'morph', url, headers, body: { ...body, model: step.model } };
    case 'zen':
      return {
        upstream: 'zen', url,
        headers: { ...headers, 'x-opencode-session': session, 'user-agent': 'Platinum (https://platinum.dev)' },
        body: toStrictChat(body),
      };
    case 'openrouter': {
      const only = step.pool.filter((p) => !p.from || p.from <= today).map((p) => p.tag);
      if (!only.length) return null;
      return {
        upstream: 'openrouter', url,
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
