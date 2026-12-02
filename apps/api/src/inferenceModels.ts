import { createHmac } from 'node:crypto';
import { cfgJson, cfgString } from './config';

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

/**
 * µ$ per 1M tokens. `cachedInput` applies to prompt tokens the upstream served
 * from its cache; `cacheWrite`, when set, to prompt tokens it wrote to its
 * cache (Bedrock bills them above `input`).
 */
type TokenPrice = { input: number; cachedInput: number; output: number; cacheWrite?: number };

export type UpstreamName = 'morph' | 'zen' | 'openrouter' | 'groq' | 'inworld' | 'google' | 'bedrock';

/**
 * Our own inference (a GPU box serving an OpenAI-compatible API), configured,
 * not coded: PT_INFERENCE_SELF_UPSTREAMS (see selfUpstreams). `capacity` is the
 * concurrent requests ONE control-plane node may send it; `cost` is what a
 * token costs us there (amortized GPU cost, USD per 1M; default 0).
 */
type SelfStep = {
  upstream: 'self'; name: string; url: string; key: string; model: string; capacity: number; cost: TokenPrice;
};

type ChainStep =
  | SelfStep
  /**
   * Morph direct. `cost` is what Morph charges; it bills from this table.
   * `reasoningEffort` pins the effort sent upstream, whatever the caller asked.
   */
  | { upstream: 'morph'; model: string; cost: TokenPrice; reasoningEffort?: string }
  /** Groq direct (OpenAI-compatible). `cost` is Groq's list price; it bills from this table. */
  | { upstream: 'groq'; model: string; cost: TokenPrice }
  /** Google's Gemini API through its OpenAI-compatible endpoint. `cost` is Google's list price. */
  | { upstream: 'google'; model: string; cost: TokenPrice }
  /**
   * Amazon Bedrock through its OpenAI-compatible endpoint, authenticated with a
   * Bedrock API key. `model` is an inference profile id. `cost` is AWS's price.
   */
  | { upstream: 'bedrock'; model: string; cost: TokenPrice }
  /**
   * OpenCode Zen. Serves the public id unchanged, or `model` when set (a
   * private id Zen does not know, served by a model Zen does). Reports no cost.
   * `reasoningEffort` pins the effort sent upstream, as on Morph.
   */
  | { upstream: 'zen'; cost: TokenPrice; model?: string; reasoningEffort?: string }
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
  /**
   * Served only to the orgs granted it (limits.org_overrides[org].inferenceModels,
   * config.ts orgMayUseInferenceModel): absent from every other org's /models,
   * and a request for it answers 404 as for a model that does not exist.
   */
  private?: true;
  /**
   * `false`: the upstream's own retention applies, so /models claims neither
   * zero retention nor `data_collection: 'deny'`. Private models only: every
   * public model's chain is zero-retention (the header above).
   */
  zdr?: false;
  /**
   * Why one vendor is all there is: an exception to MIN_VENDORS_PER_MODEL,
   * for private models only, so it goes down with that vendor
   * (inferenceVendorHealth.test.ts).
   */
  singleVendor?: string;
  /**
   * A step that is not the last one and has not answered (response headers)
   * in this many ms is abandoned for the next step, streamed or not. Without
   * it only a streamed request fails over on silence, after 30 s
   * (PT_INFERENCE_STREAM_HEADER_TIMEOUT_MS). For a realtime voice step a
   * vendor that stalls 10 s is a dead call: Morph took over 10 s on 3 of 8
   * voice-sized requests on 2026-11-11.
   */
  failoverAfterMs?: number;
};

/**
 * The fewest distinct vendors behind every model and audio model
 * (inference.vendors.test.ts). One vendor key that dies must never take a
 * model down: Groq's did on 2026-11-11 and Kortix voice calls went silent.
 */
export const MIN_VENDORS_PER_MODEL = 2;

const USD = (perMillion: number) => Math.round(perMillion * 1_000_000);
const price = (input: number, cachedInput: number, output: number, cacheWrite?: number): TokenPrice =>
  ({ input: USD(input), cachedInput: USD(cachedInput), output: USD(output), ...(cacheWrite === undefined ? {} : { cacheWrite: USD(cacheWrite) }) });

// Subprocessor notice for the hosts added 2026-10-18 (Deep Infra, Together,
// Parasail, Modal): 2026-10-18 + 30 + 7 days.
const NOTICE_2026_10_18 = '2026-11-24';

