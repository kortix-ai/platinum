---
icon: Box
title: Sandboxes
sidebarTitle: "Create & manage"
description: Create, find, rename, configure and delete sandboxes, the isolated microVMs that run your code.
---

A sandbox is an isolated microVM created from a [template](templates.md). Use it to run untrusted code, agents, or a full development workload.

```sandbox-motion
create
A new sandbox boots from its template. Its state goes from `provisioning` to `running`.
```

Manage sandboxes in the **Sandboxes** tab of the [dashboard](https://www.platinum.dev/dashboard#sandboxes). A sandbox keeps its disk until you delete it, or until a [cleanup timer](sandboxes-auto-stop.md) deletes it.

## Run your first sandbox

```ts
import { Platinum } from "@platinum-dev/sdk";

const client = new Platinum({ url: process.env.PT_API_URL!, token: process.env.PT_TOKEN! });

const sbx = await client.sandboxes.create({ template: "pt-base" }, { waitForRunning: true });
console.log((await sbx.exec("uname -m")).stdout);
await sbx.delete();
```
```python
import os
from platinum import Platinum

client = Platinum(token=os.environ["PT_TOKEN"], api_url=os.environ["PT_API_URL"])

sbx = client.sandboxes.create(template="pt-base", wait_for_running=True)
print(sbx.exec("uname -m").stdout)
sbx.delete()
```
```bash
SBX=$(pt sandbox create -t pt-base -q)
pt sandbox exec $SBX "uname -m"
pt sandbox rm $SBX
```
```curl
SBX=$(curl -sS -X POST "$PT_API_URL/v1/sandboxes?wait_for_state=running" \
  -H "Authorization: Bearer $PT_TOKEN" -H "Content-Type: application/json" \
  -d '{"template":"pt-base"}' | jq -r .id)

curl -sS -X POST "$PT_API_URL/v1/sandboxes/$SBX/exec" \
  -H "Authorization: Bearer $PT_TOKEN" -H "Content-Type: application/json" \
  -d '{"cmd":"uname -m"}'

curl -sS -X DELETE "$PT_API_URL/v1/sandboxes/$SBX" -H "Authorization: Bearer $PT_TOKEN"
```

The sandbox boots, runs one command, and is deleted. The [Quickstart](quickstart.md) adds stop and start.

## Pick what to do with an idle sandbox

| | Stop | Archive | Delete |
|---|---|---|---|
| Memory and processes | kept | kept | gone |
| Disk | kept on its host | moved to cold storage | gone |
| Billed | disk | disk, at the archived rate | nothing |
| Back with | `start` | `start` | cannot come back |

Stop a sandbox you will use again soon. Archive one you will not need for days. Delete one you are done with. See [Stop, start & archive](sandboxes-lifecycle.md).

## Create a sandbox

In the dashboard:

1. Open the **Sandboxes** tab.
2. Click **New sandbox**.
3. Set a **Name** and pick a **Template**.
4. Click **Create sandbox**.

Create a sandbox by template name. With no `template`, Platinum uses the default template, `pt-base`.

```ts
const sbx = await client.sandboxes.create(
  { template: "pt-base", name: "agent-1", cpu: 2, ram_mb: 1024 },
  { waitForRunning: true },
);
```
```python
sbx = client.sandboxes.create(template="pt-base", name="agent-1", cpu=2, ram_mb=1024,
                              wait_for_running=True)
```
```bash
pt sandbox create -t pt-base --name agent-1 --cpu 2 --ram 1024
```
```curl
curl -sS -X POST "$PT_API_URL/v1/sandboxes?wait_for_state=running" \
  -H "Authorization: Bearer $PT_TOKEN" -H "Content-Type: application/json" \
  -d '{"template":"pt-base","name":"agent-1","cpu":2,"ram_mb":1024}'
# {"id":"sbx_…","name":"agent-1","state":"running","region":"eu-west","api_url":"https://api.platinum.dev",…}
```

The size comes from the template unless you set it. A waited create returns once the sandbox is `running`. Without a wait, it returns at once, while the sandbox is still `provisioning`.

| Field | Default | What it does |
|---|---|---|
| `template` | `pt-base` | The template to boot. Pass `image` instead to build one inline: see [Templates](templates.md). |
| `name` | none | A label, unique among the organization's live sandboxes. |
| `cpu` · `ram_mb` · `disk_gb` | the template's | The size. It cannot be below the template's own size. |
| `env` | `{}` | Environment variables. Code in the sandbox can read them: use a [secret](secrets.md) for a credential. |
| `region` | the template's, else the region of the API that serves the call | Where the sandbox runs. See [Regions](regions.md). |
| `parent_id` | none | Creates the sandbox as a child. See [Parent & child sandboxes](sandboxes-children.md). |
| `auto_stop_minutes` · `auto_archive_days` · `auto_delete_days` | `0` · `7` · `0` | Cleanup timers. See [Auto-stop & cleanup](sandboxes-auto-stop.md). |
| `ttl_seconds` | none | A hard lifetime, 60 to 86,400. The sandbox is deleted at its end. See [Auto-stop & cleanup](sandboxes-auto-stop.md#delete-a-sandbox-after-a-fixed-time). |
| `metadata` | `{}` | Your own JSON, returned on reads. |

The create also takes `expose` ([Networking](networking.md)), `volumes` ([Volumes](volumes.md)), `secrets` ([Secrets](secrets.md)) and `ssh_keys` ([Terminal](terminal.md)). Every field is in the [API reference](/docs/api).

## Find a sandbox

List sandboxes by state, or get one by id.

```ts
const { rows, total, has_more } = await client.sandboxes.list({ state: "running", limit: 100 });
for await (const s of client.sandboxes.iterate({ state: "running" })) console.log(s.id);
const s = await client.sandboxes.get("sbx_01K…");
const handle = await client.sandboxes.connect("sbx_01K…");
```
```python
page = client.sandboxes.list(state="running", limit=100)   # {"rows", "total", "has_more"}
for s in client.sandboxes.iter(state="running"):
    print(s["id"])
s = client.sandboxes.get("sbx_01K…")
handle = client.sandboxes.connect("sbx_01K…")
```
```bash
pt sandbox list --state running --limit 100
pt sandbox get sbx_01K…
```
```curl
curl -sS "$PT_API_URL/v1/sandboxes?state=running&limit=100&paginated=true" \
  -H "Authorization: Bearer $PT_TOKEN"
curl -sS "$PT_API_URL/v1/sandboxes?name=agent-1&paginated=true" -H "Authorization: Bearer $PT_TOKEN"
curl -sS "$PT_API_URL/v1/sandboxes/sbx_01K…" -H "Authorization: Bearer $PT_TOKEN"
```

The list is newest first. In the API, `name` returns only sandboxes with exactly that name, and upper and lower case differ. A name is unique in one region, so an organization that uses two regions can get two. `connect` returns a handle to call methods on.

## Rename a sandbox

Rename a sandbox by passing a new name. Pass `null` (Python: `None`) to clear it.

```ts
await sbx.rename("agent-2");
```
```python
sbx.rename("agent-2")
```
```bash
pt sandbox rename $SBX agent-2
pt sandbox rename $SBX --clear
```
```curl
curl -sS -X PATCH "$PT_API_URL/v1/sandboxes/$SBX" \
  -H "Authorization: Bearer $PT_TOKEN" -H "Content-Type: application/json" \
  -d '{"name":"agent-2"}'
```

## Change environment variables

Change variables by passing a map. A `null` value removes that key. Keys you leave out stay as they are.

```ts
await sbx.setEnv({ API_TOKEN: "new-value", OLD_KEY: null });
// { id: "sbx_…", env_var_keys: ["API_TOKEN"], applies: "next_exec", … }
```
```python
sbx.set_env({"API_TOKEN": "new-value", "OLD_KEY": None})
```
```bash
# no CLI command: use the cURL tab
```
```curl
curl -sS -X PATCH "$PT_API_URL/v1/sandboxes/$SBX/env" \
  -H "Authorization: Bearer $PT_TOKEN" -H "Content-Type: application/json" \
  -d '{"env":{"API_TOKEN":"new-value","OLD_KEY":null}}'
```

The next `exec`, `run-code` or process sees the change, removals included. Processes that already run keep the old values until the next cold boot. So do services started at boot and terminal shells.

## Delete a sandbox

> **Warning:** A delete removes the sandbox, its disk and its snapshots. You cannot undo it.

In the dashboard, open the sandbox's menu and click **Delete**.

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
curl -sS -X DELETE "$PT_API_URL/v1/sandboxes/$SBX" -H "Authorization: Bearer $PT_TOKEN"
```

The call returns at once and the teardown finishes in the background. Delete a sandbox's children first.

## Limits

| Limit | Value |
|---|---|
| vCPU per sandbox | 1 to 16, and at most your tier's limit |
| Memory per sandbox | 256 MB to 32,768 MB, and at most your tier's limit |
| Disk per sandbox | 1 GB to 100 GB, and at most your tier's limit |
| `name` | 1 to 63 characters: letters, digits, spaces, `.`, `_` and `-`, starting with a letter or digit |
| `metadata` | 16 KiB as JSON |
| One environment variable | 128 KiB as `KEY=VALUE` |
| All environment variables, on a change | 256 KiB |
| List page | 50 by default, 200 at most |

Your tier also caps how much your organization runs at once. See [Sandbox limits](billing.md#sandbox-limits).

## Errors

A failed call changes nothing. To retry a create whose answer was lost without creating a second sandbox, send an `Idempotency-Key`: see [Retries and idempotency](idempotency.md).

| Status | `code` | Fix |
|---|---|---|
| `400` | `spec_over_tier_cap` | Ask for less `cpu`, `ram_mb` or `disk_gb`. The body names the `field` and its `cap`. |
| `400` | `spec_below_minimum` | Ask for more. The body names the `minimum`. |
| `400` | `env_var_too_large` | One variable is over 128 KiB. |
| `403` | `region_not_enabled` | Pick a region your organization can use. |
| `404` | `sandbox_not_found` | No live sandbox of your organization has that id. |
| `404` | `parent_not_found` | Use a live sandbox of your organization as `parent_id`. |
| `409` | `name_taken` | Pick another `name`, or delete the sandbox that has it. |
| `409` | `sandbox_has_children` | Delete the children first. |
| `413` | `env_too_large` | All variables together are over 256 KiB. |
| `429` | `pool_exceeded` | Stop or delete sandboxes. Running sandboxes count against your organization's total. |

```ts
import { PlatinumError } from "@platinum-dev/sdk";

try {
  await client.sandboxes.create({ template: "pt-base", name: "agent-1" });
} catch (e) {
  if (e instanceof PlatinumError && e.code === "name_taken") console.log("pick another name");
  else throw e;
}
```
```python
from platinum import PlatinumError

try:
    client.sandboxes.create(template="pt-base", name="agent-1")
except PlatinumError as e:
    if e.code != "name_taken":
        raise
    print("pick another name")
```
```bash
pt sandbox create -t pt-base --name agent-1
# ✗ (409) name 'agent-1' is already in use by another active sandbox in this org [name_taken]
# the command exits with status 1
```
```curl
curl -sS -X POST "$PT_API_URL/v1/sandboxes" \
  -H "Authorization: Bearer $PT_TOKEN" -H "Content-Type: application/json" \
  -d '{"template":"pt-base","name":"agent-1"}'
# {"error":"name 'agent-1' is already in use by another active sandbox in this org","code":"name_taken","name":"agent-1"}
```

## Billing

A running sandbox bills its vCPU, memory and disk. A stopped sandbox bills only its disk, and `archived` bills disk at half the rate. A deleted sandbox bills nothing. See [Billing](billing.md#sandboxes) for rates.
