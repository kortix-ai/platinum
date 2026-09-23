# Horizontal scaling — executed on two compute hosts

Run 2026-09-19 against the live rig: `allen-metal` (fr-par-1) and
`em-trusting-jang` (fr-par-2), both driven by the control plane on :3082.

**Scope.** This proves horizontal scaling of the **compute tier and the shared
data path** — the scaling a customer feels. It does **not** prove storage-node
scaling; that remains unproven and unclaimed (see below).

## Sequence and results

| Step | Expected | Observed | Verdict |
|---|---|---|---|
| **Baseline** | one volume usable from both hosts | 3 RW attachments, 2 hosts, canary `d87004817078ca44` | PASS |
| **Scale out** | new work spreads across hosts | placements landed on both | PASS |
| **Drain** | a drained host receives no new work | `POST /v1/admin/hosts/:id/state {draining}` → **4/4 new sandboxes went to jang, 0 to the drained host** | PASS |
| **Drain is not eviction** | existing work keeps running | the sandbox already on allen-metal kept serving | PASS |
| **Host loss** | the volume stays usable from the surviving host | agent stopped on allen-metal; jang **read** the canary intact AND **wrote** a new file | PASS |
| **Detection** | the control plane sees the host go quiet | heartbeat age grew 21s → 97s | PASS |
| **Recover** | the host rejoins and schedules again | agent restarted, state → `ready`, **4/4 subsequent placements landed on it** | PASS |
| **No data loss** | every byte survives the whole cycle | both hosts read `d87004817078ca44` and `written-during-host-loss`, 35 files | PASS |

The write taken **while a host was down** was visible from the recovered host
afterwards, with no reconciliation step and no loss.

## Why the volume survived a host loss

Nothing authoritative lives on a compute host. Metadata is on managed Postgres,
objects are on S3, and a compute host holds only a bounded 4 GiB cache. Losing
one removes a *client*, not a copy. That is the property ADR-002 chose to keep
and the reason the storage node was reduced to a disposable read accelerator.

## Two defects found while running this

1. **`PATCH /v1/admin/hosts/:id` does not exist** — draining is
   `POST /v1/admin/hosts/:id/state`. A 404 on the obvious route is a usability
   trap for an operator mid-incident.
2. **`uncordon` does not reverse a manual drain.** It returned `200` with
   `acknowledged_reset_events: 0` and the host stayed `draining`; only
   `POST /:id/state {ready}` restored it. An operator who drains a host and then
   uncordons it will reasonably believe the host is back, and it is not.

Both are reported, not fixed — they are host-lifecycle surfaces outside this
feature's blast radius.

## What this does NOT prove

**Storage-node scaling is unproven.** Adding, draining, killing and recovering a
*storage node* requires enrollment phase 2, which is blocked: the storage agent
implements no TLS while the installer advertises https and the control plane
requires it. See `storage-node-enrollment.md`. Phase 1 reaches `awaiting_plan`
on real hardware; phase 2 does not run. That claim stays withheld.
