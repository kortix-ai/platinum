# agent1 core memory — root index

The persistent brain of the agent1 system: everything built, decided, directed, and
learned. It exists so no context is ever lost between sessions, agents, or humans.
**The git repo is THE source of truth** — read this on start; keep it in constant sync as
you go. A few simple markdown files, the sessionboard pattern.

## The one goal (never changes)

> **Make Platinum a verifiably competitive, on-scale, most-reliable-possible AI-agent
> sandbox cloud — such that anyone can switch from Daytona/e2b/Modal and have 100%
> verification it is the most reliable thing possible.** Stability and robustness are the
> core. Everything else is a subgoal.

## The memory model (read FIRST, keep updated)

| Doc | Memory type | Holds | Write cadence |
| --- | --- | --- | --- |
| [`RULES.md`](RULES.md) | **procedural** | Marko's standing directives, numbered + amendable | append the moment he says something that matters; amend inline (strikethrough + AMENDED) |
| [`HISTORY.md`](HISTORY.md) | **narrative** | every ask, in order (the distilled story) | append per directive |
| [`PROMPTS.md`](PROMPTS.md) | **raw** | every human message, VERBATIM (regen: `node agent1/scripts/extract-prompts.mjs`) | regenerate from [`SESSIONS.md`](SESSIONS.md) |
| [`DECISIONS.md`](DECISIONS.md) | **semantic** | every decision · why · status | on each decision; amend status in place |
| [`SEMANTIC.md`](SEMANTIC.md) | **semantic** | durable knowledge: the loop architecture, benchmark, competitor numbers, the cell | on a durable fact/decision |
| [`BUILD-LOG.md`](BUILD-LOG.md) | **episodic** | what actually happened — every cycle/build/finding/fix/revert, dated | append **every** cycle; append-only |
| [`PROCEDURAL.md`](PROCEDURAL.md) | **how-to** | runbooks + gotchas learned | on a new procedure/gotcha |
| [`TASKS.md`](TASKS.md) | **tracker** | everything asked + build status (✅🔨⏳💤) | continuously |

## The protocol (non-negotiable — RULES §7/§8)

1. **On start:** read `RULES.md` (how he wants it) → `HISTORY.md`/`PROMPTS.md` (what he asked)
   → `SEMANTIC.md` + `DECISIONS.md` (what's true) → tail of `BUILD-LOG.md` (what just happened)
   → `PROCEDURAL.md` (how) → `TASKS.md` (what's open). Then `bench/BENCHMARK.md` (the measure)
   and `.kortix/memory/agent1/objectives.md` (the ranked backlog).
2. **As you work:** append a `BUILD-LOG.md` entry for anything that changes state; update
   `TASKS.md` status; update `DECISIONS.md`/`SEMANTIC.md`/`PROCEDURAL.md` on a durable fact.
3. **When Marko speaks:** append to `RULES.md` (if a directive) + `HISTORY.md` immediately,
   and regenerate `PROMPTS.md`. His words are the goal.
4. **Never end a cycle/session with undocumented work.** If it happened, it's in memory.

## Taking over? Start here

- **[`../HANDOFF.md`](../HANDOFF.md)** — the full handoff / entry point: quickstart, the cell,
  the loop, the benchmark, what's proven, what's open, the session narrative, the runbook, and
  the decisions waiting on a human. Read it first if you're new to agent1.

## Where the rest lives

- Benchmark spec + engine: [`../bench/BENCHMARK.md`](../bench/BENCHMARK.md) (§4 = every case).
- Lane runbook: [`../../docs/agent1.md`](../../docs/agent1.md). Method: [`../METHOD.md`](../METHOD.md).
- The colony + goal loop: `../../.kortix/opencode/agents/`, `../bootstrap/goal-loop.sh`.
- Ranked work backlog: `../../.kortix/memory/agent1/objectives.md`.
