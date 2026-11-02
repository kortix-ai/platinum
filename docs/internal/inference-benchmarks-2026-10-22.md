# Inference benchmarks, 2026-10-22

Every upstream Platinum Inference can route `deepseek-v4.1-flash` and
`glm-5.3-flash` to, measured the same way with `verify/inference-bench`
(how to rerun: `verify/inference-bench/README.md`). Raw samples:
`verify/inference-bench/results/2026-10-22/{sweep,deep}.jsonl.gz`.

- **Targets:** Morph direct, OpenCode Zen, every OpenRouter endpoint in
  OpenRouter's zero-data-retention feed pinned on its own (29 DeepSeek, 35 GLM;
  quantization labelled; fp4 measured for reference only, it is not eligible
  for our pools), and Platinum Inference end to end (prod `6154fde2b`, dev).
- **Runner:** one macOS host in the EU over the public internet, 2026-10-22
  ~07:00–09:30 UTC. Network distance is in every TTFT: compare rows within this
  run, not with other runs.
- **Sizes:** sweep = a short generation task ×6 per target (max 1,000 output
  tokens) + a tool-call task ×2. Deep (16 core targets + 4 extra) = unique
  ~30k ×3 and ~120k ×2 prompts with 64 output tokens; a ~20k prefix sent twice
  (cache); 8 and 32 simultaneous short requests.
- **Spend:** 1,452 requests, 1,395 successful, about $1.47.
- **Statistics:** N is printed per row. With N = 6, p90 and max are near the
  worst sample; "mean ±95%" is a normal-approximation CI. Treat differences
  under ~30% in decode speed as noise unless the CI says otherwise.

## Headline

| | DeepSeek V4.1 Flash | GLM 5.3 Flash |
|---|---|---|
| Fastest first token (p50, short) | Morph direct 0.27 s | Morph direct 0.29 s |
| Fastest decode at c=32 (full precision) | together 294 tok/s, baseten 214 | fireworks/us 212, together 194 |
| Current first step (Morph) decode, c=1 / c=32 | 140 / 153 tok/s | **72 / 27 tok/s** |
| Current first step answers the short task | 6/6 | **0/6: all 1,000 tokens spent on reasoning** |
| Zen (second step) decode c=1 / c=32 | 150 / 129 | 154 / 154 |
| Platinum prod vs Morph direct, TTFT p50 short | +0.26 s (0.53 vs 0.27) | +0.25 s (0.54 vs 0.29) |
| Platinum prod at 120k prefill | 3.08 s TTFT, 26k tok/s | 4.71 s, 21k tok/s |
| Current OpenRouter pool | deepinfra/fp8 (from 11-24): 87–98 tok/s, flex variant TTFT 33 s | **fireworks: 429 on 8/8** — the last step is down |
| Prompt cache through Platinum (~20k prefix) | 17,536/17,608 cached, cost 3% of cold | 8,960/16,890 cached, cost 58% |

## Findings

1. **GLM's first step is the weak point.** Morph direct GLM put all 1,000
   output tokens into reasoning on 6 of 6 short tasks (no answer within the
   budget) and decoded at 72 tok/s alone and 27 tok/s at 32 concurrent.
   Through Platinum (Morph first) GLM answered after 4.4–16 s. Zen, together and
   fireworks/us answer in 2–5 s at 150–250 tok/s.
2. **GLM's OpenRouter pool is broken today.** Its only cleared member,
   `fireworks`, answered 429 to all 8 requests (sweep). `fireworks/us` and
   `together` served 6/6 and 32/32.
3. **DeepSeek's chain is healthy.** Morph direct has the best TTFT, ~150 tok/s
   decode, no errors at 32 concurrent, and the lowest cost. together and
   baseten decode 2× faster but cost our full sell price.
4. **Platinum's overhead is about +0.25 s TTFT** (EU runner → fr-par control
   plane → upstream) and no measurable decode or prefill penalty. At c=8 one
   Platinum prod request took 5.07 s TTFT (p90); Morph direct showed the same
   tail (4.30 s), so it is the upstream.
5. **Morph direct reported no cached tokens** on a repeated ~20k prefix (N=1
   per model), while Zen, baseten, together and Platinum reported 96–99% cached
   for DeepSeek. Platinum's DeepSeek cache hit means that request was not served
   from Morph's cache, or Morph reports it in a field we do not read: unresolved,
   check with Morph. Every GLM fp4 endpoint and inference-net reported 0 cached.
