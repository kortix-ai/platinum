# Live CPU and memory resize

`POST /v1/sandboxes/:id/resize` with a new `cpu` or `ram_mb` on a `running`
sandbox now resizes the VM in place: its processes and guest RAM keep
running. Before this, the only way was stop and cold-boot.

Status (2026-10-30): validated on a real host (dev `platinum-dev-h3`, then the
production canary), see "Validation on a real host". Rolled out with
`PT_LIVE_RESIZE=root` through `deploy-hosts.yml` (per-lane GitHub variables,
`infra/scripts/apply-host-live-resize-env.sh`). `verify/live-resize-e2e.ts`
re-runs the whole check against a real host.

## How it works

| Piece | Where | What |
|---|---|---|
| Boot headroom | host-agent `live_resize.go` (`planLiveResizeBoot`, `chCPUsArg`, `chMemoryArg`), used by `startVMAt` | With `PT_LIVE_RESIZE` on, a cold boot gets `--cpus boot=N,max=M` and `--memory size=N,…,hotplug_method=virtio-mem,hotplug_size=H`, plus `memhp_default_state=online memory_hotplug.online_policy=auto-movable` on the guest command line. |
| Resize op | host-agent `sandbox.resize_live` → `resizeSandboxLive` | Reads `ch-remote info`, refuses what the boot cannot do, raises the per-VM scope's cgroup caps, runs `ch-remote resize --cpus X --memory YM`, has the guest online new vCPUs, waits for both to land (15 s, plus 1 s per GiB a shrink removes), never shrinks memory the guest uses, and reports what landed. |
| Guest | invm-agent `compute.go` | `cpu_online` writes `1` to every offline `/sys/devices/system/cpu/cpuN/online` and reports online vCPUs, `MemTotal` and whether virtio-mem has a driver. At cold start the agent loads `virtio_mem` from the module disk when the device is present (no udev in the guest). |
| Control plane | API `liveResize.ts`, `/resize` in `api/sandboxes.ts`, completion hook in `api/hosts.ts` | Claim (bill at old size, reserve the grow delta, row → held size, token), enqueue, wait 40 s, settle (row → landed size, release held − landed). |
| Capability | host register metadata `liveResizeV: 1`, `liveResizeBoot: off\|all\|root` | The API sends the op only to a host whose agent implements it (`liveResizeV`) **and** whose `liveResizeBoot` is `all`, or `root` for a root-volume box (`hostLiveResizeEnabled`). Anywhere else (the default `off`) `/resize` of a running box answers the historical 409 before any cap, billing, capacity or host work. Per-VM support is then decided by the op from the VM's own config. |

### Boot headroom: a floor and a ceiling

A VM's memory moves live between a **floor** and a **ceiling**, both fixed at
its cold boot:

- virtio-mem only takes back what it added, so the memory the VM boots with
  (`--memory size=`) is the floor of every live shrink. The VM boots at the
  floor and CH plugs the rest of the requested size at boot
  (`hotplugged_size=`). The guest's agent loads `virtio_mem` as it starts and
  the host holds the box's readiness until the guest has all of it
  (`waitBootPlug`; measured 0.6 s for 12 GiB). The guest has the size it asked
  for when it is ready.
- The floor is a quarter of the requested size, never under 2 GiB (a box of
  2 GiB or less has no floor below its size). The ceiling is 8x the floor,
  capped by `PT_LIVE_RESIZE_MAX_RAM_MB`. A 64 GiB box: 16..128 GiB live; a
  16 GiB box: 4..32 GiB; a 4 GiB box: 2..16 GiB.
