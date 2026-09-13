# REPORT-L — the stop/start virtio-fs wedge, fixed

Branch `fix/l-wedge`, based on `426e43aa` (`origin/landing/shared-volumes`). Implemented and
unit-tested only; **nothing was run against the live rig**. Cross-compiled Go tests were executed on
a Linux container locally, so the Go assertions in here are executed results, not claims.

---

## 0. What was built, in one paragraph

The stop now removes the attachment's virtio-fs device from the live guest and **proves it gone**
before the memory snapshot is taken, so a post-fix image carries no `ptsv-*` node and the restore
hot-plugs a device the guest has never seen. The `-rN` "route around" is deleted: an identifier the
guest may still be bound to is either **repaired** (the guest is made to unbind/rebind the PCI
function so it re-probes the real device now at that BAR) or **refused**, never published over. A
refusal is now a state that exists: the attachment goes `failed` with `detached_at` left NULL, which
keeps it in the sandbox manifest, and `GET /v1/sandboxes/:id`, the SDKs and the dashboard all render
it. The poisoned memory image is discarded so the tenant's retry cold-boots and works instead of
restoring the same dead binding for ever.

---

## 0a. A regression this shipped, and what it cost

The first cut of this fix **broke fresh attach on a cold-booted guest**: the
coordinator's A/B on jang was unambiguous — my binary failed `volume.juicefs_attach`
with `juicefs_host_command_failed`, the pre-fix binary attached and mounted fine —
so no sandbox with a JuiceFS volume could start at all. It has been fixed and the
root cause was mine, not the probe's timing.

**The bug was one shell operator.** The new post-mount liveness proof was spliced
on as `mount … && probe`, and `&&` binds only the FIRST command of the probe. So
when `mount(8)` failed, the probe was skipped — but the probe's `rc=$?` still ran,
capturing *mount(8)'s* status, and the probe's own `if [ "$rc" -ne 0 ]` then
reported it as the terminal "this mount's transport is gone" verdict, which the
caller does not retry.

`mount(8)` exit 32 on a first attempt is not a failure at all. It is the
device-probe race that `mountSharedVolumeInGuest`'s own doc comment describes and
that its 25-attempt retry loop exists for: Cloud Hypervisor returns from `add-fs`
once the PCI device is *advertised*, slightly before the guest driver accepts the
tag. My splice turned that routine race into a permanent diagnosis about a
transport that was perfectly healthy — and it was most likely on exactly the path
the coordinator hit, a fresh attach into a freshly booted guest. Reproduced in the
shell before fixing:

```
mount stub exits 32  →  script exits 91 ("its transport is gone")   # before
mount stub exits 32  →  script exits 32 (mount(8)'s own status)     # after
```

It escaped my tests because every fixture stubbed `mount` as exit 0. There is now
a test that stubs it as 32, across both mount branches and both values of the new
gate, and asserts the script exits **32**.

Three changes came out of it, and the second and third are the coordinator's asks:

1. **`mount(8)` reports its own failure, always** — `mount … || exit $?`. Nothing
   downstream may overwrite that status.
2. **The probe has a retry budget** rather than a single shot: four bounded 2 s
   getattrs 0.25 s apart inside the guest (under 9 s of a 15 s exec lease), and up
   to three such rounds from the host. A mount that is merely settling answers on a
   later pass; a corpse never does. That distinction is the point — it is what
   separates "has not answered *yet*" from "is bound to a device that is gone".
3. **The dead-binding verdict is gated on evidence that this tag has been
   published into this guest before.** `guestPublishScript` takes a
   `priorPublication` flag; `attachJuiceFSVolume` passes
   `durableIdentity || ghostRepair`. On a first attach both are false, so **the
   ghost verdict is unreachable by construction** — there is no prior virtio-fs
   instance for that tag for the mount to be bound to. The same silence is then
   interpreted by that one fact: on a republication, half a minute of it is the
   dead-binding case and still fails closed (which is what discards the poisoned
   memory image); on a first publication it is a weaker, non-terminal
   `errSharedVolumeGuestMountSilent`. Both keep the one rule they share — never ask
   the guest to unmount a mount that has never answered.

The honest lesson for §4: my adversarial pass asked whether the *fix* traded one
silent failure for another, and never asked whether the *detector I bolted onto the
happy path* could misfire. A guard placed on the path that always runs is the most
expensive place in the system to be wrong, and it was the only piece of this change
whose tests could not fail, because its fixtures never let the guarded command fail.

