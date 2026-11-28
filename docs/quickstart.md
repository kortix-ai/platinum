---
icon: Rocket
title: Quickstart
description: Get an API key, create a sandbox, run code, stop and resume, delete.
---

Platinum runs untrusted and AI-generated code in isolated sandboxes. This page takes you from an API key to a running sandbox. Use it for your first ten minutes with Platinum.

## How Platinum works

| Term | Meaning |
|---|---|
| image | Any Docker image. |
| template | A frozen image plus default CPU, RAM, and disk. |
| sandbox | A running microVM, created from a template. |
| snapshot | A capture of a sandbox's state. |
| fork | A new sandbox created from a snapshot. |

```
image → template → sandbox → snapshot → fork
```

If you name no template, Platinum uses the built-in `pt-base`. On a self-hosted install, the first such create builds it, which takes a few minutes. See [Templates](templates.md) and [Snapshots](snapshots.md).

## Get an API key

Create an API key in **[the dashboard](https://www.platinum.dev/dashboard#apikeys)** → **API Keys**, or run `pt login`.

```bash
export PT_API_URL=https://api.platinum.dev
export PT_TOKEN=pt_live_…
```

## Install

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

Create a sandbox, wait for the `running` state, then exec a command.

```ts
import { Platinum } from "@platinum-dev/sdk";

const client = new Platinum({ url: process.env.PT_API_URL!, token: process.env.PT_TOKEN! });

const sbx = await client.sandboxes.create(
  { template: "pt-base", ram_mb: 512 },
  { waitForRunning: true },
);
console.log((await sbx.exec(["uname", "-a"])).stdout);
```

```python
import os
from platinum import Platinum

client = Platinum(api_url=os.environ["PT_API_URL"], token=os.environ["PT_TOKEN"])

sbx = client.sandboxes.create(template="pt-base", ram_mb=512, wait_for_running=True)
print(sbx.exec(["uname", "-a"]).stdout)
```

```bash
SBX=$(pt sandbox create -t pt-base --ram 512 -q)
pt sandbox exec $SBX 'uname -a'
```

```curl
SBX=$(curl -sS -X POST "$PT_API_URL/v1/sandboxes?wait_for_state=running" \
  -H "Authorization: Bearer $PT_TOKEN" -H "Content-Type: application/json" \
  -d '{"template":"pt-base","ram_mb":512}' | jq -r .id)

curl -sS -X POST $PT_API_URL/v1/sandboxes/$SBX/exec \
  -H "Authorization: Bearer $PT_TOKEN" -H "Content-Type: application/json" \
  -d '{"cmd":["uname","-a"]}' | jq -r .result.stdout
```

## Run code

`run-code` is a one-call interpreter. Pass code, get stdout, stderr, and exit code. See [Exec](exec.md).

```ts
const r = await sbx.runCode("import math; print(math.pi)", { lang: "python" });
console.log(r.stdout);
```

```python
r = sbx.run_code("import math; print(math.pi)", lang="python")
print(r.stdout)
```

```bash
pt sandbox run-code $SBX 'import math; print(math.pi)' --lang python
```

```curl
curl -sS -X POST $PT_API_URL/v1/sandboxes/$SBX/run-code \
  -H "Authorization: Bearer $PT_TOKEN" -H "Content-Type: application/json" \
  -d '{"code":"import math; print(math.pi)","lang":"python"}'
```

## Stop and resume

Stop keeps memory and processes where it can, and start restores them where they left off. When memory could not be saved, start boots the kept disk: files survive and processes do not. See [What a stop saved](sandboxes.md#what-a-stop-saved) for how to tell which happened.

```ts
await sbx.stop({ waitForStopped: true });
await sbx.start({ waitForRunning: true });
```

```python
sbx.stop(wait_for_stopped=True)
sbx.start(wait_for_running=True)
```

```bash
pt sandbox stop $SBX
pt sandbox start $SBX
```

```curl
curl -sS -X POST "$PT_API_URL/v1/sandboxes/$SBX/stop?wait_for_state=stopped" \
  -H "Authorization: Bearer $PT_TOKEN"
curl -sS -X POST "$PT_API_URL/v1/sandboxes/$SBX/start?wait_for_state=running" \
  -H "Authorization: Bearer $PT_TOKEN"
```

## Clean up

Delete removes the sandbox and its disk. This is permanent.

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
curl -sS -X DELETE $PT_API_URL/v1/sandboxes/$SBX \
  -H "Authorization: Bearer $PT_TOKEN"
```

## Next

- [Sandboxes](sandboxes.md) — lifecycle: pause, archive, resize, delete
- [Exec](exec.md) and [Filesystem](filesystem.md) — commands, interpreter, file operations
- [Templates](templates.md) — build custom templates, or use the [declarative builder](declarative-builder.md)
- [Snapshots](snapshots.md) — capture, restore, clone, fork
- [Networking](networking.md) — expose ports, preview URLs
- [CLI](cli.md) — the full `pt` command set
