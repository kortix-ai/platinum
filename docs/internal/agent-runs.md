---
icon: Terminal
title: Agent runs
description: Start a coding agent in a sandbox, steer it while it works, and follow what it does.
---

> **Experimental.** Off by default, behind two switches that must both be on: the one of [hosted agents](hosted-agents.md) (`limits.org_overrides[orgId].agents = true` for one organization, `flags.agents_enabled` for all) and the one of agent profiles (`agentProfiles`, `flags.agent_profiles`). With either off, every route below answers 404. Not in the public API reference, the changelogs or the public CLI.

An agent run is one coding agent working on one prompt in a sandbox you already have: Claude Code, Codex, OpenCode or PI, each driven through its own headless mode. [Hosted agents](hosted-agents.md) are the other shape: you define an agent and Platinum gives each session a sandbox and volumes of its own, with PI embedded in a worker.

## Quickstart

```bash
# A sandbox with the agents installed, and the keys of an agent profile.
SBX=$(curl -s -X POST "$PT_API_URL/v1/sandboxes" -H "Authorization: Bearer $PT_TOKEN" \
  -d '{"template": "pt-agents", "profile": "default"}' | jq -r .id)

RUN=$(curl -s -X POST "$PT_API_URL/v1/sandboxes/$SBX/agent-runs" -H "Authorization: Bearer $PT_TOKEN" \
  -d '{"agent": "claude-code", "prompt": "Fix the failing test"}' | jq -r .id)

curl -N "$PT_API_URL/v1/sandboxes/$SBX/agent-runs/$RUN/events" -H "Authorization: Bearer $PT_TOKEN"

# From another shell, while it works:
curl -X POST "$PT_API_URL/v1/sandboxes/$SBX/agent-runs/$RUN/messages" -H "Authorization: Bearer $PT_TOKEN" \
  -d '{"text": "Also update the changelog"}'
```

The SDKs have the same as `sandbox.agents`, and internal builds of the CLI as `pt agent run|ls|logs|send|cancel`; the public CLI leaves the command out.

## The template

`pt-agents` resolves like the default template: a registered template of that name if the environment has one, else the pinned image in `apps/api/src/agentRuns/image.ts`. The first create in an organization builds that image; until it is ready the create answers `503 image_build_pending`, which the SDKs retry. Any other sandbox works too, if `node` and the agent's CLI are on its PATH.

## Routes

| Call | What it does |
|---|---|
| `POST /v1/sandboxes/{id}/agent-runs` | Starts a run: `prompt`, and optionally `agent`, `model`, `cwd` (default `/workspace`), `idle_timeout_s`. |
| `GET /v1/sandboxes/{id}/agent-runs`, `…/{run}` | The newest 50 runs; one run: `status`, `usage`, `error`, the agent's `session_id`. |
| `GET …/{run}/events?after=` | SSE from the first event, or behind a `cursor`. `Last-Event-ID` resumes a dropped stream exactly. `?follow=false` answers one JSON page. |
| `POST …/{run}/messages` | Steers: the agent takes `text` up between two steps. |
| `POST …/{run}/cancel` | Stops the agent and the commands it is running. |

`agent` and `model` default to the sandbox's agent profile. OpenCode and PI take `provider/model`. Claude Code and Codex take the model alone and run on the provider the sandbox was created with. On a ChatGPT login Codex uses that login even if the sandbox also holds an OpenAI key, and OpenCode names its models `openai/…`. A run ends when the agent has nothing left to do; with `idle_timeout_s` it turns `idle` instead and waits that long for another message.

| Refusal | Cause |
|---|---|
| `409 agent_key_missing` | The sandbox holds no key this agent can use. |
| `409 agent_not_installed` | `node` or the agent's CLI is not in the sandbox. |
| `409 agent_run_finished` | A message for a run that has ended. |

## Events

Every event has `seq` (1, 2, 3… with no gap), `at`, `cursor`, and `raw`: the agent's own event it was made from.

| Type | Fields |
|---|---|
| `status` | `status`: `running`, `idle`, `completed`, `failed`, `cancelled`. `reason: "model_retry"` while the agent waits to ask its model again. |
| `message` | `role`, `text`, `thinking` for the model's reasoning. A message you sent carries its `id`. |
| `tool_call`, `tool_result` | `id`, `name`, `input`; `id`, `output`, `is_error`. |
| `usage` | The run's totals so far. `cost_usd` is the agent's own figure, null for Codex, which reports none. |
| `error` | `message`. |

A text over 64 Ki characters is cut (`truncated`), a larger raw event left out (`raw_truncated`).

## How it works

`runner.mjs` is sent into the sandbox with each run and started as a [managed process](../processes.md). It drives the CLI (`claude -p` with stream-json both ways, `codex app-server`, `opencode serve`, `pi --mode rpc`) and writes `/var/lib/platinum/agent-runs/<run>/events.jsonl` and `state.json`. The control plane stores nothing: every call above is made of the sandbox's own exec, process and file routes.

- The agents run as root with their permission prompts off: the sandbox is the boundary.
- Gemini CLI is not one of the agents: 0.74.1 takes one prompt per headless run, and a second one over ACP aborts the first, so it cannot be steered.
- Runs live and die with the sandbox's disk. A stop that keeps memory keeps a run going; one that does not ends it as `failed`.
- A run does not count as activity by itself. A sandbox with an auto-stop needs someone following the stream, or a longer timeout.
- Anything in the sandbox runs as root too, so a run's log is as trustworthy as the sandbox's contents.
