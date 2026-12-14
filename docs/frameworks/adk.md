---
title: Google ADK
description: Give a Google ADK agent tools that run shell commands, Python and file operations in a Platinum sandbox.
---

`PlatinumPlugin` gives an ADK agent shell, Python and file tools that run in a Platinum sandbox.

## Install

```bash
pip install 'platinum-sdk[adk]'
```

## Run an agent

```python
from google.adk.agents import Agent
from google.adk.apps import App
from platinum.adk import PlatinumPlugin

plugin = PlatinumPlugin(cpu=2, ram_mb=2048)
root_agent = Agent(
    model="gemini-flash-latest",
    name="sandbox_agent",
    instruction="Run code and shell commands in the Platinum sandbox.",
    tools=plugin.get_tools(),
)
app = App(name="sandbox_app", root_agent=root_agent, plugins=[plugin])
```

The sandbox starts on the first tool call. Closing the runner deletes it.

## See also

- [Python SDK](../sdk/python.md)
- [Templates](../templates.md), to give the sandbox git, Node or other tools
- [Secrets](../secrets.md), to let the agent use API keys it never holds
