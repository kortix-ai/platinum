# agent-env — the self-improving agent lane

A fourth Platinum lane, `agent1`, that exists for one purpose: a 24/7
continual-harness agent ([arXiv:2605.09998](https://arxiv.org/abs/2605.09998))
runs against it — deterministic testing, stress testing, scale testing, log
forensics — with the standing goal of making Platinum an e2b/Daytona-worthy
sandbox cloud: no flakiness, reliable in prod, scales on measured evidence.

## The lane (like dev / staging / prod, but for agents)

| Lane | Branch | API | Sandboxes | Profile | Consumer |
| --- | --- | --- | --- | --- | --- |
| Agent-1 | `agent-env/main` | `api-agent1.platinum.dev` | `*.sbx-agent1.platinum.dev` | `apps/api/.env.agent1` | the harness, not humans |

Own Scaleway project, control plane (`agent1-cp`), sandbox hosts, Postgres,
S3 namespace, dotenvx keypair — the same isolation `infra/env.sh check`
already enforces between the human lanes. Bring-up runbook:
`docs/agent-env.md`. `agent2..N` are copies of this pattern.

## The harness (Kortix-native)

The agent runs on Kortix Cloud, and the paper's harness `ℋ = (p, 𝒢, 𝒦, ℳ)`
maps onto the platform's own continual-harness protocol
(`kortix system-skills get kortix-harness-refinement`) — all of it in git:

| Paper | Here |
| --- | --- |
| `p` prompt | `.kortix/opencode/agents/harness.md` |
| `𝒢` sub-agents | `.kortix/opencode/agents/` (`session-reviewer`, `harness-reflector`, + whatever the harness authors) |
| `𝒦` skills/tools | `.kortix/opencode/skills/{platinum-verify,agent-env-ops}/`, `.kortix/opencode/tools/` |
| `ℳ` memory | `.kortix/memory/` (backlog: `agent-env/objectives.md`) |
| `τ` trajectory | Kortix session transcripts + branches + `reports/agent-env/cycles/` |
| Refiner (every F steps) | in-session four-pass refinement + the nightly `harness-reflector` cron fanning out per-session reviewers |
| `ℋ_{t+1} = ℋ_t ⊕ Δ` | harness commits on the session branch (immediate), promoted via a reviewed `harness:` CR — versioned, auditable, revertible (the paper has no rollback; git gives us one) |
| process reward `R ∈ [0,1]` | cycle scores with the paper's weights (progress .4, correctness .3, reasoning .2, format .1), logged per cycle, aggregated by the reflector |

24/7 operation is declared in `kortix.yaml` `triggers:` — `agent-env-cycle`
(fresh session every 2 h, idempotent, checks prior sessions' work first) and
`agent-env-reflect` (nightly cross-session reflection). The kill switch is
the project-wide `triggers_paused`, or disabling either trigger.

## What's in this directory

- `run-verify.ts` — lane-parameterized orchestrator for the `verify/` corpus
  with JSON results and a flake table (`--repeat N` diffs verdicts across
  identical runs). The harness's primary instrument. Refuses to run against
  a lane whose `/health` doesn't answer, takes a lockfile so destructive
  suites can't race.
- Results land in `reports/agent-env/verify/`; cycle logs in
  `reports/agent-env/cycles/`.

## Trust boundaries

- The harness holds **agent1 credentials only** (`kortix.yaml` v2 grants are
  deny-by-default; its `secrets:` list names only agent1 material). It
  cannot decrypt or reach dev/staging/prod.
- Work lands on `agent-env/main` via change requests. Lane-proven fixes are
  *proposed* for `main` in cycle logs; a human carries them upstream. The
  harness never pushes to `main`/`staging`/`prod`.
- Harness self-edits follow the platform guardrails: separate `harness:`
  CRs, never self-merged, no secrets in files, managed `kortix-*` skills
  untouched.
