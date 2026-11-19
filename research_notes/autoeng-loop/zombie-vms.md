# Zombie VMMs: the UFFD-close livelock (prod, 2026-10-16)

Read-only investigation. Tools: `zombie_vms.sh` (lists cloud-hypervisor processes stuck in D state without ps/pgrep, which hang behind them) and `zombie_evidence.sh` (each zombie's "prefault done" line from its own ch.log via its open fd, next to the spinning kworker's start).

## What is on prod

8 cloud-hypervisor processes that can never exit, all on Ubuntu 6.8.0-88-generic, CH v52 with our patches 0003+0004 (hole-aware prefault):

| host | sandbox | CH started (UTC) | prefault done | holes left registered | its kworker spinning since |
|---|---|---|---|---|---|
| .121 node-1 | sbx_01M4VXZ4FZQVJ13C5ZGMCHJMDN | 10-14 14:43:04 | +9.3 s | 1,577,791 pages | 10-14 14:43:09 |
| .124 node-4 | sbx_01M4V9Z0AP56RVKGYC4WMPP11X | 10-13 18:57:30 | +16.4 s | 1,580,324 | 10-13 18:58:09 |
| .124 node-4 | sbx_01M4ZAFRJEWHC42B52ADC6QDZY | 10-15 08:23:26 | +2.9 s | 1,627,812 | 10-15 08:25:26 |
| .125 node-2r | sbx_01M4VH2K94XRCXSXKK3B5GGMXB | 10-13 21:01:35 | +3.0 s | 1,617,344 | 10-13 21:02:20 |
| .125 node-2r | sbx_01M4H85RTX1ZNJHV3VPN0YQZWY | 10-14 05:57:53 | +17.6 s | 1,193,424 | 10-14 06:14:36 |
| .125 node-2r | sbx_01M2NR8HXDE8V6C2NARM0RVHP6 | 10-14 12:53:16 | +2.5 s | 625,920 | 10-14 12:53:41 |
| .126 node-6 | sbx_01M4S4317SH3VCCVRRYAFTZBFV | 10-12 22:36:16 | +32.4 s | 1,467,054 | 10-12 22:36:51 |
| .126 node-6 | sbx_01M4YDTYDN7ACVHFRG75CSPSE2 | 10-15 00:02:49 | +3.0 s | 1,606,656 | 10-15 00:03:01 |

"Spinning since" is now minus the kworker's CPU time, so it lags the true start when the kworker got less than a full core (the .125 row 06:14 is a loaded host). The canary .122 has none: its agent restarted at 02:53, but zombies survive agent restarts, so that is chance, not the new build.

## The cycle (kernel 6.8, read from the sources and the live stacks)

1. CH restores memory with `memory_restore_mode=ondemand`: the guest RAM ranges are registered MISSING with a userfaultfd, and the `uffd-handler` thread serves faults and prefaults in the background.
2. The hole-aware prefault (patch 0004) copies only the snapshot's data extents. When the cursor reaches the end it returns, and dropping the handler's `OwnedFd` closes the userfaultfd **while every hole is still a missing page in a registered range**. The patch comment expected "closing the uffd makes the kernel serve their first touch with a fresh zero page".
3. `userfaultfd_release()` (fs/userfaultfd.c) sets `ctx->released = true`, THEN takes `mmap_write_lock(mm)` to unregister the ranges.
4. In that window, KVM's async page fault worker (`async_pf_execute`, a kworker, for a guest touching a hole) runs `mmap_read_lock(mm)` + `get_user_pages_remote()`. Its fault reaches `handle_userfault()`, sees `released`, and returns `VM_FAULT_NOPAGE` **without dropping the lock**. `faultin_page()` returns 0 and `__get_user_pages()` does `goto retry` forever. The loop's only exit is `fatal_signal_pending(current)`, and a kworker never gets one.
5. Live state on .124 (stacks via /proc/PID/stack; rwsem slowpath frames are `__sched` and hidden):
   - The `uffd-handler` thread waits in `userfaultfd_release+0x9b` (`mmap_write_lock`).
   - Every other thread of the VMM waits in `exit_mm+0x45` (`mmap_read_lock`, queued behind the writer).
   - Readers queue the same way: pgrep (46 h), needrestart (26 h) and ps all sit in `__access_remote_vm` (reading `/proc/PID/cmdline`).
   - The holder is a kworker in state R with an empty stack and CPU time equal to its age: kworker/22:0 has 3,701 of 3,704 min, kworker/39:5 has 1,454 of 1,461 min.
6. Other kworkers that queued an async PF for the same mm afterwards wait at `async_pf_execute+0x60`. objdump of kvm.ko shows that as the return from `down_read(&mm->mmap_lock)`: `call` at +0x5b with `lea 0xb0(%r13)`, where r13 = `apf->mm`.

