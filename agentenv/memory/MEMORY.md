# agent-env core memory — root index

This directory is the **persistent brain** of the agent-env: everything built,
everything decided, everything the human directed, and everything the 24/7 loop
learns. It exists so no context is ever lost between sessions, agents, or humans.
Read it on start; append to it as you go. Keep it a few simple markdown files.

## The one goal (never changes)

> **Make Platinum a verifiably competitive, on-scale, most-reliable-possible AI-agent
> sandbox cloud — such that anyone can switch from Daytona/e2b/Modal and have 100%
> verification it is the most reliable thing possible.** Stability and robustness are
> the core. Everything else is a subgoal.

## The memory model (classic cognitive taxonomy — keep it exactly this shape)

| File | Type | Holds | Write cadence |
| --- | --- | --- | --- |
| [`INTENT.md`](INTENT.md) | **directive** | Every human (Marko) input, digested + key verbatim quotes. The north star + standing orders. | Append **every** time the human gives a new directive. Never delete; supersede in place. |
| [`SEMANTIC.md`](SEMANTIC.md) | **knowledge** | Durable facts that stay true: the goal, the 24/7-loop architecture, the benchmark design, the competitive landscape (numbers to beat), the agent1 cell, the anti-gaming rails. | Update when a fact changes or a decision is made. |
| [`EPISODIC.md`](EPISODIC.md) | **build log** | Chronological entries of what happened — every build, run, finding, incident, fix. Timestamped. | Append an entry **every cycle / every notable action**. Append-only. |
| [`PROCEDURAL.md`](PROCEDURAL.md) | **how-to** | Runbooks: how to run the benchmark, operate the lane, the loop protocol, where things live, gotchas. | Update when a procedure changes or a new gotcha is learned. |

## How agents use this (the protocol — non-negotiable)

1. **On start:** read `INTENT.md` (why) → `SEMANTIC.md` (what's true) → the tail of
   `EPISODIC.md` (what just happened) → `PROCEDURAL.md` (how). Then act.
2. **As you work:** append an `EPISODIC.md` entry for anything that changes state —
   a build, a benchmark run, a finding, a fix, a revert, an incident. One entry, dated.
3. **When the human speaks:** append their directive to `INTENT.md` immediately, digested,
   with the load-bearing sentence quoted verbatim. Their words are the goal.
4. **When you learn a durable fact or make a decision:** update `SEMANTIC.md`.
5. **When you find a repeatable procedure or a gotcha:** update `PROCEDURAL.md`.
6. **Never let a session end with undocumented work.** If it happened, it's in memory.

## Where the rest lives (this memory points outward)

- The benchmark spec + engine: [`../bench/BENCHMARK.md`](../bench/BENCHMARK.md) (§4 = the
  exhaustive flow catalog of every case we could encounter).
- The lane runbook: [`../../docs/agent-env.md`](../../docs/agent-env.md).
- The harness (agents/skills/triggers): `../../.kortix/` + [`../README.md`](../README.md).
- The method: [`../METHOD.md`](../METHOD.md) (autoresearch: one change → fixed measure → keep or revert).
- The ranked work backlog: `../../.kortix/memory/agent-env/objectives.md`.
- The paper: Continual Harness, arXiv:2605.09998.
