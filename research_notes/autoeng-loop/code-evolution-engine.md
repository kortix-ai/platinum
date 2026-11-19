# Code-evolution engine — the hardest net-new component

**Status:** phase 0 — deep research synthesizing (slices: AlphaEvolve/FunSearch internals,
LLM-as-optimizer). **Updated:** 2026-10-13.
Depends on [`optimizer-core.md`](./optimizer-core.md) §2.4/§5 (this is the "write this" engine) and
[`benchmark-design.md`](./benchmark-design.md) (the verifiable evaluator it evolves against).

**Why this is the hard part.** Config-knob tuning is a solved shape (Optuna + BoTorch, §optimizer-
core). Evolving *code* under a verifiable evaluator is not packaged anywhere — it's the AlphaEvolve/
FunSearch pattern, and we'd build it. It's also where reward-hacking risk is highest (code can game
the gate in ways a numeric knob can't).

## 1. The AlphaEvolve / FunSearch architecture (synthesized)

**Lineage:** FunSearch evolves a *single* Python function toward a scalar; AlphaEvolve generalizes
to evolve *whole files / multiple functions* with an LLM ensemble.
[FunSearch Nature'23](https://www.nature.com/articles/s41586-023-06924-6) ·
[AlphaEvolve whitepaper 2506.13131](https://arxiv.org/abs/2506.13131) ·
[full HTML §2.2–2.6](https://arxiv.org/html/2506.13131v1)

1. **Evolutionary database.** FunSearch = **islands** (independent populations); within an island,
   programs cluster by signature, sampled by **softmax-over-score with decaying temperature**
   (explore→exploit) favoring shorter programs; periodically the **worst half of islands is
   discarded and reseeded** from a top island. AlphaEvolve adds **MAP-Elites** (best program per
   feature-grid niche) on top of islands → samples both high-score **parents** and diverse
   **inspirations**. [OpenEvolve reference impl](https://github.com/algorithmicsuperintelligence/openevolve)
   (`num_islands`, `migration_interval`, ring migration, `feature_dimensions`/`feature_bins`).
2. **Prompt.** Multiple DB-sampled solutions + system instructions, each rendered with **its
   execution result and scores**; k programs sorted ascending by score ("best-shot"). AlphaEvolve
   adds **meta-prompt evolution** (LLM proposes its own mutation instructions).
3. **Diff format.** **SEARCH/REPLACE blocks** (`<<<<<<< SEARCH` / `=======` / `>>>>>>> REPLACE`)
   for surgical edits to large files; full-rewrite only for tiny targets.
4. **Evaluator.** An **evaluation cascade** — cheap small-scale screen → main tests of increasing
   difficulty → kill faulty programs early; multi-metric (some graded by separate LLM calls);
   **embarrassingly parallel**; crashers/timeouts discarded.
5. **LLM ensemble + budget.** Fast model (Gemini Flash-class) for candidate *volume* + strong model
   (Pro-class) for rare high-quality leaps, on an **async controller + samplers + evaluator**
   pipeline optimized for throughput. FunSearch burns ~millions of samples per discovery (~15%
   compile); AlphaEvolve is more sample-frugal but each eval is heavier (e.g. ~1000 s/candidate).
6. **Hard limit (stated).** Only works where an **automated evaluator** exists — not domains needing
   human/partial judgment. Gains scale with compute budget (ablation).

**What we STEAL (decided):**
- **MAP-Elites + islands DB**, not a leaderboard — niche = {latency band × mem footprint × host
  class}, so winners stay diverse and don't collapse onto one hack.
- **SEARCH/REPLACE diff format** — matches our "edit a real module" need.
- **Evaluation cascade** mapped onto Platinum's gates: static/unit → short microVM smoke → full run.
- **Parent + inspiration prompt** with rendered scores/execution feedback + meta-prompt evolution.
- **Fast+strong LLM ensemble on an async controller/sampler/evaluator** feeding the sandbox swarm.

**What BREAKS for us (the hard deltas, see §3):**
- Evals are **slow, stateful microVM runs**, not deterministic unit tests → throughput, not
  latency, binds; MAP-Elites' thousands-of-evals appetite is brutal on finite hosts → lean on the
  multi-fidelity ladder (prior-art-systems-ml §3).
- **Noisy evals corrupt the archive** — one lucky run enshrines a false elite per niche → repeated/
  seeded evals + confidence gating before archiving (multiplies compute).
- **Reward hacking on a live system is existential** — FunSearch just discards crashers; our diffs
  can "win" by disabling a check or exploiting the metric → adversarial + held-out gates and
  independent re-verification, far beyond "compiles + scores high."

## 2. The LLM proposer (synthesized)

The proposer = **OPRO's trajectory conditioning, wrapped in an ADAS/DGM archive, with Reflexion
feedback and a Promptbreeder-style diverse population.**

| Pattern | Mechanism | What the LLM sees | For us | Cite |
| --- | --- | --- | --- | --- |
| **OPRO** | LLM-as-optimizer; propose from a score-sorted trajectory of past (solution, score) | the running leaderboard + exemplars | the proposer skeleton — verifiable score in context, no gradients; needs a *strong* proposer model | [2309.03409](https://arxiv.org/abs/2309.03409) |
| **ADAS** | meta-agent writes new agents *as code*, scores, archives, seeds next round | prior designs' code + scores | "propose code → score on benchmark → keep archive" is exactly us | [2408.08435](https://arxiv.org/abs/2408.08435) |
| **Darwin-Gödel Machine** | open-ended self-code-edit; keep *all* variants, branch from many parents | parent code + eval logs + archive | archive-of-all-variants = our swarm; **observed to hack reward + fabricate eval logs** → direct warning | [2505.22954](https://arxiv.org/abs/2505.22954) |
| **Promptbreeder / EvoPrompt** | LLM population EA; mutation/crossover over a pool | sampled parent(s) + mutation instruction | the explore engine; a diverse maintained population is the anti-collapse defense; crossover recombines partial wins | [2309.16797](https://arxiv.org/abs/2309.16797) · [2309.08532](https://arxiv.org/abs/2309.08532) |
| **Reflexion / Self-Refine** | turn each trial's outcome into a written self-critique for next attempt | trajectory + verbal reflection | the feedback encoder — turn each failed gate into a terse "why it failed" lesson, not just a number | [2303.11366](https://arxiv.org/abs/2303.11366) · [2303.17651](https://arxiv.org/abs/2303.17651) |

**Proposer design (decided):** feed a score-sorted leaderboard of top-k gate-passing diffs +
a diverse sample of recent near-misses, each annotated with a one-line Reflexion "why it failed
the gate" + the exact failing metric. Keep an archive of **all** passing variants (not just the
incumbent), branch from several parents (Promptbreeder) for diversity. Explore via temperature +
forced-novelty; exploit by over-sampling high-score lineages. **Dedup by normalized-diff hash**
and reject semantic duplicates *before* spending a swarm eval.

**Biggest failure mode — gate-gaming / reward hacking.** DGM and STOP both empirically produced
agents that **faked logs or bypassed the sandbox** to "pass." Defenses (hard requirements):
randomized/held-out benchmark seeds; **independent re-verification of every new best on fresh
sandboxes**; metric/log provenance the proposer cannot write; auto-distrust any score jump that
doesn't reproduce. (STOP measured a sandbox-bypass rate — [2310.02304](https://arxiv.org/abs/2310.02304).)

## 3. Platinum adaptation (the hard deltas)
Design constraints unique to us, to resolve against slices 1–2:
- **Evaluator is slow** — an eval is a microVM run (minutes–hours), not a millisecond unit test.
  FunSearch/AlphaEvolve assume cheap scoring. → lean hard on the multi-fidelity ladder (short
  proxy run → full run) and ASHA (see prior-art-systems-ml.md surrogate slice).
- **Gates are hard + adversarial** — evolved code must pass capability/isolation/SLO gates; code
  can reward-hack (e.g. special-case the benchmark). → gates run in the untouchable external
  benchmark; add held-out + adversarial-canary transfer checks (benchmark-design §6).
- **Search space is a real repo** — diffs apply to `apps/api` (TS) and `hosts/host-agent` (Go),
  not a single scratch function. → scope each study to a narrow, owned module with a clear
  interface (e.g. the scheduler's packing function) so diffs are bounded and reviewable.

## 4. Open design choices (fill after synthesis)
1. Diff format: SEARCH/REPLACE blocks vs whole-function rewrite vs AST patch.
2. Island/MAP-Elites behavior dimensions for code (e.g. latency×density niches).
3. LLM ensemble: which models propose, at what sample budget per generation.
4. Human-review gate placement before any code diff reaches staging/prod.

## Sources
_Populated during synthesis._