Upstream: reported July 2023 (Firecracker + uffd + async PF, the same loop), fixed by Peter Xu, **fe4cdc2c4e24 "mm/userfaultfd: fix release hang over concurrent GUP"** (merged 2025-04-01, 6.15-rc1, cc stable). It returns VM_FAULT_RETRY and drops the lock instead of NOPAGE. Ubuntu noble carries it from **6.8.0-98.98** (changelog of 6.8.0-100.100, section 6.8.0-98.98). The fleet runs 6.8.0-88. RHEL has the same report (solution 7127587).

## Trigger, from the agent journal (.124, sbx_01M4ZAFRJEWHC42B52ADC6QDZY, 2026-10-15)

- 08:22:32 create.
- 08:22:39 stop.
- 08:22:41 resume.
- 08:23:22 stop.
- 08:23:27 resume (ondemand; ready in 345 ms).
- **08:23:30 "UFFD handler: prefault done in 2.928s — prefaulted=414878 served=54813 skipped=1627812"** (ch.log). The fd closes with 6.2 GiB of holes registered.
- 08:24:03 net-keepalive: the guest's vsock is unreachable. The guest has hung on a hole page.
- 08:25:00 stop: "UFFD prefault drained in 0ms". At 08:25:16: "guest fs would not freeze".
- 08:42:36 a later stop finds "CH wedged … force-terminating", TAP and IP released, disk kept. The process becomes the zombie. The CP shows the sandbox as **failed-start** ("reconcile: starting but driving cmd failed", 08:24).

The other seven follow the same pattern: each kworker spin starts at its VM's prefault-done.

**Why prod and not the twin:** both run the same CH (hole-aware, verified) on the same kernel. The race needs a guest to fault on a hole through the async-PF path within the microseconds between `released` and the write lock.
- Prod rate: 8 in ~3.5 days of prod resumes (thousands a day), about 5 in 10,000 resumes.
- Prod guests are busy agents that allocate memory right after a resume. Twin guests idle after the probe writes.
- At the twin's few hundred resumes a day, the expected count in 35 h is about 0.2. Zero is chance, not immunity.

## Cost of leaving the 8 until a planned reboot

- **CPU:** 8 kworkers at ~100% for 32–82 h, one core each (.125 loses 3).
- **RAM:** 17.5 GB RSS pinned (1.6–3.5 GB each). It's charged to `pt-vms.slice` (the zombie scopes stay `active running`), so it eats MemoryHigh headroom for live VMs. Measured `mem_used_pct` includes it, about 0.5% per zombie on a 377 GB host.
- **Tools hang:** anything reading the zombie's /proc cmdline blocks forever, including ps, `pgrep -f`, needrestart and apt hooks that call needrestart. That's the source of the old "avoid pgrep -f" note.
- **Not held:** the agent's force-terminate path released the TAP (link gone) and the IP. I saw no network conflict.
- **CP accounting:** no double count. The sandboxes moved on: 3 failed-start, 3 archived, 2 running on .122. The zombie RAM and CPU are outside allocation.
- **Users:** each zombie was a guest hang from prefault-done until the next stop (17 min in the .124 case), then RAM lost (disk-only), and 3 of 8 ended failed-start. All 8 are one org (org_01KVE121TXMT2H3JW4RAETZ3FV).
- **Recovery:** none short of a reboot. SIGKILL is already pending, the kworker can't be signalled, and every new reader queues behind the waiting writer.

## Mitigations, ranked

1. **CH patch 0005 (this PR): `UFFDIO_UNREGISTER` every range before the handler's fd closes.**
   - **Mechanism:** a dup of the fd is held outside `catch_unwind`, so the unregister also runs on stop and panic. Unregister takes the same write lock but never sets `released`; a fault waiting in `handle_userfault` has dropped the lock and is woken, and its retry is a normal zero fill.
   - **Latency cost:** 2 ioctls at handler exit, zero on the resume path.
   - **Rollout:** rebuild CH (`infra/ch/build-patched-ch.sh` now hard-gates on it) and replace `/usr/local/bin/cloud-hypervisor` per host. Running VMs are unaffected, and new resumes get the fix. CH is installed per host, and deploy-hosts never replaces it.
   - **Visibility:** the agent now reports `chUffdLivelockExposure` in every heartbeat and alerts at start.
2. **Host kernel ≥ Ubuntu 6.8.0-98.** This fixes every GUP path, including teardown races 0005 can't cover from userspace.
   - **Cost:** a reboot per host, which also clears the existing zombies.
   - **Caution:** the host kernel decides the staged guest kernel (the 2026-10-15 redfox 6.8.0-100 incident). Set `placement.unreported_guest_kernel` (#1591) and restage deliberately.
3. **`no-kvmapf` on the guest cmdline** (new boots only). The fault then happens in the vCPU thread, which a kill can interrupt. That turns a permanent zombie into a guest hang that ends at the next stop, so the hang still happens. Not recommended.
4. **Dense prefault (drop 0004) or `prefault=on`.** No missing pages at close, but every resumed VM becomes fully resident (283 GiB vs 41 GiB on node-4 before 0004) or resumes seconds slower. Rejected.

#1603 bounds `killCHAndWait` to 60 s after SIGKILL and records survivors. That stops the agent from blocking on a zombie but can't prevent one. 0005 removes the cause.
