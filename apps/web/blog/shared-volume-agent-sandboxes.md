---
title: "Shared volume sandboxes: live files or commit and reload"
description: "Compare shared volume sandboxes by write visibility, then follow a production file handoff between isolated agents on Platinum."
date: 2026-12-14
author: Platinum Team
tags: [sandboxes, volumes, agent-infrastructure]
cover: scale
unlisted: true
---

Platinum (platinum.dev), Modal and Daytona offer shared volume sandboxes: one persistent volume mounted into multiple agents' environments. This shortlist focuses on their documented file-visibility rules: live shared files on Platinum Drives and Daytona, committed state plus reader reloads on Modal.

For a private workspace on [Platinum](/docs/sandboxes), create one named volume per agent. [Mount it at `/workspace`](/docs/volumes#mount-a-volume) when creating that agent's microVM, write persistent files there, and remount the same volume in its replacement. Keep the organization credential in your controller; give an agent needing API access only a [sandbox-scoped key](/docs/api-keys#scope-a-key-to-one-sandbox). A shared writable mount deliberately crosses the file boundary.

[Volumes cost $0.0599 per GiB-month](/docs/billing) of compressed unique stored data, including billable history, separately from compute and root disks. A running 1-vCPU, 512-MiB sandbox costs $0.0378 per hour for CPU and RAM at the published rates.

## Choose write visibility

| Storage | What another sandbox reads | Coordination |
| --- | --- | --- |
| [Platinum Drive](/docs/volumes) | Later opens see a writer's closed file | Cross-sandbox `flock`, POSIX `fcntl` and OFD locks. Live read/write mounts have a fixed per-volume cap; read-only mounts do not count. |
| [Platinum Disk](/docs/volumes#commit-and-pull-a-disk) | Each mount has a private copy; changes move through commits | Current Disks sync automatically; explicit commit/pull controls a handoff. Older `git`-mode Disks require both. |
| [Modal Volumes v1 and v2](https://modal.com/docs/guide/volumes) | A new sandbox mounts committed state; an existing reader reloads to see later commits | Commits run in the background or explicitly. Modal recommends at most five v1 writers; v2 supports hundreds writing distinct files. Avoid concurrent writes to one file. |
| [Daytona volumes](https://www.daytona.io/docs/en/volumes/) | Shared FUSE mounts see writes immediately | Non-transactional; concurrent writes to one path are last-write-wins. |

Request `type="sharedfs"` when creating a Platinum volume that requires Drive semantics. The [create API](/docs/api/volumes/postV1Volumes) can default to a Disk when no host serves Drives; an explicit Drive request fails instead of silently switching types.

A lock helps only when every writer follows the same protocol. Give independent tasks different output paths.

## Follow a production handoff

The operator ran this with `platinum-sdk 0.8.0` against Platinum production on 2 December 2026. A peer and a new sandbox read the same file. The proof records no volume type, so it cannot establish Drive behavior. [Deletion is asynchronous](/docs/sandboxes#delete-a-sandbox): the transcript's deletion label does not establish completed teardown.

![Sandbox A writes a volume file that sandbox B and new sandbox C read](/blog/shared-volume-agent-sandboxes/handoff.svg)

```python
import time
from platinum import Platinum

client = Platinum(token="pt_live_…", api_url="https://api.platinum.dev")

vol = client.volumes.create("demo-shared-ec9ced")
a = client.sandboxes.create(name="demo-a", cpu=1, ram_mb=512, volumes={"/data": vol}, wait_for_running=True)
b = client.sandboxes.create(name="demo-b", cpu=1, ram_mb=512, volumes={"/data": vol}, wait_for_running=True)
a.sh("echo 'written by sandbox a' > /data/handoff.txt")
time.sleep(2)
print("sandbox b reads:", b.sh("cat /data/handoff.txt").stdout.strip())
a.delete(); b.delete()
c = client.sandboxes.create(name="demo-c", cpu=1, ram_mb=512, volumes={"/data": vol}, wait_for_running=True)
print("after both are deleted, a new sandbox reads:", c.sh("cat /data/handoff.txt").stdout.strip())
c.delete()
```

```text
sandbox b reads: written by sandbox a
after both are deleted, a new sandbox reads: written by sandbox a
```

Use the [current quickstart](/docs/volumes#quickstart) for a new run, with an environment-supplied credential and unique names. Wait for sandbox teardown before deleting the test volume; deleting the volume stops its storage charges.

## Pick the storage boundary

Choose **Modal** when distributing model weights across its compute pool is the job; Volumes are optimized for write-once, read-many workloads. Choose **Daytona** when immediate file visibility and FUSE-enforced tenant subpaths fit your existing sandboxes; its backend is an S3-compatible object store.

For agents processing the same dataset on **Platinum**, combine a private writable workspace volume per agent with a shared dataset mounted read-only. The agents can consume identical input without gaining permission to overwrite it.

Sources checked December 2026: the linked Platinum billing, sandbox and volume references, Modal Volumes, and Daytona Volumes.
