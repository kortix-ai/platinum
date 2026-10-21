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

- Auth: API key with `inference:write` (`inference:read` for `/models`).
- Optional header `x-platinum-session`: the caller's conversation id. Zen
  requires one and caches prompts by it. Default: `<org>:<user|key>`.
- The response always carries the public model id and `usage.cost` (USD,
  Platinum's price). Upstream identity (`provider`, upstream `cost`) is removed.

## Chain and failover (`apps/api/src/inferenceModels.ts`)

Each model lists Morph direct → OpenCode Zen → OpenRouter. The router moves to
the next upstream on:

- a network error;
- HTTP 401, 402, 403, 404, 408, 409, 425, 429 or any 5xx;
- an error object as the first SSE `data:` frame (read for at most 10 s);
- a streamed request with no response headers in 30 s
  (`PT_INFERENCE_STREAM_HEADER_TIMEOUT_MS`), on every step but the last.

Other 4xx (400 `context_length_exceeded`, 413, 422) return to the caller at
once. When every upstream fails, the caller gets the last status with
`{error:{message,type,code}}`. A step without its key is skipped; a model with
no usable step answers `503 model_unavailable`.

OpenRouter is confined to a zero-data-retention endpoint pool (`only`,
`zdr: true`, `data_collection: 'deny'`, `max_price`). A pool member with `from`
is used only from that date: the end of its subprocessor notice.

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

## Add or change a model

Edit `INFERENCE_MODELS`: id, limits, `price`, chain. A price change is a
deploy. Keep `price` equal to what the Kortix catalog bills
(`packages/llm-catalog` `MANAGED_MODELS[].pricing` in kortix-ai/suna).

## Next: own GPUs in the mix

Today every named model runs on the third-party chain (Morph direct → OpenCode
Zen → OpenRouter). The GPU box path (`PT_INFERENCE_UPSTREAM_URL`) serves only
models outside the registry.

To move a share of traffic (for example 20%) onto our own GPUs:

1. Add an upstream kind for our own endpoints to `ChainStep`, with the box's
   model id and a `cost` table at the GPU's real cost.
2. Give the model a weighted first step: our GPUs take the first attempt for
   the configured share of requests. Every other request starts at Morph.
   Every request keeps the full chain behind its first step, so a GPU failure
   fails over to the vendors.
3. Pin a conversation (`x-platinum-session`) to one first step, so prompt
   caches stay warm.

Callers change nothing: the model id, price and `usage.cost` stay the same.
The settlement metadata (`upstream`, `upstreamCostMicros`) shows the margin
per upstream.
