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

## See also

- [Python SDK](../sdk/python.md)
- [Templates](../templates.md), to give the sandbox git, Node or other tools
- [Secrets](../secrets.md), to let the agent use API keys it never holds
