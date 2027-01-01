# Noisy neighbors & CPU overcommit — AegentCloud deep dive

## TL;DR

- We advertise **20× CPU overcommit** (`AEC_CPU_OVERCOMMIT=20`): an
  8-core host reports 160 schedulable cores. The scheduler trusts this
  count; the kernel never enforces it.
- **No per-sandbox cgroup isolation.** Every Cloud Hypervisor process
  runs in `/system.slice/platinum-host-agent.service` — they share one
  memory cgroup, one CPU controller, one I/O controller. An OOM in any
  sandbox kills "the service" (could be any VM, the host-agent itself,
  or both). One sandbox running `stress -c 64` slows every other.
- The fix is one transient systemd scope per CH, sitting in a top-level
  `pt-vms.slice`. Each scope carries `CPUWeight = cpu × 100`,
  `MemoryMax = ram_mb + 128 MiB`, `IOWeight = 100`. Hard memory cap
  (one VM OOMs in isolation), proportional CPU under contention
  (fair-share, not hard cap, so overcommit still works), I/O weight
  in cgroup v2's io.cost controller for disk fairness.
- Overcommit ratio: 20× is too generous for general use, fine for
  agent workloads with bursty 1-3% sustained CPU. We should
  **adaptively throttle** based on `/proc/stat` steal time and
  `cpu.pressure` PSI metrics.
- Detection: cgroup v2 exposes per-VM `cpu.stat` (usage_usec) and
  `memory.current`. Stream into a `noisy_neighbors` view in admin UI.
  Mark the top 1% as candidates for tier bump or eviction.

## What "noisy neighbor" actually means here

Three distinct failure modes:

| Mode | Symptom | Mechanism |
|---|---|---|
| **CPU starvation** | exec latency 10×, invm-agent ping timeouts | one sandbox burning all CFS time-slices on shared cores |
| **Memory pressure** | random OOMs across unrelated sandboxes, host-agent killed | shared memory cgroup → kernel OOM-killer picks any process |
| **I/O queue blocking** | sandbox boots stall, backup ops 50× slower | single block queue (one NVMe), no per-VM io.weight |

Today, **only network has per-VM isolation** (each TAP has its own
queue via bridge → guest virtio-net). CPU, memory, disk: all shared.

## Current state, exact

### Overcommit math

`hosts/host-agent/cmd/host-agent/main.go:3389-3392`:

```go
cpu := getEnvInt("AEC_CPU_OVERCOMMIT", 20)
totalCores := runtime.NumCPU() * cpu
```

This is what the host advertises to `POST /internal/hosts/register`.
The scheduler in `apps/api/src/scheduler.ts:54` uses this directly:

```sql
WHERE state = 'ready'
  AND (cpu_total - cpu_allocated) >= ${req.cpu}
```

A 32-core box advertises 640 "cores". A 4-vCPU sandbox decrements by
4. So 160 sandboxes fit before the scheduler 503s.

Reality on an 8-core host (`pt-h1` right now):
- Physical cores: 8
- Advertised cores: 160
- Active sandboxes: ~25 running pool + user sandboxes
- Sandbox total vCPU: ~50 (mostly 4-vCPU kortix)
- Real CPU utilization: 1% (`vmstat` shows 99% idle)

For agent workloads (LLM tool calls, bursty exec), 20× is fine. For
sandboxes running training, video encoding, or just busy long-running
processes, it'd thrash. We have no way to tell the difference today.

### The single-cgroup problem

Every CH spawned today:

```
$ pgrep -f cloud-hypervisor | head -3 | xargs -I{} cat /proc/{}/cgroup
0::/system.slice/platinum-host-agent.service
0::/system.slice/platinum-host-agent.service
0::/system.slice/platinum-host-agent.service
```

They all live in the host-agent's own cgroup. That cgroup inherits the
`system.slice` defaults (no MemoryMax, default CPUWeight=100, default
IOWeight=100). So:

- `memory.max = max` (no cap) → any sandbox can grab unbounded RAM,
  trigger global OOM-killer
- `cpu.weight = 100` for the WHOLE service → one CH gets the same
  CFS share as the host-agent, all other CHs combined, virtiofsd
  processes, …
- `io.weight = default` → no disk priority

### What KSM gives us (the hidden lever)

> **Superseded.** Guest RAM is now mapped `shared=on` and never marked mergeable
> (Cloud Hypervisor v52 rejects `mergeable` with `shared=on`), so KSM merges no
> guest memory. The sharing below was measured before that change. See OPS.md §1.

KSM is on (`/sys/kernel/mm/ksm/run = 1`, scanning 2000 pages every 20ms):