- The floor only goes below the requested size when the module disk is
  attached (`liveResizePlugAtBoot`), so the guest can load `virtio_mem`. A
  current guest agent loads it as it starts. An older one (every template and
  root disk from before 2026-10-27 keeps its own agent while
  `PT_PLATFORM_AGENT` is off, as on prod: the PTXP template `pt-experience-4`
  was built 2026-10-24) does not, and has no `cpu_online`. For those the host
  does the same through the agent's `exec` (`guestComputeViaExec`: `modprobe
  virtio_mem`, online the vCPUs, read `/proc/meminfo`), at boot (the readiness
  wait kicks it after 2 s) and on every resize. Found on the prod canary: with
  the floor gated on the platform agent, prod boxes got no floor, and a PTXP
  box could not be resized live at all.
- The region and what is plugged are whole 128 MiB blocks.

Flags and the guest command line:

- `PT_LIVE_RESIZE`: `off` (default), `all`/`1`, or `root` (root-volume
  sandboxes only).
- `PT_LIVE_RESIZE_MAX_CPU` (default 32) and `PT_LIVE_RESIZE_MAX_RAM_MB`
  (default 131072) cap the headroom. vCPUs are also capped at the host's core
  count. The API's own per-sandbox caps (schema 16 vCPU, 64 GiB for a
  root-volume box, and the org's tier) still decide what a customer may ask
  for; headroom above them costs nothing (the region is sparse, an absent vCPU
  is a slot in a table) and is there when the caps rise.
- With memory headroom the guest gets `memhp_default_state=online_movable
  init_on_alloc=0`. Every block virtio-mem adds goes to ZONE_MOVABLE, so a
  shrink can always empty it down to the floor (the auto-movable policy, even
  at ratio 700, put a block into the kernel zone and shrinks to the floor
  stopped 6-128 MB short on the dev host). The floor is the kernel zone, at
  least 1/8 of the maximum. `init_on_alloc=0`: before it unplugs a block,
  virtio-mem allocates all of it (`alloc_contig_range`), and with the Ubuntu
  default the kernel zeroed every page first. Measured on the dev host: 240 ms
  of a 300 ms per-128 MiB unplug was that zeroing (it also faulted in host
  memory only to discard it). Without it a 12 GiB shrink takes 3.6 s instead
  of ~30 s. The VM is the tenant boundary; this is in-guest hardening between
  the guest's kernel and its own processes.
- No headroom for: warm-pool builders (`liveResize:false` in the seed-baker's
  `sandbox.create`), template boot tests (`boottest-*`), GPU sandboxes.
- `snapshotTemplate` refuses a VM booted with headroom, so a template snapshot
  never carries a virtio-mem device into every clone.
- With the flag off, `--cpus`, `--memory` and `--cmdline` are byte-for-byte
  what they were (tested).

### What a client sees

The host reports each VM's range with its 30 s cgroup stats
(`sandboxResStats[].liveResize`); the API keeps it on the row
(`metadata.liveResizeRange`) and answers it on `GET /v1/sandboxes/:id` and the
list as `live_resize: {min_cpu, max_cpu, min_ram_mb, max_ram_mb, supported,
in_flight, as_of}` while the box runs (null when stopped, never reported,
reported before this boot, or older than 10 minutes). The range is held to what
`/resize` accepts for that box: the template's minimums (a PTXP machine: 2 vCPU,
4 GiB), the schema's and the org's per-sandbox caps (16 vCPU, 64 GiB for a
root-volume box today). A 64 GB PTXP machine therefore shows 2-16 vCPU and
16-64 GB live; raising the API caps opens the rest of its 128 GB ceiling with no
reboot. `/resize` stays the authority: it reads
the VM itself. `ptxp resize` and the in-box agent context use the range to say
what changes live and what needs a restart.

### Billing and capacity

The row is the one truth, as for the live disk grow.

1. Claim: settle the open interval at the old size, reserve
   `max(0, new − old)` per axis on the host, and set the row to the held size
   (per axis the larger of old and new) with `metadata.liveResize = {token,
   inFlight: true, …}`. The UPDATE is conditional on state, host, the old size
   and no open claim younger than 6 minutes, so concurrent resizes lose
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
  eject. A vCPU can go down to 1, below the boot count.
- Memory: down to the floor (CH ignores less, so the host refuses it with the
  reason). virtio-mem unplugs what the guest can empty, 128 MiB at a time.
- **Never memory in use.** The guest reports `MemAvailable` with `cpu_online`;
  the host stops a shrink at what the guest uses plus a margin (an
  eighth of the use, at least 1 GiB) and reports `inUseMb`. Without it virtio-mem
  empties every free page: on the dev host a 16 to 4 GiB shrink under a
  10 GiB workload left the guest 235 MiB available.
- The host waits 15 s plus 1 s per GiB removed (at most 3 min), and stops
  early once memory has not moved for 8 s (it met memory it cannot empty).
  A block the guest could not empty at that moment (a page pinned for I/O, or
  the per-CPU lists of vCPUs being ejected in the same request: seen on the
  dev host as a shrink to the floor stopping 128 MB short) is retried by the
  guest only after 50 s; after 2 s without progress the host nudges it (one
  device block up, then the target again, at most three times), which makes
  it try again at once.
  What did not come off is told to CH (`resize --memory <kept>`), so the guest
  stops unplugging behind a row that bills it for the kept size. The result is
  `partial`, the row records what the VM kept, and the customer is billed for
  that.
- Memory cgroup caps (`MemoryMax`, `MemoryHigh`) are raised for a grow and never
  lowered live. A cap below what the hypervisor holds would have the kernel
  reclaim or OOM-kill it. The next boot recomputes them.
- A shrink that outlasts the request (40 s) answers 202 `live_resize_pending`
  and settles from `/commands/complete`; `live_resize.in_flight` shows it. The
  op's visibility timeout is 300 s and a claim goes stale after 6 minutes.

### Idle memory back to the host: free page reporting

`PT_GUEST_FREE_PAGE_REPORTING=1` gives a root-volume cold boot
`--balloon size=0,deflate_on_oom=on,free_page_reporting=on`. The balloon never
inflates; the guest's built-in `virtio_balloon` reports pages it has kept free
for a while (2 MiB and up) and Cloud Hypervisor punches them out of the VM's
memory file (v52 `balloon.rs` `release_memory_range`: `fallocate(PUNCH_HOLE)`
on the memfd, then `MADV_DONTNEED`). Measured on the dev host (8 GiB box): a
process that took 6 GiB and exited left the VM's cgroup at 6.2 GiB resident;
with reporting it fell to 488 MiB within ~25 s and stayed there.

- `PT_GUEST_FREE_PAGE_REPORTING=1` alone covers root-volume boots (a stop is
  a disk commit). Memory-snapshot boots, every ordinary sandbox, also need
  `PT_GUEST_FREE_PAGE_REPORTING_SNAPSHOTS=1` (PR #2596; the UFFD restore path
  re-serves a punched page from the snapshot). Lane A/B, 8 GiB box, 2 GiB
  freed: stop image +2,060 → +63 MiB, stop 1,636 → 443 ms, RAM hash intact on
  every resume. A remote (S3) resume with the balloon on the current CH is not
  re-measured. Not for builders, boot tests or GPU boxes.
- What it does not return: the guest's page cache (it is not free memory).
  That needs guest-side proactive reclaim (MGLRU/DAMON, or `drop_caches` on
  idle); next step if the host's RSS shows cache as the bulk.
- Cost: a reported page is faulted in again when the guest reuses it. Billing
  is unchanged (a box is billed for its size, not its residency); the win is
  host memory for packing.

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

The value lives in each GitHub Environment's variables and every host roll
writes it (`infra/scripts/apply-host-live-resize-env.sh`, gated in
`infra/deploy-hosts.sh`): `PT_LIVE_RESIZE` (`off` when unset),
`PT_LIVE_RESIZE_MAX_CPU`, `PT_LIVE_RESIZE_MAX_RAM_MB`,
`PT_GUEST_FREE_PAGE_REPORTING` (`off`, `on` = root-volume boots, `all` = also
memory-snapshot boots). Canary first: set the variable,
dispatch `deploy-hosts.yml` with `hosts=<one ip>`, run the e2e there, then roll
the rest. A host-agent restart keeps running VMs (`KillMode=process`; the roll
gates on it).

Free page reporting for memory-snapshot boots has its own canary variable,
`PT_GUEST_FREE_PAGE_REPORTING_SNAPSHOT_HOSTS`: the hosts it names (as the roll
names them, space-separated) get `all` while the lane value is `on`. A lane
variable, not a hand edit, so the next roll keeps the canary. Only boxes
cold-booted after the roll get the balloon.

1. Set the variable to one host and roll that host.
2. Compare that host against the others for a week on the admin overview's
   "sold vs used" panel (`/internal/admin/host-usage.json`): guest RAM
   resident of sold, host memory, VM slice. Compare stop image size and stop
   time in `[stop-timing]`. Run a stop → remote resume with a RAM hash.
3. Then set the lane value to `all` and empty the list.

1. Merge with the flag off everywhere. Nothing boots differently.
2. Development, one host: `PT_LIVE_RESIZE=root`. Root-volume sandboxes only:
   every start is a cold boot and they have no stop snapshot, so the
   snapshot/restore interactions below are not on their path yet.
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

Run on dev `platinum-dev-h3` (51.159.110.159: 16 threads, 251 GB, CH v52,
guest kernel 6.8.0-88, `PT_PLATFORM_AGENT=1`, module disk attached), 2026-10-30,
throwaway `e2e-resize-*` root-volume boxes. `verify/live-resize-e2e.ts` does
all of it in one run (36 checks; the last dev run passed every one except the
API's `live_resize` view, which needs this change's API).

Boot:

- [x] `ch-remote info`: `boot_vcpus 4, max_vcpus 16` (the host's 16 threads),
  `size 4096M, hotplug_method VirtioMem, hotplug_size 28672M, hotplugged_size
  12288M` for a 16 GiB box. Guest `MemTotal` 16197 MB at ready; the boot plug
  took 614 ms; create-to-running 2.3-3.7 s (unchanged).
- [x] `virtio_mem` is a module in Ubuntu 6.8 (`CONFIG_VIRTIO_MEM=m`), shipped
  on the module disk and bound at boot; `virtio_balloon` is built in.
- [x] The guest command line carries the flags and the kernel takes them
  (`mem auto-init: … heap alloc:off`).

Resize (16 GiB box, a PTY shell and a 1 GiB process running):

- [x] Grow 4c/16g → 8c/32g: 0.9-1.0 s end to end, `nproc` 8, `MemTotal`
  32581 MB, same boot id, processes alive. Scope: `CPUQuotaPerSecUSec=8s`,
  `MemoryMax` = 2x + 256 MiB.
- [x] Shrink 8c/32g → 2c/4g (to the floor): 3.3-4.0 s, `nproc` 2,
  `MemTotal` 3909 MB, quota 2 s. Before `init_on_alloc=0` an 8 → 4 GiB shrink
  took 9.4 s (0.3 s per 128 MiB block); a 12 GiB shrink now takes 3.6 s.
- [x] Under pressure (10 GiB held in a 16 GiB box) → asked 4 GiB: `partial`,
  kept 13440 MB (in use 11863 MB), both processes alive, no OOM kill, 1.5 GiB
  available after. Before the in-use guard the same shrink left 235 MB.
- [x] Below the floor / above the ceiling → 409 `sandbox_not_resizable` with the
  reason and the `stop_then_resize` hint; nothing touched.
- [x] Billing (`/usage` deltas): 33089 MB·s/s and 8.08 vCPU·s/s while at
  8c/32g, 4044 MB·s/s while at the 4 GiB floor.
- [x] Host capacity: `cpu_allocated`/`ram_allocated_mb` +4/+16384 on the grow,
  back to the landed size on the shrink.
- [x] Stop and start (root volume: a disk commit, then a cold boot): comes back
  at the size it last had (2c/13440m) with headroom again, and resizes live
  again (0.4 s).
- [x] A stop 1 s into an 8c/32g → 2c/4g shrink: both answer 200, the row ends
  stopped at 2c/4g with the claim closed. Found: 6 vCPU / 28 GB stayed
  reserved on the host until the reconciler's recompute (fixed: the settle
  also gives back while the box is `stopping`).
- [x] No hypervisor, jail dir or cgroup scope left on the host after the boxes
  were deleted.
- [x] The production canary (51.158.248.126, rolled with `PT_LIVE_RESIZE=root`,
  caps 32 vCPU / 128 GiB, free page reporting on; 30 VMs before and after the
  agent restart), `verify/live-resize-e2e.ts` with `PT_E2E_HOST`, 2026-10-30:
  grow 4c/16g → 8c/32g in 1.3 s, back to 2c/16g in 1.7 s, billed 32842
  MB·s/s and 8.02 vCPU·s/s while at 8c/32g, stop and start come back with
  headroom and resize live again. It also found that prod boxes got no floor
  (prod runs without `PT_PLATFORM_AGENT`), and that an older guest agent
  (the PTXP template's) could not be resized at all: fixed by the exec
  fallback, checked on dev with a 2026-10-04 agent (boot plug 2.7 s; 8c/32g
  2.8 s, down to the 4 GiB floor 5.6 s, back up 2.6 s). The admin
  `hosts.json` allocation figures did not move on prod during the run (they
  did on dev); not explained yet.
- [x] A PTXP box on the prod canary after the fix (template `pt-experience-4`,
  guest agent from 2026-10-24, Kortix org, 4c/16g, 2026-10-30): booted with
  16 GiB at ready and `virtio_mem` bound through the exec fallback; live 8c/32g
  in 5.5 s, down to 2c/4g (the floor) in 8.6 s, back to 16g in 5.6 s, `nproc`
  and `MemTotal` following each time; 48g refused with the reason (above this
  boot's 32 GiB ceiling, 8x a 4 GiB floor). Exec-driven resizes are slower
  than a current agent's (2.6-5.6 s vs 0.9-4 s on dev).

Not covered (root mode has none of these paths): memory-snapshot stop/restore,
cross-host migration and S3 snapshot push, fork/clone and user snapshots of a
VM with headroom. They gate `PT_LIVE_RESIZE=all`. Killing the host agent
mid-resize was not exercised; the claim then waits for its 6-minute stale
window (Risks).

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
  resize takes the claim once it is 6 minutes stale. Whether the VM changed is
  unknown at that point. Follow-up: have the heartbeat report each VM's CH
  size and reconcile the row from it.
- **virtio-blk queues** stay sized from the boot vCPU count (max 8). A box that
  grows from 2 to 16 vCPUs keeps 2 queues until its next cold boot.
