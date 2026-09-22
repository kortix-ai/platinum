# JuiceFS public-client parity

JuiceFS is an independently gated Shared Volume driver. Discover it from
`GET /v1/auth/me` at `features.juicefsVolumesEnabled`; do not infer it from
`sharedVolumesEnabled`. When the global gate is off, the public OpenAPI
document omits the JuiceFS-only operation/reconciliation namespaces and does
not advertise `driver: juicefs`.

## Durable lifecycle contract

Create a JuiceFS volume with `type: "shared"`, `driver: "juicefs"`, a byte
quota (`size_gb`), and the required logical inode quota (`inode_quota`). The
public volume projection reports logical bytes/inodes, reconciliation drift,
last reconciliation time, generation, and the write-lock state.

JuiceFS lifecycle mutations require `Idempotency-Key`; a missing key is a 400
with `code: "idempotency_key_required"`. Raw HTTP callers must send one. The
public SDKs, CLI, and MCP generate a key per call when the caller supplies
none, and never retry a request themselves. The key a call used is returned on
a failed request's error (and on durability barrier receipts), so the caller
can resend it to recover that same request after a lost response. A key is
reused only to recover the same request, never for a changed operation. To make
a retry safe across a process restart, supply your own key and persist it
before the call.

The lifecycle endpoints return durable asynchronous operations where relevant.
Read one at `GET /v1/volume-operations/{id}?wait_ms=0..5000`; terminal states
are `succeeded`, `failed`, and `cancelled`. Client-side wait helpers are
bounded and only poll — they never submit the mutation again.

| Surface | JuiceFS operations |
|---|---|
| TypeScript SDK | `volumes.create`, `resize`, `attach`, `detach`, `delete`, `usage.reconcile`, `snapshots.create/restore/delete`, `operations.get/wait` |
| Python SDK | Sync and `AsyncPlatinum` mirrors: `volumes.create`, `resize`, `attach`, `detach`, `delete`, `reconcile_usage`, snapshot methods, `get_operation/wait_operation` |
| CLI | `pt volume create --driver juicefs --inode-quota ... [--idempotency-key ...] [--wait]`; `usage reconcile`; `operations get/wait`; `snapshots` and `checkpoints` aliases, including restore-fork wait |
| MCP | `volume_create`, lifecycle/attach tools, checkpoint/restore tools, `volume_usage_reconcile`, and `volume_operation_get/wait` |

Checkpoint creation requires the driver’s writer-safety conditions. Restoring a
JuiceFS checkpoint is fork-only: it returns an asynchronous operation and a
`target_volume_id`; it never overwrites the source volume.

## Direct files and Git

The volume file API is object-FUSE only. MCP preflights the volume driver and
refuses direct-file tools unless it is explicitly `object_fuse`; JuiceFS uses
its POSIX mount workflow instead. This avoids translating POSIX paths into
object operations.

Git workspaces are a second, independently discovered JuiceFS capability:
`features.juicefsGitWorkspacesEnabled`. When disabled, Git paths and models are
omitted from OpenAPI. When enabled, the SDKs mirror projects, workspaces,
status/diff/log/branches, checkpoints, restore, delete, merge, and
`POST /v1/git-projects/{projectId}/usage/reconcile`. CLI commands are under
`pt volume git`; MCP mirrors them as `volume_git_*` tools. Every Git mutation
uses the same idempotency-key rule as volume lifecycle mutations.

The four Git read endpoints return content only on 200. A bounded host-read
timeout or failure is a retryable 503, not a 202 receipt: there is no public
command identifier or polling token. TypeScript and Python raise their normal
typed 5xx error; CLI and MCP surface the same error. Callers may retry the
same read endpoint with their own bounded policy. Public clients never accept
or return a repository path,
remote URL, gitdir, credential, or storage coordinate.

## Advisory locks do not cross the guest boundary

Measured on two hosts, 2026-09-02, and re-measured cell by cell 2026-09-13.

