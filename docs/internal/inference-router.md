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
| `POST /v1/inference/audio/transcriptions`, multipart `file` + `model` | Inworld STT 1 (`whisper-large-v3` and `whisper-large-v3-turbo` are its ids), else Google (see Audio failover); the form's `language` and `prompt` become Inworld's hint and `prompts`; `response_format` `json`, `verbose_json` (Whisper's shape: one segment, neutral confidence, `words`) or `text`; JSON answers carry `usage: {type: 'duration', seconds, cost}`, whole seconds, at least 1 |
| `POST /v1/inference/audio/speech`, JSON `model`, `input`, `voice` | Inworld TTS, else Gemini TTS for `pcm` at 24000 Hz (see Audio failover), streamed audio: `pcm` (16-bit mono, `sample_rate`, default 24000) or `mp3`; header `x-platinum-cost` |
| `GET /v1/inference/audio/voices` | the speech models' voices: `id`, `name`, `description`, `languages`, `tags` |

Private models (`private: true` in `inferenceModels.ts`: `qwen3.8-27b`,
`gpt-oss-20b`, `gemini-3.5-flash-lite` and every audio model) are listed and
served only for an org granted them; any other org gets 404 `model_not_found`,
as for a model that does not exist. `/models` marks them `private: true`. The
audio routes are out of the public OpenAPI spec (`hiddenApiPrefixes`).

Groq is not a vendor since 2026-11-11 (its key answered 401), and OpenRouter's
account is gone (401 "User not found" since about 2026-10-28): both keys are
blank in `.env.prod`, so their steps are skipped. `qwen3.8-27b` and
`gpt-oss-20b`, the ids the Kortix voice asks for, are DeepSeek V4.1 Flash on
Morph (1214), then on Zen, at its price, reasoning pinned to `none`; the
transcription ids are Inworld STT 1, then Google.

- Auth: API key with `inference:write` (`inference:read` for `/models`).
- Optional header `x-platinum-session`: the caller's conversation id. Zen
  requires one and caches prompts by it. Default: `<org>:<user|key>`.
- The response always carries the public model id and `usage.cost` (USD,
  Platinum's price). Upstream identity (`provider`, upstream `cost`) is removed.

## Chain and failover (`apps/api/src/inferenceModels.ts`)

Every model and every audio model has at least two vendors
(`MIN_VENDORS_PER_MODEL`, enforced by `inference.private.test.ts` and
`inferenceVendorHealth.test.ts`). One vendor's dead key or empty balance must
never take a model down.

| Model | Chain |
|---|---|
| `ergo-1.0` | Amazon Ergo. It replaced `kimi-k3.1-pro` on 2026-12-02 (owner's call). Listed after DeepSeek (Kortix up to v0.16.10 takes the first-listed model as its default). Morph (`morph-ergo`, $1 / $0.03 / $3) → Zen (`amazon-ergo-1.0`, $1.10 / $0.033 / $3.30, cache writes $1.375) **only for an org granted it** (see Ergo's second vendor); everyone else is on Morph alone (`singleVendor`) and down whenever Morph is. Sold at $1.50 / $0.04 / $3.75: 33% / 25% / 20% margin on Morph, 27% / 18% / 12% on Zen. Text only. Efforts `low`–`max`. Amazon Bedrock is wired direct (`bedrock` upstream, `PT_INFERENCE_BEDROCK_API_KEY` in every lane: a Bedrock API key of IAM user `platinum-inference-<lane>`, account 935064898258, policy `platinum-inference-bedrock` = Ergo only, US and Global profiles) but in no chain: Bedrock counts each request's `max_tokens` against the account's per-minute token limit, AWS publishes no Ergo quota, and 120 concurrent ~48k-token requests at 131,072 got 36 429s (2026-12-02). Re-adding it is one chain step; the router already strips what Bedrock answers 400 to and costs its cache writes. |
| `deepseek-v4.1-flash` | Morph (`morph-dsv41flash-1214`) → Zen (`deepseek-v4.1-flash`) → OpenRouter (`deepseek/deepseek-v4.1-flash-1214`). The 1214 checkpoint since 2026-12-15 (was 1017); Zen lists `deepseek-v4.1-flash-1214` but answered "Model is unavailable" that day |
| `glm-5.3-flash` | Zen → Morph → OpenRouter (benchmark 2026-10-22: Morph's GLM reasoned through the whole budget on short tasks and slowed to 27 tok/s at 32 concurrent; Zen held 154 tok/s) |
| `qwen3.8-27b`, `gpt-oss-20b` (voice) | Morph (`morph-dsv41flash-1214`) → Zen (`deepseek-v4.1-flash`), effort `none` on both, `failoverAfterMs` 2,500. Morph first since 2026-12-16: voice-sized requests from the prod CP, n=50, Morph p50 386-406 ms, 0/50 over 2.5 s; Zen p50 1,143-1,171 ms, 1/50 over 2.5 s (it was Zen first on 2026-11-11's numbers, when Morph's 1017 had 6/20 over 2.5 s) |
| `gemini-3.5-flash-lite` | Google → Zen (same model) → OpenRouter |
| `deepseek-v4.1-flash-abliterated` | Private. Morph only (`morph-dsv41flash-abliterated`), `singleVendor`: down whenever Morph is. (`kimi-k3.1-pro-abliterated` left with Kimi K3.1 Pro, 2026-12-03.) Morph serves them only to accounts it approved by hand; Platinum's prod key is approved (2026-11-27). Sold about 20% above Morph's $5 / $0.58 / $28 and $0.30 / $0.03 / $1.20: $6 / $0.70 / $34 and $0.36 / $0.036 / $1.44 (owner's call, 2026-11-27). `zdr: false`: Morph states no retention terms for them. |
| transcription ids | Inworld STT 1 → Google `gemini-3.5-flash-lite` |
| speech ids | Inworld TTS → Google `gemini-3.8-flash-lite-tts` (pcm 24000 Hz only) |

Voice order, measured 2026-11-11 (voice-sized JSON requests, effort `none`,
n=20 each): Zen p50 392 ms, 1/20 over 2.5 s; Morph p50 761 ms, 6/20 over 2.5 s
(up to 13.7 s). The router moves to the next upstream on:

- a network error;
- HTTP 401, 402, 403, 404, 408, 409, 424, 425, 429 or any 5xx (424, a vendor's own
  dependency failing, since KRTX-6358: before, it went to the caller as theirs,
  tripped no breaker and paged nobody);
- an error object as the first SSE `data:` frame (read for at most 10 s);
- a streamed request with no response headers in 30 s
  (`PT_INFERENCE_STREAM_HEADER_TIMEOUT_MS`), on every step but the last;
- a request, streamed or not, with no response headers in the model's
  `failoverAfterMs` (the voice ids: 2.5 s), on every step but the last.
- a 400/422 that names a field the vendor does not take ("Extra inputs are
  not permitted", "unrecognized request argument", …), on every step but the
  last: that is the vendor's schema, not the caller's request. Zen refused
  Groq's `reasoning_format` (sent by every Kortix voice step) that Morph
  ignores; strict vendors (Zen, Google) now get it stripped too.

Other 4xx (400 `context_length_exceeded`, 413, 422) return to the caller at
once. When every upstream fails, the caller gets the last status with
`{error:{message,type,code}}`. A step without its key is skipped; a model with
no usable step answers `503 model_unavailable`.

### Ergo's second vendor (`flags.inference_ergo_fallback`, off by default)

With it on, an `ergo-1.0` request that Morph fails before answering is tried
once on Zen, at the same price to the caller. Turn it on for one org:

`PATCH /internal/admin/org-overrides/:orgId` with `{"set": {"inferenceErgoFallback": true}}`

(`false` keeps one org on Morph while the flag is on). Zen's Ergo has not been
called with a key yet: run the giga check `inference.ergo_fallback` first. It
sends an operator's request to Zen alone with the header
`x-platinum-upstream: zen` (operators only; ignored from an org).

- **Limits.** Zen's Ergo takes 1,048,576 prompt plus output tokens and 131,072
  output tokens. A request over either is not sent to Zen and never cut: Morph
  is then its last upstream, and if Morph fails the 503 (or 429) names the limit.
  The prompt is counted at one token a byte, more than any text needs, so a
  request that does not fit never reaches Zen; English over about 230,000 tokens
  also stays on Morph.
- **Fields.** Zen's prices are Bedrock US's to the cent, so its Ergo gets only
  the fields Bedrock takes (`bedrockFields`).
- **Alerts.** Zen's probe asks for DeepSeek, so it shows a dead key or an empty
  balance, not a missing Ergo.

OpenRouter is confined to a zero-data-retention endpoint pool (`only`,
`zdr: true`, `data_collection: 'deny'`, `max_price`). A pool member with `from`
is used only from that date: the end of its subprocessor notice.

### Audio failover (`apps/api/src/api/inference.ts`)

Each audio model names a `fallback` vendor (Google). It is tried when Inworld
fails before it answers: unreachable, a 60 s timeout, a failover status, an
unreadable answer, or a speech stream that ends or errors before its first
audio. A 400/413/422 is the caller's and returns at once; a caller that left
gets 499 and nothing is retried.

- **Transcription:** `gemini-3.5-flash-lite` through Google's OpenAI-compatible
  endpoint, the audio as `input_audio` (WAV or MP3 only; another container
  keeps Inworld's answer), asked for a strict JSON schema
  `{speech, transcript, language}`. Asked for free text it answered "Morgoth"
  to 2 s of silence; with the schema, silence and noise came back
  `speech: false` (4/4, 2026-11-11). The answer is Whisper's verbose_json, one
  neutral segment, no `words`. 0.8–1.3 s for a 2–3 s clip.
- **Speech:** Gemini TTS (`streamGenerateContent?alt=sse`, `x-goog-api-key`),
  24 kHz 16-bit mono PCM, first audio in 582 ms. Only a `pcm` request at
  24000 Hz can fall back (the Kortix voice asks exactly that). The voice is
  `Puck` for an Inworld voice the catalog describes as male, else `Kore`; the
  catalog is learned from `GET /audio/voices` and refreshed every 6 h.
- Nothing is answered until the first audio, so a vendor that fails first can
  still be replaced. The caller pays the model's list price either way.
- When both fail, the caller gets Inworld's failure. A failover status from a
  vendor (401/402/403/404/408/409/425) answers 503: it is Platinum's account,
  never the caller's.
- Audio requests are rows in `inference_requests` (model id, upstream, trail),
  like chat requests.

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
  `PT_INFERENCE_GOOGLE_API_KEY`, `PT_INFERENCE_INWORLD_API_KEY` in the lane's
  dotenvx profile (`PT_INFERENCE_BEDROCK_API_KEY` is set but no chain uses Bedrock yet) (`PT_INFERENCE_OPENROUTER_API_KEY` and
  `PT_INFERENCE_GROQ_API_KEY` are blank on prod: a blank key skips its steps).
  Remove a key by blanking it (`bun run env:set prod KEY ""`): deleting the
  line makes `infra/env.sh render` refuse every deploy ("keys exist on the box
  but not in the profile").
- Private models for one org: `PATCH /internal/admin/org-overrides/:orgId` with
  `{"set": {"inferenceModels": ["qwen3.8-27b", "gpt-oss-20b", "gemini-3.5-flash-lite",
  "whisper-large-v3", "whisper-large-v3-turbo", "inworld-tts-2", "inworld-tts-2-flash"]}}`.
  Keys: `PT_INFERENCE_ZEN_API_KEY` and `PT_INFERENCE_MORPH_API_KEY` (the fast
  models), `PT_INFERENCE_INWORLD_API_KEY` (Inworld's Basic credential, as the
  Inworld portal shows it), `PT_INFERENCE_GOOGLE_API_KEY` (the screen reader and
  the audio fallback).
- The abliterated model, for one org only and never by default: add
  `deepseek-v4.1-flash-abliterated` to that org's `inferenceModels`. `set` replaces the whole list, so send the org's
  current grants with them.

## Add or change a model

Edit `INFERENCE_MODELS`: id, limits, `price`, chain. A price change is a
deploy. Keep `price` equal to what the Kortix catalog bills
(`packages/llm-catalog` `MANAGED_MODELS[].pricing` in kortix-ai/suna).

## Prototype models: a config entry, no deploy

To try a model on one of our GPU boxes (a fine-tune, a new build), register it
live instead of adding it to `INFERENCE_MODELS`. Every control-plane node picks
it up on its next config refresh (20 s); nothing is built or deployed.

1. Serve the model behind an OpenAI-compatible endpoint (vLLM, SGLang) that
   requires a bearer (vLLM `--api-key`) and is reachable over **https**: the
   prompts and the bearer cross the internet. A box without its own TLS gets it
   from a tunnel, e.g. `cloudflared tunnel --url http://localhost:8000`.
   The box must not log prompts: `/models` lists a prototype as
   zero-data-retention (vLLM: leave `--enable-log-requests` off).
2. Once per lane, set the bearer every prototype box requires (a secret config
   key: redacted in every listing, never audited, sent to no other upstream).
   The value comes from stdin, never from an argument:

   ```bash
   jq -Rn '{value: input}' < box.key | curl -sS -X PUT "$API/internal/admin/config/inference.prototype_key" \
     -H @admin-auth.header -H 'content-type: application/json' --data-binary @-
   ```

   (`admin-auth.header` holds `authorization: Bearer <admin token>`.)
3. Register the model (admin, audited). The value is the whole list: send every
   prototype you keep.

   ```bash
   curl -sS -X PUT "$API/internal/admin/config/inference.prototype_models" \
     -H @admin-auth.header -H 'content-type: application/json' --data-binary @- <<'JSON'
   {"value": [{"id": "hula", "name": "Hula (prototype)",
     "url": "https://hula-1.example.trycloudflare.com/v1", "model": "hula", "capacity": 16,
     "contextLength": 131072, "maxOutputTokens": 16384,
     "price": {"input": 0.1, "cachedInput": 0.01, "output": 0.4},
     "fallback": "deepseek-v4.1-flash"}]}
   JSON
   ```

   `url` is the base before `/chat/completions` (https, or http to
   127.0.0.1/localhost only); `model` the id the box serves; `capacity`
   concurrent requests per control-plane node; `price` what the org is billed
   (USD per 1M tokens); `cost` (optional) what it costs us; `fallback`
   (optional) a model in code whose vendor chain takes overflow and box
   failures. Without a fallback the box is the only upstream: a full box
   answers 503 `model_unavailable`, an unreachable one a 5xx, and one that
   refuses the bearer a 503 (the box's 401 is our credential problem, never
   shown to the caller as theirs).
4. Grant it to the orgs that test it:
   `PATCH /internal/admin/org-overrides/:orgId` with
   `{"set": {"inferenceModels": [..., "hula"]}}` (the whole list).
5. Remove it: PUT the list without it (`DELETE /internal/admin/config/inference.prototype_models`
   drops every prototype). Its id is then an unknown model again.

Rules: a prototype is always private (listed and served only to granted orgs;
others get 404), an id a code model already has is ignored and logged, at most
20 prototypes, and the vendor-count rule (`MIN_VENDORS_PER_MODEL`) covers code
models only. A prototype that proves itself moves into `INFERENCE_MODELS` with
two vendors. The giga check `inference.prototype_model_live`
(`verify/giga/checks_inference.py`) proves the whole path on a lane with a
sandbox as the box.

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
attempt trail (`[{upstream, outcome, status, ms}]`), time to first token, total
time, input / cached / output tokens, whether the tokens were estimated,
Platinum's charge, the upstream's cost, region, a session hash and an error
class. No prompt or response content. It is written off the response path and
never blocks or fails a request.

`/admin` → **inference** (`GET /internal/admin/inference.json?hours=`) shows,
for 1h / 24h / 7d / 30d:

- revenue, upstream cost and margin (all orgs), and the P&L's inference line
  (external orgs, the same figures `/admin` → finance shows);
- requests, error rate, failover rate, tokens, time to first token;
- requests per upstream over time;
- per upstream: share, tokens, revenue, cost, margin, latency p50 / p95;
- per model: requests, failures, failovers, tokens, revenue, margin, latency;
- capacity: in-flight now and peak per upstream on this node, and
  utilization over the window (busy time / window, all nodes);
- failover reasons, error classes, top orgs.

Upstream names appear only here. No caller-facing response ever carries them.

## Vendor alerts (`apps/api/src/inferenceVendorHealth.ts`, `scripts/alert-cron.ts`)

Between 2026-10-28 and 2026-11-11 four vendors failed on prod and none paged:
OpenRouter's account was deleted (401), Morph and then Zen ran out of balance
(402), and Groq stopped answering (401). Failover hid three of them; Groq was
the only vendor behind the Kortix voice, and calls went silent for days.

alert-cron (every 2 min, each control plane, production only) now runs:

| Alert | Severity | Fires when |
|---|---|---|
| `inference_vendor_refused:<vendor>` | critical | the probe (a 4-token completion on the model Platinum routes to the vendor; Inworld: its voice list) gets 401/402/403/404, or Google 400 `API_KEY_INVALID`; or real requests in the last 10 min met 401/402/403 from it |
| `inference_unserved:<model>` | critical | ≥3 requests for the model in the last 10 min got no answer from any vendor |
| `inference_redundancy_lost` | warning | a model is left with fewer than 2 usable vendors (refused or no key) |

The probe runs even with no traffic: a fallback nobody is using is the one
that is dead when it is needed. Tunables: `PT_ALERT_INFERENCE_WINDOW_MIN` (10),
`PT_ALERT_INFERENCE_UNSERVED_COUNT` (3), `PT_ALERT_INFERENCE_FORCE=1` (run
outside production).

### A vendor refuses Platinum

1. Read the alert: the vendor, the status, and the models it backs.
2. 402: top up the vendor (Zen: opencode.ai console; Morph: morphllm.com
   dashboard). 401/403: the key was revoked or the account is gone; rotate it
   (`bun run env:set prod PT_INFERENCE_<VENDOR>_API_KEY <key>`, commit, deploy).
   404: the vendor retired the model; change the step's `model`.
3. A vendor that is gone for good: blank its key (never delete the line), and
   check that every model it backed still has two vendors
   (`inference_redundancy_lost` clears).
4. Confirm: `/admin` → inference shows the vendor serving again, and the alert
   stops within one 10-minute window.
