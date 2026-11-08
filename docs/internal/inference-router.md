# Inference router (internal)

`/v1/inference` serves named models through an ordered upstream chain. Kortix
managed models (`deepseek-v4.1-flash`, `glm-5.3-flash`) are the first customers:
the Kortix API sends every managed-model request here with one `pt_live_` key.

## Surface

| Request | Result |
|---|---|
| `POST /v1/inference/chat/completions`, `model` in the registry | routed through the model's chain |
| `POST /v1/inference/chat/completions`, any other `model` | proxied to the GPU box (`PT_INFERENCE_UPSTREAM_URL`) |
| `GET /v1/inference/models` | GPU-box models, then named models in order of preference, with `name`, `context_length`, `max_output_tokens`, `pricing` (USD per 1M), `modalities`, `capabilities`, `reasoning_efforts`, `zdr: true`, `data_collection: 'deny'`. The Kortix API builds its managed-model lineup from this list. |
| `POST /v1/inference/audio/transcriptions`, multipart `file` + `model` | Whisper on Groq; `response_format` `json`, `verbose_json` or `text`; JSON answers carry `usage: {type: 'duration', seconds, cost}` |
| `POST /v1/inference/audio/speech`, JSON `model`, `input`, `voice` | Inworld TTS, streamed audio: `pcm` (16-bit mono, `sample_rate`, default 24000) or `mp3`; header `x-platinum-cost` |
| `GET /v1/inference/audio/voices` | the speech models' voices: `id`, `name`, `description`, `languages`, `tags` |

Private models (`private: true` in `inferenceModels.ts`: `qwen3.8-27b`,
`gpt-oss-20b`, `gemini-3.5-flash-lite` and every audio model) are listed and
served only for an org granted them; any other org gets 404 `model_not_found`,
as for a model that does not exist. `/models` marks them `private: true`. The
audio routes are out of the public OpenAPI spec (`hiddenApiPrefixes`). Groq
models carry `zdr: false`: Groq's own retention applies.

- Auth: API key with `inference:write` (`inference:read` for `/models`).
- Optional header `x-platinum-session`: the caller's conversation id. Zen
  requires one and caches prompts by it. Default: `<org>:<user|key>`.
