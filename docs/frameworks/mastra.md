---
title: Mastra
description: Use a Platinum sandbox as a Mastra workspace, so the agent's commands and file tools run in a microVM.
---

`PlatinumSandbox` is a Mastra workspace sandbox: the agent's commands, processes and file tools run in a Platinum sandbox.

## Install

```bash
npm install @platinum-dev/mastra @mastra/core
```

## Run an agent

```ts
import { Agent } from '@mastra/core/agent';
import { Workspace } from '@mastra/core/workspace';
import { PlatinumSandbox } from '@platinum-dev/mastra';

const sandbox = new PlatinumSandbox({ cpu: 2, ramMb: 2048 });
const workspace = new Workspace({ sandbox, filesystem: sandbox.filesystem });

const agent = new Agent({ id: 'dev-agent', name: 'dev-agent', instructions: 'You are a coding agent.', model: 'openai/gpt-5', workspace });
await agent.generate('Write fib.py, run it and show me the output.');
await workspace.destroy();
```

`workspace.destroy()` deletes the sandbox.

## See also

- [TypeScript SDK](../sdk/typescript.md)
- [Templates](../templates.md), to give the sandbox git, Node or other tools
- [Secrets](../secrets.md), to let the agent use API keys it never holds
