---
title: Stateful Fork Snapshots
description: Fork from a fully-warmed memory image (shipped as stateful templates), plus the disk-only one-shot fork API.
---

Status: **shipped.** This page began as a proposal; the memory-warm path landed
as **stateful templates**. This page maps the shipped pieces and documents the one-shot
`/fork` API and its limits.

## Two fork primitives — pick the right one

| primitive | carries | use for |
|---|---|---|
| stateful-template fork (`capture: 'stateful'` → `restore_clone`) | disk **and** memory — processes resume mid-flight | warm session starts, per-project seeds |
| `POST /v1/sandboxes/:id/fork` | disk only — the fork **cold-boots**; files survive, processes do not | point-in-time branching of a sandbox's filesystem |
| `POST /v1/sandboxes/:id/fork` `{"memory": true, "count": N}` on a **stopped** sandbox (`flags.memory_clone`, off) | disk **and** memory of the last stop — processes continue under their PIDs | N warm copies of a prepared sandbox (evals, RL rollouts, parallel agents) |

Sandbox snapshots — and therefore `/fork`, `/clone`, and `/restore` — are
disk-only: the hypervisor cannot reliably re-snapshot the memory of a
running or restored VM. Memory-warm forking exists only on the
stateful-template path.

## Memory-warm fork (stateful templates)

Set `capture: 'stateful'` on a template. The baker boots a builder VM, waits
for your readiness condition, snapshots the running VM — memory included — on
every ready host, and every spawn forks that image (`restore_clone`,
~0.4 s; ~0.9 s to a fully ready runtime). The feature flag
(`flags.stateful_templates`) is on by default; cold-boot is always the
fallback.

That includes a restore that fails. When the host reports a `restore_clone`
broken after launch (guest unreachable over vsock, network reconfigure or IP
verify failed), the control plane re-enqueues the same command once as a cold
`sandbox.create` of the same sandbox on the same host, with the payload the
cold path would have sent. The sandbox stays `provisioning`, comes up
`running` without the warm memory, and goes `failed-start` only if the cold
boot fails too. A deleted sandbox gets no fallback. Each fallback leaves
`metadata.restore_fallback` on the sandbox, a `[restore_clone → cold-boot
fallback]` prefix on the command's `error_message`, and a
`restore_cold_fallback` host event (`apps/api/src/restoreColdFallback.ts`).

What the shipped design settles:

- **Per-project seeds.** `POST /v1/templates/:id/derive` creates an org-scoped
  child template with its own `capture_condition`/`capture_env` (repo, tokens
  baked into the warm snapshot). Freshness is content-addressed in the seed
  name (e.g. `proj-seed-<projectId>-<repoSha12>-<runtimeHash12>`): look up via
  `GET /v1/templates?name=…`, a miss means derive a new seed, stale seeds are
  deleted lazily. `derive` is idempotent on the name — an existing ready row
  returns 200. Staleness is a cache miss, not a correctness bug.
- **Per-session env and secrets.** At fork time the host writes the sandbox's
  own `envVars` into the guest's `/etc/pt-env` before boot; processes frozen
  in the snapshot keep their capture-time environment, so your app reads
  `/etc/pt-env` (or re-execs) to adopt per-sandbox values.
- **Process survival.** Proven end-to-end: a process started before capture is
  alive in the fork (older than the sandbox itself). The restored-VM network
  stall is fixed (`prefault=on` in `restore_clone`; `flags.ondemand_restore`
  on by default). Remaining caveat: restore latency degrades under heavy
  concurrent restores — it does not freeze.

## One-shot fork (disk-only)

```
POST /v1/sandboxes/:id/fork
```

Snapshots the running sandbox's disk and boots a new sandbox from it in one
call. The parent keeps running.

```json
201 {
  "id": "sbx_…", "forked_from": "sbx_…", "snapshot_id": "snap_…",
  "state": "resuming",
  "snapshot_size_bytes": 2147483685, "snapshot_took_ms": 607
}
```

- The source must be `running`; otherwise 409 `code: "sandbox_not_running"`.
- Poll `GET /v1/sandboxes/:newId` until `state === "running"`.
- Disk-only: files, installed packages, and repo state survive; running
  daemons do not — the fork is a fresh boot of the snapshot's disk.
