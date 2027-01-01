---
title: Pydantic AI
description: Give a Pydantic AI agent a Platinum sandbox as its workspace.
---

`PlatinumSandbox` is a Pydantic AI workspace: tools such as the harness's `Coder` run their commands and file operations in a Platinum sandbox.

## Install

```bash
pip install 'platinum-sdk[pydantic-ai]' pydantic-ai-harness
```

## Run an agent

```python
from pydantic_ai import Agent
from pydantic_ai_harness.coder import Coder
from platinum.pydantic_ai import PlatinumSandbox

sandbox = PlatinumSandbox(cpu=2, ram_mb=2048)
agent = Agent("anthropic:claude-sonnet-5-5", capabilities=[sandbox, Coder()])
result = await agent.run("Write hello.py and run it.")
await sandbox.destroy(result.workspace.ref)
```

Pydantic AI never deletes a workspace, so call `destroy` when the work is done.

## See also

- [Python SDK](../sdk/python.md)
- [Templates](../templates.md), to give the sandbox git, Node or other tools
- [Secrets](../secrets.md), to let the agent use API keys it never holds
