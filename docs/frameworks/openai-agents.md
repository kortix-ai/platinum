---
title: OpenAI Agents SDK
description: Run OpenAI Agents SDK sandbox agents in Platinum sandboxes.
---

`PlatinumSandboxClient` runs a `SandboxAgent`'s shell, file and patch tools in a Platinum sandbox.

## Install

```bash
pip install 'platinum-sdk[openai-agents]'
```

## Run an agent

```python
from agents import RunConfig, Runner
from agents.sandbox import SandboxAgent, SandboxRunConfig
from platinum.openai_agents import PlatinumSandboxClient, PlatinumSandboxClientOptions

agent = SandboxAgent(name="dev", instructions="Work in the sandbox.")
result = await Runner.run(agent, "Write hello.py and run it.", run_config=RunConfig(
    sandbox=SandboxRunConfig(
        client=PlatinumSandboxClient(),
        options=PlatinumSandboxClientOptions(cpu=2, ram_mb=2048),
    ),
))
```

Each run gets its own sandbox, deleted when the run ends.

## See also

- [Python SDK](../sdk/python.md)
- [Templates](../templates.md), to give the sandbox git, Node or other tools
- [Secrets](../secrets.md), to let the agent use API keys it never holds