---

## 1. The mechanism the fix is built on

The coordinator's diagnostic settled this and I did not re-litigate it. Restated because every
design decision below follows from these four lines:

```
BEFORE restore:  virtio4 devid=0x001a status=0x0000000f pci=0000:00:05.0 tag=ptsv-6ae2bda2…
AFTER  restore:  virtio4 devid=0x001a status=0x0000000f pci=0000:00:05.0 tag=ptsv-6ae2bda2…
config bytes 0-3 at 0000:00:05.0 = f4 1a 5a 10  → vendor 0x1af4 device 0x105a  (a REAL live device)
PCI functions present: 6, unchanged — no new slot was ever added
```

Cloud Hypervisor does not reserve a ghost's slot (the restored node has no PCI handle), so the
replacement lands on the slot the guest is already bound to. Nothing changes from the guest's side —
same slot, same vendor/device, driver status still `DRIVER_OK` — so it never re-probes, while the
BAR underneath has moved. Its MMIO goes to an unregistered address and every request hangs.

This **confirms f3's account** (the slot, not the tag, is what the guest cannot see past) and
**refutes f-wedge's `-EEXIST` mechanism** (the guest never attempts a second
`virtio_fs_add_instance`; there is no second probe at all). It also confirms **f2's Variant S**: a
real virtio-fs device answers at the ghost's BDF, which is the good case, because an unbind/rebind
re-probes against the registers actually at that BAR.

The other thing the 8-cycle harness settled: **every memory restore wedged, and every "healthy"
cycle was a cold boot** forced by the previous wedged stop. There was no good outcome to preserve —
the feature looked half-working only because `c14a2c4c` added the disk-only degrade.

---

## 2. What changed, at each of the four points

### Point 1 — stop-side unplug before the memory snapshot

`hosts/host-agent/cmd/host-agent/juicefs_volumes.go`, `pause.go`

* New `juicefsUnplugForPause(v, entry)`, called from `quiesceJuiceFSVolumesForPause` **after** each
  successful guest unmount and before the next attachment is touched. It takes the attachment lock,
  records the stop intent, ejects the device, proves it gone, then kills the daemon.
* New `juicefsProveCHDeviceGoneForPause(api, attachmentID)` — the strict variant of
  `juicefsRemoveStaleCHDevice`. Every family member is removed, the device tree is polled to
  absence, and then read once more so "nothing was removed" and "everything removed is gone" are the
  same assertion. **A ghost is a failure here**, not something to route around: a ghost on a live
  guest is proof the binding is already dead, so the image about to be written is already poisoned.
  `juicefsRemoveStaleCHDevice` was split into
  `juicefsRemoveStaleCHDeviceReportingGhosts(...) ([]string, error)` with the old signature kept as
  a wrapper, so every other caller is unchanged.
* Ordering is load-bearing in both directions and is asserted by a source test:
  * `m.stopping = true` is set **before** `remove-device`. Ejecting the device disconnects
    virtiofsd's client; the daemon can exit and `juicefsSuperviseVirtiofs` would rebuild the
    transport — re-adding the device seconds before the snapshot. The supervisor takes the
    attachment lock this function holds, so by the time it can look, the stop intent is recorded.
  * the daemon is killed **after** the eject is proven. CH is still attached to the backend socket
    until `eject_device` runs.
* If the removal cannot be proven, the error carries `errJuiceFSDeviceUnplugUnproven` and
  `pauseAndSave` degrades to the existing `stopDiskOnly` **and says so**: host event
  `juicefs_memory_image_discarded` (warn). The pre-existing no-verdict degrade now reports through
  the same channel — until now it was journal-only.
* New `reattachQuiescedJuiceFSVolumes(sandboxID, v, phase)` for a pause that fails *after* the
  quiesce and leaves the guest running (snapshot failure + successful resume, sanitize failure,
  stop-meta write failure, or a shared-volume quiesce failure behind it). It drops the in-memory
  mount and re-runs `recoverJuiceFSVolumesForSandbox` — i.e. the ordinary start-time replay — rather
  than introducing a second, thinner rebuild path only this branch would ever exercise. It is
  deliberately **not** called on the disk-only degrade: the VM is coming down, and republishing an
  attachment into a guest about to be torn down spends a guest exec and an add-fs out of the stop's
  own budget for nothing.

### Point 2 — the `-rN` route-around is deleted

`juicefs_volumes.go`

