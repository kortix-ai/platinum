---
icon: Rocket
title: Quickstart
description: Get an API key, create a sandbox, run a command, stop and start it, and delete it.
---

A sandbox is an isolated microVM that runs your code. It starts in under a second and keeps its disk until you delete it. This page takes you from an API key to a running sandbox in a few minutes.

## Know the four nouns

| Term | What it is |
|---|---|
| image | Any Docker or OCI image. |
| template | An image frozen for fast boots, with default vCPU, memory and disk. |
| sandbox | A microVM created from a template. It keeps its disk until you delete it. |
| snapshot | A copy of a sandbox's disk. A fork is a new sandbox booted from one. |

```
image → template → sandbox → snapshot → fork
```

When you name no template, Platinum uses the default template, `pt-base`. See [Templates](templates.md) to build your own, and [Snapshots](snapshots.md) to fork.

## Get an API key

1. Open the [dashboard](https://www.platinum.dev/dashboard#apikeys).
2. Go to **API Keys** and create a key.
3. Export it with the API address:

```bash
export PT_API_URL=https://api.platinum.dev
export PT_TOKEN=pt_live_…
```

The CLI can also sign you in with `pt login`. See [API keys](api-keys.md) for scopes.

## Install an SDK or the CLI

```ts
npm install @platinum-dev/sdk
```
```python
pip install platinum-sdk
```
```bash
npm install -g @platinum-dev/cli
```

## Create a sandbox and run a command

Create a sandbox, wait until it is `running`, then run a command in it.

```ts
import { Platinum } from "@platinum-dev/sdk";

const client = new Platinum({ url: process.env.PT_API_URL!, token: process.env.PT_TOKEN! });

const sbx = await client.sandboxes.create(
  { template: "pt-base", name: "quickstart" },
  { waitForRunning: true },
);
const r = await sbx.exec(["python3", "-c", "print(2 + 2)"]);
console.log(r.stdout);
// 4
```
```python
import os
from platinum import Platinum

client = Platinum(token=os.environ["PT_TOKEN"], api_url=os.environ["PT_API_URL"])

sbx = client.sandboxes.create(template="pt-base", name="quickstart", wait_for_running=True)
r = sbx.exec(["python3", "-c", "print(2 + 2)"])
print(r.stdout)
# 4
```
```bash
SBX=$(pt sandbox create -t pt-base --name quickstart -q)
pt sandbox exec $SBX 'python3 -c "print(2 + 2)"'
# 4
```
```curl
SBX=$(curl -sS -X POST "$PT_API_URL/v1/sandboxes?wait_for_state=running" \
  -H "Authorization: Bearer $PT_TOKEN" -H "Content-Type: application/json" \
  -d '{"template":"pt-base","name":"quickstart"}' | jq -r .id)

curl -sS -X POST "$PT_API_URL/v1/sandboxes/$SBX/exec" \
  -H "Authorization: Bearer $PT_TOKEN" -H "Content-Type: application/json" \
  -d '{"cmd":["python3","-c","print(2 + 2)"]}'
# {"result":{"ok":true,"stdout":"4\n","exit_code":0}}
```

The default template boots with 1 vCPU, 512 MB of memory and a 2 GB disk. See [Exec](exec.md) for long commands and the code interpreter.

## Stop and start the sandbox

Stop a sandbox to stop paying for its CPU and memory. Start brings back its memory and running processes when the stop saved them.

```ts
await sbx.stop({ waitForStopped: true });
// { id: "sbx_…", state: "stopped", memory_saved: true }
await sbx.start({ waitForRunning: true });
// { id: "sbx_…", state: "running", restore: "memory", ram_restored: true }
```
```python
sbx.stop(wait_for_stopped=True)
# {'id': 'sbx_…', 'state': 'stopped', 'memory_saved': True}
sbx.start(wait_for_running=True)
# {'id': 'sbx_…', 'state': 'running', 'restore': 'memory', 'ram_restored': True}
```
```bash
pt sandbox stop $SBX
pt sandbox start $SBX
```
```curl
curl -sS -X POST "$PT_API_URL/v1/sandboxes/$SBX/stop?wait_for_state=stopped" \
  -H "Authorization: Bearer $PT_TOKEN"
# {"id":"sbx_…","state":"stopped","memory_saved":true}
curl -sS -X POST "$PT_API_URL/v1/sandboxes/$SBX/start?wait_for_state=running" \
  -H "Authorization: Bearer $PT_TOKEN"
```

A stopped sandbox bills only its disk. See [Stop, start & archive](sandboxes-lifecycle.md) for what each stop keeps.

## Delete the sandbox

Delete a sandbox to remove it and its disk. You cannot undo a delete.

```ts
await sbx.delete();
```
```python
sbx.delete()
```
```bash
pt sandbox rm $SBX
```
```curl
curl -sS -X DELETE "$PT_API_URL/v1/sandboxes/$SBX" \
  -H "Authorization: Bearer $PT_TOKEN"
```

## Next steps

- [Sandboxes](sandboxes.md): create, find, rename and delete sandboxes.
- [Volumes](volumes.md): file systems that outlive a sandbox.
- [Browsers](browsers.md): Chromium you drive over CDP, with a profile that keeps its logins.
- [CI runners](runners.md): GitHub Actions jobs, or [any CI](runners-any-ci.md), each in a fresh sandbox.
- [AI Gateway](inference.md): open models behind one OpenAI-compatible API.
- [TypeScript SDK](sdk/typescript.md), [Python SDK](sdk/python.md) and [CLI](cli.md): every call.