`flock` and `fcntl` coordinate correctly **between hosts** when taken directly on
the JuiceFS mount: one host holds the lock and the other blocks until it is
released (`flock -w 6` exits 1 after the full timeout). Run the same test from
inside two sandboxes and both acquire the lock immediately. All four guest cells
behave the same way, because they are all the same failure:

```
                                  holder proven held   peer
host  <-> host      flock         yes                  blocked after 6027 ms   correct
guest <-> guest     flock  1 host yes (6040 ms refusal) GRANTED in 9 ms         unprotected
guest <-> guest     flock  2 hosts yes                  GRANTED in 9 ms         unprotected
guest <-> guest     fcntl  1 host yes                   ACQUIRED in 19 ms       unprotected
guest <-> guest     fcntl  2 hosts yes                  ACQUIRED in 15 ms       unprotected
two processes, one guest, either API                     refused                correct
```

The holder's grip is evidenced, not assumed: every cell re-attempts the lock from
inside the *holding* guest first and requires that attempt to be refused.

### Why: the guest kernel never asks

The last line of that table is the diagnosis. A lock taken in a guest excludes
another process **in that same guest**, so the guest kernel is enforcing it — and
enforcing it alone. virtio-fs's FUSE server does not negotiate `FUSE_POSIX_LOCKS`
or `FUSE_FLOCK_LOCKS`, so the guest kernel falls back to satisfying `flock(2)` and
`fcntl(F_SETLK)` locally and never sends a lock request across the boundary at
all. Two independent confirmations, taken while a guest held an exclusive `flock`:

- `virtiofsd` has the file **open** on the host (`lsof` shows fds `17u` and `18r`
  on the very same inode), so the guest's `open` did cross the boundary. The host
  then took `flock` on that same file in **40 ms**.
- The host's own JuiceFS mount does enforce it — host against host on that file
  blocks and is refused after 6027 ms. JuiceFS is not the gap.

### It is not a `virtiofsd` option that is switched off

Neither build on the fleet exposes any lock knob. Both accept only the *negative*
spelling, so there is nothing to turn on:

```
virtiofsd 1.13.2 / 1.10.0
  -o no_flock        accepted (deprecation warning only)
  -o no_posix_lock   accepted (deprecation warning only)
  -o flock           error: Invalid compat argument '-o flock'
  -o posix_lock      error: Invalid compat argument '-o posix_lock'
```

`--posix-acl` is ACLs, not locks; do not mistake it for the knob. Two corollaries
matter for anyone planning a fix: giving several sandboxes **one shared
`virtiofsd`** would not help, because no lock request reaches any daemon; and
neither would a host-agent or Cloud Hypervisor change. Carrying locks across the
boundary means forwarding `FUSE_GETLK`/`FUSE_SETLK` in the FUSE server itself.

Two sandboxes that both take an advisory lock on the same file will both believe
they hold it, and neither is told.

**Consequence for callers.** Do not rely on advisory locks for mutual exclusion
between sandboxes. Coordinate through something that is genuinely shared —
atomic `rename(2)`, which is proven to work across hosts, or exclusive `O_EXCL`
creation — or serialise the work outside the sandboxes. This is the same class
of caveat as uncoordinated overlapping writes to one byte range, which are not
merged; the difference is that locking *looks* like it works.

### Confirmed again on two hosts, 2026-09-12

The layer was isolated rather than inferred. On a host's own mount BSD `flock(2)`
and POSIX `fcntl(F_SETLKW)` both serialise, and they serialise **across hosts** —
one host waited 4.1 s for the other to release. Inside two sandboxes on those
same hosts, both acquired immediately. Concurrent `O_APPEND` from two sandboxes
lost nothing: 400 lines written, 400 lines present.

So the locks are lost precisely at the virtio-fs re-export into the guest, and
nowhere else. Passing guest lock operations through is deliberately not
attempted here; until it is, the caller-facing rule above is the contract.

