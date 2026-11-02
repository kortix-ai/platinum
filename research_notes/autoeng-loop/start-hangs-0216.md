# /start calls that hang to the 5-min timeout, prod, 24 h to 2026-10-16 ~11:20 UTC

Read-only. Source: `host_commands` (`op='sandbox.start'`), CP and host-agent journals.

## Census (host_commands, last 24 h)

| status | commands | lasted ≥ 290 s | user-s in those |
|---|---|---|---|
| done | 17,529 | 0 | 0 |
| failed | 252 | 26 | 9,497 |
| in_progress | 1 | 0 | – |

- Failure messages: `reconcile: in_progress past visibility_timeout, host-agent crash?` ×39. The rest are mostly `guest IP … already reserved on this host` (dozens per box, instant).
- So the hang cost is **~13.1k user-s/day**, not 18.2k. That's 39 timeouts at p50 301 s; 26 of them ran ≥ 290 s, for 9.5k s. The wait budget extrapolated 13 attempts on 2 boxes from a 5.25 h window.

## The hangs (`[reconcile: in_progress past visibility_timeout, host-agent crash?]`, 39 starts, 13,088 user-s/24 h)

| sandbox | host | org | shape | hung starts | user-s | now |
|---|---|---|---|---|---|---|
| sbx_01M4ZAFRJEWHC42B52ADC6QDZY | .124 | org_01KVE121TXMT2H3JW4RAETZ3FV (Kortix) | 4c/8G | 20 (00:08–23:00) | 6,724 | failed-start |
| sbx_01M4YDTYDN7ACVHFRG75CSPSE2 | .126 | same | 4c/8G | 18 (00:21–23:16) | 5,961 | failed-start |
| sbx_01M4Y79G42KVXH6NBE6W9JZX0A | .125 | org_01KVJSRFEQQQK4G1XGXT9SXKPT | 2c/4G | 1 (10-15 12:09) | 404 | deleted |

**Cause 1: 38 of 39 (~12.7k user-s/day), two zombie-stuck boxes.**
- Each box's previous cloud-hypervisor is one of the 8 uffd/async-PF zombies (zombie_vms.sh). The stop's `killCHAndWait` (reaper.go:213) waits for the reap without a bound, so the stop never returns and keeps the per-sandbox lifecycle fence.
- Every later `op=sandbox.start` logs once, then nothing. The .126 journal shows 08:37, 09:08 and 10:43 with no further line. The CP fails each start at the visibility timeout; the client retries every 30–95 min.
- This is a full day of retries (~38/day). The "~14/day" earlier was an undercount, and the budget's 18.2k extrapolated a 5 h window.
- **Coverage:**
  - **#1603 (bounded reap, merged):** turns the hang into a fast failure. It doesn't make the box startable on that host: the zombie still holds its resources.
  - **#1605 (uffd unregister):** prevents new zombies.
  - **#1604 (relocation on capacity):** doesn't apply, because these aren't capacity refusals.
  - **Box by box:** the .124 box has S3 refs (the 08:23 capture, taken just before the guest wedged). The .126 box is disk-only with no S3 refs, so it stays unstartable until .126 is rebooted or its rootfs is moved.

**Cause 2: 1 of 39 (404 s), a start queued behind a long `sandbox.transfer`.**
- .125 timeline:
  1. 10-15 11:09 stop + push; 11:48 `op=sandbox.transfer` (rsync of the 20 GB rootfs).
  2. 12:09 `op=sandbox.start`; the heartbeat logs "NOT reaping … a command is in flight" every 30 s.
  3. 12:32:59 the transfer fails (rsync ENOENT).
  4. The start then runs and **resumes the box at 12:33:06, 23.5 min after the command**, although the CP had failed it at ~5 min.
- So the CP and the host disagree: the CP says failed while the VM runs.
- **Coverage:** none. Small today.

## The other failed starts (24 h)

| cause | starts | boxes | user-s | note |
|---|---|---|---|---|
| guest IP already reserved on this host | 207 | 58 | ~0 (instant) | each is a failed start plus a retry |
| guest IP … is now held | 4 | 3 | ~0 | |
| guest not ready post-resume | 2 | 2 | 119 | .121 |

**#1594 works for guest-IP failures.** Starts that failed with "guest IP already reserved", per 1k starts, before vs after the canary roll at 02:53:

| host | before | after |
|---|---|---|
| **.122 (canary)** | **19.0** | **0.0** (0 of 1,332) |
| .121 | 18.4 | 0.8 |
| .124 | 18.2 | 7.3 |
| .125 | 8.5 | 11.7 |
| .126 | 20.4 | 9.3 |

The full roll should remove ~150–200 failed starts/day.

## Not covered by any PR

1. **A box whose host holds a zombie survivor.**
   - After #1603 its start fails fast, but forever on that host.
   - Proposal: the host-agent reports the survivor in its heartbeat (#1603 already tracks survivors), and the CP marks the box `needs_relocation`.
   - `/start` then relocates it: through S3 when snap refs exist (the existing relocation path), or by a cold boot elsewhere after a `sandbox.transfer` of the rootfs when the stop was disk-only. RAM is already lost, since the guest wedged.
2. **Commands the CP has already timed out still execute on the host** (cause 2).
   - Proposal: when the agent dequeues a command, or acquires its lifecycle fence, it refuses one whose `created_at + visibility_timeout_s` has passed, answering `expired`.
   - While a command waits on a fence held by another op, the agent acks it, extending the visibility, and the CP shows "queued behind <op>" instead of failing it as a crash.