6. **Reasoning share** of output tokens on the short task: DeepSeek 35%
   (Morph) – 69% (Zen); GLM 69–100%. Cost and latency per answer follow it.
7. **Avoid:** `deepinfra/fp8/flex` (TTFT 33 s), `reka` (TTFT p90 16 s),
   `near-ai/fp8` (10 tok/s, 429s), `modal/nvfp4`, `baseten/fp8*` and
   `fireworks` for GLM (429 on every request this run).

## Recommendations (not applied: routing and prices are the owner's call)

- **GLM order: Zen → Morph → OpenRouter [together, fireworks/us]** instead of
  Morph first. Cost: Zen's public GLM price equals our sell price
  ($0.15 / $0.03 / $0.50), so Zen-served GLM has zero margin; Morph direct is
  $0.10 / $0.02 / $0.35. Alternative that keeps margin: keep Morph first but
  send `reasoning_effort: low` by default for GLM on Morph, then re-measure.
  Either way, replace the GLM pool member `fireworks` with `together` (in the
  pool from 2026-11-24) and `fireworks/us` — note fireworks/us lists
  $0.225 / $0.045 / $0.75, above our sell price.
- **DeepSeek order: keep Morph → Zen → OpenRouter.** Widen the DeepSeek pool
  beyond deepinfra (slow, flex variant unusable) with `baseten` and
  `inference-net/fp8` once their hosts are cleared subprocessors.
- **Benchmark nightly** with `--phase sweep --n 3` (~$0.10) so a dead pool
  member (like GLM fireworks today) is caught before failover needs it.

## GPU sizing inputs (what a box must beat to take the first step)

| Per request, short task | DeepSeek | GLM |
|---|---|---|
| TTFT p50 | ≤ 0.3 s (Morph direct) | ≤ 0.7 s (Zen) |
| Decode tok/s at 32 concurrent | ≥ 150 (Morph), 294 best | ≥ 154 (Zen), 212 best |
| Prefill at 120k | ≥ 25k tok/s (≤ 4 s TTFT) | ≥ 20k tok/s (≤ 5 s) |
| Prompt cache | must hit on repeated prefixes (agents resend ~95% of each turn) | same |
| Cost to beat per 1M (input / cached / output) | $0.15 / $0.003 / $0.60 (Morph) | $0.10 / $0.02 / $0.35 (Morph), $0.15 / $0.03 / $0.50 (Zen) |

Rerun the harness against a box with `BENCH_SELF_URL` / `BENCH_SELF_MODEL_*`
before giving it traffic; it reports the same tables.

## Tables

### Sweep: every target, short task (N per row, sequential)

TTFT = first token of any kind (reasoning or answer). Decode = output tokens/s from first to last token. Times in seconds.

#### deepseek-v4.1-flash