* `juicefsCHFreeDeviceID` is **gone**. `juicefsCHAddFSDeviceID` now returns the attachment's own tag
  when the family is clear and `errJuiceFSTransportPoisoned` otherwise. It never mints a second
  identifier.
* The comment block that said *"The guest-visible TAG is unchanged, so what the guest mounts … is
  exactly as before"* is rewritten with the diagnostic above. That sentence was correct and was the
  bug.
* `juicefsCHDeviceFamilyMember` is kept — it is what still sweeps `-r1` debris left by hosts that
  ran the old agent.
* `juicefsRecoverTransport` (virtiofsd respawn on a guest that has been running all along) gets the
  same fence and **no repair branch**: no restore has happened there, so a ghost is impossible, and
  if one is somehow present the host cannot fix it. It fails closed and leaves the repair to the
  start path, which can prove the guest re-probed.
* A source test asserts `juicefsCHFreeDeviceID` has not come back and that the one remaining
  identifier minter (`juicefsCHGhostRepairDeviceID`) is called from exactly one place, in the repair
  path, behind its gate.

### Point 3 — guest-side repair for images that already carry a ghost

`hosts/host-agent/cmd/host-agent/juicefs_ghost_repair.go` (new, 229 lines)

* `guestVirtiofsRebindScript(tag)` — a pure function, run through the existing `exec` op, so no
  in-VM agent change and no capability negotiation. It never stats, lists or enters the mount path.
  Sequence:
  1. **The fence, first.** Scan every `/proc/[0-9]*/mountinfo` for `fstype=virtiofs source=<tag>`.
     Any hit → exit 95 `GHOST_BUSY`, nothing is written to any driver file. A `mountinfo` that
     exists and cannot be read, a missing `/sys/fs/virtiofs`, a missing `timeout(1)` → exit 94, also
     without writing anything. This is f2's own recorded hazard: unbinding an instance with FUSE
     requests outstanding enters `virtio_fs_drain_all_queues` under the driver's global mutex and
     blocks every later virtiofs mount in that guest, for the life of the guest.
  2. Inventory `/sys/fs/virtiofs/*/tag` → `device/status`. `status` is a **live** read of the virtio
     `device_status` register; a driver-bound healthy device reads `0x0000000f`.
  3. For each dead instance, read **config-space bytes 0-3 live** at its BDF (`vendor`/`device`
     sysfs attributes are cached at probe and would still describe the corpse). `f4 1a 5a 10` →
     virtio-fs, repairable. Anything else (an empty slot reads `ffff:ffff`, whose BAR is unmapped
     and whose reset would spin) → left alone, exit 96.
  4. `unbind` then `bind` that one PCI function, each under `timeout`.
  5. Re-inventory. A live instance for the tag → exit 0 printing `rebound`; otherwise exit 97.
* `juicefsPublishDeviceIdentity(api, attachmentID)` returns `(deviceID, repairing, err)`. On a ghost
  it mints the single repair identifier and tells the caller it is now **committed** to proving the
  guest re-probed. `attachJuiceFSVolume` runs the rebind between `add-fs` and
  `mountSharedVolumeInGuest` (asserted by a source test: the device must exist before the guest can
  re-probe it, and the guest must have re-probed before the tag is mounted). Any refusal rolls back
  device + daemon + export — **never** the guest unmount — and persists `transport_poisoned`.
* Gate: `PT_JUICEFS_GHOST_REPAIR=off` disables it, in which case a legacy image becomes a visible
  failed attachment instead of a repair. Default is **on**, because Variant S is the case the
  diagnostic confirmed, the fence is real, and it fails closed. The switch is there so an operator
  who sees otherwise on a kernel this was not measured against can act without waiting for a binary.
* Also added: the publication script's bounded `timeout 5 ls -d` probe now runs after a **fresh**
  mount, not only over an existing one. `mount(2)` on virtio-fs returns 0 as soon as `FUSE_INIT` is
  *queued*, so a tag that resolves to a dead instance mounts successfully and appears in
  `/proc/mounts`. That probe is the only thing that makes "published" mean "answered". Its verdict
  is wrapped in a new sentinel `errSharedVolumeGuestMountUnresponsive`, so the attach rollback for
  that one case skips the guest unmount — unmounting a dead instance is the operation that wedges
  the guest permanently.

### Point 4 — making the failure visible

f2's finding was right and is the reason this defect was silent rather than loud: fail-closed was
**impossible by construction**. Three separate things, none of them about virtio-fs.

