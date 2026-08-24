# ADR: Shared Volume mount architecture

Status: accepted for the private beta.

Shared Volumes are object-backed filesystems, not block devices. Object storage
under `PT_VOLUME_S3_*` is authoritative and is isolated from CAS. Each volume
uses the stable-key namespace `<prefix>/orgs/<org-id>/volumes/<volume-id>/data/`.
The guest never receives object-store credentials.

## Options evaluated

| Design | Credential boundary | Hot attach | Restart recovery | Decision |
| --- | --- | --- | --- | --- |
| Host object-FUSE + virtio-fs | Host only | Cloud Hypervisor `add-fs` | host reconciles daemon + re-adds device | Selected |
| Guest FUSE over vsock | Host can proxy operations | Requires a guest FUSE client/protocol | reconnect and protocol replay required | Rejected for beta: no current client/protocol and larger trusted guest surface |
| Guest S3 FUSE with scoped credentials | credentials must enter guest | implementation-dependent | expiry/revocation races | Rejected: violates credential isolation |

Cloud Hypervisor and the host agent already have a post-ready `virtiofsd` /
`add-fs` path. It was previously disabled for the generic `/mnt/pt-share`
feature because it was attached to every VM and interacted badly with snapshot
restore. Shared Volumes use the hardened post-ready path only, one daemon and
tag per attachment, and are reattached after restore; they are never embedded in
a CH memory snapshot. A mount failure is visible as an attachment error and
never fails the sandbox boot.

The host runs the S3 FUSE backend with its own configuration. The backend is
rooted to the exact volume + attachment subpath; `virtiofsd` exports only that
directory. No guest environment, API response, host command payload, or process
argument contains S3 credentials. The implementation uses a protected host
credential file rather than command-line secrets.

## Semantics

Shared Volumes may be mounted concurrently across hosts. They provide
object-store consistency, not database/block-device/POSIX transactional
semantics. Concurrent writes to one path are last-writer-wins; rename/copy are
not cross-object atomic. Readers can observe an earlier or later completed
object, never an advertised atomic multi-file transaction. Caches must use
bounded TTL/invalidation and reconnect after transient S3 faults.

`ro` is enforced at the FUSE mount boundary and host attachment layer. Subpaths
are canonical, relative, and traversal-free before any host command is created.
Mount paths reject system directories and collisions. Local Volumes retain their
existing sparse-ext4/virtio-blk single-writer, host-pinned behaviour.

## Snapshot policy

Sandbox snapshots/backups record attachment metadata only. Same-sandbox restore
reattaches recorded volumes after guest readiness. Clone/fork must choose
`omit`, `reattach`, or `clone`; it never implicitly copies volume contents.
Shared Volume snapshots use immutable manifests/generations and explicitly
reject a requested atomic-writers consistency mode until writer quiescing is
implemented. Local snapshots require detached/frozen capture.

## Failure modes and containment

| Failure | Observable behaviour | Containment and recovery |
| --- | --- | --- |
| rclone exits or its FUSE mount disappears | guest I/O fails and attachment health no longer matches the published mount identity | the sole waiter records the exit; recovery validates the owned process, RC endpoint, source, mount id, and operation generation before adoption or replacement |
| virtiofsd exits or its vhost-user socket disappears | the guest virtio-fs mount stops serving | the supervised per-attachment daemon is restarted only for its current attachment generation; stale supervisors cannot publish over a replacement |
| S3 is unavailable during a write or detach | operations fail or detach remains pending rather than claiming durability | dirty VFS cache is retained; teardown polls the attachment's RC upload queue and refuses destructive cleanup on the bounded drain timeout |
| host data disk approaches exhaustion | a new attachment is denied before allocating cache | each attachment uses a 10 GiB ext4 cache boundary beneath `DATA_ROOT`; admission reserves 20 GiB host free space and never falls back to root's rclone cache |
| host-agent restarts | running VMs continue, while attachment state may briefly be reconciling | heartbeat/poll start first; bounded background recovery re-adopts only kernel- and identity-proven mounts and reconciles the control plane |
| Cloud Hypervisor device hot-plug races lifecycle rebuild | attach may return pending or be replayed after guest readiness | stable attachment ids, explicit device ids, operation generations, and host fencing make stale completion inert; lifecycle replay reconstructs current rows only |
| two writers update one object | one whole object wins; no merge or lock is promised | last-writer-wins is the published contract; databases, SQLite, lockfiles, and transactional multi-file workloads are unsupported |
| a tenant writes through the guest mount beyond `size_gb` | S3 usage can exceed the advertised direct-API capacity during private beta | direct APIs enforce quota and report usage, but mount writes bypass that admission; access remains private-beta gated until a host/provider-enforced quota and billing meter ship |

The per-attachment disk cache is a hard filesystem boundary, but rclone's RSS
and task count are not yet independently cgroup-budgeted. The private beta must
therefore retain conservative attachment limits and host monitoring; a
per-attachment transient scope with measured `MemoryHigh`, `MemoryMax`, and
`TasksMax` is required before broad availability.
