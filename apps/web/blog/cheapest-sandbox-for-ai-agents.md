---
title: "Cheapest sandbox for AI agents: price the waiting time"
description: "Find the cheapest sandbox for AI agents by pricing running time, model waits, retained disks and plan fees from current provider pricing pages."
date: 2026-12-02
author: Platinum Team
tags: [pricing, agent-sandboxes]
cover: scale
unlisted: true
---

Northflank has the cheapest reserved compute for AI agents among the five per-second providers below: $6.67 for 100 hours at 2 vCPU and 4 GB. The cheapest sandbox for AI agents changes with utilization and credits. Platinum (platinum.dev) costs $10.80 for the same running hours at 4 GiB, with stop/resume to avoid paying compute between tasks.

[Platinum's pricing page](https://www.platinum.dev/pricing) lists “$0.0324 / vCPU·hr · $0.0108 / GiB RAM·hr · $0.0526 / GB disk·mo · $0.04 / GiB egress”. At 2 vCPU and 4 GiB, compute is $0.108/hour, or $0.00003/second. Disk is separate.

## Price the same reservation

Assume one month containing 100 one-hour sessions, each reserving 2 vCPU and 4 GiB (4 GB on Northflank) throughout, including model waits. Run them sequentially so peak concurrency is one. Delete working disks afterward. These are USD list-price calculations before credits, subscriptions, storage, network, tax and model tokens.

| Provider and source | CPU rate | Memory rate | 100 session-hours, compute only |
|---|---|---|---|
| [Northflank](https://northflank.com/pricing) | $0.01667/vCPU-hour | $0.00833/GB-hour | $6.67 |
| [Platinum](https://www.platinum.dev/pricing) | $0.0324/vCPU-hour | $0.0108/GiB-hour | $10.80 |
| [Daytona](https://www.daytona.io/pricing) | $0.0504/vCPU-hour | $0.0162/GiB-hour | $16.56 |
| [E2B](https://e2b.dev/pricing) | $0.000014/vCPU-second | $0.0000045/GiB-second | $16.56 |
| [Modal Sandboxes](https://modal.com/pricing) | $0.00003942/physical-core-second | $0.00000667/GiB-second | $23.80 |

Modal defines one physical core as two vCPUs. Northflank labels memory in GB; the others use GiB. Check byte requirements before choosing a shape.

## Separate waiting from stopped time

For an agent mostly waiting on an LLM, compare actual-use billing before choosing reserved compute. [Fly.io Sprites](https://fly.io/sprites) lists $0.0385/CPU-hour and $0.021875/GB-hour of actual use. At 25% of two CPUs and 1.5 GB resident memory for 100 hours, compute is $5.21, below Northflank's $6.67 and Platinum's $10.80 reserved examples. Storage is additional; Sprites' pricing says resources are billed hourly, so verify granularity for short sessions.

A running sandbox waiting on a model is still running. Platinum, Northflank, E2B and Daytona charge allocated compute during that wait. Modal bills the greater of requested and actual CPU and memory: reserving the full shape sets a floor even when it is quiet. Its minimum reservation is 0.125 physical cores and 128 MiB; a smaller request with bursts can change the comparison.

![Running code and model waits both incur reserved compute; stopping Platinum leaves disk charges](/blog/cheapest-sandbox-for-ai-agents/billing-states.svg)

For Platinum, suppose each one-hour session spends 15 minutes executing and 45 minutes waiting on a model. Keeping the sandbox running costs $10.80 across 100 sessions. For long waits that your controller can stop through, the compute floor is $2.70, before stop/start overhead. Platinum samples usage every 60 seconds, so short calls need a real usage check. 

Arrange waits outside the sandbox: a stopped process cannot receive its own model response. [Stop preserves memory and processes](/docs/sandboxes); start it before delivering the result.

Reproduce the compute arithmetic:

```python
hours = 100
rate = 2 * 0.0324 + 4 * 0.0108
assert round(hours * rate, 2) == 10.80
print(f"running: ${hours * rate:.2f}")
print(f"stopped during waits: ${hours * 0.25 * rate:.2f}")
```

Among the process-preserving modes priced here, Platinum's $2.70 long-wait compute floor is below [E2B pause](https://docs.e2b.dev/sandbox/persistence) at $4.14 for 25 running hours. Sprites' continuously running actual-use case costs $5.21. These exclude storage and credits. Restartable tasks need a different comparison: stopping other providers can also eliminate compute, without needing to preserve memory.

## Add the charges that survive

Platinum's [billing reference](/docs/billing) meters configured disk at $0.000072/GB-hour while running or stopped. A 10 GB disk retained for the example's entire 100 hours adds $0.072 either way. Snapshots add their own storage charge. Archive halves the disk rate; deleting ends that sandbox's disk charge.

E2B includes 10 GiB disk on Hobby and 20 GiB on Pro. Daytona charges $0.000108/GiB-hour after the first 5 GiB. Northflank includes ephemeral storage but charges $0.11657/GiB-month for persistent disk. Modal volumes list $0.09/GiB-month with 1 TiB included. Disk retention alone does not save running processes; E2B pause also preserves them.

## Choose for your workload

Northflank's free tier allows up to $20/month of resources within its workload limits. Modal Starter includes $30/month of compute; E2B Hobby offers $100 one-time credit; Daytona offers $200 in free compute. Check shape eligibility before applying Northflank's allowance; the other three credits cover their compute examples when unused and eligible. Platinum starts at $0 and requires funded credits; free-trial economics differ from ongoing list rates.

Choose Sprites for low-resident-memory agents billed on actual use, or Modal for smaller requests with bursts. Choose Daytona for its published Windows, macOS and GPU options. E2B Hobby allows one-hour sessions; Pro adds $150/month for longer sessions and higher concurrency.

Choose Platinum when resuming the same processes between tasks avoids rebuilding your environment. Compare the retained disk bill with the compute you actually stop. Before committing, price one week of your own session durations, peak concurrency and retained data, rather than multiplying a CPU headline rate alone.

Sources checked December 2, 2026: linked provider pricing pages and Platinum's public billing and sandbox references.