| What was wrong | What it is now |
|---|---|
| A plain `sandbox.start` does zero CP-side attachment work for `driver='juicefs'` — the host replays on its own and reports only the sandbox state — so the row read `attached` whatever happened | `sandboxStateUpdate.volumeAttachments: [{attachmentId, attachEpoch, state, error}]` on the host completion (`CompleteBody`, `hosts.ts`). Applied inside the existing causal-guard transaction, fenced to this host, this sandbox, the exact attach epoch, and rows currently `attached`-or-`failed` — `pending`/`detaching` belong to the dispatcher and the reconciler and are never written from here. The host sends failures on a poisoned start and reaffirms successes on a good one, so a row does not stay `failed` under a working mount |
| Every existing writer of `failed` also stamped `detached_at`, and the sandbox manifest filters `detached_at IS NULL` — so `failed` was invisible | `failed` **with `detached_at` left NULL**: failed in place, still holding its mount path, still in the manifest, still blocking a second volume at that path. A test asserts `detachedAt: new Date()` never appears in that block |
| `GET /v1/sandboxes/:id` emitted no per-attachment `state`/`error`, and the dashboard rendered neither | Both are emitted (`currentVolumeAttachmentManifest` now selects them and the projection carries them), declared in the OpenAPI registry, regenerated into `packages/sdk-ts/src/generated/schema.d.ts` and `packages/sdk-py/.../models.py` (`SandboxVolumeAttachment` is `additionalProperties:false`, so the field had to be declared, not just emitted), and rendered by the dashboard — red frame, `FAILED` badge, and the error text — in both the sandbox volumes panel and the volume drawer |

Two more consequences of a `failed` row that now exists:

* `volumes.ts` JuiceFS detach admits `failed AND detached_at IS NULL`. Detaching is the documented
  recovery; a failed attachment a tenant cannot clear is a mount path occupied for ever.
* `lockedVolumeAttachmentManifest` refuses a capture over such a row with `attachment_failed` and a
  message naming the recovery, instead of the generic `attachment_busy` "retry after it becomes
  attached or detached" — which for a row that will never self-heal is a dead end. **This is a new
  refusal that did not exist before; see §4, objection 4.**

Operator surface: two new `HostEventKind`s, `juicefs_memory_image_discarded` (warn) and
`juicefs_transport_poisoned` (error), carried on the existing
`POST /internal/hosts/:id/sandboxes/:sbxId/prefault-ram-discarded` route with a new `cause`. That
route is deliberate rather than lazy: it is already in `hostConfinement.ts` ALLOWED, and a new
host→CP endpoint that is not in that list 403s **silently** — which is how a previous fix shipped
dead. The JuiceFS causes map to their own kinds and never record as `prefault_ram_discarded`, which
means the hypervisor rather than the storage transport.

Tenant surface on a poisoned start: `failed-start` with an `errorMessage` that names the discarded
memory image and says the next start cold-boots with the disk intact, plus the `failed` attachment
row with an error naming the mount path and the recovery. The stop-snap is rewritten
`disk_only: true` (`markStopSnapDiskOnly`) so the retry actually works instead of restoring the same
dead binding for ever.

---

## 3. Deliberately left out

* **f3's Phase 2 (per-publication tag + explicit `pci_device_id`).** Out, as instructed. It is the
  only route on the table that could keep a **0.6 s resume alive over a ghost** — the repair in
  point 3 restores the memory image but costs an exec round-trip and a PCI re-probe, and the
  fail-closed path costs a cold boot. It rests on one unproven claim (that a restored guest
  correctly enumerates a hot-plug on a *new* slot while holding a zombie on another), it is bounded
  at ~27 ghosts per memory lineage by the PCI bus, and it must not gate this fix. If the coordinator
  ever wants it, the hardware gate is f3 §9.2 and the hook is `juicefsPublishDeviceIdentity`.
* **f-wedge's / f3's pre-restore sidecar scan** (read `stop-snap/state.json`, cold-boot if it holds
  a `ptsv-*` node). Not built. With point 3 a legacy image is *repaired* rather than discarded, and
  a scan that errs towards cold boot is precisely the "lost memory image nobody asked to lose"
  failure the adversarial step is about. It is the right fallback **if** the repair proves unsound on
  hardware: it is ~40 lines in `loadAndResume`, it needs a real `state.json` fixture first, and it
  would make every legacy image a labelled cold boot instead of a repair attempt.
