---
icon: Box
title: Sandboxes
description: Isolated microVMs that keep their state. Stop one mid-task and start it right where it was.
---

A sandbox is an isolated microVM, booted from a [template](templates.md). Run untrusted code, agents or a full dev environment in it.

Sandboxes stay until you delete them. `stop` saves memory, processes and disk, and `start` picks up where it left off. A stopped sandbox bills only its disk.

## Quickstart

```ts
import { Platinum } from "@platinum-dev/sdk";

const client = new Platinum({ url: process.env.PT_API_URL, token: process.env.PT_TOKEN });
const sbx = await client.sandboxes.create({ template: "pt-base" }, { waitForRunning: true });

const r = await sbx.exec("echo hello");
console.log(r.stdout); // hello
```
```python
import os
from platinum import Platinum

client = Platinum(token=os.environ["PT_TOKEN"], api_url=os.environ["PT_API_URL"])
sbx = client.sandboxes.create(template="pt-base", wait_for_running=True)

print(sbx.exec("echo hello").stdout)  # hello
```

## Create a sandbox

```ts
const sbx = await client.sandboxes.create(
  { template: "pt-base", cpu: 2, ram_mb: 1024 },
  { waitForRunning: true },
);
```
```python
sbx = client.sandboxes.create(template="pt-base", cpu=2, ram_mb=1024, wait_for_running=True)
```
```bash
pt sandbox create -t pt-base --cpu 2 --ram 1024
```
```curl
curl -X POST "$PT_API_URL/v1/sandboxes?wait_for_state=running" \
  -H "Authorization: Bearer $PT_TOKEN" -H "Content-Type: application/json" \
  -d '{"template": "pt-base", "cpu": 2, "ram_mb": 1024}'
```

The fields you'll use most:

