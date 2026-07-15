---
icon: Rocket
title: Quickstart
description: From API token to a sandbox running code and serving a port.
---

Every Platinum sandbox is its own micro-VM. This quickstart takes you from an API token to a sandbox that runs commands, runs code, and serves HTTP.

## 1. Get an API token

Copy a token from **[platinum.dev/dashboard](https://platinum.dev/dashboard)** → **Account**. Tokens are org-scoped; every call sends `Authorization: Bearer <token>`.

```bash
export PT_API_URL=https://api.platinum.dev
export PT_TOKEN=pt_live_…
```

## 2. Install an SDK

```bash
npm install @platinum-dev/sdk    # TypeScript
pip install platinum-sdk         # Python — imports as `platinum`
```

`pip install platinum` (without `-sdk`) installs an unrelated third-party package.

## 3. Create a sandbox and run a command

Create from a template, wait for `running`, then exec a command.

> **What's in the default guest?** `pt-base` is the stable Python base used by
> these examples. It includes `python3`, `sh`, and core utilities. Node is not
> included; build a runtime-specific template when you need it (see [templates.md](templates.md)).

```ts
import { Platinum } from "@platinum-dev/sdk";

const dn = new Platinum({ url: process.env.PT_API_URL!, token: process.env.PT_TOKEN! });

const sbx = await dn.sandboxes.create(
  { template: "pt-base", ram_mb: 512, auto_stop_minutes: 30 },
  { waitForRunning: true },
);
console.log((await sbx.exec(["uname", "-a"])).stdout);
```

```python
import os
from platinum import Platinum

dn = Platinum(api_url="https://api.platinum.dev", token=os.environ["PT_TOKEN"])

sbx = dn.sandboxes.create(template="pt-base", ram_mb=512,
                          auto_stop_minutes=30, wait_for_running=True)
print(sbx.exec(["uname", "-a"]).stdout)
```

```bash
SBX=$(curl -sS -X POST "$PT_API_URL/v1/sandboxes?wait_for_state=running" \
  -H "Authorization: Bearer $PT_TOKEN" -H "Content-Type: application/json" \
  -d '{"template":"pt-base","ram_mb":512,"auto_stop_minutes":30}' | jq -r .id)

curl -sS -X POST $PT_API_URL/v1/sandboxes/$SBX/exec \
  -H "Authorization: Bearer $PT_TOKEN" -H "Content-Type: application/json" \
  -d '{"cmd":["uname","-a"]}' | jq -r .result.stdout
```

The wait holds the POST for up to 60 s; a slower boot returns `state: "provisioning"` and you poll `GET /v1/sandboxes/:id`. Create errors: **404** template not found, **409** template still building or `name_taken`, **503** no capacity — retry with backoff.

## 4. Run code

`run-code` is a one-call interpreter: pass code, get stdout, stderr, and exit code back.

```ts
const r = await sbx.runCode("import math; print(math.pi)", { lang: "python" });
// → { stdout: "3.141592653589793\n", stderr: "", exit_code: 0 }
```

```python
r = sbx.run_code("import math; print(math.pi)", lang="python")
print(r.stdout)
```

```bash
curl -sS -X POST $PT_API_URL/v1/sandboxes/$SBX/run-code \
  -H "Authorization: Bearer $PT_TOKEN" -H "Content-Type: application/json" \
  -d '{"code":"import math; print(math.pi)","lang":"python"}'
```

Supported `lang`: `python` (default), `node`, `bash`, `sh`. Each value invokes
its matching interpreter (`python3 -c`, `node -e`, `bash -c`, or `sh -c`). A
template must include the selected runtime; a missing interpreter exits `127`.

## 5. Expose a port

Start a server, then publish its port through the edge proxy. This example needs a template with `python3`.

> **Warning:** Background processes do not survive `exec`. The in-VM agent kills the exec's process group when the main command exits, so a plain `&` leaves nothing running. Detach with `setsid` and redirect all stdio.

```ts
await sbx.exec(["sh", "-c",
  "cd /tmp && echo hi > index.html && setsid python3 -m http.server 8000 >/tmp/srv.log 2>&1 </dev/null &"]);
const { url, token } = await sbx.expose(8000);  // public defaults to false
console.log(url);
```

```python
sbx.exec(["sh", "-c",
  "cd /tmp && echo hi > index.html && setsid python3 -m http.server 8000 >/tmp/srv.log 2>&1 </dev/null &"])
print(sbx.expose(8000)["url"])  # public defaults to False
```

```bash
curl -sS -X POST $PT_API_URL/v1/sandboxes/$SBX/expose \
  -H "Authorization: Bearer $PT_TOKEN" -H "Content-Type: application/json" \
  -d '{"port":8000}'
```

URLs look like `https://8000-<id>.sbx.platinum.dev/`, where `<id>` is the sandbox id with `sbx_` stripped, lowercased. Non-public URLs carry an HMAC token as `?t=…`, also returned separately as `token`; public exposures have no token. You can also expose inline at create with `expose: [{ port: 8000, public: true }]` and read the URL with `sbx.exposedUrl(8000)` — but `waitForRunning` waits for `state=running`, not for anything to listen on the port.

## 6. Clean up

Delete the sandbox when you're done: `await sbx.delete()` (TS), `sbx.delete()` (Python), or `DELETE /v1/sandboxes/:id`.

## Next

- **[Sandboxes](sandboxes.md)** — full lifecycle (auto-stop, archive, delete)
- **[Exec & files](exec-files.md)** — exec details, file ops, code interpreter
- **[Templates](templates.md)** — build custom images from a Dockerfile-style spec
- **[Agents](agents.md)** — drop into your coding agent via MCP in one line