| Target | Quant | N | OK | TTFT p50 | TTFT p90 | TTFT max | Answer p50 | Decode tok/s p50 | Decode mean ±95% | E2E p50 | Tool ok | $/req mean | Errors |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| morph |  | 6 | 6 | 0.27 | 0.85 | 0.85 | 0.93 | 140 | 174 ±38 | 2.65 | 2/2 | 0.00024 |  |
| openrouter:inference-net/us | fp8 | 6 | 6 | 0.28 | 0.64 | 0.64 | 1.03 | 204 | 214 ±41 | 2.21 | 2/2 | 0.00024 |  |
| openrouter:together | unknown | 6 | 6 | 0.28 | 0.54 | 0.54 | 0.73 | 376 | 391 ±85 | 1.61 | 2/2 | 0.00062 |  |
| openrouter:morph/fp8 | fp8 | 6 | 6 | 0.30 | 0.33 | 0.33 | 1.04 | 182 | 187 ±28 | 2.30 | 2/2 | 0.00025 |  |
| openrouter:baseten | unknown | 6 | 6 | 0.32 | 0.38 | 0.38 | 0.85 | 286 | 318 ±73 | 1.57 | 2/2 | 0.00055 |  |
| openrouter:inference-net/fp8 | fp8 | 6 | 6 | 0.33 | 0.85 | 0.85 | 0.85 | 195 | 184 ±49 | 2.20 | 2/2 | 0.00026 |  |
| openrouter:phala | unknown | 6 | 6 | 0.38 | 1.01 | 1.01 | 0.92 | 455 | 450 ±41 | 1.26 | 2/2 | 0.00055 |  |
| openrouter:open-inference/fp4 | fp4 | 6 | 6 | 0.38 | 0.74 | 0.74 | 11.06 | 59 | 60 ±4 | 15.20 | 2/2 | 0.00106 |  |
| openrouter:wafer/mxfp4 | mxfp4 | 6 | 6 | 0.39 | 1.20 | 1.20 | 1.59 | 123 | 157 ±44 | 3.35 | 2/2 | 0.00023 |  |
| openrouter:sail-research/fp4/us | fp4 | 6 | 6 | 0.44 | 0.85 | 0.85 | 6.98 | 69 | 81 ±13 | 8.93 | 2/2 | 0.00010 |  |
| openrouter:primeintellect | unknown | 6 | 6 | 0.49 | 2.11 | 2.11 | 2.81 | 42 | 122 ±76 | 3.70 | 2/2 | 0.00075 |  |
| openrouter:crusoe/fp8 | fp8 | 6 | 6 | 0.50 | 0.85 | 0.85 | 1.41 | 130 | 148 ±36 | 3.87 | 2/2 | 0.00049 |  |
| platinum-dev |  | 6 | 6 | 0.50 | 0.95 | 0.95 | 1.05 | 198 | 203 ±20 | 2.51 | 2/2 | 0.00052 |  |
| openrouter:deepinfra/fp8/priority | fp8 | 6 | 6 | 0.52 | 0.82 | 0.82 | 2.35 | 98 | 108 ±13 | 4.74 | 2/2 | 0.00020 |  |
| platinum-prod |  | 6 | 6 | 0.53 | 0.92 | 0.92 | 1.25 | 172 | 192 ±32 | 2.84 | 2/2 | 0.00061 |  |
| openrouter:sail-research/fp4 | fp4 | 6 | 6 | 0.58 | 0.91 | 0.91 | 2.28 | 80 | 83 ±15 | 4.69 | 2/2 | 0.00007 |  |
| openrouter:parasail/fp8 | fp8 | 6 | 6 | 0.59 | 1.45 | 1.45 | 1.88 | 105 | 136 ±57 | 3.65 | 2/2 | 0.00056 |  |
| openrouter:deepinfra/fp8 | fp8 | 6 | 6 | 0.60 | 0.66 | 0.66 | 2.78 | 87 | 93 ±11 | 5.23 | 2/2 | 0.00015 |  |
| openrouter:makora/fp8 | fp8 | 6 | 6 | 0.65 | 1.22 | 1.22 | 2.63 | 105 | 108 ±15 | 5.22 | 2/2 | 0.00059 |  |
| openrouter:relace | unknown | 6 | 6 | 0.69 | 1.17 | 1.17 | 2.82 | 132 | 207 ±90 | 3.97 | 2/2 | 0.00032 |  |
| openrouter:ionstream | unknown | 6 | 6 | 0.73 | 0.94 | 0.94 | 1.85 | 131 | 134 ±4 | 3.51 | 2/2 | 0.00033 |  |
| openrouter:fireworks | unknown | 6 | 6 | 0.88 | 1.38 | 1.38 | 2.09 | 132 | 130 ±4 | 4.31 | 2/2 | 0.00055 |  |
| openrouter:reka | unknown | 6 | 6 | 0.97 | 16.50 | 16.50 | 16.99 | 34 | 80 ±50 | 18.88 | 2/2 | 0.00033 |  |
| zen |  | 6 | 6 | 1.05 | 2.12 | 2.12 | 5.63 | 150 | 154 ±8 | 7.15 | 2/2 | 0.00110 |  |
| openrouter:novita/fp8 | fp8 | 6 | 6 | 1.07 | 1.69 | 1.69 | 2.50 | 171 | 173 ±8 | 3.89 | 2/2 | 0.00067 |  |
| openrouter:siliconflow/fp8 | fp8 | 6 | 6 | 1.53 | 2.69 | 2.69 | 2.65 | 170 | 178 ±13 | 4.01 | 2/2 | 0.00051 |  |
| openrouter:deepinfra/fp8/flex | fp8 | 6 | 6 | 33.31 | 48.56 | 48.56 | 33.73 | 98 | 97 ±10 | 36.50 | 2/2 | 0.00011 |  |
| openrouter:decart/fp4 | fp4 | 6 | 5 | 0.84 | 5.24 | 5.24 | 5.37 | 111 | 109 ±5 | 6.42 | 0/2 | 0.00011 | 429×3 |
| openrouter:cloudflare | unknown | 6 | 5 | 2.43 | 3.13 | 3.13 | 5.43 | 95 | 103 ±16 | 6.83 | 2/2 | 0.00030 | 429×1 |

