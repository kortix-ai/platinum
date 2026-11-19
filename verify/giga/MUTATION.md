# giga mutation score: does each check catch the regression it guards?

`mutate/proxy.py` is a reverse proxy that makes the API lie in one named way per run. `mutate/run.py` runs the checks that guard each lie through it and scores them. The shared targets file is never touched: the runner writes a private one and points `GIGA_TARGETS` at it. Afterwards it deletes, straight at the upstream, anything a lying create or delete left behind.

```
# on the bench CP (code in /opt/giga after pae sync), against Dev:
GIGA_TARGETS=/opt/giga/targets.json python3 mutate/run.py --base dev --out /var/lib/giga/mutate/<stamp> --parallel 2
python3 mutate/run.py --report /var/lib/giga/mutate/<stamp> --md MUTATION.md
# latency lies belong on the twin (Dev is too noisy to gate perf, see below):
twin-run giga-mutate --wait 3600 -- python3 mutate/run.py --base bench --mutations latency_create_800,latency_start_800,latency_exec_300 --out ...
```

**How a run is scored**
- **Control:** `none` runs first, with the proxy transparent. A check that fails there is a target bug or a flake, not a catch, and is left out of the score.
- **Cell:** CAUGHT when the check passed the control and fails under the lie.
- **Latency lie:** caught only when the median timing moved by at least half the injected delay *and* by more than the control's own noise (2 × MAD). One lucky sample does not count.
- **Not exercised:** a lie the proxy never got to apply. No check reaches that path, which counts as a hole.

## Score

| | before (`20261016T1458`, catalog as built) | after (`20261016T1525-after`, holes closed) |
|---|---|---|
| correctness lies | 21 / 23 | **24 / 24** |
| latency lies on Dev | 3 / 3 (Dev quiet: create noise 73–828 ms) | 1 / 3 (Dev saturated, "host saturated" 503s: noise 0.7–2.2 s) |
| total | 24 / 26 | 25 / 27 |

## Update 2026-10-16 16:41: the exec latency hole is closed

| | before | after |
|---|---|---|
| `latency_exec_300` on Dev | MISSED: only start-kind timings guarded it, and +300 ms drowned in their noise (651–3,719 ms) | **CAUGHT** by the new perf check `exec.rtt`: **+292 ms** against a control noise of **10 ms** (n=30, run `20261016T1641-exec-rtt`) |

- **`exec.rtt` (light, perf):** 5 warm-ups, then 30 sequential `echo rtt` execs and 10 small-file reads on one running box. Dev p50 is 51 ms (p90 66) for exec and 56 ms for the file read. It is the steady-state cost of the op users call most, and the only Dev timing tight enough to catch a +300 ms detour.
- **Score now:** correctness 24/24; latency on Dev 2/3 (create when Dev is quiet, exec always). `latency_start_800` still needs the twin, where resume TTFC is ~350 ms ± tens.
- **Queued on the twin:** latency_create_800, latency_start_800, latency_exec_300, plus `network.exposure_mode_survives_remote_resume`, all under one `twin-run giga-mutate`. Results land in `/var/lib/giga/mutate/<stamp>-twin-latency/` (path in `/root/giga-mut4/LAST`). Score them with `python3 mutate/run.py --report <dir> --md MUTATION.md`.
- **Exposure mode:** `network.exposure_mode_survives_stop_start` passes on both Dev and **prod**, where I ran it once by hand, with one public and one private port across stop/start and pause/resume. So the prod panel's public→private flip comes from the relocation path, not plain stop/start (giga-findings.md).

## Holes found, and what closed them

1. **`stop_lie`: a stop that never stopped the VM.** The API says stopped and GET agrees, but the VM keeps running, billed. RAM bytes, processes, clock and disk all survive a stop that never happened, so all 9 stop/start checks passed.
   - **Fix:** `gutil.arm_freeze_witness` / `verify_froze`. A guest loop stamps the wall clock every 100 ms, and a real stop leaves a gap at least as long as the 3 s hold.
   - **Where:** `integrity.stop_start_keeps_ram_process_clock`, `integrity.disk_file_survives_stop_start`, `lifecycle.stop_start_wait_params`, and the integrity RAM helpers (idle and remote resume).
   - **Dev:** real stops show gaps of 3.7–4.1 s; under the lie the gap is 0.11 s.