* **f2's fusectl abort** (`echo 1 > /sys/fs/fuse/connections/<minor>/abort`) for a guest that is
  *already* wedged with a mount over a dead instance. It would turn a hang into `ENOTCONN` for a
  tenant process. It is a new, irreversible guest operation whose blast radius I could not bound
  without hardware, and it is not one of the four points. The current answer for that guest is the
  `GHOST_BUSY` refusal → `failed-start` → the VM is torn down → the next start cold-boots clean.
* **`metadata.lastStart` on the tenant object** (f3 §6). Not built. A tenant whose *stop* degraded to
  disk-only still gets no tenant-visible signal — only the operator event. See §4, objection 1.
* **Clearing `snap_refs_mem_*` after `markStopSnapDiskOnly`.** The local stop-meta wins for a local
  start, but a cross-host move would still fetch the refused memory image from S3 — where the ghost
  repair on the target host is what would catch it. Noted, not closed.

---

## 4. Adversarial pass — the strongest case that this trades a silent hang for a different silent failure

### Objection 1 — "You now throw away tenant memory on a path that reports plain success."

`errJuiceFSDeviceUnplugUnproven` → `stopDiskOnly`. The sandbox row reads `stopped` with no error;
the tenant meets it as a start where every process in the guest is gone. The host event is real but
**operator-visible only** — I did not build `metadata.lastStart`. If that path ever fires routinely
on some host (a CH build whose eject behaves differently, a guest that acks slowly), the result is
"process state silently lost on every stop of every attached sandbox", which is the same *shape* of
failure as the one being fixed, just cheaper.

**Answer, partial.** Three things bound it and one does not.
* It is reported per sandbox at `warn` on the sandbox's own timeline, so it is alertable; today the
  equivalent degrade is journal-only.
* The direction is chosen: a stop that cannot prove the device out of the guest is a stop whose
  image would restore a mount that never answers. Process state is worth less than that.
* **The verification harness is the real defence.** `verify-wedge.sh` VOIDs a run that never
  exercised a memory restore, precisely so a fix that always cold-boots cannot score 8/8. The pass
  criterion in §6 goes further and requires *zero* cold boots, so this failure mode cannot be
  mistaken for success.
* What is *not* answered: the tenant still cannot see it. That is a real gap and the smallest
  remaining piece of work (f3's `metadata.lastStart`, ~30 lines across `hosts.ts` and the host's
  resume timing).

### Objection 2 — "The unbind is the operation that wedges a guest for good, and your gate is a proof by absence."

Correct, and inherited from f2 verbatim. The guest cannot read `in_flight`; it infers zero from "no
mount references this instance", scanned over `/proc/*/mountinfo`. The hole I can name: a mount that
has already been *lazily* detached leaves no mountinfo line while its superblock is still being torn
down, and my scan would read that as clear.

**Answer.** Two parts, and the second is the strong one.
* The narrow part: the only `umount -l` in this code is the replay path's dead-backend branch, and
  only on a `present` mount — which the fence catches as busy. The pre-snapshot unmount is strict,
  never lazy. The repair runs immediately after a restore, before anything in that incarnation has
  mounted the tag. So the window is narrow, though not provably empty. I did **not** implement f2's
  `/run/platinum/virtiofs-poisoned` marker, which was its mitigation for exactly this.
* The strong part: **if the inference is wrong, the wedge does not survive the command.** The exec
  hits its 60 s budget, the attachment fails closed with `errJuiceFSTransportPoisoned`, and the
  start handler calls `stopVMKeepDisk` — which kills the CH process. The wedged guest dies with it,
  the stop-snap is rewritten disk-only, and the next start cold-boots a fresh kernel. So the cost is
  one failed start with a named message and a visible failed attachment, not a guest that can never
  mount anything again. That is a loud, bounded failure, which is the property the brief asks for.

### Objection 3 — "Every stop of an attached sandbox now takes longer and has more ways to fail."

Per attachment the stop adds one `remove-device` (bounded at 15 s by `chRemoteCtx`) plus an absence
poll (200 ms granularity, ceiling 15 s), serially across attachments. `sandbox.stop` is
`max_attempts=1` and its visibility budget is the prefault budget plus `STOP_WORK_SLACK_S`, out of
which the CH pause, the snapshot and this quiesce all come — and the quiesce can already spend
3 × 15 s per attachment on the unmount. On a sandbox with several attachments this roughly doubles
the worst case, and blowing the lease means the command is reaped while the host is still working
and the row strands `stopping`.

