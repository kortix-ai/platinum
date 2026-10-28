# Live CPU and memory resize

`POST /v1/sandboxes/:id/resize` with a new `cpu` or `ram_mb` on a `running`
sandbox now resizes the VM in place: its processes and guest RAM keep
running. Before this, the only way was stop and cold-boot.

Status: implemented on `feat/live-resize`, off by default, **not yet validated
on a real host**. The section "Validation on a real host" lists what has to
pass before the flag goes on anywhere.

## How it works

| Piece | Where | What |
|---|---|---|
| Boot headroom | host-agent `live_resize.go` (`planLiveResizeBoot`, `chCPUsArg`, `chMemoryArg`), used by `startVMAt` | With `PT_LIVE_RESIZE` on, a cold boot gets `--cpus boot=N,max=M` and `--memory size=N,…,hotplug_method=virtio-mem,hotplug_size=H`, plus `memhp_default_state=online memory_hotplug.online_policy=auto-movable` on the guest command line. |
| Resize op | host-agent `sandbox.resize_live` → `resizeSandboxLive` | Reads `ch-remote info`, refuses what the boot cannot do, raises the per-VM scope's cgroup caps, runs `ch-remote resize --cpus X --memory YM`, has the guest online new vCPUs, waits up to 15 s for both to land, and reports what landed. |
| Guest | invm-agent `compute.go` | `cpu_online` writes `1` to every offline `/sys/devices/system/cpu/cpuN/online` and reports online vCPUs, `MemTotal` and whether virtio-mem has a driver. At cold start the agent loads `virtio_mem` from the module disk when the device is present (no udev in the guest). |
| Control plane | API `liveResize.ts`, `/resize` in `api/sandboxes.ts`, completion hook in `api/hosts.ts` | Claim (bill at old size, reserve the grow delta, row → held size, token), enqueue, wait 40 s, settle (row → landed size, release held − landed). |
| Capability | host register metadata `liveResizeV: 1`, `liveResizeBoot: off\|all\|root` | The API sends the op only to a host whose agent implements it (`liveResizeV`) **and** whose `liveResizeBoot` is `all`, or `root` for a root-volume box (`hostLiveResizeEnabled`). Anywhere else (the default `off`) `/resize` of a running box answers the historical 409 before any cap, billing, capacity or host work. Per-VM support is then decided by the op from the VM's own config. |

### Boot headroom

- `PT_LIVE_RESIZE`: `off` (default), `all`/`1`, or `root` (root-volume
  sandboxes only).
- `PT_LIVE_RESIZE_MAX_CPU` (default 16) and `PT_LIVE_RESIZE_MAX_RAM_MB`
  (default 32768) cap the headroom. vCPUs are also capped at the host's core
  count. RAM is capped at 8× the boot size: the struct pages for hotplugged
  memory and every kernel allocation come out of boot memory. The virtio-mem
  region is a multiple of 128 MiB.
- No headroom for: warm-pool builders (`liveResize:false` in the seed-baker's
  `sandbox.create`), template boot tests (`boottest-*`), GPU sandboxes.
- `snapshotTemplate` refuses a VM booted with headroom, so a template snapshot
  never carries a virtio-mem device into every clone. This also protects a
  host where the flag is on and the control plane predates `liveResize:false`.
- With the flag off, `--cpus`, `--memory` and `--cmdline` are byte-for-byte
  what they were (tested).

### Billing and capacity

The row is the one truth, as for the live disk grow.

1. Claim: settle the open interval at the old size, reserve
   `max(0, new − old)` per axis on the host, and set the row to the held size
   (per axis the larger of old and new) with `metadata.liveResize = {token,
   inFlight: true, …}`. The UPDATE is conditional on state, host, the old size
   and no open claim younger than 5 minutes, so concurrent resizes lose
   cleanly.
2. Settle (once per token, from the waiting request or from
   `/commands/complete`): settle the interval at the held size, set the row to
   the landed size (clamped between old and requested), and release
   held − landed while the box is still running on that host. A failure lands
   the old size.

The reconciler's capacity recompute works from the rows, so anything leaked
by a crash in between heals within one cycle.

### Shrink

- vCPUs: CH marks them for removal and sends an ACPI eject. The guest kernel
  offlines and removes them. The host lowers `CPUQuota`/`CPUWeight` after the
  eject.
- Memory: only down to the boot size (CH ignores less, so the host refuses
  it). virtio-mem unplugs what the guest can empty. If it frees less within
  15 s, the result is `partial`, the row records what the VM still has, and the
  customer is billed for that.
- Memory cgroup caps (`MemoryMax`, `MemoryHigh`) are raised for a grow and never
  lowered live. A cap below what the hypervisor holds would have the kernel
  reclaim or OOM-kill it. The next boot recomputes them.

### Recovery and stop

- `vm.resize` rewrites `cpus.boot_vcpus` in CH's config, and records added
  memory in `memory.hotplugged_size`, leaving `memory.size` at the boot size.
  `entryFromDisk` now adds `hotplugged_size`, so an adopted VM that grew keeps
  its size (`TestRecoveredVMKeepsTheMemoryItGrewTo`).
- The resize updates `vmEntry.cpu/ramMb` as soon as CH accepts it, so a stop
  writes the new size into `stop-meta.json` (cgroup scope of the resume, and
  the cold boot of a disk-only resume).
- The per-VM scope unit is read from `/proc/<ch pid>/cgroup`, not remembered,
  so an adopted VM resizes the same way.

