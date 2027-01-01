# Visit-free Apps guest work

`apps.idle_guest_continuity` uses the existing Apps adapter. It requires Apps
already enabled for its organization, runs only against exact HTTPS Development
or a loopback local API, and never changes flags or grants. A 404 is a **Skip**,
not physical proof. Do not use `apps_on()` against shared Dev for this check.

Use a private `GIGA_TARGETS` JSON file (credentials in `key_file` or `key_env`):

```sh
python3 verify/giga/giga.py run --target rig \
  --check apps.idle_guest_continuity --parallel 1 --out /private/path/idle.jsonl
python3 -m unittest discover -s verify/giga -p test_apps_idle.py -v
```

The check reserves four sandbox slots before creating its two `pdev-idle-*`
Apps (including transient image-build VMs), CPU 1 / RAM 512 MB each. It creates
null always-on and one-minute Apps, exercises PATCH 0 and rejected
-1/1441/1.5/string TTLs, and launches a bounded `setsid nohup` timestamp writer
in the always-on guest. Foreground exec returns before observation; keeping
an exec in flight would refresh activity every 30 seconds and invalidate proof.

During at least 90 seconds, only App and sandbox metadata GETs are allowed.
No App HTTP visit, guest exec/file read, or sandbox metrics polling happens.
The always-on VM and release identity, start time, requested policy and effective
policy must remain unchanged. The one-minute control cannot stop immediately
or wake without a visit. Afterwards, the original guest process/boot marker
and timestamp coverage must show continuous work, then one visit must wake
the stopped control. Cleanup verifies owned App disappearance and recorded
VM/template retirement. This API cleanup is not by itself physical reclamation.

## Physical local receipt — 2026-12-21

Product source: `2aa474f090c8ca86772d228073a489b6fc376581` (main). Only the
check/tests changed; the source-built API image, host and guest came from that
product commit. An isolated Ubuntu 24.04 KVM VM hosted actual Cloud Hypervisor
guests, with the source Compose API/Postgres/SeaweedFS on the enclosing sandbox.
The host installer ran **inside the disposable VM**, never on a shared host.
Synthetic local account and local Apps grants only; shared Dev stayed unchanged.

Disposable-host calibration: the installer reserves 8 GiB hugepages by default,
which starved its 4 GiB VM after reboot. Its private sysctl was reduced to 512
2-MiB pages. Its local disk grew from 30 to 75 GiB to satisfy the scheduler's
conservative disk admission. A used bootstrap token after an interrupted boot
required revoking only this run's stale local host record and re-enrolling.
None of these fixture settings changed repository defaults or any shared lane.

Successful command:

```sh
GIGA_TARGETS=/workspace/idle-rig/targets.json \
  python3 verify/giga/giga.py run --target rig \
  --check apps.idle_guest_continuity --parallel 1 \
  --out /workspace/evidence/local-fixed-idle.jsonl
```

Observed, not simulated:

- Run `20261221T214543-a478d2`: **1 pass, 0 fail, 0 error, 0 skip**, 121.7 s
  total, **90.5 s** visit-free observation, zero rate limits.
- Always-on VM `sbx_01MAD92TCXPNC36B2AAE06AAPV` remained running with original
  start `21:45:52.443Z`; last activity stayed `21:46:09.370178Z` until the final
  witness read. The check verified the original detached marker plus advancing
  guest timestamps covering the observation without a gap over eight seconds.
- One-minute VM `sbx_01MAD93477TG47HMV8PF52D8J3` had last activity
  `21:46:10.392952Z`, physically stopped/snapshotted at approximately `21:47:17Z`,
  and the intentional visitor started it at `21:47:41Z`. The actual host logged
  `resumed from stop-snap in 1377ms` at `21:47:42Z`; the HTTP visit returned 200.
- Both App DELETEs returned 200, subsequent App and sandbox GETs returned 404,
  both templates became deprecated. Local DB inventory then had **0 active
  Apps, 0 active sandboxes, 0 active templates**. Host VM directories were empty.
- Shared Dev run `20261221T211905-b036c1`: **0 pass, 1 skip**, Apps HTTP 404,
  no sandbox allocation and no flag/grant mutation.

Preserved failures: the first local run was started before host readiness and
its owned incomplete App was retired. A subsequent real run exposed an
unterminated shell quote (guest exit 2); the launcher was fixed, its shell
syntax got an enduring negative-control test, and the complete physical run
above passed. Offline injected unsolicited-wake and effective-policy-drift
regressions also failed before their oracle fixes and pass after them.

The PR attaches a sanitized recording of a **read-only live observer**, not the
product dashboard: it reads only the disposable local database, never visits
an App, shows running/stopped state and then the actual Giga result/cleanup.
The recording starts near the end of observation; the full 90.5-second interval
is proved by the runner/guest witness, not by an edited or accelerated video.

Evidence retained in the worker session under `/workspace/evidence/`:
`local-fixed-idle.jsonl`, `host-physical-proof.log`, `shell-red.log`,
`reviewer-red.log`, `idle-green.log`, `giga-final.log` and the PR attachments.
No inference about shared Dev availability, Production behavior, under-load
performance, long-term cron scheduling, or all possible idle durations is made.
