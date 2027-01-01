---
icon: Power
title: Stop, start & archive
description: Stop a sandbox to keep its memory and pay only for disk, start it again, archive it to cold storage, and read its state.
---

Stop a sandbox to pause it with its memory and processes kept. A stopped sandbox bills only its disk, and `start` resumes it where it was.

Stop and start a sandbox from its row in the **Sandboxes** tab of the [dashboard](https://www.platinum.dev/dashboard#sandboxes).

## Stop and start in one go

```ts
import { Platinum } from "@platinum-dev/sdk";

const client = new Platinum({ url: process.env.PT_API_URL!, token: process.env.PT_TOKEN! });
const sbx = await client.sandboxes.create({ template: "pt-base" }, { waitForRunning: true });

await sbx.stop({ waitForStopped: true });
// { id: "sbx_…", state: "stopped", memory_saved: true }
await sbx.start({ waitForRunning: true });
// { id: "sbx_…", state: "running", restore: "memory", ram_restored: true }
await sbx.delete();
```
```python
import os
from platinum import Platinum

client = Platinum(token=os.environ["PT_TOKEN"], api_url=os.environ["PT_API_URL"])
sbx = client.sandboxes.create(template="pt-base", wait_for_running=True)

sbx.stop(wait_for_stopped=True)
# {'id': 'sbx_…', 'state': 'stopped', 'memory_saved': True}
sbx.start(wait_for_running=True)
# {'id': 'sbx_…', 'state': 'running', 'restore': 'memory', 'ram_restored': True}
sbx.delete()
```
```bash
SBX=$(pt sandbox create -t pt-base -q)
pt sandbox stop $SBX
pt sandbox start $SBX
pt sandbox rm $SBX
```
```curl
SBX=$(curl -sS -X POST "$PT_API_URL/v1/sandboxes?wait_for_state=running" \
  -H "Authorization: Bearer $PT_TOKEN" -H "Content-Type: application/json" \
  -d '{"template":"pt-base"}' | jq -r .id)

curl -sS -X POST "$PT_API_URL/v1/sandboxes/$SBX/stop?wait_for_state=stopped" -H "Authorization: Bearer $PT_TOKEN"
# {"id":"sbx_…","state":"stopped","memory_saved":true}
curl -sS -X POST "$PT_API_URL/v1/sandboxes/$SBX/start?wait_for_state=running" -H "Authorization: Bearer $PT_TOKEN"
# {"id":"sbx_…","state":"running","restore":"memory","ram_restored":true,…}
curl -sS -X DELETE "$PT_API_URL/v1/sandboxes/$SBX" -H "Authorization: Bearer $PT_TOKEN"
```

The stop saved memory, and the start resumed it. Processes that ran before the stop run again.

## Know the states

| State | What it means |
|---|---|
| `provisioning` | The first boot is in progress. |
| `running` | The sandbox is live and takes commands. |
| `stopping` | The sandbox saves its state and shuts down. |
| `stopped` | Memory, processes and disk are saved. Only the disk bills. |
| `starting` | A stopped sandbox comes back up. |
| `archiving` | The disk of a stopped sandbox moves to cold storage. |
| `archived` | The disk is in cold storage. `start` brings it back. |
| `unarchiving` | An archived sandbox returns from cold storage, then starts. |
| `resuming` | The sandbox boots from a snapshot. See [Snapshots](snapshots.md). |
| `restoring` | The sandbox boots from its backup. See [Snapshots](snapshots.md#back-up-a-sandbox). |
| `failed-provision` | The first boot failed. Delete the sandbox and create a new one. |
| `failed-start` | The sandbox did not come up. If it ran before, `start` tries again. |
| `deleted` | The sandbox and its disk are gone. |

## Stop a sandbox

Stop a `running` sandbox. It keeps its memory, processes and disk.

```sandbox-motion
stop
A stop saves memory and processes beside the disk. While the sandbox is stopped, only the disk bills.
```

```ts
await sbx.stop({ waitForStopped: true });
```
```python
sbx.stop(wait_for_stopped=True)
```
```bash
pt sandbox stop $SBX
```
```curl
curl -sS -X POST "$PT_API_URL/v1/sandboxes/$SBX/stop?wait_for_state=stopped" \
  -H "Authorization: Bearer $PT_TOKEN"
# {"id":"sbx_…","state":"stopped","memory_saved":true}
```

To stop without saving memory, pass `memory: "discard"` (Python: `memory="discard"`, cURL: `{"memory":"discard"}`). The next start cold-boots from the disk. Use it when the memory state itself is the problem.

## Start a sandbox

Start a `stopped` or `archived` sandbox. An archived sandbox comes back from cold storage first, so its start takes longer.

```ts
await sbx.start({ waitForRunning: true });
```
```python
sbx.start(wait_for_running=True)
```
```bash
pt sandbox start $SBX
```
```curl
curl -sS -X POST "$PT_API_URL/v1/sandboxes/$SBX/start?wait_for_state=running" \
  -H "Authorization: Bearer $PT_TOKEN"
# {"id":"sbx_…","state":"running","host_id":"host_…","restore":"memory","ram_restored":true}
```

Start is safe to call again. On a running sandbox it changes nothing, during a start it joins the start in progress, and during a stop it waits for the stop to finish.

### When a wait runs out

`wait_for_state` waits up to `wait_timeout_ms`, 30 seconds by default and 60 at most. If the sandbox is not there yet, the call returns `202` with `wait_timed_out: true`. Call again, or poll the state. The SDKs keep polling until their own `waitTimeoutMs` (Python: `wait_timeout_ms`) runs out, then throw a timeout error.

## Check what a stop kept

A stop saves memory unless the host cannot. Then it saves only the disk, and the next start cold-boots the sandbox: files are intact, processes and memory are gone.

| Field | On | Value |
|---|---|---|
| `memory_saved` | a waited stop, and `GET /v1/sandboxes/:id` | `true`: the next start resumes memory. `false`: it cold-boots. `null`: not known yet. |
| `restore` | a start that reaches `running` | `"memory"`: memory and processes came back. `"disk_only"`: the sandbox cold-booted from its disk. `"running"`: it was already running. |
| `ram_restored` | the same start | `false` exactly when `restore` is `"disk_only"`. |

```ts
const r = await sbx.start({ waitForRunning: true }) as { restore?: string };
if (r.restore === "disk_only") {
  // processes from before the stop are gone: start them again
}
```
```python
r = sbx.start(wait_for_running=True)
if r.get("restore") == "disk_only":
    pass  # processes from before the stop are gone: start them again
```

A start that cold-booted also adds a `memory_not_restored` [event](sandboxes-events.md).

## Archive a sandbox

Archive a `stopped` sandbox to move its disk to cold storage. An archived sandbox bills its disk at the archived rate.

```sandbox-motion
archive
An archive moves the disk to cold storage. A start brings the disk back, then starts the sandbox.
```

In the dashboard, open the menu of a stopped sandbox and click **Archive**.

```ts
await sbx.archive();
```
```python
sbx.archive()
```
```bash
pt sandbox archive $SBX
```
```curl
curl -sS -X POST "$PT_API_URL/v1/sandboxes/$SBX/archive" -H "Authorization: Bearer $PT_TOKEN"
# {"id":"sbx_…","state":"archiving"}
```

`start` brings an archived sandbox back with its memory: there is no separate unarchive call. By default a stopped sandbox archives itself after 7 days: see [Auto-stop & cleanup](sandboxes-auto-stop.md).

## Resume a sandbox on a call

Pass `resume` to the call that needs a running sandbox. The call starts a stopped or archived sandbox, then runs.

```sandbox-motion
wake
A call with `resume=true` starts the stopped sandbox, then runs and answers.
```

```ts
const r = await sbx.exec(["python3", "-c", "print(42)"], { resume: true });
```
```python
r = sbx.exec(["python3", "-c", "print(42)"], resume=True)
```
```bash
# no CLI flag: use the cURL tab
```
```curl
curl -sS -X POST "$PT_API_URL/v1/sandboxes/$SBX/exec?resume=true" \
  -H "Authorization: Bearer $PT_TOKEN" -H "Content-Type: application/json" \
  -d '{"cmd":["python3","-c","print(42)"]}'
# {"result":{"ok":true,"stdout":"42\n","exit_code":0}}
```

In the SDKs, `exec`, `sh` and `runCode` (Python: `run_code`) take `resume`. In the API, `?resume=true` works on `exec`, `run-code`, the file routes and the process routes. The start counts against the call's own time limit. The key needs `sandboxes:write`, also on a read such as `GET /files`.

## Turn off wake on preview

A request to a [preview URL](networking.md) of a stopped or archived sandbox starts it. Turn this off when your own code decides when the sandbox runs.

```ts
await sbx.setAutoResume(false);
```
```python
sbx.set_auto_resume(False)
```
```bash
# no CLI command: use the cURL tab
```
```curl
curl -sS -X PATCH "$PT_API_URL/v1/sandboxes/$SBX" \
  -H "Authorization: Bearer $PT_TOKEN" -H "Content-Type: application/json" \
  -d '{"auto_resume":false}'
```

Pass `auto_resume: false` at create to start with it off. With it off, only `start` brings the sandbox back. `?resume=true` on an API call still works.

## Errors

| Status | `code` | Cause |
|---|---|---|
| `409` | `sandbox_not_running` | The sandbox is not `running`. Start it, or add `?resume=true`. With `resumed: true`, the sandbox was still starting when the call ran out: call again. |
| `409` | `in_progress` | Another stop, start or archive is in progress. Call again when the state settles. |
| `409` | `sandbox_not_startable` | The sandbox failed its first start and never ran. |
| `409` | | Archive needs a `stopped` sandbox. |

## Billing

A running sandbox bills vCPU, memory and disk. A stopped sandbox bills its disk. An archived sandbox bills its disk at the archived rate. See [Billing](billing.md#sandboxes) for rates.