## Rollout

1. Merge with the flag off everywhere. Nothing boots differently.
2. Development, one host: `PT_LIVE_RESIZE=root` in `/etc/platinum/host.env`,
   restart `platinum-host-agent`. Root-volume sandboxes only: every start is a
   cold boot and they have no stop snapshot, so the snapshot/restore
   interactions below are not on their path yet.
3. Run the validation below on that host.
4. Development, all hosts, `PT_LIVE_RESIZE=root`. Watch `vm_resized_live`
   host events and `cmd_failed` for `sandbox.resize_live`.
5. Development, `PT_LIVE_RESIZE=1` on one host, after the snapshot/restore
   checks below pass. Then all of Development.
6. Staging, then Production, the same way, through the normal promotion lanes.

Rollback: set `PT_LIVE_RESIZE=0` and restart the agent. VMs already booted
with headroom keep it until their next cold boot. Their stop snapshots keep
it too, and restore from them as validated in step 5.

## Validation on a real host

None of this has run on a real host yet. Unit tests cover the flag builder,
the op against a fake `ch-remote`, the guest agent against a fake sysfs, and
the API decision and billing logic against a fake row.

Boot:

- [ ] A sandbox boots with `PT_LIVE_RESIZE=root` (and `=1`). `ch-remote info`
  shows `max_vcpus` and `hotplug_method: VirtioMem`. Boot time is unchanged
  (compare `[perf]` lines).
- [ ] The guest has `virtio_mem` bound (`ls /sys/bus/virtio/drivers/virtio_mem`).
  Confirm whether Ubuntu 6.8's `CONFIG_VIRTIO_MEM` is `=m` or `=y` and that
  the module disk (`PT_GUEST_KMOD`) provides it.
- [ ] Idle host RSS of a booted VM with a 14 GiB virtio-mem region is the same
  as without one (the region is sparse).
- [ ] `/proc/cmdline` carries `memhp_default_state=online
  memory_hotplug.online_policy=auto-movable`, and the kernel accepts both.

Resize:

- [ ] Grow 2c/2 GB → 8c/8 GB while a process writes to memory and a shell runs
  `nproc` in a loop: nothing is restarted, `nproc` = 8, `MemTotal` grows.
- [ ] `systemctl show <scope> -p CPUQuotaPerSecUSec -p MemoryMax` matches the
  new size.
- [ ] Shrink 8c → 2c: the guest ejects the vCPUs; the quota drops.
- [ ] Shrink 8 GB → 4 GB with a mostly idle guest, then with a guest holding
  most of its memory: the second one comes back `partial` with a sensible
  `ram_mb`, and the guest stays healthy.
- [ ] Past the boot maximum → 409 with `hint`. A sandbox booted before the flag
  → 409. A template with an old in-VM agent → 409 "predates live resize".
- [ ] Billing: `usage` rows show the old size up to the resize and the new
  size after it.
- [ ] Host capacity: `cpu_allocated`/`ram_allocated_mb` follow the resize and
  agree with the reconciler's recompute.
- [ ] Kill the host-agent mid-resize, restart it: the VM is adopted at the
  size CH reports, and the request's claim settles from `/commands/complete`
  or expires.

Snapshot and restore of a resized VM (needed before `PT_LIVE_RESIZE=1`):

- [ ] Stop (memory snapshot) and start a VM that grew vCPUs and memory: it
  resumes with the grown size and its processes. This exercises CH's
  virtio-mem snapshot and the Platinum UFFD on-demand restore and prefault
  patches (0003/0004) with a second memory region. These patches have only
  ever seen one region.
- [ ] The same after a memory shrink (holes in the virtio-mem region).
- [ ] Disk-only stop and start of a resized VM cold-boots at the new size.
- [ ] Cross-host migration and S3 snapshot push of a resized VM restore on
  another host.
- [ ] Fork/clone and user snapshots of a VM with headroom restore.
- [ ] A backup through the integrity gate of a resized VM.
- [ ] Live-resize a VM restored from such a snapshot.

## Risks

- **Snapshot restore with virtio-mem** is the largest risk. Hence `root` mode
  first and the checklist above before `all`.
- **Kernel zone pressure**: memory onlined movable cannot hold kernel
  allocations. The auto-movable policy (default ratio 301%) puts blocks in
  the kernel zone past that ratio, and the 8× cap bounds it. Workloads with
  very large slab or page-table use need watching.
- **Stale capability**: `liveResizeV` is a merged metadata key and never falls.
  A rolled-back agent answers "unknown op", which the API treats as
  unsupported, so the request falls back to the stopped-box path rather than
  failing.
- **Stop during resize**: the host checks `sbxBusy` and refuses a resize while
  another command runs on the box, but a stop that starts after the check
  races it. The settle keeps the size CH accepted on the row in any state. A
  stop between the CH call and the `vmEntry` update could snapshot the new
  size while `stop-meta` records the old one.
- **Abandoned claims**: a command that never reports (the agent crashed
  holding it; the reaper fails it without the completion hook) leaves the row
  at the held size, and the customer is billed the held size, until a new
  resize takes the claim once it is 5 minutes stale. Whether the VM changed is
  unknown at that point. Follow-up: have the heartbeat report each VM's CH
  size and reconcile the row from it.
- **virtio-blk queues** stay sized from the boot vCPU count (max 8). A box that
  grows from 2 to 16 vCPUs keeps 2 queues until its next cold boot.
