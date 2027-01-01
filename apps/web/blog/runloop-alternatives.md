---
title: "Runloop alternatives: keep memory across idle time"
description: "Choose a Runloop alternative by what a pause preserves, with Morph Cloud snapshots and a Platinum production test of process memory after stop and start."
date: 2026-12-14
author: Platinum Team
tags: [agent devboxes, persistence]
cover: pause
---

Platinum (platinum.dev), Morph Cloud, Freestyle and Tensorlake named sandboxes are Runloop alternatives for agent devboxes that must keep process memory across idle time. Runloop’s [transition notice](https://docs.runloop.ai/docs/transitions/overview) says it is winding down; its support window ended November 13, 2026. Choose by what must survive: files alone, the same running process, or memory copied into a new instance.

For Platinum, the test below uses 1 vCPU and 512 MiB RAM: **$0.0378/hour for compute**, from [rates](/docs/billing) of $0.0324/vCPU-hour and $0.0108/GiB-hour. Running disk and egress cost extra; stopped disk costs `disk_gb × $0.000072/hour`. The [status page](/status) publishes a sub-second median resume.

![Platinum stop and start flow checks memory_saved and restore before continuing or restarting a process](/blog/runloop-alternatives/state.svg)

## What Runloop did well

Runloop combined devboxes with [blueprints and Axon event streams](https://docs.runloop.ai/docs/overview/what-is-runloop), useful when software-engineering agents need reproducible environments and coordinated interactions. Its [PR-feedback workflow](https://docs.runloop.ai/docs/tutorials/running-agents-on-sandboxes/suspend-resume-workflow) shows how to suspend between reviews rather than recreate the working directory. Replacing the VM does not replace that orchestration: inventory the event handling and environment setup separately.

## Compare what comes back

| Platform and operation | State that survives | Integration consequence |
|---|---|---|
| Runloop suspend → resume | Disk, not memory ([lifecycle](https://docs.runloop.ai/docs/devboxes/lifecycle)) | Restart daemons and rebuild in-memory caches. |
| Morph Cloud pause → resume | Memory and processes ([pause](https://cloud.morph.so/docs/documentation/instances/pause-resume)) | Resume the same execution state; its [snapshots](https://cloud.morph.so/docs/documentation/instances/creating-snapshot) also capture memory and disk for new instances. |
| Freestyle pause → start | Memory and processes ([lifecycle](https://www.freestyle.sh/docs/vms/lifecycle)) | Keep a workspace paused between tasks. |
| Tensorlake named sandbox suspend → resume | Filesystem, memory and processes ([lifecycle](https://docs.tensorlake.ai/sandboxes/lifecycle)) | Name it at creation; ephemeral sandboxes cannot suspend. |
| Platinum stop → start | Memory, processes and disk when memory save succeeds ([lifecycle](/docs/sandboxes-lifecycle)) | Check `memory_saved` and `restore`; restart processes on `disk_only`. |

Sources checked December 2026.

## Check the heap, not just a file

A file surviving proves disk persistence. This process instead allocates 200 MiB of random bytes in memory, then writes its PID and a SHA-256 prefix before and after the stop. The second digest is computed from the existing byte array only after the host creates a marker file.

Operator run against Platinum production on **14 December 2026 (UTC)**, with `platinum-sdk 0.8.0`. Save this as `heap.py`:

```python
import hashlib, os, pathlib, time
data = bytearray(200 * 1024 * 1024)                       # 200 MB that exist only in this process's memory
for i in range(0, len(data), 1 << 20):
    data[i:i + (1 << 20)] = os.urandom(1 << 20)
pathlib.Path("/root/before").write_text(f"pid {os.getpid()}, sha256 {hashlib.sha256(data).hexdigest()[:16]}")
while not os.path.exists("/root/check"):
    time.sleep(0.5)
pathlib.Path("/root/after").write_text(f"pid {os.getpid()}, sha256 {hashlib.sha256(data).hexdigest()[:16]}")
time.sleep(3600)
```

Run the host code from the same directory with a funded account and the SDK installed; replace the placeholder token through your secret store, not a committed file:

```python
import time
from platinum import Platinum

client = Platinum(token="pt_live_…", api_url="https://api.platinum.dev")
HEAP = open("heap.py").read()

sbx = client.sandboxes.create(name="demo-heap", cpu=1, ram_mb=512, wait_for_running=True)
sbx.files.write("/root/heap.py", HEAP.encode())
sbx.process.start("python3 /root/heap.py")
for _ in range(120):
    if "sha256" in sbx.sh("cat /root/before 2>/dev/null").stdout:
        break
    time.sleep(1)
print("before stop:", sbx.sh("cat /root/before").stdout.strip())

r = sbx.stop(wait_for_stopped=True)
print("stop:", {k: r.get(k) for k in ("state", "memory_saved")})
t = time.time()
r = sbx.start(wait_for_running=True)
print(f"start: {({k: r.get(k) for k in ('state', 'restore')})} in {time.time() - t:.1f} s")

sbx.sh("touch /root/check")
for _ in range(120):
    if "sha256" in sbx.sh("cat /root/after 2>/dev/null").stdout:
        break
    time.sleep(1)
print("after start:", sbx.sh("cat /root/after").stdout.strip())
sbx.delete()
```

```text
before stop: pid 200, sha256 6ca30047fcb4a1b1
stop: {'state': 'stopped', 'memory_saved': True}
start: {'state': 'running', 'restore': 'memory'} in 0.3 s
after start: pid 200, sha256 6ca30047fcb4a1b1
```

The elapsed value is this single run’s host-side start-call duration; [status](/status) publishes the service’s rolling timings.

## Separate resuming from branching

For memory-bearing branches, choose Morph Cloud snapshots, [Freestyle snapshots](https://www.freestyle.sh/docs/vms/base-snapshots#custom-snapshots), or Tensorlake’s explicit [memory checkpoints](https://docs.tensorlake.ai/sandboxes/snapshots). Tensorlake defaults to filesystem checkpoints, so set the type. Platinum fits same-devbox stop/start; its [snapshots and forks](/docs/snapshots) copy disk only.

## When to pick each

- **Freestyle:** fetch artifacts through `vm.fs` without waking the VM; writes wake it.
- **Tensorlake:** choose a recoverable failed-resume state: `resume_failed` keeps the sandbox ID and original checkpoint for an explicit retry.
- **Morph Cloud:** choose snapshot-based idle billing: a paused instance stops consuming compute units and bills only for the snapshot.
- **Platinum:** choose stop/start for an agent devbox that resumes its existing process, with explicit restore signals for recovery logic.