## Restoring a checkpoint is refused before the checkpoint is looked up

Checkpoints are gated off: the host pins the snapshot wire version to 0 with
the comment that checkpoint v2 is not routed until the sealed clone/restart
proof suite is an explicit release gate, so every checkpoint answers `503`
`juicefs_snapshot_host_incompatible`. The refusal is clean — attachments and
data are untouched — and it is the intended state, not a defect.

Restoring a checkpoint that **does not exist** now answers `404`
`juicefs_snapshot_not_found` rather than that same `503`: the checkpoint is
looked up before the host-capability gate, so a typo is distinguishable from an
unrolled fleet.

## A checkpoint whose quiesce returns `retryable` never finishes

Measured on two hosts, 2026-09-02, with writers live on both.

`POST /v1/volumes/:id/snapshots` dispatched `volume.juicefs_checkpoint_quiesce`
to the first host holding an RW attachment. The host completed it with
`status: retryable` (`juicefs_completion_receipt_uncertain`), which
`apps/api/src/api/hosts.ts:2572` records with a `finishedAt` — terminal for the
*command*. Nothing re-drives it: exactly one attempt was made, and fifteen
minutes later the *operation* was still `pending`, `manual_required: false`.

```
host_commands   volume.juicefs_checkpoint_quiesce  attempts=1  status=retryable
operation       kind=checkpoint                    state=pending  manual_required=false
```

So an uncertain quiesce leaves the checkpoint hung with no terminal state and no
operator signal — it is neither failed, nor uncertain, nor manual_required, and
the remaining RW attachments are never quiesced.

It does fail **safe**: the volume stays fully readable and writable throughout
on every attachment, writers are unaffected, and no fence is raised. The cost is
a checkpoint that silently never happens.

Until a retry driver exists (or `retryable` escalates to `manual_required` after
a bounded number of attempts), treat checkpoint completion as something to poll
and alert on rather than assume.

## A held attachment replay leaves the guest writing to its own disk

Measured on two hosts, 2026-09-02. This is the most serious behaviour found.

Restarting `platinum-host-agent` on a host carrying a live RW attachment:

```
agent   JuiceFS attachment replay held for sandbox sbx_...:
        JuiceFS desired attachment device cleanup is uncertain
host    virtiofsd count 1 — only the other volume's export was restarted
CP      volume_attachments: state=attached, detached_at=NULL   (unchanged)
guest   df -T /mnt/shared  ->  /dev/root
```

The agent's refusal is correct: it will not re-establish an export whose device
cleanup it cannot prove. The damage is what happens around that refusal.

Inside the guest the virtio-fs mount simply disappears, and `/mnt/shared`
reverts to being an ordinary directory on the sandbox's **own root disk**.
Writes keep succeeding. They are no longer on the shared volume, no longer
visible to any other sandbox, and are lost when the sandbox is discarded. The
file written before the restart is still intact in the host-side export
directory and still visible to peers on the other host — only this guest has
silently diverged.

Reproduction, end to end:

```
before  A writes durable.bin, md5 cf0dfc6e…   B sees the same md5
restart both host agents
after   A: md5sum /mnt/shared/durable.bin -> No such file or directory
        B: md5sum /mnt/shared/durable.bin -> cf0dfc6e…   (unchanged)
        A: writes post.txt -> succeeds
        B: cat /mnt/shared/post.txt -> No such file or directory
```

Two independent gaps:

1. **The control plane is never told.** The attachment stays `attached` with a
   null `detached_at`, so nothing reports degraded, nothing re-drives the
   replay, and a scheduler still treats the host as carrying that attachment.
2. **The guest keeps a writable path at the same location.** A mountpoint whose
   backing export is gone should fail closed — the directory should not remain
   writable local storage under the volume's name.

Until both are addressed, treat a host-agent restart on a host with live
JuiceFS attachments as requiring an explicit re-attach, and do not assume a
successful write to a mount path means the data reached the volume.
