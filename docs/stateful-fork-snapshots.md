---
title: Stateful Fork Snapshots
description: Internal map of the three fork paths, which copy disk only and which copy memory too, and the flags and limits behind each.
---

Internal engineering note. `apps/web/docs-site-exclude.txt` keeps it off the docs site. The public home of snapshots, restore, clone, fork and backup is [Snapshots & forks](snapshots.md). Do not repeat user-facing behavior here: link to it.

Platinum has three ways to start a sandbox from another one's state. Only two of them carry memory.

## Pick a fork path

| Path | Carries | Flag | Use it for |
|---|---|---|---|
| Stateful template spawn (`capture: 'stateful'`, host op `restore_clone`) | disk and memory: processes continue | `flags.stateful_templates`, on by default | warm session starts, per-project seeds |
| `POST /v1/sandboxes/:id/fork` | disk only: the fork cold-boots | none | branch a running sandbox's files |
| `POST /v1/sandboxes/:id/fork` with `{"memory": true, "count": N}` | disk and memory of a stop image: processes continue under their PIDs | `flags.memory_clone`, off by default | N warm copies of a prepared sandbox |

User snapshots (`POST /:id/snapshot`), and the `/restore`, `/clone` and plain `/fork` built on them, are disk only. The user-facing contract is in [Snapshots & forks](snapshots.md).

## Spawn from a stateful template

Set `capture: 'stateful'` on a template. The baker boots a builder sandbox and waits for the readiness condition. It then snapshots the running sandbox, memory included, on every ready host. Each spawn forks that image with `restore_clone` in under a second. Cold boot is always the fallback.

A `restore_clone` that breaks after launch also falls back. Examples: the guest does not answer over vsock, or the network reconfigure or IP check fails. The control plane then re-enqueues the command once, as a cold `sandbox.create` of the same sandbox on the same host. The sandbox stays `provisioning` and comes up `running` without the warm memory. It goes to `failed-start` only when the cold boot fails too. A deleted sandbox gets no fallback. Each fallback leaves three marks (`apps/api/src/restoreColdFallback.ts`):

- `metadata.restore_fallback` on the sandbox;
- the prefix `[restore_clone → cold-boot fallback]` on the command's `error_message`;
- a `restore_cold_fallback` host event.

### Derive per-project seeds

`POST /v1/templates/:id/derive` creates an organization-scoped child template with its own `capture_condition` and `capture_env`. Put the repository and tokens in it, so the warm snapshot holds them.

- Name each seed by its content, for example `proj-seed-<projectId>-<repoSha12>-<runtimeHash12>`.
- Look a seed up with `GET /v1/templates?name=…`. A miss means: derive a new seed.
- `derive` is idempotent on the name. An existing ready template returns `200`.
- Delete stale seeds lazily. A stale seed is a cache miss, not a wrong result.

### Pass per-sandbox environment

At fork time the host writes the sandbox's own `envVars` to `/etc/pt-env` in the guest. Processes frozen in the snapshot keep the environment they had at capture. An app that needs per-sandbox values reads `/etc/pt-env`, or starts again.

### Known limits

- A process started before capture is alive in the fork.
- `restore_clone` loads memory with `prefault=on`, which fixed the restored-network stall. `flags.ondemand_restore` is on by default.
- Restore latency grows under many concurrent restores on one host. Restores do not freeze.

## Fork a running sandbox's disk

`POST /v1/sandboxes/:id/fork` snapshots the source's disk and boots a new sandbox from it in one call. The source keeps running. The SDK calls, errors and limits are in [Snapshots & forks](snapshots.md#fork-a-sandbox).

```json
201 {
  "id": "sbx_…", "forked_from": "sbx_…", "snapshot_id": "snap_…",
  "state": "resuming",
  "snapshot_size_bytes": 2147483685, "snapshot_took_ms": 607
}
```

Engineering details that the public page leaves out:

- The fork lands on the source's host. A full host answers `503` `capacity` with `retryable: false` and the `snapshot_id` it kept. The SDKs retry a `503` by default, so the body says not to retry: clone `snapshot_id` later. A fork on a different host is not supported. For fan-out across hosts, use a stateful template and `derive`: the baker puts seeds on every ready host.
- A snapshot is signed with an ed25519 envelope. With `PT_SIG_REQUIRED=1`, `/restore` refuses an unsigned or invalid snapshot.
- `POST /:id/snapshot` waits up to 180 s for the host. After that it returns `202` with the snapshot id.

## Fork a sandbox's memory

`POST /v1/sandboxes/:id/fork` with `{"memory": true, "count": N}` starts N new sandboxes (1 to 8) from a stop image's memory, on the source's host. The host op is `sandbox.memory_clone` (`hosts/host-agent/cmd/host-agent/memclone.go`).

**A stopped source** must have `memory_saved: true`.

- **Pin.** Under the source's snapshot lock, the host hard-links the stop image's `config.json`, `state.json` and `memory-ranges` into `<dataRoot>/memfork/<source>-<child>/`, and reflinks the root disk there. The source can then start and stop again while the clone still reads the pinned files. The pin goes when the clone's prefault finishes, or after 30 minutes.
- **Restore.** The clone uses `restoreCloneFrom`, as a stateful template spawn does. It gets a new IP, MAC and TAP, a reseeded CRNG, and a thawed file system (a stop freezes it).
- **Isolation.** The clone's bridge port never carries the source's own IP and MAC (`bindBaked: false`). The source keeps that pair and can start again.

**A running source** (`forkFromRunningMemory`): the API stops it (wait up to 45 s) and forks from that stop image. It waits up to 30 s for every fork to pass `resuming`, and holds the source's start until then. Then it starts the source again. The source's processes pause for that span, and its own start restores the same memory. The answer carries `source_state` (`starting`, or `stopped` when the forks did not pin in time) and `source_paused_ms`.

| Status | `code` | Cause |
|---|---|---|
| `400` | `invalid_count` | `count` is not an integer from 1 to 8. |
| `403` | `memory_clone_not_enabled` | `flags.memory_clone` is off. |
| `409` | `memory_not_saved` | The last stop saved only the disk. |
| `409` | `memory_clone_unavailable` | The root disk is a volume, or the sandbox has a network policy. |
| `409` | `volume_busy` | Volumes are mounted. Detach them first. |
| `409` | `sandbox_not_stopped` | The stop for a running source did not finish in time. |

A refusal that needs no stop comes first, so it never pauses a running source. A refusal after the stop starts the source again.

## Stop a warm fork

A sandbox started by `restore_clone` (a stateful template spawn or a memory fork) stops disk-only by default. The host cannot always re-snapshot a restored sandbox's memory. Its next `start` cold-boots the kept disk and loses the warm processes. To keep the warm state, keep the sandbox running, or fork again from the seed.

Two flags change this, both off by default. The host still stops disk-only when it cannot confirm that the restore finished loading memory.

| Flag | Applies to |
|---|---|
| `flags.fork_stop_keeps_memory` | browser sandboxes |
| `flags.sandbox_fork_stop_keeps_memory` (per organization: `stopKeepsForkMemory`) | other warm forks |

## Match host CPUs

A memory image holds vCPU state and the guest's CPUID. It restores only on a compatible host.

- Placement keys on vendor and microarchitecture, derived from `hosts.family`, not on equal family strings.
- The kernel also changes what CPUID a host offers. Each host reports the registers cloud-hypervisor checks (`hosts.metadata.cpuFeatures`). A memory resume goes only to a host whose registers cover the source's (`apps/api/src/cpuFeatures.ts`).
- Stateful templates avoid this pin: the baker builds the warm image on every ready host.

`PT_STOP_SNAP_S3` gates the upload of stop images to object storage, for archive and migration. It plays no part in a fork.