```
pages_shared:   19397   (≈ 76 MiB physical)
pages_sharing:  174593  (≈ 682 MiB virtual)
```

174k pages are CoW-shared across all CHs. That's our overcommit's
secret sauce — restoring 20 sandboxes from the same warm-pool
snapshot uses ≈10× less RAM than 20 cold boots. **Without KSM, even
8 GiB per kortix sandbox × 20 sandboxes = 160 GiB, which we don't
have (62 GiB box).**

But KSM scanning itself burns CPU. The 2000 pages_to_scan setting
amortizes nicely under our current load; if we crank to 5000 to keep
up with bigger pools, that's ~5% of one core burned permanently on
the KSM kernel thread.

## How to actually fix this

### Option A — slice-only (cheapest, partial fix)

Create `/etc/systemd/system/pt-vms.slice`:

```
[Unit]
Description=AegentCloud sandbox VMs

[Slice]
CPUWeight=10000
MemoryHigh=80%
MemoryMax=90%
IOWeight=1000
```

Then `Slice=pt-vms.slice` in the host-agent's unit. Effect:
- All CH processes inherit the slice's controls.
- The whole sandbox workload is **isolated from the host-agent**
  (host-agent stays in `system.slice`).
- Memory pressure in one CH still affects all sibling CHs.

Verdict: ships in 5 minutes, fixes the "host-agent gets killed by a
runaway sandbox OOM" problem, **doesn't fix neighbor-vs-neighbor**.
Worth doing as the safety floor.

### Option B — per-VM transient scope via systemd-run (the real fix)

Each CH spawn becomes:

```bash
systemd-run \
  --scope --quiet --collect \
  --unit pt-vm-<sandboxId> \
  --slice pt-vms.slice \
  -p CPUWeight=$((cpu * 100)) \
  -p MemoryMax=$((ramMb + 128))M \
  -p MemoryHigh=$((ramMb * 95 / 100))M \
  -p IOWeight=100 \
  -p TasksMax=1024 \
  /usr/local/bin/cloud-hypervisor ...
```

Each sandbox gets:
- **MemoryMax**: hard cap. CH (and virtiofsd) for ONE sandbox can
  consume `ram_mb + 128 MiB` and no more. OOMs are scoped — kernel
  kills only that VM's CH, no collateral damage.
- **MemoryHigh**: soft pressure at 95% — kernel throttles allocations
  before hard kill, gives a chance to reclaim.
- **CPUWeight**: fair share, NOT a cap. A 4-vCPU sandbox gets 400/N
  of CPU time vs a 1-vCPU's 100/N when contended. Under no contention
  (current state), no effect.
- **IOWeight**: same logic for disk. Mostly relevant during
  archive/backup ops which are I/O heavy.
- **TasksMax**: per-VM PID limit. Defense against vmexit-storm
  attacks where a malicious guest forks rapidly.

Cost: ~5–10 ms additional startup per VM (systemd-run overhead). We
already spend ~21 ms in `chStart`; adding 5 ms is noise. Cleanup is
automatic when CH exits (`--collect` flag).

### Option C — adaptive overcommit (orthogonal, big win)

Today: hosts advertise `cores × 20` regardless of load. A host already
at 95% real CPU keeps accepting spawns.

Fix: have the host-agent's heartbeat include `cpu.pressure` from PSI
(`/proc/pressure/cpu`) and `vmstat` steal. Scheduler downgrades hosts
with sustained pressure > 10% by reducing their effective `cpu_total`
in the schedule SQL:

```sql
ORDER BY
  (cpu_total * (1 - pressure_avg10_pct/100.0) - cpu_allocated) DESC
```

Hosts under pressure attract fewer spawns until they recover. **Self-
balancing without operator intervention.**

### Option D — tiered slices (premium tier)

`aec-vms-guaranteed.slice` with `CPUQuota=100%` per CH means real
hard CPU guarantee.
`aec-vms-burstable.slice` with `CPUWeight` only — today's behavior.

Spawn picks slice based on `metadata.tier`. Premium users pay more,
get real isolation. Standard users share the burstable pool.

This is a Daytona/E2B differentiator and worth doing later — but
needs billing wiring first.

## What I recommend shipping now

1. **Option A** (the slice) — 5 LOC unit-file change. Floors host-agent
   safety against runaway VMs.
2. **Option B** (systemd-run per VM) — ~30 LOC host-agent change.
   Fixes neighbor-vs-neighbor.
3. Defer Option C until we have pressure metrics in the heartbeat
   (~50 LOC + scheduler change).
