---
title: Agent frameworks
description: Plug a Platinum sandbox into your agent framework, so the agent's tools run in a microVM instead of on your machine.
---

Each integration gives your framework's agent a Platinum sandbox to work in. The model and the agent loop stay in your process. The agent's tools run in the sandbox.

| Framework | Install |
| --- | --- |
| [Google ADK](adk.md) | `pip install 'platinum-sdk[adk]'` |
| [browser-use](browser-use.md) | `pip install 'platinum-sdk[browser-use]'` |
| [LangChain Deep Agents](deepagents.md) | `pip install 'platinum-sdk[deepagents]'` |
| [DeepSeek Harness](deepseek-harness.md) | `dsh plugin --profile headless add github:kortix-ai/dsh-platinum` |
| [Hermes Agent](hermes-agent.md) | `hermes plugins install https://github.com/kortix-ai/hermes-platinum --enable` |
| [Inspect AI](inspect-ai.md) | `pip install 'platinum-sdk[inspect-ai]'` |
| [Mastra](mastra.md) | `npm install @platinum-dev/mastra @mastra/core` |
| [OpenAI Agents SDK](openai-agents.md) | `pip install 'platinum-sdk[openai-agents]'` |
| [Pydantic AI](pydantic-ai.md) | `pip install 'platinum-sdk[pydantic-ai]' pydantic-ai-harness` |
| [smolagents](smolagents.md) | `pip install 'platinum-sdk[smolagents]'` |

Every integration reads `PT_TOKEN` and `PT_API_URL` from the environment, except Hermes Agent, which reads `PLATINUM_API_KEY` from its profile's `.env`, and DeepSeek Harness, which reads `PLATINUM_API_KEY` from its environment. Get a key on [API keys](../api-keys.md).