#### glm-5.3-flash

| Target | Quant | N | OK | TTFT p50 | TTFT p90 | TTFT max | Answer p50 | Decode tok/s p50 | Decode mean ±95% | E2E p50 | Tool ok | $/req mean | Errors |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| morph |  | 6 | 6 | 0.29 | 0.39 | 0.39 | – | 72 | 78 ±22 | 13.14 | 2/2 | 0.00035 |  |
| openrouter:inference-net/fp4 | fp4 | 6 | 6 | 0.36 | 3.51 | 3.51 | 7.40 | 75 | 86 ±33 | 9.39 | 2/2 | 0.00035 |  |
| openrouter:inference-net/us | fp4 | 6 | 6 | 0.37 | 1.23 | 1.23 | 14.95 | 60 | 64 ±11 | 14.13 | 2/2 | 0.00039 |  |
| openrouter:together | unknown | 6 | 6 | 0.39 | 0.53 | 0.53 | 2.62 | 203 | 212 ±27 | 3.65 | 2/2 | 0.00040 |  |
| openrouter:open-inference/fp4 | fp4 | 6 | 6 | 0.41 | 0.50 | 0.50 | 1.90 | 81 | 84 ±5 | 6.20 | 2/2 | 0.00026 |  |
| openrouter:wafer/nvfp4 | nvfp4 | 6 | 6 | 0.43 | 0.73 | 0.73 | 0.45 | 132 | 146 ±34 | 2.13 | 2/2 | 0.00005 |  |
| openrouter:reka | unknown | 6 | 6 | 0.44 | 2.06 | 2.06 | 11.27 | 41 | 39 ±6 | 15.83 | 2/2 | 0.00123 |  |
| openrouter:primeintellect | unknown | 6 | 6 | 0.50 | 0.56 | 0.56 | 6.08 | 150 | 149 ±10 | 7.03 | 2/2 | 0.00050 |  |
| openrouter:crusoe/fp4 | fp4 | 6 | 6 | 0.51 | 1.06 | 1.06 | 6.80 | 56 | 61 ±11 | 14.09 | 2/2 | 0.00045 |  |
| openrouter:sail-research/fp4 | fp4 | 6 | 6 | 0.52 | 0.61 | 0.61 | 10.71 | 54 | 64 ±18 | 14.66 | 2/2 | 0.00022 |  |
| openrouter:morph/fp8 | fp8 | 6 | 6 | 0.52 | 1.00 | 1.00 | 10.83 | 43 | 57 ±19 | 16.06 | 2/2 | 0.00061 |  |
| platinum-prod |  | 6 | 6 | 0.54 | 0.65 | 0.65 | 8.49 | 81 | 94 ±20 | 9.18 | 2/2 | 0.00045 |  |
| openrouter:digitalocean | unknown | 6 | 6 | 0.54 | 0.72 | 0.72 | 3.88 | 250 | 254 ±25 | 4.48 | 2/2 | 0.00043 |  |
| openrouter:fireworks/us | unknown | 6 | 6 | 0.55 | 0.73 | 0.73 | 2.15 | 252 | 256 ±7 | 4.38 | 2/2 | 0.00066 |  |
| openrouter:sail-research/us | fp4 | 6 | 6 | 0.55 | 0.94 | 0.94 | 14.67 | 52 | 66 ±14 | 13.99 | 2/2 | 0.00023 |  |
| openrouter:deepinfra/fp4 | fp4 | 6 | 6 | 0.60 | 1.29 | 1.29 | 0.89 | 23 | 36 ±26 | 9.54 | 2/2 | 0.00013 |  |
| openrouter:coreweave/nvfp4 | nvfp4 | 6 | 6 | 0.60 | 0.90 | 0.90 | 3.71 | 276 | 268 ±25 | 4.23 | 2/2 | 0.00049 |  |
| openrouter:venice | unknown | 6 | 6 | 0.62 | 0.88 | 0.88 | 0.84 | 130 | 141 ±14 | 2.46 | 2/2 | 0.00015 |  |
| openrouter:nextbit/fp4 | fp4 | 6 | 6 | 0.63 | 2.91 | 2.91 | 20.46 | 45 | 47 ±7 | 23.07 | 2/2 | 0.00075 |  |
| platinum-dev |  | 6 | 6 | 0.66 | 1.25 | 1.25 | 13.86 | 37 | 56 ±23 | 22.96 | 2/2 | 0.00051 |  |
| zen |  | 6 | 6 | 0.73 | 0.85 | 0.85 | 4.91 | 154 | 157 ±6 | 6.35 | 2/2 | 0.00042 |  |
| openrouter:siliconflow/fp8 | fp8 | 6 | 6 | 1.24 | 1.91 | 1.91 | 19.51 | 42 | 60 ±25 | 23.79 | 2/2 | 0.00055 |  |
| openrouter:relace | unknown | 6 | 6 | 1.29 | 1.57 | 1.57 | 10.37 | 88 | 91 ±30 | 12.25 | 2/2 | 0.00018 |  |
| openrouter:novita/fp8 | fp8 | 6 | 6 | 1.60 | 42.93 | 42.93 | 5.67 | 105 | 109 ±7 | 7.97 | 2/2 | 0.00025 |  |
| openrouter:z-ai/fp8 | fp8 | 6 | 6 | 1.68 | 1.80 | 1.80 | 7.14 | 118 | 118 ±5 | 9.45 | 2/2 | 0.00046 |  |
| openrouter:phala/nvfp4 | nvfp4 | 6 | 6 | 1.91 | 3.70 | 3.70 | 5.10 | 69 | 78 ±16 | 8.17 | 2/2 | 0.00029 |  |
| openrouter:makora | unknown | 6 | 5 | 0.34 | 0.39 | 0.39 | 5.06 | 107 | 104 ±11 | 9.63 | 2/2 | 0.00045 | 429×1 |
| openrouter:parasail/fp4 | fp4 | 6 | 5 | 0.62 | 1.90 | 1.90 | 7.85 | 105 | 114 ±16 | 10.08 | 0/2 | 0.00050 | 429×3 |
| openrouter:inceptron/fp8 | fp8 | 6 | 5 | 0.73 | 1.33 | 1.33 | 11.08 | 73 | 73 ±12 | 13.10 | 2/2 | 0.00067 | 429×1 |
| openrouter:near-ai/fp8 | fp8 | 6 | 4 | 0.93 | 3.68 | 3.68 | 84.27 | 10 | 14 ±6 | 57.15 | 1/2 | 0.00047 | 429×3 |
| openrouter:parasail/fast | fp4 | 6 | 1 | 0.65 | 0.65 | 0.65 | 6.27 | 124 | 124 ±– | 7.65 | 1/2 | 0.00055 | 429×6 |
| openrouter:modal/nvfp4 | nvfp4 | 6 | 0 | – | – | – | – | – | – | – | 0/2 | – | 429×8 |
| openrouter:baseten/fp8/us | fp8 | 6 | 0 | – | – | – | – | – | – | – | 0/2 | – | 429×8 |
| openrouter:fireworks | unknown | 6 | 0 | – | – | – | – | – | – | – | 0/2 | – | 429×8 |
| openrouter:baseten/fp8 | fp8 | 6 | 0 | – | – | – | – | – | – | – | 0/2 | – | 429×8 |