**Answer, incomplete — this is the one I cannot fully close without hardware.** The eject happens
with the path already unmounted and the queues drained, so the guest's ACPI eject should complete in
milliseconds and the 15 s is a ceiling nobody reaches; the object_fuse twin has paid exactly this
cost on every stop since it shipped. But I have not measured it, and "should" is not a number. §6.4
is the measurement I am asking for. If it shows a real problem the mitigations are, in order: run
the unplugs concurrently, or shorten `juicefsCHDeviceAbsencePollDeadline` on the pause path only —
**not** skip the unplug.

### Objection 4 — "You invented a new way for a sandbox to be stuck: a `failed` attachment blocks every snapshot and backup."

True, and it is the change I am least comfortable with. `lockedVolumeAttachmentManifest` now refuses
a capture while any attachment is `failed` in place. Backup is the thing you most want when
something has gone wrong, and the tenant must detach a volume to get it.

**Answer.** A capture over an attachment whose transport is dead records a manifest a restore would
try to reattach, and the volume's data is not in a sandbox snapshot anyway, so the loss is bounded to
"detach first". The refusal names that recovery explicitly rather than saying "retry after it becomes
attached or detached", which for a row that never self-heals is a dead end. If the product would
rather capture anyway, the one-line change is to drop the `dead` check and let the existing
`attachment_busy` arm see `failed` — I recommend against it, because a restore that silently
reattaches a transport nobody proved is the next silent failure.

### Objection 5 — "Failing the start closed is a regression: today the box comes up."

Today the box comes up with a path that hangs every process touching it, cannot be unmounted, and
prevents the *next* stop from taking a snapshot — and then the cycle repeats for ever. The new start
fails with a message naming the attachment and the cause, discards the image, and **guarantees the
retry succeeds**. With points 1 and 3 in, the path should be unreachable except on legacy images
where the repair is refused. If the product would rather the start succeed *without* the attachment,
the hook is `main.go`'s recovery branch: report `running`, leave the `pt-held` placeholder (EROFS,
not a hang), and stamp the attachment error — which now actually renders. I recommend against it: a
`running` sandbox with a visible-but-ignored failed attachment is how this defect stayed hidden for
a campaign.

### Objection 6 — "Deleting `-rN` means a host rolled back to the old binary wedges again, and any future path that legitimately leaves a device behind now fails closed."

Both true. The rollback hazard is real and the mitigation is process, not code: the CP changes here
are all additive (an optional field, two event kinds, two schema properties), so a mixed fleet is
safe in the CP direction; it is the *host* that must not go backwards. On the second half: every
device that is legitimately left behind is on a **live** VM, where `remove-device` works and the
family sweep runs before any `add-fs`. The only device that cannot be removed is a restored ghost,
and a restored ghost always comes with a guest that cannot rebind. There is no case where routing
around a held identifier produces a working mount — the allocator's only effect was to make that
case quiet.

### What changed after this pass

* Objection 1 added the explicit statement that `metadata.lastStart` is the remaining gap, and made
  the pass criterion in §6 require zero cold boots rather than relying on the harness's VOID rule
  alone.
* Objection 2 made me check, and then assert in a test, that the fence writes nothing to any driver
  file on *any* refusal path — including the "cannot inventory" one, which an earlier draft let
  through to the config-space read.
* Objection 3 added §6.4 to the hardware asks and the ordered list of mitigations.
* Objection 4 is why the capture refusal has its own code and message instead of reusing
  `attachment_busy`.

---

## 5. What was verified here, and how

Go (cross-compiled `GOOS=linux GOARCH=amd64`, executed in a `linux/amd64` container from the package
directory, because several existing tests read their own source files):

* `go build ./...` and `go vet ./...` clean for `linux/amd64`.
* **Full package suite run against a baseline built from `426e43aa`: the failure set is IDENTICAL.**
  23 pre-existing environment-dependent failures (confined-mount and reflink fixtures that need
  root/XFS), no new ones, and the one test my change legitimately altered
  (`TestJuiceFSGuestUnmountLeavesAnUnwritableBarrierAndAttachRemovesIt`) was updated to assert the
  new publication contract — the barrier drop, the mount, *then* the liveness proof — rather than
  relaxed.
