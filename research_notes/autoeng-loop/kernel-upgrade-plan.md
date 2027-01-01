# Host kernel upgrade plan (2026-10-16)

Goal: move prod hosts off Ubuntu 6.8.0-88-generic (lacks fe4cdc2c4e24, "mm/userfaultfd:
fix release hang over concurrent GUP": the zombie-VM deadlock, PR #1605 is the CH-side
workaround) WITHOUT changing the guest kernel the fleet's templates are built for.
Read-only research; nothing changed on prod.

## 1. Is the guest kernel decoupled from the host kernel?

Mostly yes, by design, with two traps.

- The guest kernel is a FILE, not `uname -r`: `/var/platinum/data/templates/_kernel/vmlinux`
  (ELF), its modules staged next to it in `_kernel/modules/<guest-kver>` plus a durable
  bundle `_kernel/modules-<guest-kver>.tar.zst` (infra/scripts/get-vmlinux.sh header;
  host-agent guestkmod.go `guestKverFromVmlinux` "never uname -r"). A host kernel upgrade
  does not touch any of these files.
- install.sh (apps/api/src/server.ts ~1142-1165) stages the control plane's dist/vmlinux as
  the fleet guest kernel, pinned: `PT_GUEST_KVER="$FLEET_KVER" PT_GUEST_KERNEL_FILE=... bash
  infra/scripts/get-vmlinux.sh`, and writes PT_GUEST_KVER into host.env.
- get-vmlinux.sh only replaces a staged kernel on a QUIESCENT host (no CH, agent stopped)
  or with PT_GUEST_KERNEL_RESTAGE=1.
- `pin_guest_kernel_apt` / host-agent `pinGuestKernelApt` apt-mark-hold the guest kver's
  linux-image/-modules packages so autoremove can't strip /lib/modules/<guest-kver>.
- infra/pin-host-kernel.sh pins the HOST kernel (default PIN_KVER=6.8.0-88-generic), holds
  linux-* metas and excludes them from unattended-upgrades. This is the `pinned=6.8.0-88-generic`
  boot-space-preflight protects.