### Prefill: unique ~30k / ~120k token prompts (no cache), 64 output tokens

#### deepseek-v4.1-flash

| Target | 30k N/ok | 30k TTFT p50 | 30k prefill tok/s | 120k N/ok | 120k TTFT p50 | 120k prefill tok/s |
|---|---|---|---|---|---|---|
| platinum-dev | 3/3 | 1.67 | 15828 | 2/2 | 4.19 | 19896 |
| openrouter:inference-net/fp8 | 3/3 | 1.43 | 18432 | 2/2 | 3.86 | 25055 |
| morph | 3/3 | 1.86 | 14208 | 2/2 | 3.76 | 23587 |
| zen | 3/3 | 2.43 | 10854 | 2/2 | 4.73 | 22258 |
| platinum-prod | 3/3 | 1.93 | 13653 | 2/2 | 3.08 | 26412 |
| openrouter:inference-net/us | 3/3 | 1.03 | 25539 | 2/2 | 3.53 | 28313 |
| openrouter:baseten | 3/3 | 1.18 | 22360 | 2/2 | 2.13 | 34456 |
| openrouter:morph/fp8 | 3/3 | 1.44 | 18352 | 2/2 | 2.95 | 25036 |
| openrouter:together | 3/3 | 0.69 | 38468 | 2/2 | 2.49 | 40075 |
| openrouter:phala | 3/3 | 2.47 | 10687 | 2/2 | 5.58 | 16786 |