4. Defer Option D until tier billing exists.

That gets us from "no isolation" → "memory-isolated + fair CPU/IO
share" in one PR.

## What this does NOT solve

- **Disk space**: a sandbox writing 100 GiB stays unbounded.
  cgroup v2 has io.max for IOPS/bps caps but not disk space.
  Quota-per-sandbox lives in the XFS image (per-rootfs quota +
  per-volume quota). Separate problem.
- **Network bandwidth**: tc-htb per TAP is needed for QoS. Not in
  this round. The bridge does enforce L2 isolation already (cross-
  tenant nft drop).
- **vmexit storms** from malicious code: addressed partly by
  `--seccomp true` already on CH. KVM-level vmexit rate-limit is a
  kernel knob.
- **Inter-VM page sharing attacks** (Spectre/Meltdown family): we run
  KVM with default mitigations enabled. No L1TF/MDS-specific
  hardening today; if we ever onboard untrusted code execution from
  multiple users sharing a host, revisit.

## Measurements to add (admin UI)

cgroup v2 gives per-VM stats for free once we have per-VM scopes:

```bash
$ cat /sys/fs/cgroup/pt-vms.slice/pt-vm-sbx_X.scope/cpu.stat
usage_usec 4123456789
user_usec   3987654321
system_usec  135802468
nr_periods   123456
nr_throttled 12
throttled_usec 4567890
```

```bash
$ cat /sys/fs/cgroup/pt-vms.slice/pt-vm-sbx_X.scope/memory.current
6987654321
$ cat .../memory.peak
8123456789
$ cat .../memory.events
oom 3
oom_kill 1
```

```bash
$ cat .../io.stat
259:0 rbytes=1234567 wbytes=987654321 ios=...
```

These become the source for:
- Per-sandbox `cpu_usage_pct` shown in the dashboard
- `peak_memory_mib` for the billing rollup (instead of `ram_mb`
  allocated which over-counts)
- Top-N noisy neighbors list for ops
- Auto-eviction policy (kill a sandbox that's at 100% memory for
  >5 min on a contended host)

## Plan-of-record numbers (after fix)

If we ship Option A + B with `MemoryMax = ram_mb + 128M`:

| Host | Phys cores | RAM | Sandboxes that fit (mem-bound) | Sandboxes that fit (CPU-overcommit) |
|---|---|---|---|---|
| 32c/64G (h1, h2)  | 32 | 64 GiB | ~7 × 8GiB kortix (with 128MiB slack each) | 160 × 4-vCPU at 20× |

Memory becomes the binding constraint. We need either:
- Smaller default ram_mb (kortix is 8 GiB; consider 4 GiB?)
- Bigger hosts (Scaleway has 128 GiB SKUs)
- Tighter KSM tuning to reclaim more sharable pages

But that's a sizing conversation. The **isolation** fix doesn't
change capacity — KSM keeps doing its job; we just guarantee that one
runaway VM can't poison neighbors.

## Risks of shipping Option B

- **systemd-run dependency**: present on Ubuntu 22.04+ (host OS).
  Not present in CI/dev environments without systemd. Workaround:
  fall back to direct exec.Command when systemd-run is missing.
- **`--collect` semantics**: with `--scope`, the calling process
  (host-agent) returns from systemd-run once CH is spawned. The
  scope unit lifecycle is now systemd's, not the host-agent's.
  Killing CH via SIGTERM still works (systemd just notices it
  exited and tears down the scope).
- **Memory.max set too tight**: kortix templates that bloat past
  `ram_mb + 128M` will OOM. Add a 256M ceiling instead of 128M
  if we see false-positive OOMs in the field.
- **CPU starvation under heavy contention**: a 1-vCPU sandbox can
  literally get 0% CPU if all 32 cores are saturated by 32-vCPU
  sandboxes. CPUWeight is proportional, not guaranteed. For now
  acceptable; tiered slices (Option D) is the long-term fix.

## References

- [cgroup v2 documentation](https://docs.kernel.org/admin-guide/cgroup-v2.html)
- [systemd.resource-control(5)](https://man7.org/linux/man-pages/man5/systemd.resource-control.5.html)
- [PSI (Pressure Stall Information)](https://docs.kernel.org/accounting/psi.html)
- [KSM tuning](https://docs.kernel.org/admin-guide/mm/ksm.html)
- Kubernetes memory QoS RFC, "MemoryQoS via cgroupv2 memory.high"
- Firecracker noisy-neighbor blog: https://aws.amazon.com/blogs/opensource/firecracker-open-source-secure-fast-microvm-serverless/