* 29 new tests in `juicefs_wedge_test.go`, all passing — including six added after
  the hardware regression in §0a: the `mount(8)` exit-32 fixture that would have
  caught it, the first-publication-cannot-diagnose-a-ghost pair, the settling-mount
  probe, the bounded silent retry, and the interpretation split. The ones that are not source-shape
  assertions actually execute the generated shell against a fake `/proc` and `/sys` tree:
  `TestRebindRefusesWhileAMountStillReferencesTheTag` proves nothing is written to `unbind` when a
  mountinfo line names the tag; `TestRebindRepairsADeadInstanceWhoseSlotAnswers` proves the dead
  instance's BDF is the one written to `bind`; `TestRebindRefusesASlotThatDoesNotAnswerAsVirtioFS`
  proves an `ffff:ffff` slot is left alone.

TypeScript (per-file, never the whole suite):

* `src/api/juicefsAttachmentVisibility.test.ts` (new, 10 tests) — the three reasons fail-closed was
  impossible, each pinned.
* `src/api/hosts.prefaultramdiscarded.test.ts`, `src/hostConfinement.hostposts.test.ts`,
  `src/sandbox.sharedVolumes.test.ts`, `src/api/audit-coverage.test.ts`,
  `src/openapi/generate.test.ts`, `src/api/hosts.recovery.test.ts`, `src/api/hosts.selfguard.test.ts`,
  `src/api/volumeApiModels.test.ts`, `src/api/volumeMountPathPolicy.test.ts`,
  `src/api/volumes.juicefsReplayStatus.test.ts`, `src/api/auth.sharedVolumes.test.ts`,
  `src/api/juicefsAdminEvidence.test.ts` — all pass.
* `bunx tsc --noEmit` over `apps/api`: zero errors in `src/`. (`packages/mcp` errors are pre-existing
  and unrelated — an unbuilt `@platinum-dev/sdk`.)
* `bun scripts/emit-openapi.ts --check` passes; `packages/sdk-ts` types and `packages/sdk-py` models
  were regenerated with the repo's own generators (`bun run gen`, `packages/sdk-py/scripts/gen.sh`),
  so the codegen CI gate will see no drift. The Python diff includes positional enum renumbering
  (`State2` → `State3` etc.), which is what the generator produces.

Not verified here, and it matters: **nothing ran against a guest, a hypervisor or the rig.** Every
claim about what the guest kernel does with an unbind, and about how long an eject takes, is
reasoning plus the coordinator's diagnostic.

---

## 6. Hardware verification I would want (coordinator runs it)

### 6.1 The pass criterion, in the harness's own terms

Run `/Users/allenabraham999/pt-campaign/verify/verify-wedge.sh 8` against a host carrying the fixed
agent.

**PASS requires both of these, together:**

```
paths: 8 memory-restore, 0 cold-boot
RESULT: PASS — 0 of 8 cycles wedged, checksum intact
```

That is: `RESTORE == 8`, `COLD == 0`, `WEDGED == 0`, `VOID == 0`, `final_sha == baseline_sha`.

The second line alone is not enough, and this is the whole point of the criterion. The harness VOIDs
a run with `RESTORE == 0`, which stops the worst cheat, but a run that mixes restores and cold boots
would still score `RESULT: PASS` while telling you the stop is degrading and the tenant's memory is
being discarded on those cycles. **Any cold boot in this run is a failure of this fix**, because a
post-fix stop has nothing left to degrade for: the device is proven out of the guest before the
snapshot, so `paused+saved` is the only correct outcome. Report the `paths:` line next to the result
or the run is not interpretable.

Why 8 and not 2: the defect has period 2 and its healthy phase is a cold boot, so a two-cycle run
cannot tell "fixed" from "stopped on an even cycle" — a mistake already made once in this campaign.
Eight gives four cycles on the parity that previously wedged, and — more usefully under this
criterion — eight *consecutive memory restores*, which the unfixed agent has never produced two of.

Supporting assertions worth grepping for in the same window:

* the journal contains **no** `publishing at ptsv-…-r`, no `restored identifier`, no `DISK-ONLY`,
  no `no mount verdict`, no `transport_poisoned`;
* after each start, `ch-remote --api-socket … info` shows exactly one `ptsv-` id in `device_tree`,
  equal to the base tag, and no `-r` id;
* after each stop, `stop-snap/state.json` contains **no** `"ptsv-` substring — this is the direct
  assertion that the image is clean, and it is the cheapest one to run;
* a host shell reads the harness's bytes back from
  `/var/lib/platinum/juicefs/attachments/$VATT/export/w.bin` (proves the writes crossed the current
  virtiofsd, not a cached page).