- The fork lands on the **same host** as the source. If the host is saturated
  you get 503 `code: "capacity"` — but the snapshot was already taken and the
  response carries `snapshot_id`; use `POST /v1/sandboxes/:id/clone` with it
  later. Cross-host fork is not supported; for multi-host fan-out use
  stateful templates + `derive` (seeds are baked on every ready host).

## Snapshot operational limits

- **Rate limit:** burst 5 per sandbox, then 1/s — beyond that, 429.
- **Sync ceiling:** `POST /:id/snapshot` waits up to 180 s; past that it
  returns 202 with the snapshot id and you poll
  `GET /v1/sandboxes/:id/snapshots` for the finished row.
- **Size:** roughly the sandbox's full RAM — a 2 GiB sandbox produces a
  ~2 GiB snapshot. Clean up with
  `DELETE /v1/sandboxes/:id/snapshots/:snapId`.
- **Signing:** snapshots carry an ed25519 signature envelope; with
  `PT_SIG_REQUIRED=1`, `/restore` refuses invalid or unsigned snapshots.
- **Scrub flags:** `POST /:id/snapshot` accepts
  `{"scrub_env": ["TOKEN"], "clear_tmp": true, "clear_ssh_keys": true}` for
  publishing a snapshot others will boot. Default is fork-faithful —
  everything is preserved.

Full snapshot/restore/clone semantics: [Snapshots & persistence](snapshots.md).

## Lifecycle caveat: warm-origin sandboxes stop disk-only

A sandbox created by `restore_clone` or `/fork` stops **disk-only** — the
hypervisor cannot re-snapshot a restored VM's memory. `stop` → `start` cold-boots it
and loses exactly the in-memory state the fork was taken for. If the warm
state matters, keep the sandbox running or re-fork from the seed. See
[sandboxes.md](sandboxes.md).

## CPU compatibility

A memory snapshot bakes vCPU state and the guest's booted CPUID, so it only
restores on a compatible host. Compatibility is keyed on **microarch**
(vendor + microarch derived from `hosts.family`), not raw family-string
equality — two hosts with different family strings but the same microarch are
compatible; cross-microarch migration is refused. Stateful templates sidestep
placement pinning entirely by baking the warm snapshot on every ready host.
(`PT_STOP_SNAP_S3` gates S3 upload of **stop** snapshots — the
pause/archive/migration path — it plays no part in fork.)

## Memory fork of a stopped sandbox (`flags.memory_clone`)

`POST /v1/sandboxes/:id/fork {"memory": true, "count": N}` (N from 1 to 8) on a sandbox that is
`stopped` with `memory_saved: true` starts N new sandboxes on the same host from the memory image
that stop saved. Host op `sandbox.memory_clone` (`hosts/host-agent/cmd/host-agent/memclone.go`):

- **Pin:** under the source's snapshot lifecycle lock, the stop-snap's `config.json`, `state.json`
  and `memory-ranges` are hard-linked into `<dataRoot>/memfork/<source>-<child>/` and the rootfs is
  reflinked there. The source can then start (consuming its stop-snap) and stop again (removing it)
  while the clone's on-demand memory keeps reading the pinned inodes. The pin is removed once the
  clone's prefault completes (its uffd-session marker is gone), or after 30 minutes.
- **Restore:** the same `restoreCloneFrom` a stateful-template spawn uses: a fresh IP, MAC and TAP,
  the TAP detached until `reconfigure_net`, mandatory clone hygiene (CRNG reseed), and the guest
  filesystem thawed (a stop freezes it).
- **Isolation from the source:** the clone's bridge port never carries the source's own IP/MAC
  (`bindBaked: false`): the source owns that pair and may start again.

Refused (API): the flag off (403 `memory_clone_not_enabled`), a disk-only stop
(409 `memory_not_saved`), a root-volume sandbox, mounted volumes, and a network policy (not carried
yet).

**A running source** (`forkFromRunningMemory`): the API stops it (`?wait_for_state=stopped`, 45 s),
forks from that stop image as above, waits until every fork is past `resuming` (30 s; the source's
start is held until then), and starts the source again. The answer carries `source_state`
(`starting`, or `stopped` when the forks did not pin in time) and `source_paused_ms`. The source's
processes pause for that span and continue: its own start restores the same memory. A refusal that
needs no stop (flag, count, root volume, policy, credits, mounts) comes first and never pauses the
source; one after the stop (a disk-only stop, capacity, the org pool) starts the source again.

