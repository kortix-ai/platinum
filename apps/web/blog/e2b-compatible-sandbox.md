---
title: "E2B compatible sandbox: keep the SDK, change the backend"
description: "Run the stock E2B SDK on a Platinum sandbox with two environment variables, and check prices, templates and pause behavior before switching."
date: 2026-12-03
author: Platinum Team
tags: [e2b, sandboxes]
cover: code-interpreter
unlisted: true
---

Platinum (platinum.dev) is an E2B compatible sandbox: point the stock E2B SDK at Platinum with two environment variables to run commands and manage files without changing that code. It also supports [self-hosting](/docs/self-hosting) on your own KVM machines.

For 2 vCPUs and 4 GiB RAM, Platinum compute costs **$0.108/hour**, versus E2B's **$0.1656/hour**, calculated from their published rates. These are equal-size compute totals, not default sandbox sizes; disk, egress, plan fees and credits are excluded. Platinum bills running CPU and RAM per second, plus disk and egress separately.

![The stock E2B SDK routes through Platinum compatibility to a sandbox](/blog/e2b-compatible-sandbox/sdk-route.svg)

## Check what carries over

The [compatibility matrix](/docs/sdk/e2b) distinguishes supported calls from partial implementations.

| Decision | E2B | Platinum through the E2B SDK |
|---|---|---|
| Commands and files | Native SDK | Run commands (foreground and stdin partial); read, write and list files |
| Template builds | Build with E2B CLI or SDK | Build with Platinum's native API or CLI; E2B template builds unsupported |
| Deployment | Cloud, self-hosted single-machine Embed, or Enterprise managed BYOC | Hosted, or self-hosted control plane with one or more KVM hosts |
| Template names | E2B templates | Names resolve to Platinum templates; omitted or `base` selects `pt-base` |
| Continuous runtime | Hobby 1 hour; Pro 24 hours; pause resets the window | `set_timeout` maps to idle-stop minutes, not an identical lifetime timer |
| Pause state | Filesystem and memory by default | Maps to Platinum stop, which can retain memory and processes; check `memory_saved` |
| Compute per hour | $0.0504/vCPU + $0.0162/GiB RAM | $0.0324/vCPU + $0.0108/GiB RAM |

Sources checked December 2026: E2B [pricing](https://e2b.dev/pricing), [lifecycle](https://e2b.dev/docs/sandbox), [persistence](https://e2b.dev/docs/sandbox/persistence), [templates](https://docs.e2b.dev/template/quickstart) and [deployment models](https://docs.e2b.dev/byoc); Platinum [billing](/docs/billing), [SDK compatibility](/docs/sdk/e2b) and [stop behavior](/docs/sandboxes-lifecycle#check-what-a-stop-kept).

## Run the stock Python SDK

This production run on **2 December 2026 (UTC)** used the unmodified `e2b` package, with this setup:

```bash
pip install e2b
export E2B_API_KEY=pt_live_…          # a Platinum API key
export E2B_DOMAIN=e2b.sbx.platinum.dev
```

Code:

```python
from e2b import Sandbox

sbx = Sandbox.create()
r = sbx.commands.run("uname -s; echo hello from the e2b sdk")
print("exit", r.exit_code, "|", r.stdout.strip().replace("\n", " | "))
sbx.files.write("/tmp/notes.txt", "written by the e2b sdk\n")
print("read:", sbx.files.read("/tmp/notes.txt").strip())
print("listed:", [e.name for e in sbx.files.list("/tmp") if e.name == "notes.txt"])
sbx.kill()
print("killed")
```

Verbatim output:

```text
exit 0 | Linux | hello from the e2b sdk
read: written by the e2b sdk
listed: ['notes.txt']
killed
```

## Audit the calls your agent uses

Before switching an existing agent, list its SDK calls against the matrix.

- Directory watching and snapshots are unsupported through the compatibility layer.
- Command reconnection replays buffered output from the beginning, not the caller's last byte.
- Move template builds and volume operations to Platinum's native API. Rebuild custom images as [Platinum templates](/docs/templates); an E2B identifier does not transfer its image.

## When to pick each

- **Pick E2B** when your application depends on its native template-building workflow or features Platinum's compatibility matrix marks unsupported. Its Hobby plan has no monthly fee and includes $100 in one-time usage credits; Pro costs $150/month plus usage.
- **Pick hosted Platinum** when your agent mainly uses the supported command and file APIs and you want lower published compute rates. The transcript verifies the hosted endpoint. Platinum separately documents multi-host self-hosting; configuring the E2B SDK against that deployment needs its own validation.
