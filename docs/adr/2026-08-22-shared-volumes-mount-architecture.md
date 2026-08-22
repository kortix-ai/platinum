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