// The voice's two fast ids (qwen3.8-27b, gpt-oss-20b): DeepSeek V4.1 Flash on
// two vendors, reasoning pinned off on both. See the note above those models.
const VOICE_FAST_CHAIN: readonly ChainStep[] = [
  // Zen's public price for DeepSeek V4.1 Flash (opencode.ai/docs/zen, 2026-10-21).
  { upstream: 'zen', model: 'deepseek-v4.1-flash', cost: price(0.3, 0.006, 1.2), reasoningEffort: 'none' },
  { upstream: 'morph', model: 'morph-dsv41flash-1017', cost: price(0.15, 0.003, 0.6), reasoningEffort: 'none' },
];
const VOICE_FAILOVER_MS = 2_500;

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
  // Amazon Ergo 1.0 (Amazon, Bedrock and open weights 2026-12-01). It
  // replaced Kimi K3.1 Pro on 2026-12-02 (owner's call). Listed after DeepSeek:
  // Kortix up to v0.16.9 takes Platinum's first-listed model as its platform
  // default, and the default stays the cheap model.
  // Amazon Bedrock first, through the US geo profile: Ergo has no in-Region
  // inference, and the US profile keeps every request in US Regions. AWS's US
  // price is $1.10 / $0.033 / $3.30, and $1.375 for a cache write. Then the
  // Global profile ($1 / $0.03 / $3, $1.25 a cache write), which may route to
  // any Region and has its own token limit, so it takes what the US profile
  // throttles (owner's call, 2026-12-02). Bedrock caches
  // every prompt by itself: an 18,422-token prompt reported 18,418
  // cache_write_tokens on its first request and 18,418 cached_tokens on the
  // next two (2026-12-02), so uncached input costs about $1.375. Morph second
  // as morph-ergo, $1 / $0.03 / $3 (Morph, 2026-12-02). Sold above both, as
  // Kimi was, so every request earns margin whichever vendor serves it. Text
  // only: both vendors answer an image with 400. It always reasons: Bedrock
  // answers `none` and `minimal` with 400.
  {
    id: 'ergo-1.0',
    name: 'Amazon Ergo',
    contextLength: 1_000_000,
    // Bedrock counts a request's max_tokens against the account's per-minute
    // token limit when it starts, and Kortix asks for the whole limit listed
    // here. 2026-12-02, us.amazon.ergo-1.0, ~48k-token prompts, fresh window:
    // 120 concurrent at max_tokens 131,072 got 36 429s (84 passed); 150 at
    // 65,536 and 120 at 4,096 all passed. The longest Ergo answer measured,
    // reasoning included, was 27,378 tokens.
    maxOutputTokens: 65_536,
    vision: false,
    reasoningEfforts: ['low', 'medium', 'high', 'xhigh', 'max'],
    price: price(1.5, 0.04, 3.75),
    chain: [
      { upstream: 'bedrock', model: 'us.amazon.ergo-1.0', cost: price(1.1, 0.033, 3.3, 1.375) },
      { upstream: 'bedrock', model: 'global.amazon.ergo-1.0', cost: price(1, 0.03, 3, 1.25) },
      { upstream: 'morph', model: 'morph-ergo', cost: price(1, 0.03, 3) },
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
  // ── Private: granted per org (the Kortix voice), absent for everyone else ──
  // A realtime voice makes several small calls per turn before its first word
  // (end of turn, routing, a quick answer). It asks for them by these two ids.
  // Groq served both until 2026-11-11, when its key answered 401 and Groq was
  // dropped as a vendor. Both ids are now DeepSeek V4.1 Flash, at DeepSeek V4.1
  // Flash's price, with reasoning pinned off: a voice step asks for 4-60
  // tokens, and `low` spent all 4 of them reasoning (content null,
  // reasoning_tokens 4). Two vendors, so one dead key or empty balance never
  // silences a call again: Zen first, Morph second. Voice-sized requests
  // (JSON, 40 tokens, effort none), n=20 each, 2026-11-11: Zen p50 392 ms,
  // 1/20 over 2.5 s (5.4 s); Morph p50 761 ms, 6/20 over 2.5 s (up to 13.7 s).
  // A vendor that has not answered in 2.5 s is abandoned for the other. Zen
  // bills DeepSeek at its list price, which is ours: margin-neutral, like GLM
  // on Zen. The ids stay so the Kortix voice keeps working without a release;
  // the efforts it sends stay accepted.
  {
    id: 'qwen3.8-27b',
    name: 'DeepSeek V4.1 Flash (voice fast lane)',
    contextLength: 131_072,
    maxOutputTokens: 16_384,
    vision: true,
    reasoningEfforts: ['none', 'default', 'low', 'medium', 'high'],
    price: price(0.3, 0.006, 1.2),
    chain: VOICE_FAST_CHAIN,
    failoverAfterMs: VOICE_FAILOVER_MS,
    private: true,
  },
  {
    id: 'gpt-oss-20b',
    name: 'DeepSeek V4.1 Flash (voice router)',
    contextLength: 131_072,
    maxOutputTokens: 65_536,
    vision: false,
    reasoningEfforts: ['low', 'medium', 'high'],
    price: price(0.3, 0.006, 1.2),
    chain: VOICE_FAST_CHAIN,
    failoverAfterMs: VOICE_FAILOVER_MS,
    private: true,
  },
  // Reads a shared screen. Google's own Gemini API first (it read a slide's
  // churn figure in 0.86-1.13 s, 2026-11-03), then the same model on Zen, then
  // Google's endpoints through OpenRouter, zero retention by the pool's zdr
  // filter. Private, so only the orgs that chose this host send it data; no
  // other customer's data reaches it.
  {
    id: 'gemini-3.5-flash-lite',
    name: 'Gemini 3.5 Flash-Lite',
    contextLength: 1_048_576,
    maxOutputTokens: 65_536,
    vision: true,
    reasoningEfforts: ['minimal', 'low', 'medium', 'high'],
    price: price(0.3, 0.03, 2.5),
    chain: [{ upstream: 'google', model: 'gemini-3.5-flash-lite', cost: price(0.3, 0.03, 2.5) },
      // Zen bills a model at its maker's list price (as for DeepSeek and GLM): Google's here.
      { upstream: 'zen', model: 'gemini-3.5-flash-lite', cost: price(0.3, 0.03, 2.5) }, {
      upstream: 'openrouter',
      model: 'google/gemini-3.5-flash-lite',
      pool: [{ tag: 'google-vertex' }, { tag: 'google-ai-studio' }],
      maxPrice: { prompt: 0.3, completion: 2.5 },
    }],
    private: true,
  },
  // Abliterated: the same weights with their refusal directions removed
  // (morphllm.com/models, 2026-11-27). Private, granted per org by a Platinum
  // admin and never listed to anyone else (owner's call, 2026-11-27). Morph
  // serves them only to accounts it approved by hand; Platinum's prod key is
  // approved (200 on both, 2026-11-27). Morph is the only vendor, so they go
  // down with it (`singleVendor`). Morph states no zero retention for them,
  // so /models claims none. Sold about 20% above Morph's list (owner's call,
  // 2026-11-27). Both read images and take the base model's efforts (prod
  // key, 2026-11-27: "Red" for a red square; every listed effort 200).
  {
    id: 'kimi-k3.1-pro-abliterated',
    name: 'Kimi K3.1 Pro Abliterated',
    contextLength: 1_048_576,
    maxOutputTokens: 131_072,
    vision: true,
    reasoningEfforts: ['low', 'high', 'max'],
    price: price(6, 0.7, 34),
    chain: [{ upstream: 'morph', model: 'morph-kimik3-abliterated', cost: price(5, 0.58, 28) }],
    private: true,
    zdr: false,
    singleVendor: 'Morph alone serves the abliterated weights',
  },
  {
    id: 'deepseek-v4.1-flash-abliterated',
    name: 'DeepSeek V4.1 Flash Abliterated',
    contextLength: 1_048_576,
    maxOutputTokens: 65_536,
    vision: true,
    reasoningEfforts: ['none', 'low', 'high', 'max'],
    price: price(0.36, 0.036, 1.44),
    chain: [{ upstream: 'morph', model: 'morph-dsv41flash-abliterated', cost: price(0.3, 0.03, 1.2) }],
    private: true,
    zdr: false,
    singleVendor: 'Morph alone serves the abliterated weights',
  },
];

/**
 * Audio models /v1/inference/audio/* serves by name. All private (granted per
 * org, like the private chat models). Transcription is priced per hour of
 * audio, whole seconds, at least `minSeconds` per request; speech per 1M input
 * characters. Inworld list prices (inworld.ai/pricing: STT 1 $0.15/hr, TTS-2
 * $25/1M chars), sold at list like every model here.
 *
 * Both transcription ids are Inworld STT 1 since 2026-11-11: Groq (Whisper)
 * answered 401 and was dropped as a vendor. The Kortix voice asks for these
 * ids, so they stay; the answer keeps Whisper's verbose_json shape.
 *
 * Every audio model has a second vendor (`fallback`), tried when Inworld
 * fails before it answers (unreachable, a timeout, 401/402/403/404/408/429,
 * 5xx, an unreadable answer). Google Gemini: transcription asks
 * gemini-3.5-flash-lite for a structured {speech, transcript, language}, so
 * silence and noise come back empty (asked for free text, it answered
 * "Morgoth" to 2 s of silence, 2026-11-11); speech streams gemini TTS, 24 kHz
 * 16-bit PCM, so only a pcm request at 24000 Hz (what the Kortix voice asks)
 * can fall back. The caller pays the same list price either way.
 */
type AudioFallback = { upstream: 'google'; model: string };
export type AudioModel =
  | { id: string; name: string; kind: 'transcription'; upstream: 'inworld'; model: string;
      /** µ$ per hour of audio. */ pricePerHour: number; minSeconds: number; fallback: AudioFallback; private: true }
  | { id: string; name: string; kind: 'speech'; upstream: 'inworld'; model: string;
      /** µ$ per 1M input characters. */ pricePerMillionChars: number; fallback: AudioFallback; private: true };

const STT_FALLBACK: AudioFallback = { upstream: 'google', model: 'gemini-3.5-flash-lite' };
// First audio in 582 ms for a short sentence (2026-11-11), vs 780 ms for gemini-3.8-flash-tts.
const TTS_FALLBACK: AudioFallback = { upstream: 'google', model: 'gemini-3.8-flash-lite-tts' };

export const AUDIO_MODELS: readonly AudioModel[] = [
  { id: 'whisper-large-v3', name: 'Inworld STT 1', kind: 'transcription', upstream: 'inworld', model: 'inworld/inworld-stt-1',
    pricePerHour: USD(0.15), minSeconds: 1, fallback: STT_FALLBACK, private: true },
  { id: 'whisper-large-v3-turbo', name: 'Inworld STT 1', kind: 'transcription', upstream: 'inworld', model: 'inworld/inworld-stt-1',
    pricePerHour: USD(0.15), minSeconds: 1, fallback: STT_FALLBACK, private: true },
  { id: 'inworld-tts-2', name: 'Inworld TTS-2', kind: 'speech', upstream: 'inworld', model: 'inworld-tts-2',
    pricePerMillionChars: USD(25), fallback: TTS_FALLBACK, private: true },
  { id: 'inworld-tts-2-flash', name: 'Inworld TTS-2 Flash', kind: 'speech', upstream: 'inworld', model: 'inworld-tts-2-flash',
    pricePerMillionChars: USD(15), fallback: TTS_FALLBACK, private: true },
];

const AUDIO_BY_ID = new Map(AUDIO_MODELS.map((m) => [m.id, m] as const));

export function audioModel(id: unknown, kind: AudioModel['kind']): AudioModel | undefined {
  const m = typeof id === 'string' ? AUDIO_BY_ID.get(id) : undefined;
  return m?.kind === kind ? m : undefined;
}

const BY_ID = new Map(INFERENCE_MODELS.map((m) => [m.id, m] as const));

export function inferenceModel(id: unknown): InferenceModel | undefined {
  return typeof id === 'string' ? (BY_ID.get(id) ?? prototypes().get(id)?.model) : undefined;
}

/** Every named chat model: the ones in code, then the prototypes registered in app_config. */
export function namedInferenceModels(): InferenceModel[] {
  return [...INFERENCE_MODELS, ...[...prototypes().values()].map((p) => p.model)];
}

// ── Prototype models: registered live, not in code ──────────────────────────
// A model on one of our GPU boxes can be tried without a code change or a
// deploy: an admin adds it to app_config `inference.prototype_models` (config.ts
// validatePrototypeModels) and grants it to an org (org_overrides
// inferenceModels). Every node picks it up on its next config refresh.
//   - Always private: listed and served only to the orgs granted it.
//   - Never shadows a code model: an entry with a code model's id is ignored.
//   - Its own box is the first step. `fallback` (a code model) puts that
//     model's vendor chain behind it for overflow and box failures; without one
//     the box is its only upstream, so the vendor-count rule
//     (MIN_VENDORS_PER_MODEL) covers code models only.
//   - The box authenticates with inference.prototype_key (a secret config key,
//     redacted and never audited; PT_INFERENCE_PROTO_KEY is its default), one
//     bearer for every prototype box, sent to no other upstream.
type PrototypeConfig = {
  id: string; name: string; url: string; model: string; capacity: number; contextLength: number; maxOutputTokens: number;
  price: { input: number; cachedInput: number; output: number };
  cost?: { input?: number; cachedInput?: number; output?: number };
  fallback?: string; vision?: boolean;
};
type Prototype = { model: InferenceModel; step: SelfStep };
let protoCache: { value: unknown; key: string; raw: string; byId: Map<string, Prototype> } | null = null;

/** The registered prototypes. Hot path (every request): one identity check while the config is unchanged. */
function prototypes(): Map<string, Prototype> {
  const value = cfgJson<PrototypeConfig[]>('inference.prototype_models');
  const key = cfgString('inference.prototype_key');
  if (protoCache && protoCache.value === value && protoCache.key === key) return protoCache.byId;
  // A config refresh hands over a new but equal object: keep the built map (and log nothing) unless it changed.
  const raw = JSON.stringify(value ?? []);
  if (protoCache && protoCache.raw === raw && protoCache.key === key) { protoCache.value = value; return protoCache.byId; }
  const byId = new Map<string, Prototype>();
  for (const p of Array.isArray(value) ? value : []) {
    if (BY_ID.has(p.id)) {
      console.error(`[inference] prototype model ${p.id} has the id of a model in code; ignored`);
      continue;
    }
    const fallback = p.fallback ? BY_ID.get(p.fallback) : undefined;
    if (p.fallback && !fallback) console.error(`[inference] prototype model ${p.id}: fallback ${p.fallback} is not a model in code; its box serves it alone`);
    const c = p.cost ?? {};
    byId.set(p.id, {
      step: {
        upstream: 'self', name: `proto-${p.id}`, url: p.url.replace(/\/+$/, ''), key,
        model: p.model, capacity: p.capacity, cost: price(c.input ?? 0, c.cachedInput ?? 0, c.output ?? 0),
      },
      model: {
        id: p.id, name: p.name, contextLength: p.contextLength, maxOutputTokens: p.maxOutputTokens, vision: p.vision === true,
        reasoningEfforts: [], price: price(p.price.input, p.price.cachedInput, p.price.output),
        chain: fallback ? fallback.chain : [], private: true,
        // Listed as zero-data-retention unless its fallback's vendors are not (the box itself must not log prompts).
        ...(fallback?.zdr === false ? { zdr: false } : {}),
      },
    });
  }
  protoCache = { value, key, raw, byId };
  return byId;
}

const UPSTREAM_DEFAULT_URL: Record<UpstreamName, string> = {
  morph: 'https://api.morphllm.com/v1',
  zen: 'https://opencode.ai/zen/v1',
  openrouter: 'https://openrouter.ai/api/v1',
  groq: 'https://api.groq.com/openai/v1',
  // Inworld's key is its Basic credential (inferenceAudio speech), not a bearer token.
  inworld: 'https://api.inworld.ai',
  google: 'https://generativelanguage.googleapis.com/v1beta/openai',
  // A US source Region of the US geo profiles; AWS routes us.* profiles to us-east-2.
  bedrock: 'https://bedrock-runtime.us-east-2.amazonaws.com/openai/v1',
};

/** The Authorization header an upstream takes: Inworld's key is its Basic credential, every other a bearer token. */
export const upstreamAuth = (name: UpstreamName, key: string) => (name === 'inworld' ? `Basic ${key}` : `Bearer ${key}`);

/** Base URL + key of an upstream. Read per request, so a key rotation needs no restart. */
export function upstreamAccess(name: UpstreamName): { url: string; key: string } | null {
  const env = `PT_INFERENCE_${name.toUpperCase()}`;
  const key = process.env[`${env}_API_KEY`] ?? '';
  if (!key) return null;
  const url = (process.env[`${env}_URL`] || UPSTREAM_DEFAULT_URL[name]).replace(/\/+$/, '');
  return { url, key };
}

// OpenRouter extensions, and Groq's `reasoning_format`, that a strict
// OpenAI-schema upstream (OpenCode Zen) answers with 400 "Extra inputs are not
// permitted". Prod 2026-11-12: every Kortix voice step that sends
// `reasoning_format: 'hidden'` (the fast lane, routing, bridge, deep, offer)
// got 400 from Zen once Zen served the voice ids (#3266); Morph ignores it.
const NON_OPENAI_BODY_FIELDS = ['reasoning', 'usage', 'provider', 'transforms', 'verbosity', 'modalities', 'safety_identifier', 'reasoning_format'];

const BEDROCK_REFUSED_FIELDS = ['top_k', 'min_p', 'top_a', 'repetition_penalty', 'frequency_penalty', 'presence_penalty'];

/** A request body Zen accepts: OpenAI fields only, prior reasoning as `reasoning_content`. */
function toStrictChat(body: Record<string, any>): Record<string, unknown> {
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

const stepLabel = (step: ChainStep) => (step.upstream === 'self' ? `self:${step.name}` : step.upstream);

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

/** The own-GPU steps that serve `modelId`: a prototype's own box first, then the configured boxes. */
export function selfSteps(modelId: string): SelfStep[] {
  const proto = prototypes().get(modelId)?.step;
  return [...(proto ? [proto] : []), ...configuredSelfSteps(modelId)];
}

function configuredSelfSteps(modelId: string): SelfStep[] {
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
export function __resetCapacityForTest(): void { loads.clear(); selfCache = null; protoCache = null; }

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
    case 'morph': {
      const out: Record<string, unknown> = { ...body, model: step.model };
      if (step.reasoningEffort) { out.reasoning_effort = step.reasoningEffort; delete out.reasoning; }
      return { upstream: 'morph', step, url, headers, body: out };
    }
    case 'groq': {
      // OpenAI fields plus Groq's own (`reasoning_format`); OpenRouter's
      // extensions answer 400 there, as on Zen.
      const out: Record<string, unknown> = { ...body, model: step.model };
      for (const field of NON_OPENAI_BODY_FIELDS) delete out[field];
      if (body.reasoning_format !== undefined) out.reasoning_format = body.reasoning_format;
      return { upstream: 'groq', step, url, headers, body: out };
    }
    case 'google': {
      // OpenAI fields only: Gemini's OpenAI-compatible endpoint refuses others with 400.
      const out: Record<string, unknown> = { ...body, model: step.model };
      for (const field of NON_OPENAI_BODY_FIELDS) delete out[field];
      return { upstream: 'google', step, url, headers, body: out };
    }
    case 'bedrock': {
      // OpenAI fields only, prior reasoning as `reasoning_content`, no
      // `cache_control`. Bedrock answers 400 (and the router does not fail
      // over on 400) to fields other vendors accept: an effort it lacks,
      // top_k and the other non-OpenAI samplers, any nonzero frequency or
      // presence penalty, and parallel_tool_calls without tools (2026-12-02).
      const out = toStrictChat({ ...body, model: step.model });
      if (out.reasoning_effort === 'none' || out.reasoning_effort === 'minimal') delete out.reasoning_effort;
      for (const field of BEDROCK_REFUSED_FIELDS) delete out[field];
      if (!Array.isArray(out.tools) || !out.tools.length) delete out.parallel_tool_calls;
      return { upstream: 'bedrock', step, url, headers, body: out };
    }
    case 'zen': {
      const out = toStrictChat(step.model ? { ...body, model: step.model } : body);
      if (step.reasoningEffort) out.reasoning_effort = step.reasoningEffort;
      return {
        upstream: 'zen', step, url,
        headers: { ...headers, 'x-opencode-session': session, 'user-agent': 'Platinum (https://platinum.dev)' },
        body: out,
      };
    }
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
export type TokenCounts = {
  input: number; cachedInput: number; output: number;
  /** Of `input`, the tokens the upstream wrote to its prompt cache (Bedrock reports them). */
  cacheWrite?: number;
};

export function tokenCounts(usage: unknown): TokenCounts | null {
  const u = usage as Record<string, any> | null | undefined;
  if (!u || typeof u !== 'object') return null;
  const n = (v: unknown) => Math.max(0, Math.floor(Number(v ?? 0)) || 0);
  const prompt = n(u.prompt_tokens);
  const output = n(u.completion_tokens);
  // OpenAI style first, then DeepSeek's own field.
  const cached = Math.min(prompt, n(u.prompt_tokens_details?.cached_tokens ?? u.prompt_cache_hit_tokens));
  if (!prompt && !output) return null;
  const written = Math.min(prompt - cached, n(u.prompt_tokens_details?.cache_write_tokens));
  return { input: prompt - cached, cachedInput: cached, output, ...(written ? { cacheWrite: written } : {}) };
}

export function costMicros(t: TokenCounts, p: TokenPrice): number {
  const written = t.cacheWrite ?? 0;
  return ((t.input - written) * p.input + written * (p.cacheWrite ?? p.input)
    + t.cachedInput * p.cachedInput + t.output * p.output) / 1_000_000;
}
