---
icon: Rocket
title: Quickstart
description: Run your first command in an isolated sandbox in about a minute.
---

Platinum runs code in isolated microVMs called sandboxes. This page gets you from an API key to code running in one.

## 1. Get a key

Create one in **[the dashboard](https://www.platinum.dev/dashboard#apikeys)** under **API Keys** and export it. The SDKs and the CLI read these on their own. For the CLI alone, `pt login` also works.

```bash
export PT_TOKEN=pt_live_…
export PT_API_URL=https://api.platinum.dev   # or your own control plane
```

## 2. Install

```ts
npm install @platinum-dev/sdk
```
```python
pip install platinum-sdk
```
```bash
npm install -g @platinum-dev/cli
```

## 3. Run code

```ts
import { Platinum } from "@platinum-dev/sdk";

const client = new Platinum();
const sbx = await client.sandboxes.create({ template: "pt-base" }, { waitForRunning: true });

console.log((await sbx.exec("uname -a")).stdout);
console.log((await sbx.runCode("print(2 + 2)", { lang: "python" })).stdout); // 4
```
```python
from platinum import Platinum

client = Platinum()
sbx = client.sandboxes.create(template="pt-base", wait_for_running=True)

print(sbx.exec("uname -a").stdout)
print(sbx.run_code("print(2 + 2)", lang="python").stdout)  # 4
```
```bash
SBX=$(pt sandbox create -t pt-base -q)
pt sandbox exec $SBX 'uname -a'
pt sandbox run-code $SBX 'print(2 + 2)' --lang python
```
```curl
SBX=$(curl -sS -X POST "$PT_API_URL/v1/sandboxes?wait_for_state=running" \
  -H "Authorization: Bearer $PT_TOKEN" -H "Content-Type: application/json" \
  -d '{"template": "pt-base"}' | jq -r .id)

curl -sS -X POST "$PT_API_URL/v1/sandboxes/$SBX/exec" \
  -H "Authorization: Bearer $PT_TOKEN" -H "Content-Type: application/json" \
  -d '{"cmd": "uname -a"}' | jq -r .result.stdout
```

`pt-base` is the default template: a slim Python image. If your organization has no copy yet, the first create builds it, which takes a few minutes. `run-code` takes `python`, `node`, `bash` or `sh`.

## 4. Stop, start, delete

`stop` saves the sandbox, running processes included, and bills only its disk. `start` picks up where it left off. `delete` is permanent.

```ts
await sbx.stop({ waitForStopped: true });
await sbx.start({ waitForRunning: true });
await sbx.delete();
```
```python
sbx.stop(wait_for_stopped=True)
sbx.start(wait_for_running=True)
sbx.delete()
```
```bash
pt sandbox stop $SBX
pt sandbox start $SBX
pt sandbox rm $SBX
```
```curl
curl -X POST "$PT_API_URL/v1/sandboxes/$SBX/stop?wait_for_state=stopped" -H "Authorization: Bearer $PT_TOKEN"
curl -X POST "$PT_API_URL/v1/sandboxes/$SBX/start?wait_for_state=running" -H "Authorization: Bearer $PT_TOKEN"
curl -X DELETE "$PT_API_URL/v1/sandboxes/$SBX" -H "Authorization: Bearer $PT_TOKEN"
```

## See also

- **[Sandboxes](sandboxes.md)**: sizes, timers, resize and states
- **[Exec](exec.md)**: commands, code and long-running processes
- **[Templates](templates.md)**: boot from your own image
- **[Snapshots](snapshots.md)**: clone and fork a sandbox
- **[CLI](cli.md)**: every `pt` command
