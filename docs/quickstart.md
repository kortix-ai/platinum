---
icon: Rocket
title: Quickstart
description: From API token to a sandbox running code and serving a port.
---

Platinum runs untrusted and AI-generated code in hardware-isolated sandboxes. Each sandbox is its own micro-VM. You get command exec, a code interpreter, a filesystem API, exposed ports, custom [templates](templates.md), and attachable [volumes](volumes.md). Built for AI agents.

Three ways in: [TypeScript](sdk/typescript.md) and [Python](sdk/python.md) SDKs, the [REST API](/docs/api), and the [`pt` CLI](cli.md).

## 1. Get an API token

Mint a token in **[the dashboard](https://platinum.dev/dashboard#apikeys)** → **API Keys**, or run `pt login` (mints via browser into your OS keychain).

```bash
export PT_API_URL=https://api.platinum.dev
export PT_TOKEN=pt_live_…
```

Tokens are org-scoped; every call sends `Authorization: Bearer <token>`. Scopes and expiry: [API keys](api-keys.md).

## 2. Install an SDK

```bash
npm install @platinum-dev/sdk
pip install platinum-sdk
npm install -g @platinum-dev/cli
```

## 3. Create a sandbox and run a command

Create from a template, wait for `running`, then exec a command.

```ts
import { Platinum } from "@platinum-dev/sdk";

const client = new Platinum({ url: process.env.PT_API_URL!, token: process.env.PT_TOKEN! });

const sbx = await client.sandboxes.create(
  { template: "pt-base", ram_mb: 512, auto_stop_minutes: 30 },
  { waitForRunning: true },
);
console.log((await sbx.exec(["uname", "-a"])).stdout);
```

```python
import os
from platinum import Platinum

client = Platinum(api_url=os.environ["PT_API_URL"], token=os.environ["PT_TOKEN"])

sbx = client.sandboxes.create(template="pt-base", ram_mb=512,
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

Slow boots return `state: "provisioning"` — poll `GET /v1/sandboxes/:id`. Timeouts and errors: [below](#details).

## 4. Run code

`run-code` is a one-call interpreter: pass code, get stdout, stderr, and exit code back.

```ts
const r = await sbx.runCode("import math; print(math.pi)", { lang: "python" });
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

Supported `lang`: `python` (default), `node`, `bash`, `sh` — caveats [below](#details). Details: [exec](exec.md).

## 5. Expose a port

Start a server, then publish its port through the edge proxy (needs a template with `python3`).

```ts
await sbx.exec(["sh", "-c",
  "cd /tmp && echo hi > index.html && setsid python3 -m http.server 8000 >/tmp/srv.log 2>&1 </dev/null &"]);
const { url, token } = await sbx.expose(8000);
console.log(url);
```

```python
sbx.exec(["sh", "-c",
  "cd /tmp && echo hi > index.html && setsid python3 -m http.server 8000 >/tmp/srv.log 2>&1 </dev/null &"])
print(sbx.expose(8000)["url"])
```

```bash
curl -sS -X POST $PT_API_URL/v1/sandboxes/$SBX/expose \
  -H "Authorization: Bearer $PT_TOKEN" -H "Content-Type: application/json" \
  -d '{"port":8000}'
```

## 6. Clean up

Delete the sandbox when you're done.

```ts
await sbx.delete();
```

```python
sbx.delete()
```

```bash
curl -sS -X DELETE $PT_API_URL/v1/sandboxes/$SBX \
  -H "Authorization: Bearer $PT_TOKEN"
```

## Details

| Topic | Behavior |
|---|---|
| Boot: restore | Placement host carries a matching pre-baked snapshot (template, cpu/ram/disk shape) → `via: "restore"`, ~50–150 ms. |
| Boot: cold | Otherwise a fresh micro-VM → `via: "cold-boot"`, P50 ~98 ms, P95 ~313 ms (reference host). |
| Disk | Persists across stop/start; longer-lived state → [snapshots and archive](snapshots.md). |
| Create wait | Raw API holds the POST 30 s by default (`wait_timeout_ms`, capped 60 s); SDK `waitForRunning`/`wait_for_running` send 60 s. |
| Create errors | **404** template not found · **409** template not ready (still building) or `name_taken` · **503** no capacity — retry with backoff. |
| `bash` / `sh` | Both run via `bash -c` — even `lang: "sh"` needs bash in the guest. |
| Missing interpreter | On `pt-base`, `run-code` exits `127` with empty stdout and stderr — no error message. |
| Preview URL | `https://8000-<id>.sbx.platinum.dev/` — `<id>` = sandbox id, `sbx_` stripped, lowercased. |
| URL token | Non-public URLs carry an HMAC token as `?t=…` (also returned as `token`); public exposures have none. |
| Expose at create | `expose: [{ port: 8000, public: true }]`, max 8; read via `sbx.exposedUrl(8000)` / `sbx.exposed_url(8000)`. |
| Port readiness | `waitForRunning` waits for `state=running`, not a port listener. |

## Next

- **[Sandboxes](sandboxes.md)** — full lifecycle (auto-stop, archive, delete)
- **[Exec](exec.md)** & **[Filesystem](filesystem.md)** — exec details, code interpreter, file ops
- **[Templates](templates.md)** — build custom images, or define one inline with the [declarative builder](declarative-builder.md)
- **[Snapshots](snapshots.md)** — point-in-time capture, fork, restore
- **[CLI](cli.md)** — `pt sandbox create`, `pt sandbox exec …`
