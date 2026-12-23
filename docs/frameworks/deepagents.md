---
title: LangChain Deep Agents
description: Run a LangChain Deep Agents agent's file and shell tools in a Platinum sandbox.
---

`PlatinumSandbox` is a Deep Agents backend: the agent's file and shell tools run in a Platinum sandbox.

## Install

```bash
pip install 'platinum-sdk[deepagents]'
```

## Run an agent

```python
from deepagents import create_deep_agent
from platinum.deepagents import PlatinumSandbox

with PlatinumSandbox.create(cpu=2, ram_mb=2048) as backend:
    agent = create_deep_agent(model=model, backend=backend)
    agent.invoke({"messages": [{"role": "user", "content": "Write hello.py and run it."}]})
```

Leaving the `with` block deletes the sandbox.

## Use Platinum from the Deep Agents CLI

Install the SDK next to the CLI. It registers `platinum` as a sandbox provider.

```bash
dcode install platinum-sdk --package
```

Run the CLI with `--sandbox platinum`. The agent's tools run in `/workspace` in a new sandbox, which the CLI deletes when it exits.

```bash
export PT_TOKEN=...
dcode --sandbox platinum
dcode -n "Write hello.py and run it." --sandbox platinum
```

Attach to a sandbox you already have with `--sandbox-id`. The CLI leaves it running.

```bash
dcode --sandbox platinum --sandbox-id sbx_01K...
```

Set a template or a size in `~/.deepagents/config.toml`. Declaring the provider there takes the place of the installed one, so name its class.

```toml
[sandboxes.providers.platinum]
class_path = "platinum.deepagents:PlatinumSandboxProvider"

[sandboxes.providers.platinum.params]
template = "my-template"
cpu = 2
```

## See also

- [Python SDK](../sdk/python.md)
- [Templates](../templates.md), to give the sandbox git, Node or other tools
- [Secrets](../secrets.md), to let the agent use API keys it never holds
