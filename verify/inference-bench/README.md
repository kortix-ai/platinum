# Inference benchmark

Measures every upstream Platinum Inference can route a named model to, the same
way: Morph direct, OpenCode Zen, each OpenRouter zero-data-retention endpoint
pinned on its own, Platinum Inference itself (dev and prod, to measure our
overhead), and, when given, a self-hosted OpenAI-compatible endpoint (a GPU box
we run). Models: `deepseek-v4.1-flash`, `glm-5.3-flash` (`MODELS` in `run.ts`).

| File | Role |
|---|---|
| `run.ts` | Targets, prompts, one streamed request → one JSONL sample, the `sweep` and `deep` phases |
| `report.ts` | Markdown tables from a run directory |

## Run

Keys come from the environment (never argv). A target whose key is unset is
skipped.

```sh
export BENCH_MORPH_KEY=… BENCH_ZEN_KEY=… BENCH_OPENROUTER_KEY=…      # vendor keys (apps/api: bun run env:get prod PT_INFERENCE_*_API_KEY)
export BENCH_PLATINUM_PROD_KEY=… BENCH_PLATINUM_DEV_KEY=…            # pt_live_ keys with the inference scope
# A GPU box: any OpenAI-compatible endpoint, plus its served model name per model family.
export BENCH_SELF_URL=https://gpu-1.example/v1 BENCH_SELF_KEY=… BENCH_SELF_MODEL_DEEPSEEK=deepseek-v4.1-flash
bun verify/inference-bench/run.ts --phase sweep --n 6 --out out/bench   # every target: short task ×N, tool task ×2
bun verify/inference-bench/run.ts --phase deep --out out/bench          # core targets: prefill 30k/120k, cache, concurrency 8/32
bun verify/inference-bench/report.ts out/bench > out/bench/report.md
```

`--only <regex>` limits targets (matched against `<model>:<target>`). `deep`
runs every direct, Platinum and self target plus the best `--core` (default 4)
OpenRouter endpoints per model from the sweep (all requests succeeded, lowest
median TTFT).

## What each sample records

One streamed request (`stream_options.include_usage`): TTFT (first token of any
kind, reasoning included), time to the first answer token, end-to-end time,
decode speed (output tokens − 1 over first-to-last token), prefill speed
(uncached prompt tokens over TTFT), prompt / cached / output / reasoning
tokens, cost (`usage.cost` when the upstream reports it, else the price table
in `run.ts` or OpenRouter's endpoint price), tool-call correctness, and the
HTTP status and error text on failure. Prompts carry a nonce at the start so no
upstream serves them from a prompt cache, except the cache test, which repeats
a fixed ~20k-token prefix on purpose.

## Reading the numbers

- Measured from wherever the runner runs: network distance to each upstream is
  part of TTFT. Compare targets within one run.
- `p90`/`max` with N = 6 are close to the worst sample: the tables print N.
- A GPU box is worth a first-step slot when its decode tok/s and TTFT under the
  concurrency it will carry beat the vendor first step; `docs/internal/inference-benchmarks-*.md`
  holds the dated results and the comparison to beat.