#### glm-5.3-flash

| Target | 30k N/ok | 30k TTFT p50 | 30k prefill tok/s | 120k N/ok | 120k TTFT p50 | 120k prefill tok/s |
|---|---|---|---|---|---|---|
| morph | 3/3 | 2.00 | 12635 | 2/2 | 3.68 | 27357 |
| zen | 3/3 | 2.36 | 10714 | 2/2 | 4.94 | 15747 |
| platinum-prod | 3/3 | 2.39 | 10594 | 2/2 | 4.71 | 21263 |
| platinum-dev | 3/3 | 1.96 | 12925 | 2/2 | 4.60 | 14002 |
| openrouter:wafer/nvfp4 | 3/3 | 1.56 | 16254 | 2/2 | 4.18 | 24166 |
| openrouter:inference-net/fp4 | 3/3 | 1.80 | 14038 | 2/2 | 4.18 | 23808 |
| openrouter:together | 3/3 | 1.00 | 25372 | 2/2 | 3.14 | 14819 |
| openrouter:open-inference/fp4 | 3/3 | 1.38 | 18327 | 2/2 | 1.81 | 9175 |
| openrouter:coreweave/nvfp4 | 3/2 | 1.38 | 386 | 2/2 | 3.61 | 22523 |
| openrouter:fireworks/us | 3/3 | 2.13 | 11863 | 2/2 | 4.67 | 14438 |

### Prompt cache: the same ~20k prefix twice

| Model | Target | Cold TTFT | Warm TTFT | Warm cached tokens / prompt | Warm cost vs cold |
|---|---|---|---|---|---|
| deepseek-v4.1-flash | openrouter:inference-net/us | 0.61 | 1.04 | 0 / 17585 | 100% |
| deepseek-v4.1-flash | openrouter:inference-net/fp8 | 0.67 | 0.60 | 0 / 17581 | 99% |
| deepseek-v4.1-flash | platinum-prod | 0.92 | 0.58 | 17536 / 17608 | 3% |
| deepseek-v4.1-flash | morph | 0.73 | 0.61 | 0 / 17609 | 100% |
| deepseek-v4.1-flash | platinum-dev | 0.95 | 0.59 | 17536 / 17608 | 4% |
| deepseek-v4.1-flash | zen | 1.58 | 1.45 | 17474 / 17610 | 4% |
| deepseek-v4.1-flash | openrouter:baseten | 0.53 | 1.15 | 17408 / 17609 | 5% |
| deepseek-v4.1-flash | openrouter:morph/fp8 | 1.60 | 1.01 | 17536 / 17608 | 10% |
| glm-5.3-flash | zen | 1.53 | 1.39 | 16832 / 16890 | 21% |
| glm-5.3-flash | openrouter:wafer/nvfp4 | 1.56 | 0.93 | 16832 / 16890 | 81% |
| glm-5.3-flash | morph | 1.17 | 2.17 | 0 / 16891 | 100% |
| glm-5.3-flash | platinum-dev | 1.37 | 1.49 | 8960 / 16890 | 58% |
| glm-5.3-flash | platinum-prod | 1.91 | 2.84 | 8960 / 16889 | 58% |
| glm-5.3-flash | openrouter:inference-net/fp4 | 1.89 | 1.05 | 0 / 16890 | 100% |
| glm-5.3-flash | openrouter:together | 1.27 | 0.78 | 16768 / 16888 | 22% |
| glm-5.3-flash | openrouter:open-inference/fp4 | 0.63 | 0.60 | 0 / 16908 | 100% |
| deepseek-v4.1-flash | openrouter:together | 0.38 | 0.45 | 0 / 17609 | 100% |
| glm-5.3-flash | openrouter:fireworks/us | 1.39 | 0.91 | 16832 / 16888 | 21% |
| deepseek-v4.1-flash | openrouter:phala | 1.97 | 1.53 | 17408 / 17608 | 4% |
| glm-5.3-flash | openrouter:coreweave/nvfp4 | 1.10 | 0.62 | 16832 / 16889 | 15% |

