# Post-rollout error sweep — 2026-09-27

Observation window: **11:15:08–15:08:31 UTC**, Production release
`9e5d56bdb749becc509198f6432906dd2cbb978c`. Fix candidate:
[PR #1298](https://github.com/kortix-ai/platinum/pull/1298).

## Census

The database recorded 75 completed host CAS GCs, 992 archives, 641 backups,
1,732 starts, 1,844 stops, 612 unarchives and 25 context builds. Six start
commands failed, all refusing a reused guest IP. All six subsequently completed
a stateful start on another host, 3m43s–4m41s later. A later read found no
pending/in-progress command older than 30 minutes.

Structured host events contained one snapshot-epoch mismatch, one duplicate-IP
heal, six relocation warnings and seven benign-command warnings. These are
command/event counts, not a claim about every HTTP request or external log sink.
Better Stack read access remains unavailable in this session.

## Confirmed lifecycle defects and fixes

### Old archive completion settled a new archive claim

Sandbox `sbx_01M36N1BKRZC036YK9FZW0WWP7` stopped on `.126` at 11:46:46.
Its new archive command was created at 11:46:47.373 and finished at 11:49:11.453.
The CP logged the archive request and a stuck-transition reconciliation at
11:46:47. Before the upload finished, another host began unarchive at 11:47:12.
At 11:47:56 the start reported capture `cmd_01M36N7TRM24GA54F6MBNQDFBJ`, while
the current stop was `cmd_01M3HB0QR4EQD3WXF957XD5GM8`.

Archive producers committed `state=archiving` separately from the command INSERT.
During that gap, reconciliation could see the prior terminal archive command and
the prior object pointer and declare the new archive finished. The public archive
route also lacked a state/placement compare-and-set after reading the row.

Fix: one transaction claims the stopped row and publishes its size-aware archive
command for every producer. Wake occurs after commit. Reconciliation requires the
current host and claim timestamp; archive completion additionally requires the
latest command and the still-archiving state. Real PostgreSQL tests block command
insertion while running the actual reconciler, inject insertion failure, race
admissions, and exercise stale/current completions.

### Duplicate-IP detector stopped an uninvolved running neighbour

At 13:26:22 sandbox `sbx_01M36RQ1H0B3ZM00P5E7M2EFA7` began fetching its snapshot
onto `.125`; its row was still `starting` on `.124` with the retained guest IP.
At 13:26:23 the detector counted it as live and stopped
`sbx_01M3GH5V1SVDYAM28HV1AQHT6C` on `.124`. The moving sandbox started on `.125`
at 13:26:30. It never constituted a second running guest on the source network.

Fix: detect confirmed running rows, lock/re-read the participants and atomically
publish a stop only if the collision still exists. The event says a stop was
queued rather than falsely declaring it completed. Tests cover the incident,
real running collisions, idempotency and a peer stopping while detection waits.

### Archived starts skipped guest-IP-aware placement

The six refusals followed unarchive onto the original host. The stopped-resume
branch already detects occupied addresses and uses `scheduleAvoidingGuestIp`;
the archive branch only checked source health. Fix: archive restoration also
checks active occupants and previous explicit refusals, uses compatible S3/IP-aware
placement, and returns retryable `relocation_unavailable` if it cannot leave a
proven conflict. Tests check source and alternate conflicts, unchanged neighbour,
CPU-family/S3 constraints and capacity booking.

## Disk and VM findings

At approximately 15:10 UTC data-volume usage was `.121` 80.98%, `.124` 82.94%,
`.125` 63.48%, `.122` 54.78%, `.126` 80.79%. All five agents/edges were active
with data-volume Podman graphroot and staging. Prefetch pauses were observed on
the pressured hosts; `.125` and `.122` resumed below the 75% low-water mark.
This is working reclamation/hysteresis, not proof that disk growth is eliminated.

Three alarming `force-terminated wedged CH` messages on `.125` were correlated
with explicit `sandbox.delete` commands and simultaneous stale-heartbeat reaping
(13:57:26, 13:57:56, 15:03:16). Each guest had booted successfully seconds earlier.
They are teardown races/misleading wording, not evidence of unexplained VM loss.

The previously repaired inode-corruption incident remains without a proven
original cause. Integrity refusal and successful subsequent repair/backup are
established in the earlier incident report; this sweep found no new failed backup.

## CP memory investigation — still open in #1297

The serving process at 15:08 was PID 2291495, zero restarts, cgroup current
442,736,640 bytes and peak 764,055,552 bytes. It has not yet run the next daily
global S3 sweep. Host-local GC success is a different operation.

The old process at 10:37 held 9,337,171 strings after forced collection, with
1.75 GiB extra memory and idle request-body budgets. The 10:38 kernel OOM is
proven; its final allocating stack is not. The 07:16 completed snapshot predates
the large string population and cannot identify its final retainers.

A bounded synthetic replay ran on Development with **Bun 1.4.2**, in separate
transient units capped at **768 MiB, 50% CPU, 120 seconds, no swap**. A loopback
fixture served 300,000 S3 LIST entries; no production objects or credentials were
used. Each process forced GC after each 100,000 entries, then generated and
serialized a heap snapshot only inside that isolated unit:

| Replay | Retained strings before snapshot | cgroup before | cgroup peak after snapshot |
| --- | ---: | ---: | ---: |
| Discard listed entries | 4,599 | 28,160,000 B | 30,294,016 B |
| Retain keys/sizes/mtimes like sweep | 303,599 | 75,825,152 B | 200,564,736 B |

The retained replay produced a 15,001,443-byte JSON snapshot. This demonstrates
orphan-key retention and substantial synchronous snapshot amplification on the
deployed runtime; it does **not** prove either caused the final Production OOM.
Do not extrapolate these numbers into a guaranteed production memory bound.

Next memory work: bounded orphan planning (without weakening the complete-LIST
fail-closed rule), explicit phase/count telemetry and a bounded diagnostic policy
before taking snapshots on a serving process. Repeat under an isolated runtime
with production-like key distributions. No live unbounded snapshot was requested.

## Verification and release receipts

- Initial PR CI run `36328433914`: all test jobs passed; the injected archive
  insertion race and duplicate-IP lock race executed against PostgreSQL.
- Local verification is limited to lightweight syntax/contract checks.
- Baseline live run `qa-archive-generation-1790522561596` on the previous
  Development release reproduced the public admission race: epoch 1 preserved
  its bytes; epoch 2 accepted **three of four concurrent archive requests**.
  The exactly-one-winner assertion remained red. Both guests were deleted and
  the temporary QA key revoked. An earlier fixture attempt requested less RAM
  than `qa-recorder` requires; the shell-only suite now uses `pt-base` instead.
- `verify/archive-generation-e2e.ts` is the Development-only live check: three
  distinct archive epochs with random-byte checksums, concurrent archive requests,
  start-during-upload and a continuously running neighbour; cleanup is asserted.
- Final CI, exact-SHA deployments, promotions and live results are recorded in
  the PR release receipt after verification. Branch state alone is not deployment
  proof.

Further read-only census: no kernel OOM, hardware-error, I/O-error, filesystem
corruption or NVMe-reset matches appeared on the CP or any of the five hosts
after 11:15:08 UTC. A separate `.122` kernel read since September 26 also found
none; this does not identify the earlier guest inode fault's cause. Four dormant
`failed-start` rows predate this rollout: two have archive/descriptor pointers
(one also a successful backup), two have no recorded off-host recovery source.
They were not automatically restored or overwritten.

## Released and independently verified

PR #1298 merged at `c772f373ca47cc72cfcb7d0a0acc2b657fb893a7`.
`main`, `staging`, and `prod` all read back at that SHA. The release completed
at **16:00:29 UTC**; Production's new regional/global leader acquired its leases
at **15:59:20 UTC**.

| Lane | Promotion | Exact-SHA deployment |
| --- | --- | --- |
| Development | main merge | [36329946790](https://github.com/kortix-ai/platinum/actions/runs/36329946790) |
| Staging | [36330598034](https://github.com/kortix-ai/platinum/actions/runs/36330598034) | [36330611280](https://github.com/kortix-ai/platinum/actions/runs/36330611280) |
| Production | [36331117235](https://github.com/kortix-ai/platinum/actions/runs/36331117235) | [36331136900](https://github.com/kortix-ai/platinum/actions/runs/36331136900) |

All lanes passed exact-version, public health, manifest, unauthenticated gate,
authenticated list and TLS checks. Development's first attempt stopped before
rollout on a Next.js tarball extraction failure; its failed-jobs retry passed.
The Production promotion workflow's own head is the prior `prod` SHA because
it was dispatched from that ref; its downstream deployment and serving CP are
the candidate above. No web or routing change was part of this release.

Live Development run `qa-archive-generation-1790523674348` passed **6/6 checks**:
three distinct archive epochs, one admitted archive each, observed upload/start
overlap, latest marker/checksum, neighbour continuity, and cleanup. Independent
database readback confirms both guests are deleted and no unrevoked
`qa-postroll-20260927` credential remains. Staging has no sandbox hosts, so this
runtime proof is Development evidence.

Post-cutover census, **15:59:20–16:38:07 UTC**: 170 completed archives, 102
backups, 283 starts, 309 stops, 90 unarchives, 30 fetch-snap operations and 21
creates; **zero failed host commands** and zero pending/in-progress commands
older than 30 minutes. Serving-CP request logs attribute **43,828 responses and
one 5xx**, an exec 504; the HTTP follow-up remains open in #1299.

All five Production agents/edges are active with zero restarts and host build
`git:9e5d56bdb749` (the new release is CP-only). Privileged kernel reads found
no post-cutover OOM, hardware/I/O/filesystem-corruption or NVMe-reset matches.
At 16:06 UTC CP PID 2301134 had zero restarts and cgroup current/peak of
259,399,680/332,644,352 bytes. This has not proved the next daily global S3
sweep safe, and #1297 remains open. The old inode cause and four dormant
failed-start rows also remain unresolved.

Release receipt: [PR comment](https://github.com/kortix-ai/platinum/pull/1298#issuecomment-5857749947).
HTTP addendum: [#1299](https://github.com/kortix-ai/platinum/issues/1299#issuecomment-5857756182).
US follow-on: [current preflight](us-east-preflight-2026-09-27.md).