- The response always carries the public model id and `usage.cost` (USD,
  Platinum's price). Upstream identity (`provider`, upstream `cost`) is removed.

## Chain and failover (`apps/api/src/inferenceModels.ts`)

DeepSeek V4.1 Flash: Morph direct → OpenCode Zen → OpenRouter. GLM 5.3 Flash: OpenCode Zen → Morph direct → OpenRouter (benchmark 2026-10-22: Morph's GLM reasoned through the whole budget on short tasks and slowed to 27 tok/s at 32 concurrent; Zen held 154 tok/s). The router moves to
the next upstream on:

- a network error;
- HTTP 401, 402, 403, 404, 408, 409, 425, 429 or any 5xx;
- an error object as the first SSE `data:` frame (read for at most 10 s);
- a streamed request with no response headers in 30 s
  (`PT_INFERENCE_STREAM_HEADER_TIMEOUT_MS`), on every step but the last.

With `PT_INFERENCE_HEDGE_MS` set, a streamed request also starts the next step
beside a slow one instead of waiting for it to fail (see Hedging below).

Other 4xx (400 `context_length_exceeded`, 413, 422) return to the caller at
once. When every upstream fails, the caller gets the last status with
`{error:{message,type,code}}`. A step without its key is skipped; a model with
no usable step answers `503 model_unavailable`.

OpenRouter is confined to a zero-data-retention endpoint pool (`only`,
`zdr: true`, `data_collection: 'deny'`, `max_price`). A pool member with `from`
is used only from that date: the end of its subprocessor notice.

### Circuit breakers (`apps/api/src/inferenceBreaker.ts`)

One breaker per (upstream, model), in each control-plane process.

- **Opens** after 5 consecutive failures while ≥25% of the last 30 s failed,
  or when ≥50% of ≥10 requests in the last 30 s failed. (Consecutive alone
  opened at a 1% failure rate under a 100-concurrent burst and pushed the whole
  load onto the next step.) Only the half-open probe closes it. A failure is a network error, header timeout, first-frame
  error, unreadable body or a failover status. 400/413/422 are the caller's and
  count as healthy answers.
- **Open:** the step is skipped (`skipped_open` in the attempt trail) until the
  cooldown ends: 30 s, doubled on each re-open up to 5 min.
- **Half-open:** exactly one request probes it; concurrent requests still skip
  it. Success closes the breaker, failure re-opens it with the longer cooldown.
- **All open:** the request tries every step in order anyway. The breaker
  reorders work; it never refuses it.
- State and the last 50 transitions: `/admin` → inference (`breakers` in
  `/internal/admin/inference.json`), per node.

### Hedging (`PT_INFERENCE_HEDGE_MS`)

Off by default: unset, `0` or not an integer means the chain is tried strictly
in sequence. With `PT_INFERENCE_HEDGE_MS=<ms>`, a **streamed** request whose
chain has at least two usable steps hedges (`routeModel` in
`apps/api/src/api/inference.ts`):

1. Step 1 starts alone.
2. When it has no non-error first `data:` frame `<ms>` after it started, the
   next step that can run now (free slot, breaker allows it) starts beside it.
   Full and open steps are passed over and recorded (`full`, `skipped_open`)
   as the sequential loop does. One log line per hedge:
   `[inference] <model> hedge: started <upstream> after <ms> ms (no first frame from <upstream>)`.
3. The first attempt with a non-error first frame wins. It is relayed and
   metered exactly as a sequential request; only the winner is billed.
4. Every other attempt in flight is aborted (fetch and stream), frees its slot
   and records no breaker outcome: a hedge loser is not a fault. Its trail
   outcome is `hedge_lost`.
5. An attempt that fails (failover status, network error, error frame, header
   timeout) records its breaker failure as before, and the next step starts
   beside the attempt still running. At most two attempts run at once.
6. A request error (400/413/422) from any attempt ends the request at once, as
   before. A client abort aborts every attempt; while the attempts wait for
   headers the caller gets 499, as before.
7. When every attempt fails, the caller gets the error of the latest step in
   chain order: the same status and body as the sequential chain, whatever
   order the attempts failed in.

Unchanged per attempt: the header timeout (every step but the last) and the
10 s first-frame read. Non-streamed requests and one-step chains never hedge.

Cost: an aborted loser can still be billed by its upstream for the prompt it
already read. Platinum charges the caller once, at the model price, and
`upstream_cost_micros` covers the winner only. Compare the `hedged` count with
the margin before lowering the value.

Choosing the value (prod, `deepseek-v4.1-flash`, 6 h to 2026-11-03): Morph's
`upstreamHeaders` p50 was 4.0 s and p90 14.6 s, and 529 requests waited the
full 30 s header timeout. Zen's p50 was 1.1 s and p90 2.6 s. The first frame
comes after the headers, so a value at Morph's p90 hedges at least a tenth of
the streamed DeepSeek requests, and a value at its p50 at least half. A hedge
that Zen wins has its headers about 1–3 s after it starts.

## Hot path and latency

Every named-model request records where its time to first token goes
(`inference_requests.phases`, ms from arrival; p50/p90 per upstream in
`/admin` → inference):

| Phase | What it covers |
|---|---|
| `middleware` | auth and every /v1 gate (cached org state) |
| `parse` | reading the request body |
| `gate` | the credit check: no database round trip unless billing is enforced for the org; one query (tombstone, suspension, balance, internal flag) when it is |
| `prep` | building the upstream requests |
| `upstreamHeaders` | the upstream's time to response headers (its TTFT plus the network from fr-par) |
| `peek` | reading the first SSE frame (error frames fail over) |
| `ttft` | arrival to the caller's first byte |
| `hedged` | `true` when a hedge attempt started; `upstreamHeaders` and `peek` are then the winner's, and `ttft` includes the wait before the winner started |

Measured on dev 2026-10-22: the proxy's own phases (middleware + parse + gate
+ prep) are ~2.5 ms p50; everything else is the upstream and the network.
`apps/api/src/inferenceWarm.ts` keeps one TLS connection per upstream open
(an idle connection was gone after 90 s; a fresh one cost 500–770 ms against
140–250 ms warm): every 20 s it sends one cheap authenticated GET to each
upstream that served nothing in that time (`PT_INFERENCE_WARM_MS`, 0 = off).

## Price and metering

- One fixed price per model in µ$ per 1M tokens (`price`: input, cached input, output), whichever upstream serves: the model maker's standard list price, one price at all hours, zero data retention guaranteed. DeepSeek V4.1 Flash $0.30 / $0.006 / $1.20; GLM 5.3 Flash $0.15 / $0.03 / $0.50 (2026-10-21; market reference: Together, Fireworks, Cloudflare, Azure, Zen, Z.ai). No fp4 or promotional endpoints in any pool. The caller never sees which upstream served or where.
- `billing_events` rows: `event_type 'inference.tokens'`, size classes
  `input_mtok`, `cached_input_mtok`, `output_mtok` (divisor 1M in
  `USAGE_DIVISORS`), `storage_tier` = public model id.
- The debit's settlement metadata carries `upstream`, `attempts` and
  `upstreamCostMicros`. Every served request also logs one line:
  `[inference] served org=… model=… upstream=… charge_micros=… upstream_cost_micros=…`.
- A served response that never reported usage (a caller aborting a stream
  before the final usage chunk, an upstream error mid-stream, an upstream that
  omits usage) is billed once from an estimate: about 4 characters per token,
  input from the request, output from what was actually delivered. The
  settlement metadata and the log carry `estimated: true`.
- Billing works like every other meter once an org is enforced: credits are
  debited the exact µ$ once (credit_ledger key `inference:<row id>`), the
  period accruals feed org and per-member spend limits (an API key bills its
  creator), auto-topup and the trial credit apply, `/v1/billing/usage` and the
  billing page list input / cached / output tokens, and the admin P&L counts the
  revenue. Internal orgs (`metadata.internal`) are never debited.
- The spend gate (402 on an empty wallet in an enforced org) runs before any
  upstream call. Inference POSTs are exempt from the org write rate limit and
  from the audit safety net.

## Enable

- Global: `flags.inference_enabled`.
- One org: `PATCH /internal/admin/org-overrides/:orgId` with `{"inference": true}`
  (`false` turns one org off while the flag is on).
- Keys: `PT_INFERENCE_MORPH_API_KEY`, `PT_INFERENCE_ZEN_API_KEY`,
  `PT_INFERENCE_OPENROUTER_API_KEY` in the lane's dotenvx profile.
- Private models for one org: `PATCH /internal/admin/org-overrides/:orgId` with
  `{"set": {"inferenceModels": ["qwen3.8-27b", "gpt-oss-20b", "gemini-3.5-flash-lite",
  "whisper-large-v3", "whisper-large-v3-turbo", "inworld-tts-2", "inworld-tts-2-flash"]}}`.
  Keys: `PT_INFERENCE_GROQ_API_KEY` (Groq bearer), `PT_INFERENCE_INWORLD_API_KEY`
  (Inworld's Basic credential, as the Inworld portal shows it).

## Add or change a model

Edit `INFERENCE_MODELS`: id, limits, `price`, chain. A price change is a
deploy. Keep `price` equal to what the Kortix catalog bills
(`packages/llm-catalog` `MANAGED_MODELS[].pricing` in kortix-ai/suna).

## Own GPUs: fill first, overflow to the vendors

The goal is to keep our own GPUs at 100% utilization around the clock and buy
only the overflow from the vendor chain. The router does this by capacity, not
by a fixed percentage: a fixed 20% split leaves a GPU idle at night and
saturated at peak.

How a request is routed (`routeOrder`, `acquireSlot` in
`apps/api/src/inferenceModels.ts`):

1. Our GPU boxes that serve the model and have a free slot on this control-plane
   node come first. Among them, a conversation (`x-platinum-session`) prefers
   the same box every time (rendezvous hash), so its prompt cache stays warm.
2. A box at capacity is skipped: the request starts at the vendor chain
   (Morph direct → OpenCode Zen → OpenRouter).
3. Every request keeps the whole vendor chain behind it. A GPU that errors,
   times out or answers 429 fails over to the vendors like any upstream.
4. With no box configured, the order is exactly the vendor chain.

A slot is held from the first byte sent until the response ends (stream end,
client abort or error), so `capacity` is the box's concurrent-request budget.

### Add a GPU box

Serve the model behind an OpenAI-compatible endpoint (vLLM or SGLang), then set
`PT_INFERENCE_SELF_UPSTREAMS` in the lane's dotenvx profile and deploy:

```json
[{
  "name": "gpu-fr-1",
  "url": "https://gpu-fr-1.internal.example/v1",
  "key": "<bearer the box expects, optional>",
  "capacity": 32,
  "models": { "deepseek-v4.1-flash": "deepseek-ai/DeepSeek-V4.1-Flash" },
  "cost": { "deepseek-v4.1-flash": { "input": 0.03, "cachedInput": 0.003, "output": 0.12 } }
}]
```

- `models` maps Platinum's public model id to the id the box serves. A box
  serves only the models it lists.
- `capacity` is **per control-plane node**. The control plane runs at least
  2 nodes behind the load balancer, so a box with room for 64 concurrent
  requests gets `capacity: 32` on a 2-node fleet.
- `cost` is what a token costs us on that box (amortized GPU cost, USD per
  1M tokens). It feeds the upstream-cost and margin figures; default 0.
- A malformed value is logged and ignored: the vendor chain serves everything.
- The value is read per request, so a profile change and redeploy is the whole
  rollout. No code change, and the price callers pay does not change.

## Metrics: every request is recorded

`inference_requests` (regional, 90 days) has one row per named-model request:
org, user, API key, model, stream, status (`served` / `request_error` /
`failed` / `aborted` / `unavailable`), HTTP status, the serving upstream, the
attempt trail (`[{upstream, outcome, status, ms, hedge}]`, in the order the
attempts ended; `hedge: true` marks an attempt started beside another, outcome
`hedge_lost` one aborted because another won), time to first token, total
time, input / cached / output tokens, whether the tokens were estimated,
Platinum's charge, the upstream's cost, region, a session hash and an error
class. No prompt or response content. It is written off the response path and
never blocks or fails a request.

`/admin` → **inference** (`GET /internal/admin/inference.json?hours=`) shows,
for 1h / 24h / 7d / 30d:

- revenue, upstream cost and margin (all orgs), and the P&L's inference line
  (external orgs, the same figures `/admin` → finance shows);
- requests, error rate, failover rate, tokens, time to first token;
- hedges (`totals.hedged`: requests that started a hedge attempt;
  `totals.hedge_won`: those the hedge attempt served). A hedged request has
  two or more attempts, so it also counts in the failover rate;
- requests per upstream over time;
- per upstream: share, tokens, revenue, cost, margin, latency p50 / p95;
- per model: requests, failures, failovers, tokens, revenue, margin, latency;
- capacity: in-flight now and peak per upstream on this node, and
  utilization over the window (busy time / window, all nodes);
- failover reasons, error classes, top orgs.

Upstream names appear only here. No caller-facing response ever carries them.
