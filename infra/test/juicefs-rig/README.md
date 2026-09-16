# Disposable local JuiceFS rig

This is a deliberately small, isolated filesystem-semantics rig for Shared
Volumes development. It is not a control-plane deployment, a guest/virtiofs
test, a CAS test, or evidence that Development is enabled.

Run it only from this directory:

```bash
./start.sh
./status.sh
./verify.sh
./stop.sh
```

`start.sh` fixes the Compose project to `pt-juicefs-rig-20260828`. PostgreSQL
and MinIO bind only to loopback (`127.0.0.1:55476` and `127.0.0.1:59000`) so
the companion local control plane can use them without making the rig remotely
reachable. It generates random PostgreSQL and MinIO credentials plus a
self-signed PostgreSQL certificate below `.state/` (mode 0700). Every secret
file and private key is mode 0600, ignored by Git, passed through container
environment or private files rather than CLI arguments, and never printed by
the scripts. Do not run `docker compose` manually with another project name.

If Docker Desktop's credential helper is unhealthy, an operator may pass an
already-created local isolated config directory with
`PT_JUICEFS_RIG_DOCKER_CONFIG=/tmp/pt-jfs-docker-config.<id> ./start.sh`.
The scripts accept only an existing non-symlink directory under that exact
`/tmp` prefix and use the same override for status, verify, and teardown. The
override uses the standalone Docker Compose v2 binary so Docker Desktop's
default credential-helper configuration is not consulted.

`stop.sh` requires the fixed state marker and exact rig label before it calls
project-scoped `compose down --volumes`. It then removes only this rig's local
state. It does not run any Docker prune command. If retaining evidence is
necessary, copy the non-sensitive timings from `.state/evidence.tsv` before
running `stop.sh`; preserving state is intentionally not implicit because it
would retain credentials.

## Topology and isolation

| Component | Local-only boundary |
| --- | --- |
| PostgreSQL 16 | One TLS named volume with two separately owned databases: `juicefs_dev` belongs to least-privilege `juicefs_rig`; `platinum_rig` belongs only to `platinum_rig`. The CP never uses the JuiceFS metadata database or a schema inside it. |
| MinIO | One named volume and a dedicated `pt-juicefs-rig-20260828` bucket. JuiceFS CE physically stores this rig beneath `platinum-juicefs-rig-20260828/`, exactly matching the formatted filesystem name; loopback-only port for the local app phase. The exact MinIO/MC releases are pinned by Quay digest. |
| JuiceFS | CE 1.4.1 for Linux amd64/arm64. The image build verifies release SHA-256 before installing the binary. |
| Clients | `client-a`, `client-b`, and `client-ro` are distinct privileged Linux processes/mounts. The first two model distinct host-side clients; the third asserts read-only denial. |
| Git proof | The canonical bare repository lives in the disposable JuiceFS namespace at `/system/git/rig-project.git`. Independent host-only bare gitdirs remain under that hidden system subtree; exported worktrees have no `.git`, `.gitdir`, `system` entry, configured remote, or storage coordinate. |

On macOS, or any host without `/dev/kvm`, `start.sh` writes
`platform=container-substitute-no-kvm`. The Linux client containers validate
FUSE filesystem semantics, but they do not claim two KVM guests, guest mounts,
or virtiofs transport proof. A Linux/KVM lab must run the guest layer
separately.

## What `verify.sh` proves

The verifier creates only `/mnt/jfs/rig-e2e` in this disposable filesystem and
records non-sensitive elapsed timings. It proves from distinct clients:

- concurrent separate-file writes plus close/reopen checksums;
- atomic rename and `flock`-guarded counter behavior;
- the observed (not asserted) result of intentionally unlocked same-file
  writes;
- `flock`-guarded cross-client `O_APPEND`, which is **asserted** complete: this
  is the only multi-writer append pattern the filesystem supports;
- the observed (not asserted) result of unguarded cross-client `O_APPEND`, with
  intact/torn line counts. `O_APPEND` is not atomic between clients — the kernel
  derives the offset from the inode's cached length and sends an ordinary offset
  write — so two clients land on each other while every write returns success.
  The rig's clients mount with `--attr-cache 0 --entry-cache 0
  --dir-entry-cache 0`, which is tighter than the deployed host mount's `1 1 1`
  (`infra/scripts/juicefs-mount.sh`), so the loss recorded here is a **lower
  bound** on the deployed loss and not a measurement of it. A run reporting no
  loss is a result to investigate, not a result to trust;
- read-only write denial;
- JuiceFS per-directory hard capacity/inode quota enforcement, whole-GiB quota
  reduction that blocks new growth while reads/deletes remain usable, and
  deletion recovery. CE 1.4.1's directory summary is explicitly reconciled
  before a lowered quota is asserted; evidence distinguishes logical usage from
  MinIO object allocation;
- native `juicefs clone -p` staged checkpoint publish, immutable version
  checksum, and forked restore checksum; and
- client mount, MinIO, and PostgreSQL restart recovery with checksum retries.

The quota fixture creates a 1.1-GiB sparse logical file before lowering its
quota to 1 GiB. It checks the reconciled logical byte/inode values and requires
the MinIO namespace to remain bounded before accepting `EDQUOT`/`ENOSPC`. This
prevents a local test from filling its Docker disk while still checking the
directory's logical hard-capacity path. The verifier fails rather than silently
skipping a required semantic.

`verify.sh` also uses that hidden canonical bare repository plus two independent
host-only gitdirs to prove real Git status/diff/log, checkpoint/push retry,
branch merge, controlled conflict, restore, exported-directory `.git`/remote
denial, project quota scoping, and client/metadata/object restart recovery. It
uses local file-path Git transport internally; there is no separate network Git
coordinator. It is a local CE worktree proof only: no container becomes a
guest, and the exported directory never gains a tenant-readable repository
control directory.

## Self-starting local CP/dashboard phase

`./app-rig.sh --dry-run` makes no calls. `./app-rig.sh --run` owns the exact
rig startup, ensures the separate `platinum_rig` database/role, migrates the
current API source, starts the current dashboard source, creates only a fixed
fixture org/token, and starts two independently authenticated host-command
simulators. It then exercises public curl, TypeScript SDK, Python SDK, CLI, and
MCP discovery/create/list/attach/usage/checkpoint paths with bounded operation
polling, Git-v1 lifecycle/replay/project-usage/conflict projection, then
deletes its generated volume/snapshot. `--status` and `--stop`
use the same fixed marker/path checks; the compatibility `app-layer.sh` simply
forwards to this harness.

The fixture workers submit constrained CP receipts and exercise dispatch and
reconciliation, including Git-v1 lifecycle/replay/conflict projections. They
never create a VM, guest mount, bare repository, virtiofs transport, or actual
filesystem bytes; this is CP/dashboard simulator evidence only on every
platform. `verify.sh` supplies the separate real CE Git worktree proof, a KVM
lab supplies guest proof, and the Development runner remains the required real
CP/host/Git acceptance.
