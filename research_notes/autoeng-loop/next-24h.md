# Next 24 h: rollout sequencing (written 2026-10-17 ~14:40 UTC)

Rule: one change to prod hosts at a time. Each change gets its own measured canary.
Control hosts must not change while a canary is being measured.

1. **2026-10-18 00:17 UTC: train 3 canary at 24 h** (`e4ebc8cd8` on .122 since 00:17).
   - Measure with `prod_effect.py --treated 51.158.248.122 --at '2026-10-17 00:17' --hours 24` for fetch, warm, restore and create.
   - Collect `canary_counts.sh` on every host (`ssh … 'bash -s -- "2026-10-17 00:17"' < canary_counts.sh`).
   - Append one calibration row per PR in the build (trains 1+2+3; `hours: 24`).
   - Gate (ship.py applies it):
     - primary metric CI upper ≤ +2%;
     - secondary metric point ≤ +3% and CI upper ≤ +15%;
     - correctness ≤ the worst control host;
     - the canary build is still the prod head.
   - PASS → full roll of the prod head: `deploy-hosts.yml --ref prod --sha <head> environment=Production`, all hosts.
   - FAIL → no roll; investigate the failing metric.
   - **Result 2026-10-18 00:40 UTC: BLOCKED** (ship.py). Against the fleet build (`--base '2026-10-16 02:54'`):
     - warm −83.2% [−84.0, −78.6];
     - fetch −5.2% [−33.6, +77.6];
     - restore +36.5% [−77.5, +199.1];
     - create +3.8% [−12.5, +29.9];
     - correctness: 0 user-visible failures on .122.
   - Why it is inconclusive:
     - Fetch-resumes fell ~20× on **every** host on 2026-10-17 (canary 1,395 → 56 per day; controls 1,341–2,120 → 61–146). Starts fell ~5×, and local resumes rose from ~33% to 71–89%.
     - The fetch median now rides on the few large fetches left. Per remote GiB the canary fetch got 47% faster (3,865 → 2,062 ms/GiB); the controls also improved, by 30–57%.
     - Restore: the canary's slow-resume p50 is 2,545 ms against 1,745–2,998 on the controls, i.e. within the control range.
     - #1607's sync warm costs p50 1.7 s on 76% of the canary's resumes, and its guest_ready falls to 0.44 s. The net effect is unproven either way.
     - The mix shift is a customer workload change, not our code. Fleet stop-snapshot resumes fell from ~1,900 to ~200 per 2 h between 10-16 10:00 and 12:00 UTC (fast < 800 ms ones: ~1,300 → ~100), before any change of ours that day: the CP deploy came at 19:13 and train 3 at 00:17. On .124 the restoring boxes went from 120 Kortix boxes (`org_01KVE121…`, kortix.com) per 2 h to 19 Kortix + 5 others. Since then the fleet restore p50 flips between ~600 and ~1,700 ms per 2 h. A median DiD on restore cannot pass a +3% rule at this mix in 24 h; it needs 48 h or a per-kind split (local vs fetched).
   - Next: keep .122 soaking and re-measure at 48 h (2026-10-19 00:17), unless the prod head moves first. Another session is promoting main (CVE #1678 CH patch) through staging, so train 4's canary on .122 is the likelier next measurement.
   - **CVE CH roll (other session) landed between the measurements.** ch_only, binary 34667cc23b8a (patches 0001–0006), no agent changes. Flip times (UTC, 2026-10-18):
     - .126 01:53:20, .125 02:17:48, .124 02:41:07, .122 03:04:24, .121 03:28:03, US 23.29.127.142 03:51:56;
     - 45.81.254.124 (fast pool) NOT flipped: unreachable. It is not in prod_effect's host set.
     - VMs started before a flip (51 fleet-wide) keep the old binary until they stop or resume.
     - Since the flips: 1,567 starts, 105 resumes, 0 SIGSYS, 0 csum drops, 0 VM deaths, 0 failed creates.
     - Any DiD window that spans it: `prod_effect.py ... --exclude '2026-10-18 01:53,2026-10-18 04:28'` (last flip + 1 h).
2. **S3 key rotation, first after the fleet roll (SECURITY).** Every prod host and the CP hold an org-admin user API key (Administrators + Billing Administrators). The least-privilege replacement `platinum-prod-hosts-s3` (S3-only, project platinum-prod) is verified; its secret is only at `/etc/platinum/prod-hosts-s3.env` on the CI controller.
   - Steps: canary one host (swap via stdin, restart via deploy-hosts), watch 1 h, roll the fleet, then the CP via dotenvx, then revoke the old key after 24 h with 0 403s. Plan: `s3-key-rotation.md`.
   - A credential swap does not change performance, so it can sit between the fleet roll and the train 4 canary.
3. **After the fleet roll: promote main** (train 4: #1643 S3 hedge, #1649 cold-boot signal, #1651 restart claims, #1654 memory guard, #1656 start admission (flag off), #1657 stdin budget, #1648/#1650 CP halves) through staging, then prod.
   - Promote only when the exact SHA's Dev deploy is green and the smoke passes.
   - Then queue the release gate `release-prod-<sha7>` at priority -1.
   - When it is WIN or NEUTRAL with no gates, canary on .122.
   - #1657 (stdin) is CP-only: it goes live with the prod CP deploy. Re-measure prod 429s (171,989 per 7 days before, 99.3% stdin).
4. **Kernel 6.8.0-124 canary on .125** (plan: `kernel-upgrade-plan.md`). This is the root fix for the zombie and wedged VMs behind 220 silent cold boots per week and 141 timed-out commands.
   - Start only after the train 4 host canary has a clean 24 h, or exclude .125 from train 4's control set.
   - Rollback goes through the Scaleway rescue console. One-shot GRUB is not a rollback: /boot is on md RAID.
   - The host is back only once a create has been verified on it.
5. **Hugepages reclaim** (PR #1659 for new hosts) (8 GiB unused per host): set `vm.nr_hugepages=0` at runtime on the canary first, after it is verified unused.
6. **#1656 start admission:** flip `flags`/app_config on the canary only after the lane proof shows refusals going to ~0 with no state loss. Measure the canary's `/start` 503 share against the control hosts.
7. **#1673 free-page reporting** (flag, default off; twin rating at priority 0). On the lane, freed guest RAM leaves the snapshot: 5.6 GiB → 0.6 GiB, 2nd stop 10.1 → 0.75 s, remote resume 1,883 → 843 ms, 16/16 state checks. Rollout: flag on for the canary only, after train 4 (one change at a time). Measure stop and fetch DiD for 24 h, then the fleet.
8. **#1605 CH patch 0005:** blocked by the owner's guardrail. Not merged, not rolled.

Eval and bench meanwhile: the load plans run on the twin and the lane, and the Dev regression timer runs per deploy. The prod synthetic runs every 15 min (pulse) and hourly (journey).

## 2026-10-18 06:13 UTC: train 4 canary on .122
- Build: prod head `62b3e0c7e` (trains 1–4: adds #1605 #1643 #1649 #1651 #1654 #1662 #1664 on top of e4ebc8cd8). Release rating `release-prod-62b3e0c`: **WIN +60.3%**, e-value 242, 0 gates, giga_failed [].
- Rolled with deploy-hosts hosts=51.158.248.122, ch=none (run d51be270, success 06:13). .122 reports `git:62b3e0c7e288`, CH still 34667cc23b8a (0001–0006), 0 panics.
- #1605 (CH 0005 seccomp) is in this build: merged by the other session after its proof. Dev CH round passed (3 hosts × 8 local + 6 remote, 0 SIGSYS), and the prod CH fleet roll showed 0 SIGSYS / 0 VM deaths.
- The train 3 48 h re-measure is superseded: .122 no longer runs e4ebc8cd8.
- Gate at **2026-10-19 06:14 UTC**: fetch/warm/restore/create DiD with `--exclude '2026-10-18 01:53,2026-10-18 04:28'` (ship.py adds it), plus canary_counts on all hosts.

## 2026-10-18 ~14:30 UTC: train 4 canary superseded by an urgent prod CP fix
- Another session promoted `f16ca051e` to prod (CP deploy only, no host roll). One org's stdin flood wrote an audit row per keystroke: 199.8 rows/s, 96% of all audit writes. The prod DB went I/O-bound, and every org saw 503s, 60–70 s creates and 502s.
- Effect: the prod head moves past `62b3e0c7e`, so the .122 canary (62b3e0c, since 06:12) can no longer be full-rolled; deploy-hosts rolls only a ref's head.
- Plan, once that session confirms prod is green:
  1. Queue `release-prod-f16ca05` at priority -1.
  2. If it rates WIN or NEUTRAL with 0 gates, canary .122 with f16ca051e.
  3. Measure 24 h, excluding the CVE CH window. Then do the full roll under the same gate.
- The CP deploy also brings #1690, #1694 (migration 0142), #1695, #1696, #1699 (flag off) and #1702 to prod. Measure each read-only, 24 h before vs after.
- **14:46:20 UTC: prod CP on `f16ca051e7a6`.** US swapped first (45 s), then EU (73 s); smoke passed. Migrations 0141 (volume_directory) and 0142 (sandbox_spawn_admissions) are in the journal. stdin audit dropped 199.8 → 0.04 rows/s.
  - CP wins now live, to measure 24 h before/after from 14:46: #1690 stream loss, #1694 in-flight cap, #1702 CPU per request, #1695 / #1696 / #1697.
  - `release-prod-f16ca05` queued at priority -1, then canary .122.
- **~15:40 UTC: another urgent CP-only promote is coming,** main `6fe4feb4d` with #1712. The folded stdin calls skipped audit(), so auditSafetyNet wrote an unaudited_mutation row per call: ~10k rows/min from one org since 14:50Z.
  - The promote also carries #1703 (shaper, host-side, inert without a host roll and the env), #1707, #1711, and #1708 (vol sequencer, inert; migration 0143 ADD COLUMN with a default).
  - Host code f16ca05..6fe4feb4d differs: the new `volseq` package and #1703's unit/script. So `release-prod-f16ca05` (running) cannot gate a canary of the new head.
  - It finishes (~16:55) and the twin is restored. Then `release-prod-<new head>` is queued at priority -1, and the canary uses that.
  - #1716 (invm-agent: /exec closed pipe read ends after its 1 s drain, so a setsid'd child that later wrote stdout was SIGPIPE-killed) should be in that promote if it merges in time; otherwise it rides the next train.
  - The 24 h after-windows for the CP-win measurements from 14:46 now overlap this second CP deploy. Measure each fix against the deploy that first carried it, and note the overlap.
- **Plan change 16:0x UTC:** the other session promotes exactly `c48504921` (#1712); #1709 had superseded 6fe4feb4d. Prod delta vs f16ca05: #1703, #1707, #1711, #1712. No migration, no vol code.
  - `hosts/` is identical f16ca05..c48504921; only infra/egress-shape (inert without the env) differs.
  - So `release-prod-f16ca05` gates a .122 canary of `c48504921`.
  - #1716 (invm-agent) is merged (8e7d001d) for the next train.
- **Guest fixes need a template rebuild to reach sandboxes.**
  - Why: `PT_PLATFORM_AGENT` is unset on prod and Dev, so guests run the invm-agent / pt-init their template was built with.
  - What is waiting on it: #1716 (setsid child SIGPIPE), #1633 (Ctrl-C, HOME), and every other guest-side fix.
  - New step after each host train's full roll: rebuild the platform base templates (pt-base and friends) as their own staged change. Rebuild one template first and verify a fresh sandbox (setsid tick repro, Ctrl-C, HOME, giga guest checks), then the rest. Never inside a canary window.
  - This changes what every new prod sandbox boots, so it needs **owner sign-off**.
- **Correction (the other session, 17:4x UTC):** a host roll *does* reach new **default-template** sandboxes. Those run the host's current `/var/platinum/data/builds/invm-agent`; on prod, a fresh default sandbox matches .126's file (a34bbe8d…). Only **named** templates (customer and pt-* built earlier) keep their build-time agent until rebuilt, so the rebuild step applies to those alone.
  - #1716 proven on Dev outside the red pipeline, with invm-agent 8fc36554 on all 3 Dev hosts at 17:41Z (backup `.prev-20261018T174145Z`): the setsid writer survives (progress=19), where the old agent died at its first write.