| Field | Default | What it does |
|---|---|---|
| `template` | `pt-base` | What to boot. Or pass `image` to [build one inline](declarative-builder.md). |
| `cpu` · `ram_mb` · `disk_gb` | the template's | Size of the sandbox. |
| `env` | `{}` | Environment variables. For credentials, use [secrets](secrets.md). |
| `volumes` | | [Volumes](volumes.md) to mount, keyed by path. |
| `expose` | | Ports to publish. See [Networking](networking.md). |
| `region` | any | Where it runs. See [Regions](regions.md). |
| `metadata` | `{}` | Your own JSON, up to 16 KiB. |
| `auto_stop_minutes` · `auto_archive_days` · `auto_delete_days` | `0` · `7` · `0` | Timers. See [Retention](#retention). |
| `backup_interval_min` | `60` | Minutes between automatic backups. `0` turns them off. |

Every option is in the [TypeScript](sdk/typescript.md#create-options), [Python](sdk/python.md#sandboxes) and [API](/docs/api) references.

## Stop and start

`stop` saves everything: memory, running processes and disk. `start` resumes it as it was. `start` also brings back an archived sandbox.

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
curl -X POST "$PT_API_URL/v1/sandboxes/$SBX/stop?wait_for_state=stopped" -H "Authorization: Bearer $PT_TOKEN"
curl -X POST "$PT_API_URL/v1/sandboxes/$SBX/start?wait_for_state=running" -H "Authorization: Bearer $PT_TOKEN"
```

`start` is safe to call again. On a running sandbox it just returns `running`. If a wait runs out, you get `202` with `wait_timed_out: true`. Call again or poll `state`.

### Check what came back

Sometimes a stop can only save the disk, for example when the guest stopped responding. Your files are safe, but the next start is a fresh boot. Every response tells you which one you got:

| Field | On | Meaning |
|---|---|---|
| `memory_saved: true` | stop | Memory and processes were saved. |
| `memory_saved: false` | stop | Only the disk was saved. The next start is a fresh boot. |
| `restore: "memory"` | start | Resumed exactly where it stopped. |
| `restore: "disk_only"` | start | Fresh boot. Restart anything that should be running. |

### Resume on call

Calls to a stopped sandbox fail with `409 sandbox_not_running`. Add `resume` and the call starts it first.

```ts
await sbx.exec("python3 -c 'print(42)'", { resume: true });
```
```python
sbx.exec("python3 -c 'print(42)'", resume=True)
```
```curl
curl -X POST "$PT_API_URL/v1/sandboxes/$SBX/exec?resume=true" -H "Authorization: Bearer $PT_TOKEN" \
  -H "Content-Type: application/json" -d '{"cmd": "python3 -c \"print(42)\""}'
```

Works on `exec`, `run-code`, files and processes. Your key needs `sandboxes:write`, even for reads.

### Auto-resume

A request to a stopped sandbox's [preview URL](networking.md#use-preview-urls) starts it. Turn that off when your own code decides when it runs:

```ts
await sbx.setAutoResume(false);
```
```python
sbx.set_auto_resume(False)
```
```curl
curl -X PATCH "$PT_API_URL/v1/sandboxes/$SBX" -H "Authorization: Bearer $PT_TOKEN" \
  -H "Content-Type: application/json" -d '{"auto_resume": false}'
```

## Retention

A sandbox can stop, archive and delete itself on a timer.

| Field | Default | What it does |
|---|---|---|
| `auto_stop_minutes` | `0` | Stops it after this many idle minutes. |
| `auto_archive_days` | `7` | Archives it after this many days stopped. |
| `auto_delete_days` | `0` | Deletes it after this many days archived. |

`0` turns a timer off. `auto_archive_days` can't go above your plan's limit, 7 days by default.

```ts
await client.sandboxes.create({ template: "pt-base", auto_stop_minutes: 15, auto_delete_days: 30 });
```
```python
client.sandboxes.create(template="pt-base", auto_stop_minutes=15, auto_delete_days=30)
```

## Resize

```ts
await sbx.resize({ cpu: 4, ram_mb: 8192, disk_gb: 20 });
```
```python
sbx.resize(cpu=4, ram_mb=8192, disk_gb=20)
```
```bash
pt sandbox resize $SBX --cpu 4 --ram 8192 --disk 20
```
```curl
curl -X POST "$PT_API_URL/v1/sandboxes/$SBX/resize" -H "Authorization: Bearer $PT_TOKEN" \
  -H "Content-Type: application/json" -d '{"cpu": 4, "ram_mb": 8192, "disk_gb": 20}'
```

- **Disk** grows on a running sandbox, no restart. It can't shrink.
- **CPU and memory** change live, within the room the sandbox booted with. Send them separately from disk.
- Past that room you get `409 sandbox_not_resizable`. Stop the sandbox, then resize.

You're billed for the new size from the moment it applies.

## Update environment variables

`null` removes a key. Keys you leave out stay as they are.

```ts
await sbx.setEnv({ API_TOKEN: "new-value", OLD_UNUSED: null });
```
```python
sbx.set_env({"API_TOKEN": "new-value", "OLD_UNUSED": None})
```
```curl
curl -X PATCH "$PT_API_URL/v1/sandboxes/$SBX/env" -H "Authorization: Bearer $PT_TOKEN" \
  -H "Content-Type: application/json" -d '{"env": {"API_TOKEN": "new-value", "OLD_UNUSED": null}}'
```

New commands see the change right away. Processes already running keep the old values until the next fresh boot.

## List, get and rename

```ts
const { rows } = await client.sandboxes.list({ state: "running" });
const s = await client.sandboxes.get("sbx_01K…");
await sbx.rename("ci-runner-2");
```
```python
rows = client.sandboxes.list(state="running")["rows"]
s = client.sandboxes.get("sbx_01K…")
sbx.rename("ci-runner-2")
```
```bash
pt sandbox list --state running
pt sandbox get $SBX
pt sandbox rename $SBX ci-runner-2
```

`list` returns 50 at a time, up to 200 with `limit`. Pass `null` to `rename` to clear the name.

## Group sandboxes under a parent

Set `parent_id` at create. An agent inside the parent can then create and manage its own children.

```ts
const child = await client.sandboxes.create({ template: "pt-base", parent_id: parent.id });
const kids = await client.sandboxes.children(parent.id);
```
```python
child = client.sandboxes.create(template="pt-base", parent_id=parent.id)
kids = client.sandboxes.children(parent.id)
```
```bash
pt sandbox create -t pt-base --parent $SBX
pt sandbox children $SBX
```

Delete the children first. Deleting a parent with live children fails with `409 sandbox_has_children`.

## See what happened

Events show failed starts, fresh boots, disk pressure and resizes, newest first. They're kept for about a week.

```ts
const { events } = await sbx.events({ limit: 50 });
```
```python
events = sbx.events(limit=50)["events"]
```
```bash
pt sandbox events $SBX
```

## Archive and delete

`archive` moves a stopped sandbox to cold storage, and `archived` bills disk at half the rate. `start` brings it back.

`delete` removes the sandbox and its disk for good.

```ts
await sbx.archive();
await sbx.delete();
```
```python
sbx.archive()
sbx.delete()
```
```bash
pt sandbox archive $SBX
pt sandbox rm $SBX
```

> **Note:** If we delete a sandbox on our side, for example after a host failure, and it has a backup, you have 90 days to [restore it](snapshots.md#back-up-and-restore-from-backup).

## States

| State | Meaning |
|---|---|
| `pending` · `provisioning` | Booting for the first time. |
| `running` | Live. Takes commands, code and file calls. |
| `stopping` · `stopped` | Saved. Bills disk only. |
| `starting` · `resuming` | Coming back up. |
| `archiving` · `archived` | In cold storage. Bills disk at half the rate. |
| `unarchiving` · `restoring` | Coming back from cold storage or a backup. |
| `failed-start` | Didn't come up. `start` retries it if it ran before. |
| `deleted` | Gone. |

Only `running` bills compute. See [Billing](billing.md).

## Limits

| | |
|---|---|
| Disk | Grows only, never shrinks |
| `metadata` | 16 KiB |
| Environment | 256 KiB total, 128 KiB per variable |
| `list` page size | 50, up to 200 |

## Errors

| Code | Status | Meaning |
|---|---|---|
| `sandbox_not_running` | 409 | The call needs a running sandbox. Start it, or add `resume`. |
| `in_progress` | 409 | It's archiving or provisioning. Retry when it settles. |
| `sandbox_not_startable` | 409 | It never ran, or its host is gone. |
| `sandbox_not_resizable` | 409 | Too big to change live. Stop it, then resize. |
| `sandbox_has_children` | 409 | Delete its children first. |
| `parent_not_found` | 404 | No sandbox with that `parent_id` in your organization. |
| `env_too_large` | 413 | The environment is over 256 KiB. |
| `env_var_too_large` | 400 | One variable is over 128 KiB. Put it in a file. |
| `insufficient_scope` | 403 | Your key can't do this. `resume` needs `sandboxes:write`. |
| `capacity` | 503 | No room right now. Retry after `Retry-After`. |

## See also

- **[Snapshots](snapshots.md)**: snapshot, clone, fork and backup
- **[Processes](processes.md)**: run commands and code
- **[Volumes](volumes.md)**: storage that outlives a sandbox
- **[API reference](/docs/api)**: full request and response shapes
