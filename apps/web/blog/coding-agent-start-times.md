---
title: "Parallel coding agents: measure CLI startup first"
description: "Run parallel coding agents in isolated cloud VMs with measured CLI install and startup times, a reproducible script, and reusable templates."
date: 2026-12-04
author: Platinum
tags: [coding-agents, benchmarks]
cover: coding-agents
---

Run parallel coding agents with one isolated VM per task and the CLI installed in a reusable template; Platinum (platinum.dev) supports that setup with [hardware-isolated sandboxes](https://platinum.dev/docs/compare/daytona-alternative). Before sizing a worker pool, measure the CLI overhead separately from the agent's model calls.

Our production run on **4 December 2026, 19:16 UTC** used one fresh `pt-base` Debian 13 sandbox: **1 vCPU, 512 MB RAM, 10 GB disk**. At the published [billing rates](https://platinum.dev/docs/billing), that size costs **$0.03852 per running hour**, before egress and model usage. It is a measurement size, not a recommended coding workload size.

## Measure installation separately from startup

On 1 vCPU / 512 MB, Claude Code installed in 18.8 s and first started in 119 ms; Codex CLI took 8.9 s and 230 ms. Gemini CLI took about 4 s per start at this size.

The four CLIs were installed sequentially from npm in the same sandbox. Times below are wall-clock milliseconds. Installation includes the network download. First start runs `<cli> --version`; warm start is the median of five more invocations. Authentication, repository loading and a model response add work beyond this command.

```text
harness	install_ms	first_start_ms	warm_start_ms	version
node+npm (apt)	70205	-	-	v20.19.2
Claude Code	18810	119	14	2.1.336 (Claude Code)
Codex CLI	8926	230	162	codex-cli 0.174.0
Gemini CLI	3382	4127	4256	0.72.0
Qwen Code	8861	212	149	0.29.4
```

A warm CLI invocation still launches a new process; it does not reuse an authenticated agent session.

The [public benchmark repository](https://github.com/kortix-ai/coding-agent-cli-start-times) contains the same script and dated raw results. Run it at your intended CPU and RAM size before setting a concurrency target. Keep the CLI versions alongside the results so a later package update does not silently change the comparison.

## Keep setup out of each task

![Template packages copied into separate coding agent microVMs](/blog/coding-agent-start-times/template-workers.svg)

[Build a template](https://platinum.dev/docs/templates) with the runtime, CLI and project dependencies installed. Each sandbox boots a fresh copy; the template itself does not change. Give each task its own checkout and credentials rather than sharing a writable working directory between agents.

For many Claude Code or Codex agents in parallel, create one sandbox per task from that prepared template, run the agent there, collect its changes, then delete the task sandbox. Use the [development sandbox guide](https://platinum.dev/docs/dev-sandbox) for resource sizing and scoped credentials. Increase memory for builds and language servers; a successful version command does not establish that a repository's tests fit.

## Reproduce the measurement

Save this guest script as `bench.sh`.

```bash
#!/bin/bash
# Install each coding-agent CLI the way its docs say, then time its first start and five more (median).
export DEBIAN_FRONTEND=noninteractive
ms() { echo $(( ($2 - $1) / 1000000 )); }
s=$(date +%s%N); apt-get update -qq >/dev/null 2>&1; apt-get install -y -qq nodejs npm >/dev/null 2>&1; e=$(date +%s%N)
printf 'harness\tinstall_ms\tfirst_start_ms\twarm_start_ms\tversion\n'
printf 'node+npm (apt)\t%s\t-\t-\t%s\n' "$(ms $s $e)" "$(node --version)"
while IFS='^' read -r name install bin; do
  s=$(date +%s%N); sh -c "$install" >/tmp/install.log 2>&1; rc=$?; e=$(date +%s%N); inst=$(ms $s $e)
  s=$(date +%s%N); v=$("$bin" --version 2>&1 | head -1); vrc=$?; e=$(date +%s%N); first=$(ms $s $e)
  if ! command -v "$bin" >/dev/null || ! "$bin" --version >/dev/null 2>&1; then
    printf '%s\t%s\t-\t-\tfailed (install exit %s): %s\n' "$name" "$inst" "$rc" "$(printf '%s' "$v" | tr '\t\n' '  ' | cut -c1-120)"; continue; fi
  w=$(for i in 1 2 3 4 5; do s=$(date +%s%N); "$bin" --version >/dev/null 2>&1; e=$(date +%s%N); ms $s $e; done | sort -n | sed -n 3p)
  printf '%s\t%s\t%s\t%s\t%s\n' "$name" "$inst" "$first" "$w" "$v"
done <<'LIST'
Claude Code^npm install -g --no-audit --no-fund @anthropic-ai/claude-code^claude
Codex CLI^npm install -g --no-audit --no-fund @openai/codex^codex
Gemini CLI^npm install -g --no-audit --no-fund @google/gemini-cli^gemini
Qwen Code^npm install -g --no-audit --no-fund @qwen-code/qwen-code^qwen
LIST
```

The host code uses `platinum-sdk` 0.8.0. Supply your own token in place of the placeholder, then run it from the directory containing `bench.sh`.

```python
from platinum import Platinum

client = Platinum(token="pt_live_…", api_url="https://api.platinum.dev")
BENCH = open("bench.sh").read()

sbx = client.sandboxes.create(name="demo-harnesses", template="pt-base", cpu=1, ram_mb=512, disk_gb=10,
                              wait_for_running=True)
sbx.files.write("/root/bench.sh", BENCH.encode())
job = sbx.process.start("bash /root/bench.sh > /root/bench.tsv 2>/root/bench.err")
job.wait(timeout_ms=1_800_000)
print(sbx.files.read("/root/bench.tsv").decode())
sbx.delete()
```

Sources checked December 2026: [benchmark method and results](https://github.com/kortix-ai/coding-agent-cli-start-times), [templates](https://platinum.dev/docs/templates), [isolation](https://platinum.dev/docs/compare/daytona-alternative), [billing](https://platinum.dev/docs/billing), [development sandbox](https://platinum.dev/docs/dev-sandbox).