### Concurrency: 8 and 32 simultaneous short requests vs sequential

| Model | Target | c=1 TTFT p50 | c=8 ok | c=8 TTFT p50 / p90 | c=8 decode p50 | c=32 ok | c=32 TTFT p50 / p90 | c=32 decode p50 | c=32 errors |
|---|---|---|---|---|---|---|---|---|---|
| deepseek-v4.1-flash | openrouter:inference-net/fp8 | 0.33 | 8/8 | 0.79 / 0.88 | 143 | 32/32 | 0.59 / 0.82 | 167 |  |
| deepseek-v4.1-flash | openrouter:inference-net/us | 0.28 | 8/8 | 0.69 / 0.84 | 151 | 32/32 | 0.72 / 0.87 | 162 |  |
| deepseek-v4.1-flash | platinum-dev | 0.50 | 8/8 | 0.87 / 0.92 | 160 | 32/32 | 0.89 / 1.21 | 157 |  |
| deepseek-v4.1-flash | platinum-prod | 0.53 | 8/8 | 0.88 / 5.07 | 161 | 32/32 | 0.86 / 0.92 | 143 |  |
| deepseek-v4.1-flash | morph | 0.27 | 8/8 | 0.70 / 4.30 | 169 | 32/32 | 0.67 / 0.85 | 153 |  |
| deepseek-v4.1-flash | zen | 1.05 | 8/8 | 1.25 / 1.49 | 131 | 32/32 | 1.64 / 3.50 | 129 |  |
| deepseek-v4.1-flash | openrouter:baseten | 0.32 | 8/8 | 0.39 / 0.43 | 330 | 32/32 | 0.31 / 0.45 | 214 |  |
| deepseek-v4.1-flash | openrouter:morph/fp8 | 0.30 | 8/8 | 0.29 / 0.46 | 174 | 32/32 | 0.39 / 0.52 | 176 |  |
| glm-5.3-flash | zen | 0.73 | 8/8 | 0.91 / 1.43 | 154 | 32/32 | 1.00 / 1.09 | 154 |  |
| glm-5.3-flash | openrouter:wafer/nvfp4 | 0.43 | 8/8 | 0.60 / 0.68 | 145 | 32/32 | 0.63 / 0.72 | 134 |  |
| glm-5.3-flash | morph | 0.29 | 8/8 | 1.00 / 1.12 | 55 | 32/32 | 0.83 / 1.03 | 27 |  |
| glm-5.3-flash | openrouter:inference-net/fp4 | 0.36 | 8/8 | 0.48 / 0.80 | 46 | 32/32 | 0.53 / 1.18 | 78 |  |
| glm-5.3-flash | platinum-dev | 0.66 | 8/8 | 0.60 / 0.67 | 24 | 32/32 | 1.15 / 1.20 | 48 |  |
| glm-5.3-flash | platinum-prod | 0.54 | 8/8 | 1.46 / 1.97 | 35 | 32/32 | 1.42 / 1.49 | 59 |  |
| glm-5.3-flash | openrouter:together | 0.39 | 8/8 | 0.38 / 2.36 | 186 | 32/32 | 0.41 / 1.36 | 194 |  |
| glm-5.3-flash | openrouter:open-inference/fp4 | 0.41 | 8/8 | 0.81 / 1.12 | 47 | 32/32 | 0.83 / 0.98 | 54 |  |
| deepseek-v4.1-flash | openrouter:together | 0.28 | 8/8 | 0.61 / 0.78 | 372 | 32/32 | 0.66 / 0.70 | 294 |  |
| glm-5.3-flash | openrouter:fireworks/us | 0.55 | 8/8 | 0.66 / 0.81 | 215 | 32/32 | 0.65 / 0.88 | 212 |  |
| deepseek-v4.1-flash | openrouter:phala | 0.38 | 8/8 | 0.60 / 0.60 | 234 | 32/32 | 1.11 / 2.06 | 162 |  |
| glm-5.3-flash | openrouter:coreweave/nvfp4 | 0.60 | 2/8 | 0.66 / 15.34 | 242 | 32/32 | 0.98 / 1.51 | 245 |  |