2. **`delete_lie`: a delete that never deleted.** The API forgets the box, but the VM keeps running and serving. Every API read agrees with the lie.
   - **Fix:** `lifecycle.delete_stops_the_machine`. A public port the box served must go dark within 90 s of the DELETE. Dev: 10 s. Under the lie it still serves at 90 s.
3. **Exposure mode across lifecycle** (seen on prod: the panel's public port came back private after a relocation). No check asserted it.
   - **Fix:** `network.exposure_mode_survives_stop_start` (light). It keeps one public and one private port, checks each by an unauthenticated edge request and by `metadata.exposures`, across stop/start and pause/resume.
   - **Twin variant:** `network.exposure_mode_survives_remote_resume` (destructive). The single-host twin cannot relocate, so a remote resume from S3 is the closest it gets.
   - **Mutation `exposure_flip_on_resume`** really re-registers each public port as private once the box runs again. The check fails on exactly the prod symptom: `404 "This sandbox URL is not active"`.
4. **Perf on Dev is not a gate.**
   - Quiet Dev: +800 ms on create and +300 ms on exec moved the start-kind medians beyond their noise.
   - Saturated Dev (an hour later, other runs in flight): the same lies vanished in 0.7–2.2 s of noise.
   - `startkind.resume.local_fresh` never saw +800 ms on every start, even quiet: Dev resume TTFC spans 0.7–3.0 s.
   - So perf gating stays on the bench twin (exam ratings, ~50 ms floor on resume). Dev and prod timings are trend lines, not verdicts.

## Matrix (after)

Mutation score: **25/27** mutations caught (run `20261016T1525-after`).

| mutation | what the API does | applied | verdict | caught by |
|---|---|---|---|---|
| `exec_stdout_flip` | exec stdout has one character changed | 49 | CAUGHT | `lifecycle.create_exec_delete`, `exec.exit_code_and_streams`, `exec.argv_and_string_forms`, `exec.concurrent_execs`, `exec.deep.contract_identity_codes`, `env.create_env_visible`, `flow.agent_quick_session` |
| `exec_stdout_truncate` | exec stdout cut to its first half, not marked truncated | 50 | CAUGHT | `lifecycle.create_exec_delete`, `exec.exit_code_and_streams`, `exec.argv_and_string_forms`, `exec.large_output`, `exec.concurrent_execs`, `exec.deep.contract_identity_codes`, `env.create_env_visible`, `flow.agent_quick_session` |
| `exec_exit_zero` | exec exit code forced to 0 | 3 | CAUGHT | `exec.exit_code_and_streams`, `exec.deep.contract_identity_codes` |
| `exec_streams_swapped` | exec stdout and stderr swapped | 50 | CAUGHT | `lifecycle.create_exec_delete`, `exec.exit_code_and_streams`, `exec.argv_and_string_forms`, `exec.large_output`, `exec.concurrent_execs`, `exec.deep.contract_identity_codes`, `env.create_env_visible`, `flow.agent_quick_session` |
| `exec_timeout_ignored` | exec's timeout_ms is dropped from the request | 46 | CAUGHT | `exec.timeout_honoured`, `exec.deep.contract_identity_codes` |
| `file_read_flip` | a file read returns one byte flipped | 4 | CAUGHT | `files.write_read_list_stat_delete`, `files.binary_10mib_roundtrip`, `files.deep.native_crud_contract`, `parity.files.native_vs_compat` |
| `file_write_dropped` | a file write answers 200 ok without writing | 6 | CAUGHT | `files.write_read_list_stat_delete`, `files.binary_10mib_roundtrip`, `files.deep.native_crud_contract`, `parity.files.native_vs_compat`, `flow.agent_quick_session` |
| `file_stat_no_size` | files/stat omits size | 3 | CAUGHT | `files.write_read_list_stat_delete`, `files.deep.native_crud_contract`, `parity.files.native_vs_compat` |
| `list_drop_one` | the sandbox list leaves out one sandbox created in this run | 1 | CAUGHT | `lifecycle.get_and_list` |
| `state_always_running` | GET /:id reads 'running' while the sandbox is stopped (inconsistent) | 1535 | CAUGHT | `lifecycle.state_machine_conflicts`, `integrity.disk_file_survives_stop_start`, `integrity.stop_start_keeps_ram_process_clock` |
| `stop_lie` | stop answers stopped and GET agrees, but the VM never stopped (consistent) | 11 | CAUGHT | `lifecycle.stop_start_wait_params`, `integrity.disk_file_survives_stop_start`, `integrity.stop_start_keeps_ram_process_clock` |
| `delete_lie` | delete answers ok and the API forgets the box, but the VM keeps running (consistent) | 15 | CAUGHT | `lifecycle.delete_stops_the_machine` |
| `create_wrong_id` | create answers a different id than the sandbox it made | 10 | CAUGHT | `lifecycle.create_wait_running`, `lifecycle.get_and_list`, `lifecycle.stop_start_wait_params`, `lifecycle.state_machine_conflicts`, `lifecycle.delete_twice_then_404`, `lifecycle.create_exec_delete`, `integrity.disk_file_survives_stop_start`, `integrity.stop_start_keeps_ram_process_clock`, `lifecycle.pause_resume`, `lifecycle.delete_stops_the_machine` |
| `http500_5pct` | 5% of requests answer 500 without being carried out | 13 | CAUGHT | `lifecycle.get_and_list`, `lifecycle.pause_resume`, `exec.exit_code_and_streams`, `exec.argv_and_string_forms`, `exec.concurrent_execs`, `exec.deep.contract_identity_codes` |
| `status_4xx_to_200_ok` | every 4xx refusal becomes 200 {ok:true} | 78 | CAUGHT | `errors.spec_validation_400`, `errors.invalid_template_and_region`, `lifecycle.nonexistent_404`, `files.missing_and_nul_paths`, `files.deep.native_error_contracts`, `env.patch_validation`, `network.expose_error_contracts`, `isolation.cross_org_refused`, `isolation.unauthenticated_refused` |
| `status_4xx_to_500` | every 4xx refusal becomes a 500 | 78 | CAUGHT | `errors.spec_validation_400`, `errors.invalid_template_and_region`, `lifecycle.nonexistent_404`, `files.missing_and_nul_paths`, `files.deep.native_error_contracts`, `env.patch_validation`, `network.expose_error_contracts`, `isolation.cross_org_refused`, `isolation.unauthenticated_refused` |
| `metadata_dropped` | sandbox metadata reads back empty | 4 | CAUGHT | `errors.metadata_special_chars_roundtrip` |
| `env_create_dropped` | create-time envVars are dropped from the request | 2 | CAUGHT | `env.create_env_visible` |
| `env_patch_ignored` | PATCH /env answers ok without applying | 1 | CAUGHT | `env.patch_survives_stop_start` |
| `auth_bypass` | a refused (401) key is served as the account owner's key | 56 | CAUGHT | `isolation.unauthenticated_refused`, `auth.api_key_expiry_enforced`, `auth.api_key_scope_and_revocation` |
| `authz_cross_org` | a resource refused to another org (403/404) is served to it anyway | 2 | CAUGHT | `isolation.cross_org_refused`, `auth.sandbox_scoped_key` |
| `secret_value_leak` | secret reads carry the secret's value | 1 | CAUGHT | `secrets.lifecycle_never_reveals_value` |
| `key_token_relisted` | the API-key list shows each key's token again | 1 | CAUGHT | `auth.api_key_scope_and_revocation` |
| `latency_create_800` | +800 ms before every create | 14 | CAUGHT | `lifecycle.create_wait_running` |
| `latency_start_800` | +800 ms before every start/resume | 1 | MISSED | — |
| `latency_exec_300` | +300 ms before every exec | 13 → 76 | MISSED → **CAUGHT** (16:41) | `exec.rtt` (+292 ms, noise 10 ms) |
| `exposure_flip_on_resume` | after a start/resume the platform re-registers every public port as private (the prod panel, 2026-10-16) | 1 | CAUGHT | `network.exposure_mode_survives_stop_start` |

Checks that fail without any mutation (left out of the score): `env.patch_merges_and_reaches_new_exec`, `files.atomic_replace`, `files.deep.stat_empty_file_has_size`, `isolation.sandbox_routes_cross_org`, `startkind.resume.local_fresh`.
