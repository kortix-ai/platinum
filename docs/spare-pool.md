# Booted spares: a create that adopts a running VM

Status: proposal, 2026-10-31. Nothing here is built yet.

## Why

A create spends most of its time booting a guest that is the same for every create of that template and shape. Prod,
2026-10-31, after the control-plane fix (status window, `host_commands` created → finished):

| part of a create | p50 |
|---|---|
| spawn transaction (5 database round trips at ~17 ms, Paris → Frankfurt) | 91 ms |
| VM start: rootfs clone 12, TAP 11, CH start 29, CA, materialize | ~74 ms |
| guest boot to agent ready (ptg2 kernel) | ~400–470 ms |
| completion report → `finished_at` | ~31 ms |
| **total** | **~666 ms** |

The mix is concentrated (last 24 h of creates):

| template | shape (vCPU / GiB) | share |
|---|---|---|
| `inline-94b268cbc0d86c5d` (one org) | 1 / 1 | 31.5% |
| `vulcan-runner-2404-…` | 2 / 8 | 17.9% |
| `vulcan-runner-2404-…` | 4 / 16 | 17.8% |
| `vulcan-runner-2404-…` | 4 / 8 | 7.0% |
| `vulcan-warm-…` (three shapes) | | ~8% |

Six (template, shape) pairs cover ~80% of creates. A host that already has one of those guests booted and idle can
hand it over in the time it takes to record the sandbox and push its configuration: an estimated **~150–200 ms**
create, against ~666 ms today.

## What a spare is

- **Identity:** a VM booted by the host from a template at a fixed (cpu, ram, disk). Its sandbox id (`sbx_…`) is
  minted by the control plane when the spare is ordered. The jail, TAP, IP, MAC, vsock cid and CH scope therefore
  already carry the id the sandbox will have, and nothing is renamed at claim. `pt-vm-<sandbox>-<ns>` (chscope.go)
  stays exact.
- **Guest state:** booted to agent-ready with the template's own pt-init, but **without starting the template's
  app**. pt-init sees `pt_spare=1` on the cmdline and waits for the agent's `spare_release` before it launches
  `/sbin/pt-app`. An app that reads its configuration at start (a CI runner's registration token) must never run
  with a spare's empty environment.
- **Accounting:** no `sandboxes` row and no billing watermark until claimed. The host counts its RAM and CPU against
  the allocation like any VM, so placement never oversells.

## Claim

1. **Placement:** the spawn transaction finds a host with a ready spare for (template id, cpu, ram, disk) and takes
   it in the same statement that reserves capacity. A `host_spares` row moves from `ready` to `claimed` with
   `FOR UPDATE SKIP LOCKED`, so two creates never take one spare.
2. **The row:** the sandbox row is inserted with the spare's id, host, IP and cid. The command is
   `sandbox.adopt_spare` instead of `sandbox.create`. Everything else in the transaction is unchanged.
3. **The host adopts** (estimated 20–50 ms):
   - writes the env through the guest (`writeGuestEnv`, the path `restoreClone` already uses);
   - adds the ssh keys;
   - applies the egress policy to the existing TAP (`applyEgressPolicyToTap`);
   - meters the TAP;
   - sends `spare_release`, so pt-init starts the app;
   - reports done.
4. **Refill:** the host boots a replacement in the background, off the create path.

Anything a spare cannot honour falls back to the ordinary cold create, decided in the spawn transaction:
- volumes or mounts;
- secrets bindings;
- a GPU;
- a pinned host;
- a disk size other than the spare's;
- a template version newer than the spare.

## Correctness

| concern | rule |
|---|---|
| Template rebuilt | Spares are keyed by template **id**, never name. A new build makes the old spares unclaimable, and the host retires them. |
| Stale guest | A spare older than `spares.max_age_min` (default 30) is retired. A claim also checks the agent is answering, and falls back to cold if it is not. |
| Clock | The guest has been running, not frozen. A clock sync at adopt still runs (it is cheap). |
| Machine identity | pt-init generates `/etc/machine-id`, hostname and host keys at the spare's own boot, so they are unique per spare. |
| Env before app | The app starts only after `spare_release`, and the env file is written before it. A spare cannot leak another sandbox's env: it never had one. |
| Network | The IP and TAP belong to the spare from boot. The egress policy is installed before `spare_release`, while the app is not running yet. |
| Capacity | Spares hold real host RAM. Their count per host is capped (`spares.max_per_host`), and their resident memory (~17% of declared at boot) counts in `host_ram_refuse_pct`. |
| Host loss | A lost host's spares are only `host_spares` rows. No customer data, no sandbox rows. |
| Billing | Starts at the claim's commit, like any create. |

## Cost

Fleet-wide, 2 spares per hot pair per host:
- **Memory:** 6 pairs × 2 × 5 EU hosts × ~1.5 GiB resident ≈ 90 GiB, about 1.5% of EU host RAM.
- **CPU:** idle guests, plus one extra boot per claim, which is the boot the create would have paid anyway.

## Build order

1. pt-init `pt_spare` hold, and agent `spare_release`. Template-side; ships with the next template builds.
2. Host spare manager: boot, hold, retire, refill, report spares in the heartbeat. Behind `PT_SPARES=1`.
3. Control plane: the `host_spares` table, claim in the spawn transaction, and `sandbox.adopt_spare`. Behind
   `spares.enabled`.
4. One org and one pair on one host (the inline 1 GiB pair), then VULCAN runners.

## Other measured levers

| lever | create | resume | state |
|---|---|---|---|
| booted spares (this doc) | −~450 ms on ~80% | — | proposal |
| database next to the control plane (or the CP next to the database) | −~100 ms | −~40 ms | owner decision (multi-region-db.md) |
| pipeline BEGIN with the first statement (postgres.js) | −17 to −34 ms | −17 ms | needs review against the #2289 re-run patch |
| hypervisor lookup by scope, not a /proc walk (#2373) | −19 ms | −19 ms | in CI |
| keep the TAP across a stop that keeps the disk | — | −30 to −49 ms | proposal |
| pre-started CH waiting for `vm.restore` | −~30 ms | −~45 ms | proposal |