### Spend

1452 requests, 1395 successful, estimated spend $1.47 (reported usage.cost where the upstream returns it, else the price table; failed requests are not counted).



## Proxy latency loop and stress test (2026-10-22, PRs #1851, #1852, this PR)

### Where time to first token goes (dev, `inference_requests.phases`, p50)

| Iteration | middleware | gate | parse+prep+peek | upstream headers | server-side TTFT |
|---|---|---|---|---|---|
| 1 measured (#1851), Morph | 0.5 ms | 1.1 ms | 0.4 ms | 234 ms | 237 ms |
| 2 gate without DB round trip (#1852), Morph | 0.2 ms | 0.0 ms | 0.3 ms | 243 ms | 244 ms |
| 2, Zen (GLM) | 0.2 ms | 0.0 ms | 0.3 ms | 785 ms | 797 ms |

The proxy's own share is now ~0.5 ms p50: everything else is the upstream's
time to headers from fr-par. The benchmark's +250 ms came from the client's
network path: the runner was ~200 ms from fr-par (warm round trip to dev
215 ms, ping 208 ms) and ~190 ms from Morph, so a request through Platinum
pays caller → fr-par → vendor where a direct call pays caller → vendor.
Idle TLS connections to the vendors last 30 s and are gone at 90 s; a fresh
one costs 500–770 ms vs 140–250 ms warm, so `inferenceWarm.ts` keeps one warm.

Network options (recommendations, not built): serve inference ingress in the
region of the caller's traffic (the Kortix API runs in eu-west-2; a London or
US ingress next to the Kortix API and the vendors' US POPs removes the
Atlantic crossing for US callers), or let the Kortix gateway call Platinum
over a kept-alive connection (it already reuses connections).

### Stress through Platinum dev (100% of traffic, one CP node, 2026-10-22 23:19–23:22 UTC)

| Model | Concurrency × 30 s | Requests | 200 | 429 | TTFT p50 / p90 / p99 | 30k-prompt TTFT p50 / p90 |
|---|---|---|---|---|---|---|
| DeepSeek | 50 | 915 | 882 | 33 | 831 / 1702 / 2566 ms | 1633 / 2885 ms |
| DeepSeek | 100 | 2042 | 2042 | 0 | 1265 / 2126 / 3733 ms | 1927 / 2857 ms |
| GLM | 50 | 756 | 756 | 0 | 1070 / 1620 / 5182 ms | 2001 / 2878 ms |
| GLM | 100 | 897 | 897 | 0 | 914 / 1297 / 2964 ms | 2182 / 2916 ms |

Served by: Morph 3,703 (77%), Zen 1,088 (23%). The 33 refusals were all
three steps answering 429 for the same request, with the first breaker rule
(below) moving the whole burst between Morph and Zen.

### Direct to the vendors (25 concurrent × 20 s, same client)

| Upstream / model | Requests | 200 | TTFT p50 / p90 / p99 | 30k TTFT p50 / p90 |
|---|---|---|---|---|
| Morph DeepSeek | 904 | 904 | 296 / 474 / 1307 ms | 738 / 1183 ms |
| Morph GLM | 69 | 69 | 2483 / 12611 / 24374 ms | 9564 / 30475 ms |
| Zen DeepSeek | 363 | 363 | 726 / 1348 / 2171 ms | 1448 / 2279 ms |
| Zen GLM | 440 | 440 | 804 / 1097 / 1577 ms | 1504 / 2037 ms |

Morph's GLM collapses under concurrency; GLM's Zen-first order (#1849) is right.

### Breaker under the burst — fixed in this PR

The first rule (open after 5 consecutive failures) opened Morph for DeepSeek at
5 failures out of 307 requests, then Zen at 15 of 503: every request then
started at the other vendor, overloaded it, and the breakers flapped (requests
in flight succeeding after the breaker opened closed it again). Now a breaker
opens only when ≥25% of the window failed (or ≥50% of ≥10), and only the
half-open probe closes it.

### No request lost or double-billed

Dev admin org, before → after the stress run:
`inference_requests` 240 → 4,850 requests (+4,610: 4,577 served, 33 failed),
and the stress client counted 4,610 responses (4,577 × 200, 33 × 429).
Billing usage rows grew by the same served set (381 → 4,958 requests:
+4,577 metered). The 33 refused requests were never metered.