### 6.2 The repair path (legacy images) — needs a pre-fix stop-snap

The main run cannot exercise point 3 at all: a post-fix stop leaves no ghost. So take a stop-snap
with the **old** agent (jang is the natural host for this), then start it on the fixed agent.

* **Pass (repair):** journal shows `publishing at ptsv-…-r1 and requiring the guest to re-probe it`,
  then `guest virtio-fs binding for ptsv-… is rebound after the re-probe`; the mount answers a
  write+read inside 10 s; `GET /v1/volumes/:id/attachments` shows `state=attached`, `error=null`.
* **Pass (refusal is also a pass, with a different signature):** `failed-start` whose `errorMessage`
  names the attachment and says the memory image was discarded; `GET /v1/sandboxes/:id` shows that
  attachment with `state: "failed"` and a non-null `error`, and the row still present (i.e.
  `detached_at IS NULL` in the database); `host_events` has `juicefs_transport_poisoned`;
  `stop-meta.json` now reads `disk_only: true`; **the next `/start` cold-boots and the mount works.**
* **Fail:** the sandbox reads `running` with an attachment that reads `attached` and a mount that
  does not answer — i.e. anything that looks like today.

Re-run the same case with `PT_JUICEFS_GHOST_REPAIR=off` in `/etc/platinum/juicefs.env` and confirm
it takes the refusal branch directly. That is the escape hatch working.

### 6.3 The `GHOST_BUSY` fence

On a guest that is already wedged (one exists after any old-agent restore), confirm the repair
refuses rather than unbinding: the journal must carry the `ghost_busy` wording, and
`/sys/bus/pci/drivers/virtio-pci/unbind` must not have been written. This is objection 2's safety
property and it is the one I most want observed on real hardware rather than on my fake sysfs.

### 6.4 Stop latency — the number objection 3 needs

From the 6.1 journal: `paused+saved in <N>ms` per cycle, and the wall gap between
`cmd … op=sandbox.stop` and `paused+saved`. Report p50 and max, for a sandbox with **one**
attachment and again with **three**. Anything above ~2 s per attachment is worth a look; anything
approaching the `sandbox.stop` lease is a defect and the mitigations are in objection 3.

### 6.5 Regression, no attachment

Two stop/start cycles on a sandbox with no volume at all. The quiesce must be a no-op and the start
must not carry a `volumeAttachments` report. This is cheap and it is the blast-radius check for a
change that touches the pause path of every sandbox.

---

## 7. Files

| File | What |
|---|---|
| `hosts/host-agent/cmd/host-agent/juicefs_volumes.go` | pause-time unplug + proof, the allocator fence, the rollback, `transport_poisoned`, the CP attachment reports |
| `hosts/host-agent/cmd/host-agent/juicefs_ghost_repair.go` | **new** — the guest rebind script, its verdicts, and the repair-identity decision |
| `hosts/host-agent/cmd/host-agent/pause.go` | classification of the new sentinel, `markStopSnapDiskOnly`, `reportJuiceFSMemoryImageDiscarded`, rollback wiring |
| `hosts/host-agent/cmd/host-agent/main.go` | the poisoned-start branch: discard the image, report the event, mark the attachment failed |
| `hosts/host-agent/cmd/host-agent/shared_volumes.go` | the fresh-mount liveness proof and `errSharedVolumeGuestMountUnresponsive` |
| `hosts/host-agent/cmd/host-agent/snapshot_s3.go` | `postJuiceFSTransportEvent` |
| `hosts/host-agent/cmd/host-agent/juicefs_wedge_test.go` | **new** — 23 tests |
| `apps/api/src/api/hosts.ts` | `volumeAttachments` on the state update + its application; the JuiceFS event causes |
| `apps/api/src/api/sandboxes.ts` | per-attachment `state`/`error`; the capture refusal |
| `apps/api/src/api/volumes.ts` | detach admits `failed` in place |
| `apps/api/src/hostEvents.ts`, `src/openapi/registry.ts`, `apps/api/openapi.codegen.json` | the two kinds; the two schema properties |
| `packages/sdk-ts/src/generated/schema.d.ts`, `packages/sdk-py/platinum/_generated/models.py` | regenerated |
| `apps/web/app/dashboard/page.tsx` | the failed attachment is rendered, in both places it appears |
| `apps/api/src/api/juicefsAttachmentVisibility.test.ts` | **new** — 10 tests |
