---
title: LangChain Deep Agents
icon: Bot
description: Run a LangChain Deep Agents (deepagents) agent with its file and shell tools in a Platinum microVM, through Python and JavaScript sandbox backends.
---

Give a LangChain Deep Agents agent a Platinum sandbox as its backend. Its `execute`, `ls`, `read_file`, `write_file`, `edit_file`, `glob` and `grep` tools then run in a microVM of their own. The model and the agent loop stay in your process.

![A Deep Agents agent created with create_deep_agent runs in your process with your model. Its tool calls go to the PlatinumSandbox backend, which runs the file and shell tools in a Platinum microVM.](/docs-media/deepagents/flow.svg)

## JavaScript / TypeScript

Install the opt-in backend (Node.js 22.13+ or Bun):

```bash
npm install @platinum-dev/deepagents deepagents
```

Tested with `deepagents@1.17.1`, with peer range `>=1.17.1 <1.18.0`.
Set `PT_TOKEN` in your application environment; `PT_API_URL` optionally selects
another control plane, such as `https://api-dev.platinum.dev`.

```ts
import { createDeepAgent } from "deepagents";
import { PlatinumSandbox } from "@platinum-dev/deepagents";

const sandbox = await PlatinumSandbox.create({ template: "pt-base", cpu: 1, ramMb: 512 });
try {
  const agent = createDeepAgent({ backend: sandbox });
  await agent.invoke({ messages: [{ role: "user", content: "Write hello.py and run it." }] });
} finally {
  await sandbox.close();
}
```

Configure the model and its credentials in your application. `create` also
accepts `name`, `env`, SDK client options (`token`, `apiUrl`, `fetch`, `timeoutMs`,
`retries`), and `commandTimeoutMs` (default 30,000; integer 100–80,000 ms).
Commands run with `sh -c`. Results contain `{ output, exitCode, truncated }`:
stdout followed by stderr, nonzero exits preserved, no local output truncation.
Transport failures reject. API output limits still apply.

`uploadFiles([[path, Uint8Array]])` and `downloadFiles([path])` preserve input
order and partial success. Errors are `file_not_found`, `permission_denied`,
`is_directory`, or `invalid_path`. The inherited POSIX file tools work on
`pt-base`; use a custom template if the agent needs Node or git.

For one sandbox per thread, create once and persist its `id` in your thread
state. Reattach with `PlatinumSandbox.connect(id)`. It does not restart a stopped
sandbox. **`close()` deletes the sandbox, including one attached by id.** Close
only after the thread finishes.

`createPlatinumSandboxFactory(options)` creates a new backend per async call;
it is not a thread cache. `createPlatinumSandboxFactoryFromSandbox(sandbox)`
returns a synchronous factory that reuses a caller-owned backend. Manage its
lifecycle yourself, as with Daytona's factories.

## Python

## Install

The backend ships in the Python SDK as an optional extra. It needs Python 3.11 or later and `deepagents` 0.7:

```bash
pip install 'platinum-sdk[deepagents]'
```

## Run an agent in a sandbox

Create the backend and pass it to `create_deep_agent`. It reads `PT_TOKEN` and `PT_API_URL`, and leaving the `with` block deletes the sandbox:

```python
from deepagents import create_deep_agent
from platinum.deepagents import PlatinumSandbox

with PlatinumSandbox.create(cpu=2, ram_mb=2048) as backend:
    agent = create_deep_agent(model=model, backend=backend)
    agent.invoke({"messages": [{"role": "user", "content": "Write hello.py and run it."}]})
```

To use a sandbox you already have, wrap it with `PlatinumSandbox(sandbox=sbx)` or attach by id with `PlatinumSandbox.connect(sandbox_id)`. Neither deletes it when you are done; `backend.delete_sandbox()` does.

## What to expect from commands

| Behaviour | Detail |
|---|---|
| Shell | `bash -c` in the working directory (`workdir=` sets another) |
| Timeout | Default 30 minutes; a timed-out command returns exit code 124 with the output printed so far |
| Long commands | A timeout up to 80 s is one request; longer ones run as a [managed process](../processes.md) |
| Output | stdout, then stderr, cut at `max_output_bytes` (default 1 MiB) |
| Files | `upload_files` and `download_files` move large files in parts |
| A stopped sandbox | Started again on the next call |

## Bring git, Node or other tools

The default template, `pt-base`, has Python 3.12 but no git, curl or Node. Build a [template](../templates.md) from an image once:

```python
from platinum import Platinum, Template

Template.from_image("python:3.12-slim").apt_install(["git", "curl", "nodejs", "npm"]).build(Platinum(), "agent-tools")
```

The build takes a minute or two. Pass the template's name, and every new sandbox starts with those tools:

```python
PlatinumSandbox.create(template="agent-tools")
```

## Keep API keys out of the sandbox

Pass org [secrets](../secrets.md) when you create the backend. The egress proxy writes each one into its allowed hosts' request headers, so tools the agent runs can call those APIs without ever holding the key:

```python
with PlatinumSandbox.create(secrets=["search-api"]) as backend:
    ...
```

## See also

- [Python SDK](python.md)
- [OpenAI Agents SDK](openai-agents.md)
- [Secrets](../secrets.md) and [Networking](../networking.md)
