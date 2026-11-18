---
title: "Stop keeps memory: pause an agent sandbox mid-task"
description: "Pause an AI agent's sandbox with stop, inspect what survived, and resume its processes without confusing memory restoration with a disk-only fork."
date: 2026-11-18
author: Platinum team
tags: [agents, sandboxes, persistence]
---

Platinum's `stop` pauses an AI agent's sandbox mid-task, and `start` brings it back with its memory and running processes whenever the stop saved memory.

An agent waiting for a person does not need to keep consuming compute. But saving its files is not the same as saving its execution. A loaded interpreter, an unfinished process and values held only in RAM need memory restoration, not just persistent storage.

![A running sandbox stops with disk-only billing and memory saved when available; start restores processes only on memory restoration, while fork cold-boots a disk-only child.](/blog/stop-keeps-memory/lifecycle.svg "Stop keeps execution when the stop saved memory; fork copies only the disk.")

## Pause execution, not just files

The [stop and start contract](https://www.platinum.dev/docs/sandboxes#stop-and-start) preserves memory, CPU state and running processes when the stop can save memory. Starting resumes that execution rather than launching a fresh copy of the program.

For long-running agents, use a [managed process](https://www.platinum.dev/docs/processes). It outlives the request that started it and provides a handle for reading output and reconnecting. A stop preserves that process only if the subsequent start restores memory. Buffered output is not durable storage; consume important output while the process runs.

This makes the lifecycle a decision about execution, not just uptime: stop while waiting, inspect what was saved, then start before continuing work. Do not assume that a successful stop guarantees a memory resume.

## Give each agent its own persistent sandbox

Create one Platinum sandbox per AI coding agent for its own isolated microVM and persistent disk. [Sandboxes are persistent by default](https://www.platinum.dev/docs/sandboxes): stop keeps the disk and spec, and start brings the same sandbox back. An ephemeral sandbox has different automatic-deletion behavior. Keep durable task files on the persistent disk rather than relying on RAM alone.

## Serve a long-running agent process

Platinum supports long-lived managed processes and [preview URLs for exposed ports](https://www.platinum.dev/docs/networking#use-preview-urls). In a Python-enabled sandbox, use the documented SDK command to start an HTTP server:

```ts
await sbx.process.start({ cmd: "python3 -m http.server 8000" });
```

Connect `sbx` as shown in the session below, then expose the server's port:

```bash
pt sandbox expose $SBX 8000
```

The command prints the port's preview URL, signed unless you expose it publicly. A valid preview request can auto-resume a stopped sandbox. Set `auto_resume: false` if only your controller should restart it. Resuming via traffic does not remove the need to distinguish memory restoration from a cold boot.

## Inspect both sides of the pause

Use [the stop result](https://www.platinum.dev/docs/sandboxes#what-a-stop-saved) to plan recovery, then [the start result](https://www.platinum.dev/docs/sandboxes#what-a-start-restored) to decide what actually needs restarting.

| Field | Value | What the agent controller should do |
| --- | --- | --- |
| `memory_saved` | `true` | Expect memory and processes to resume, then check the start result. |
| `memory_saved` | `false` | Plan to restart work from files; the next start cold-boots. |
| `memory_saved` | `null` | Treat memory preservation as unknown, not as success. |
| `restore` | `"memory"` | Continue with the restored processes and memory. |
| `restore` | `"disk_only"` | Restart the workload; pre-stop processes and RAM-only values are gone. |
| `restore` | `"running"` | The sandbox was already running; nothing was restored. |

`memory_saved` returns to `null` when the sandbox runs again. The latest stop is also recorded in `metadata.last_stop`. A start reports `ram_restored: false` exactly when `restore` is `"disk_only"`.

A response that has not reached `running` does not yet carry the restore fields. Older hosts may also omit them. Missing fields are not evidence of a successful memory restore.

## Walk through the documented session

The commands below use the public CLI and SDK. The response examples are reproduced from the public documentation, not output from a new benchmark or an executed agent session. They deliberately show the disk-only fallback instead of inventing a successful memory transcript.

Create a running sandbox with the [CLI](https://www.platinum.dev/docs/cli):

```bash
pt login
SBX=$(pt sandbox create -t pt-base -q)
```

`-q` prints only the sandbox ID; create waits for `running` by default. Keep that ID to reconnect to the same sandbox.

Export the ID for the SDK process:

```bash
export SBX
```

The documented [stop/start sequence](https://www.platinum.dev/docs/sandboxes#stop-and-start) is:

```ts
import { Platinum } from "@platinum-dev/sdk";
const client = new Platinum({
  url: process.env.PT_API_URL,
  token: process.env.PT_TOKEN,
});
const sbx = await client.sandboxes.connect(process.env.SBX);
await sbx.stop({ waitForStopped: true });
await sbx.start({ waitForRunning: true });
```

To inspect the lifecycle fields directly, the docs show these HTTP calls. Set `PT_API_URL` and `PT_TOKEN` for your account; `$SBX` is the ID from create.

```bash
curl -sS -X POST "$PT_API_URL/v1/sandboxes/$SBX/stop?wait_for_state=stopped" -H "Authorization: Bearer $PT_TOKEN"
```

Documented stop response, with the documentation's abbreviated ID:

```json
{"id":"sbx_01K…","state":"stopped","memory_saved":false}
```

That is a completed stop, but not a saved interpreter session. Start the same sandbox:

```bash
curl -sS -X POST "$PT_API_URL/v1/sandboxes/$SBX/start?wait_for_state=running" -H "Authorization: Bearer $PT_TOKEN"
```

Documented start response:

```json
{"id":"sbx_01K…","state":"running","host_id":"host_…","restore":"disk_only","ram_restored":false}
```

Here the controller must restart its agent from persisted files. For a memory-restored start, the documented discriminator is `restore: "memory"`; do not infer it from `state: "running"` alone. If a wait times out, the API returns `202` with `wait_timed_out: true`; poll the state or call again rather than treating it as completion.

## Bill disk while stopped

A stopped sandbox bills disk, not CPU or RAM. [Billing](https://www.platinum.dev/docs/billing#sandboxes) charges the configured `disk_gb`, not just the bytes used. Separately retained snapshots still bill; stopping is not deletion or a zero-cost storage state.

## Account for disk-only stops

The [documented exceptions](https://www.platinum.dev/docs/sandboxes#what-a-stop-saved) explain why memory preservation is conditional.

| Condition | Consequence |
| --- | --- |
| Guest is unresponsive, its filesystem cannot freeze, or processes are stuck on I/O | Save disk and boot clean rather than restore unusable execution. |
| Host is low on disk | Stop saves disk only. |
| Sandbox just resumed and memory has not finished loading | Stop can be disk-only. |
| Sandbox boots from `root_volume` | Stops never save memory. |
| Backup check finds root filesystem damage | Next start repairs the filesystem with the sandbox down. |

A saved memory image can also be unusable on the start host; check `restore` even after `memory_saved: true`.

Stop is not a disaster-recovery guarantee. A stop returns before its snapshot finishes copying off-host. If that host is lost first, start can report `relocation_snapshot_unavailable`. The [backup recovery path](https://www.platinum.dev/docs/snapshots#know-what-a-backup-protects) restores disk only, not memory.

## Fork files, resume execution

[Snapshots and forks](https://www.platinum.dev/docs/snapshots#compare-what-survives-what) are not another spelling of pause.

| Operation | Execution after the operation | Use it for |
| --- | --- | --- |
| `stop` → `start` | Same sandbox; memory and processes return when `restore` is `"memory"`. | Continue a paused task. |
| `snapshot` → `restore` | Disk-only rollback; previous execution does not return. | Undo filesystem changes. |
| `snapshot` → `clone` | New sandbox cold-boots from the saved disk. | Reuse a prepared environment. |
| `fork` | Snapshot plus clone; child cold-boots and parent keeps running. | Branch files into a separate environment. |

A fork does not duplicate loaded variables or running agent processes. These disk-only operations do not preserve `/tmp` either. Snapshots cover the sandbox's own disk, not attached volumes, which keep their own history.

