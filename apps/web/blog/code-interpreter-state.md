---
title: "Code interpreter state: variables, files, and sandboxes"
description: "Build a stateful code interpreter for an AI agent by separating Python context, files and sandbox lifetime, with a two-cell example and recovery checks."
date: 2026-12-22
author: Platinum team
tags: [code-interpreter, python, agents]
cover: code-interpreter
---

Give an AI agent a stateful Python code interpreter by reusing a named interpreter context inside its sandbox. Reusing the sandbox alone does not preserve Python variables: a new process can read yesterday's CSV and still have no `dataframe` in memory.

Each Platinum (platinum.dev) sandbox runs in a [Cloud Hypervisor microVM with its own kernel](/blog/firecracker-vs-cloud-hypervisor). A 1 vCPU, 1 GiB sandbox costs $0.0432/hour in running compute, plus configured disk and any billable egress ([rates](/docs/billing)). A named Python context uses [`run-code`](/docs/exec), with a 30-second default timeout and a 64 KiB code limit per context call.

![A sandbox contains files and a named Python context; successive cell requests reuse that context, while a fresh interpreter cannot recover its variables from files alone.](/blog/code-interpreter-state/state.svg "Track the sandbox and the interpreter context separately.")

## Choose what the next call keeps

| Layer | What it holds | What to check |
|---|---|---|
| Python context | Variables and imports | Reuse its name; `context_started: true` means a new interpreter |
| Sandbox filesystem | Uploaded data, scripts, exported results | A file existing does not prove a variable exists |
| Sandbox lifecycle | The VM and its processes | After stop/start, inspect `memory_saved` and `restore` |

Without a context, Platinum's `run-code` calls start a fresh interpreter. Choose [E2B's Code Interpreter SDK](https://docs.e2b.dev/code-interpreting/contexts) if you need to list and remove contexts explicitly or run code in separate contexts concurrently inside one sandbox.

## Send two cells to one context

With a running sandbox from the [quickstart](/docs/quickstart), set `SBX` to its ID and keep `PT_TOKEN` on your server:

```bash
export PT_API_URL=https://api.platinum.dev
curl --fail-with-body "$PT_API_URL/v1/sandboxes/$SBX/run-code" \
  -H "Authorization: Bearer $PT_TOKEN" -H "Content-Type: application/json" \
  -d '{"code":"x = 41","lang":"python","context":"analysis"}'
curl --fail-with-body "$PT_API_URL/v1/sandboxes/$SBX/run-code" \
  -H "Authorization: Bearer $PT_TOKEN" -H "Content-Type: application/json" \
  -d '{"code":"x + 1","lang":"python","context":"analysis"}'
```

The second cell's documented result is `results: [{"type":"text/plain","data":"42"}]`, rather than printed stdout. Read `exception` as well as `exit_code`; a context response reports the cell's error separately. See [commands and code](/docs/exec#keep-state-between-calls) for the response fields and reset option.

## Recover before continuing the conversation

Expose a tool that takes Python code, not a sandbox ID or context name. The server handler authenticates the user, checks that they can use the current session, then looks up that session's sandbox ID and context name. It calls `run-code` with a server-side Platinum key. Use separate sandboxes for any users or sessions that must not share state, even within one tenant. Context names select interpreters, not isolated filesystems.

Expect `context_started: true` on the first cell of a new context. If it returns on a later cell in the same conversation, that cell was sent to a new interpreter. Check its result and any side effects before retrying it. Rebuild the context from saved inputs before issuing dependent cells. Keep durable results in your application's storage so you can also recover from sandbox loss.

After a stop and start, check [what came back](/docs/sandboxes-lifecycle#check-what-a-stop-kept). If `restore` reports `disk_only`, rebuild the context from files. The [stop/start walkthrough](/blog/stop-keeps-memory) shows how the response distinguishes a memory restore from a cold boot. Delete disposable sandboxes when the session ends; stopped disks continue billing. For work that needs the same input files across sandboxes, use [shared volumes](/docs/volumes).

Sources checked December 2026: the linked Platinum docs and blog posts and E2B's code-context reference.