Trap A: get-vmlinux.sh in its DEFAULT mode (no PT_GUEST_KVER, no PT_GUEST_KERNEL_FILE) stages
"the host's OWN kernel as the guest kernel" (`HOST_KVER=$(uname -r)`, "Unset = the historical
default"). That is how 45.81.254.124 (host 6.8.0-100) staged guest 6.8.0-100 on 10-15 and broke
118 creates. Any re-stage on an upgraded host must be pinned.

Trap B: the host kernel's KVM/vsock path matters for CH: pin-host-kernel.sh records that host
6.8.0-134 failed ~75-90% of cold boots with CH v52 ("in-VM agent didn't respond", guest vsock
never came up) on node-2, 2026-07-06, while 6.8.0-88 and 6.8.0-124 had 0 failures. So the host
kernel cannot be bumped blindly to the newest noble kernel.

### Prod state today (read-only, 2026-10-16 ~11:30 UTC)

| host | running kernel | other images | held linux pkgs | GRUB_DEFAULT | PT_GUEST_KVER in host.env | guest bundle 6.8.0-88 | /boot free |
|---|---|---|---|---|---|---|---|
| .121 | 6.8.0-88 | 6.8.0-134 `ii` (known-bad), -124 `rc` | 10 | pinned to -88 | **none** | yes | 239/469 MB |
| .122 | 6.8.0-88 | — | 10 | pinned to -88 | **none** | yes | 334/469 MB |
| .124 | 6.8.0-88 | — | 10 | pinned to -88 | **none** | yes | 334/469 MB |
| .125 | 6.8.0-88 | — | 10 | pinned to -88 | **none** | yes | 334/469 MB |
| .126 | 6.8.0-88 | — | 10 | pinned to -88 | **none** | yes | 334/469 MB |

- All hosts run CH v52.0.0 (our patched build, hole-aware prefault 0004).
- apt candidate: 6.8.0-147.147.
- **No host has PT_GUEST_KVER**, so Trap A is armed fleet-wide: any unpinned get-vmlinux.sh
  re-stage after the upgrade would stage the NEW host kernel as the guest kernel.
- Field evidence for a newer host kernel on our stack: 45.81.254.124 runs host 6.8.0-100 with the
  guest restaged to 6.8.0-88 and CH v52. 10/10 creates since the 10-15 19:14 restage, 0 failed. No
  stop or start traffic there yet, so the resume path is unproven.

## 2. Target kernel

- fe4cdc2c4e24 ships in **noble 6.8.0-98.98**: changelogs.ubuntu.com linux_6.8.0-147.147 changelog,
  under `linux (6.8.0-98.98)`: "- mm/userfaultfd: fix release hang over concurrent GUP".
- **Recommend 6.8.0-124-generic, validated on the twin first.**
  - pin-host-kernel.sh records 0 cold-boot failures on -124 (node-2, 2026-07).
  - It carries the uffd fix (-98) plus KVM fixes that matter for us:
    - -108: "Don't clear async #PF queue when CR0.PG is disabled";
    - -108: "Fix VM hard lockup after prolonged inactivity with periodic HV timer" (idle sandboxes);
    - -112: "Don't clobber irqfd routing type when deassigning irqfd";
    - -103: "mm/userfaultfd: fix kmap_local LIFO ordering";
    - vsock TOCTOU/sizing fixes in -98/-103/-112.
  - Between -88 and -124: 30 io_uring, 15 XFS, 61 NVMe and 14 virtio fixes.
- **Fallback: 6.8.0-100**, the smallest step with the fix, already running on 45.81.254.124.
- **Avoid ≥ 6.8.0-134 until the twin proves it.** pin-host-kernel.sh: host -134 failed 75-90% of
  CH v52 cold boots on node-2 (guest vsock never up). No x86 KVM change in -125..-134 explains it in
  the changelog. It may have been the guest-module drift documented for node-2 in the same period,
  but that is unproven, so treat -134+ as unsafe.

## 3. Procedure

### Prerequisites (once, fleet-wide)

- P1. Write `PT_GUEST_KVER=6.8.0-88-generic` into /etc/platinum/host.env on every host. This closes
  Trap A; it is a config-only change, with no restart needed until the next agent start.
- P2. Ship #1605 (CH 0005) regardless. The kernel fixes the cause and 0005 removes the trigger; both
  are cheap.
- P3. Finish the current agent canary first (gate 2026-10-17 02:55). A kernel canary on the same
  host would confound the DiD.

### Twin (bench, before any prod host)

- T1. On the twin (also 6.8.0-88, CH v52): `PIN_KVER=6.8.0-124-generic infra/pin-host-kernel.sh`.
  Do not touch _kernel/. Use `grub-reboot` for a one-shot first boot, then reboot.
- T2. Verify:
  - `uname -r` = -124;
  - `file _kernel/vmlinux` still reports 6.8.0-88;
  - the agent self-test passes;
  - the suite runs clean (solo/burst4/hotgate/churn/resume/resume_remote, 0 failures, cold boots included).
- T3. Rate it on the exam: release-style rating, base = the same build on -88. NEUTRAL or WIN with no
  gates is the go. Also run zombie_vms.sh after ~1,000 resumes: expect 0.

### Prod, per host (one canary, then the rest)

1. `POST /v1/admin/hosts/:id/drain {"dry_run":true}`: check compatible targets exist.
2. `POST .../drain {"mode":"scheduled","deadline_minutes":60}`:
   - stopped boxes with S3 refs re-home immediately (metadata only);
   - running boxes get a dashboard notice and are cycled at the deadline.
   - Or `mode:"now"` in a quiet hour.
3. Wait until 0 running, then stop the agent.
4. `sudo PIN_KVER=6.8.0-124-generic infra/pin-host-kernel.sh`:
   - installs -124 and holds it;
   - keeps -88 installed and held;
   - sets GRUB_DEFAULT to -124.
   - For the canary, use `grub-reboot` once and leave GRUB_DEFAULT on -88 until verified, so a power
     cycle falls back to -88.
5. Reboot. This also frees that host's zombies.
6. Verify:
   - `uname -r`;
   - _kernel/vmlinux still -88;
   - the agent heartbeat reports guest_kernel 6.8.0-88;
   - the agent self-test passes;
   - 5 test creates plus a stop/start/fetch-resume cycle;
   - zombie_vms.sh shows 0.
7. Set the host `ready` (`.../state {"state":"ready"}`).
8. Canary only: 24 h prod_effect DiD on create, restore, fetch and warm (secondary gate: point
   estimate ≤ +3% and CI upper ≤ +15%), plus cold-boot failures per 1k ≤ the worst control. Then
   set GRUB_DEFAULT permanently.

### Order, downtime, user impact

- Order: **.125 first** (3 zombies, highest load), then .124 (2), .126 (2), .121 (1, and holds the
  known-bad -134 image to purge), .122 last (0 zombies; the agent canary).
- Per host:
  - drain ≈ 10 min (lazy/now) or ≤ 60 min (scheduled);
  - reboot ≈ 8-12 min (bare-metal EM POST + boot + agent self-test);
  - verify ≈ 10 min;
  - total ≈ 30-80 min of the host out of placement.
- User impact per host:
  - 19-28 running boxes see one stop/resume cycle (with notice in scheduled mode);
  - 458-1,200 stopped boxes re-home and later resume through S3 (~1 s with #1595; this load lands on
    the remaining hosts);
  - 0-3 stopped boxes without S3 refs are unstartable for the ~15-min window.
- Timeline: twin ~½ day → prod canary .125 + 24 h soak → the other four, one at a time, ~4-5 h total
  in one maintenance window.

## 4. Risks and rollback

- **R1: the host kernel's KVM path regresses CH v52 cold boots** (the -134 precedent). Guarded by
  the twin, a one-shot grub-reboot, and the canary's cold-boot failure gate.
- **R2: Trap A re-stages the guest kernel to the host kernel.** P1 (PT_GUEST_KVER), plus
  get-vmlinux.sh refusing to swap on a non-quiescent host, plus #1591's placement gate (6.8.0-88).
- **R3: capacity during a drain.** The other hosts absorb ~20-28 running and up to 1,200 stopped
  boxes. .121 is CPU-full at 1:1 (239/240), so don't drain while .121 is the bottleneck. Ship #1604
  (resume relocation) first.
- **R4: /boot space.** It fits (239-334 MB free vs ~110 MB per kernel). boot-space-preflight
  protects the running, GRUB-default and pinned kernels.
- **Rollback:**
  - `grub-reboot "Advanced options for Ubuntu>Ubuntu, with Linux 6.8.0-88-generic"` (or set
    GRUB_DEFAULT back), then reboot. -88 stays installed and held throughout.
  - The guest kernel is never changed, so templates and snapshots are unaffected either way.
- **Needs the user's go:** the host.env edit (P1), every drain and reboot on prod, and the
  maintenance-window timing. The twin step needs no prod change.

## Twin validation (6.8.0-124), 2026-10-16

Baseline, 12:14 UTC, read-only:
- Host kernel: 6.8.0-88-generic, GRUB_DEFAULT pinned to it. grub.cfg honours `next_entry`, so a one-shot `grub-reboot` works.
- **Twin guest kernel: 6.8.0-146-generic** (staged vmlinux sha256 cc5c2c0fe6854dfc…, kmod-6.8.0-146-generic.current). Prod stages 6.8.0-88, so this is a twin/prod fidelity gap.
- PT_GUEST_KVER was not set. I pin it to **6.8.0-146-generic**, the guest the twin actually stages, so its guest stays unchanged. Pinning -88 would restage it.
- /boot: 163 MB free of 469. Installed images: -142 (ii, unused), -146 (hi), -88 (hi). apt candidate linux-image-6.8.0-124-generic: 6.8.0-124.124.
- Agent: md5 3a38a3d2ccce (prod agent, host-agent.orig).
- Method: install the -124 packages alone, keep GRUB_DEFAULT on -88, boot -124 once via grub-reboot. `pin-host-kernel.sh` runs (persistent default + holds) only if every check passes.

Results (twin lock held 12:34–13:31; all runs on the ORIGINAL CH, sha 633a124b0341):
- The CH-roll fork's patched build (09f3b5de…) was on the twin only BEFORE my first reboot, and was rolled back at 12:39:49. No SIGSYS this boot.
- **Kernel:** 6.8.0-88 → **6.8.0-124**. The guest kernel is unchanged: 6.8.0-146, same vmlinux sha cc5c2c0f…, same kmod .current. PT_GUEST_KVER is pinned in host.env.
- **Cold-boot gate:** 30/30 verified, ready p50 1570 ms, max 2467 (the -134 precedent failed 75–90%).
- **Suite on -124** (marked invalid only for "kernel ≠ prod", which keeps it out of the -88 baselines): every scenario verified, no regression flagged.

  | scenario | -124 | last 3 on -88 |
  |---|---|---|
  | solo | 1429 | 1437–1447 |
  | burst4 | 2013 | 2060–2070 |
  | hotgate | 3018 | 2999–3053 |
  | churn | 1571 (+1.4%, p=0.50) | 1539–1555 |
  | resume | 346 | 340–357 |
  | resume_remote | 2947 | 2888–3225 |

- **Resume reliability:** local 16/16 (p50 358 ms), remote 9/9 (p50 2844 ms), all RAM/process/clock checks passing.
- **Zombies:** 0 CH in D state, no async_pf_execute kworker.
- **Persisted:** `pin-host-kernel.sh` with PIN_KVER=6.8.0-124-generic sets GRUB_DEFAULT to -124, holds -124 (and -88 stays held for rollback), installs the unattended-upgrades blacklist. A second reboot came up on -124 unaided. -142 was purged (unused) to free /boot: 141 MB free after -124.

Findings that change the prod procedure:
1. **grub-reboot's one-shot never clears on these hosts.** /boot is on md RAID (md0), GRUB cannot write grubenv, and `next_entry` was still set after the boot. A bad kernel would NOT fall back by itself. Prod /boot is md0 too. Either clear `next_entry` and keep a console/rescue path (Scaleway Elastic Metal rescue) as the real rollback, or set GRUB_DEFAULT to the new kernel only after it proves itself, with rollback = rescue boot plus `grub-set-default`.
2. **After a reboot the CP cannot reach the host's RPC for ~1.5 min** (vsock-rpc proxy :18048 and the cert republish came up at 13:31:28; creates before that got 503 `control_plane_cannot_reach_host_rpc`). Gate the un-drain on one verified create, not on "agent active" or heartbeat.
3. **This twin pairs host -124 with guest -146, not prod's guest -88.** The before/after comparison isolates the host kernel, but the exact prod pairing (host -124, guest -88) was not exercised here. `pin-host-kernel.sh` records 0 cold-boot failures on 6.8.0-124 host / -88 guest on node-2 in July. The prod canary's cold-boot gate covers it.
