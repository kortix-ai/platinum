# Encryption at rest on sandbox hosts

Status 2026-12-11. **Built, off by default:** a new host installed with `PT_DATA_CRYPT=1`
gets an encrypted data volume, encrypted swap and its `/tmp`, `/var/tmp` and journal on that
volume. The key is sealed to the host's TPM2. **Designed, not built:** a key share that the
control plane hands the host at boot (phase 2), which covers hosts without a TPM2.
**Not done:** no existing host is encrypted. They move one at a time by the
[migration runbook](host-disk-encryption-runbook.md).

Why: the Kortix DPA's Schedule B promises "Encryption … at rest". Until this change, no host
disk, VM disk or volume cache was encrypted. On `gh/prod` `ab9119a7b`, `hosts/` and `infra/`
set up no LUKS or dm-crypt anywhere. `git grep -i -E 'cryptsetup|luks|dm-crypt|crypttab'`
matches a single comment, in `cache-agent/storageguard.go`.

North-star statement (`docs/internal/north-star.md`):

- **Layer.** Disposable compute. The host's local disk is a cache of object storage, and this
  change encrypts that cache. Object storage keeps its own encryption, which is out of scope
  here.
- **Consistency.** Unchanged. dm-crypt sits under the filesystem, and every `fsync`, reflink
  and `O_DIRECT` keeps its meaning.
- **RPO.** Unchanged. The volume survives a reboot because the key survives in the TPM.
- **Host disappears.** Its drives are ciphertext. If a host's TPM stops unsealing (board swap,
  TPM cleared), the host is treated as lost: the CP's existing `host_lost` path moves its
  boxes, and writes that were not yet committed are lost, as they are for any lost host
  (`docs/internal/box-failure-matrix.md`).

## Threat model

At rest means a powered-off drive, or a drive in someone else's hands. On rented bare metal
(Scaleway Elastic Metal, OVH, Hivelocity, Redfox), that happens when:

1. **A failed drive is swapped.** The provider's staff take the old NVMe away.
2. **A server is returned.** The provider reinstalls it for the next renter, often without a
   secure erase.
3. **Drives are stolen or resold** out of a data centre.
4. **Someone boots a different OS on our machine**: provider rescue mode, or a reinstall
   started from a stolen console account.

Not in scope, because at-rest encryption cannot cover it:

- root on a running host, a guest escape to the host, or a provider reading live memory;
- the data in object storage and in the control-plane DB, which have their own encryption.

What the design covers:

| threat | covered? |
|---|---|
| 1 and 3: a drive alone | Yes. The drive alone is ciphertext. |
| 2: a returned server | Only when the decommission step ran, and the operator ran it: `luksErase`, then a rescue-mode sanitize (runbook). Without it, the same machine with the same TPM and the same PCR 7 can unseal the key for whatever OS boots next. |
| 4 | Depends on the key source; see [Key management](#key-management). |

**Credentials on the OS disk.** Both drives carry the OS RAID1 slice in the clear, and it holds
`/etc/platinum/host.env`, which contains the host's S3 credentials and its control-plane token.
A drive that leaves (threat 1) therefore leaks credentials that can reach tenant data in object
storage. Encryption at rest on the data volume does not change that. When a drive leaves, or
a host is decommissioned, rotate that host's credentials (runbook).

## Inventory: where a host writes tenant bytes

"Tenant bytes" means anything derived from what a sandbox, template, volume, build or browser
contains. Paths are relative to `hosts/host-agent/cmd/host-agent/` unless shown otherwise.
`dataRoot` is `/var/platinum/data` (`main.go:126`, overridable with `DATA_ROOT`).

### On the data filesystem (`/var/platinum/data`): the encrypted volume covers these

| what | path | written at |
|---|---|---|
| Per-sandbox jail and writable root disk | `vms/<sbx>/`, `vms/<sbx>/rootfs.ext4` | `main.go:5861-5862`, `main.go:5878` |
| Boot env vars staged for debugfs (may hold secrets) | `vms/<sbx>/env` | `main.go:657`, `main.go:679` |
| Per-sandbox egress MITM CA key and cert | `vms/<sbx>/egress-ca.*` | `egressca.go:101-102`, `egressca.go:161-164` |
| CH log; guest console only with `PT_SERIAL_LOG=1` (default `--serial null`) | `vms/<sbx>/ch.log`, `console.log` | `main.go:5869`, `main.go:6249-6251` |
| Scratch disks | `scratch/<sbx>.img` | `scratch_disk.go:70-73` |
| Deleted jails waiting for removal | `vms-trash/` | `jail_trash.go:33`, `jail_trash.go:74` |
| Stop snapshot: guest RAM (memory-ranges), config, state | `vms/<sbx>/stop-snap/` | `pause.go:1333-1337`, `pause.go:1442` |
| Resume fetch staging (S3 → candidate dir) | `vms/<sbx>/.stop-snap-restore-*` | `stop_snapshot_restore.go:1170`, `snapshot_s3.go:564-615` |
| Disk snapshots | `snapshots/<sbx>/<snap>/` | `snapshot.go:60-61`, `snapshot.go:180` |
| Template memory snapshots and hot-page records | `snapshot-templates/<name>/` | `snapshot.go:827-831`, `template_hot.go:177` |
| Memclone pinned image and rootfs | `memfork/<src>-<child>/` | `memclone.go:48`, `memclone.go:93-104` |
| Snapshot upload staging | `snap-upload/<sbx>` | `snapupload_stage.go:121`, `snapupload_stage.go:197` |
| Archive and backup staging | `archive/`, `backups/` | `main.go:3614`, `main.go:3860`, `main.go:4381-4396` |
| vold overlays (unsaved guest writes), state, chunk journals | `vol/mounts/<id>/g<gen>/` | `vol_daemon.go:209`, `internal/vold/daemon.go:342-343`, `internal/vold/layers.go:107-113`, `internal/vold/chunkjournal.go:74` |
| The same, for a mount whose state cannot be read (7 days) | `vol/unreadable/<id>.g<gen>/` | `internal/vold/unread.go` |
| vold L1 chunk cache | `vol-blocks/<org>/xx/<sha>` | `vol_daemon.go:382`, `internal/vold/l1.go:208` |
| vold fast-ack pending blocks and metadata | `vol/s3pending`, `vol/metapending` | `internal/vold/fastack.go:213-218`, `internal/vold/metaflush.go:33` |
| vold meta cache, index spill, gateway scratch | `vol/{meta-cache,index-spill,gw}` | `vol_daemon.go:445`, `vol_daemon.go:463`, `vol_gateway.go:66` |
| sharedfs client cache, dirty data, journal, lost ops | `sharedfs/<vol>/` | `sharedfs.go:121`, `sharedfs.go:405-411`, `hosts/sharedfs/internal/client2/journal.go:87` |
| Template rootfs and CAS chunk cache | `templates/`, `cas-chunks/` | `main.go:902`, `internal/cas/materialize.go:161`, `internal/cas/materialize.go:226` |
| Runner cache, registry mirror | `runner-cache/`, `registry-mirror/` | `apps/runner-cache/src/main.ts:67`, `infra/systemd/platinum-registry-mirror.service:19` |
| Rootful podman image store, layer staging, build cache | `podman-storage/`, `podman-tmp/`, `build-cache/` | `podman_storage.go:41-42`, `build_cache.go:85` |
| Rootless build store (bind-mounted at `/var/lib/pt-builder`) | `pt-builder/` | `infra/scripts/ensure-build-rootless.sh:17-19` |
| template-from-docker.sh work tree | `build-tmp/` | `infra/scripts/template-from-docker.sh:83-88` |

### Outside the data filesystem: each needs its own answer

| what | where | written at | in this change |
|---|---|---|---|
| Guest RAM paged out (`shared=on` memfd; `pt-vms.slice` sets no `MemorySwapMax`) | host swap partitions (`docs/host-disk-layout.md`: 4 GB per NVMe) | `live_resize.go:174-180`, `infra/systemd/pt-vms.slice` | every disk swap partition becomes dm-crypt keyed from `/dev/urandom` at each boot; anything else is turned off; zram stays |
| Rootless build contexts, git clones and generated Containerfiles: 172-203 MB each, left behind when a build is killed (5.3 GB on 4 prod hosts, 2026-11-16) | `/tmp/aec-{ctx,git,build}-*` | `build_rootless.go:93`, `templates.go:391`, `templates.go:516`, `templates.go:664-671`, `gc_build.go:164-169` | `/tmp` is bind-mounted from `data/os/tmp` |
| `template.patch`: a tenant template rootfs rebuilt in full | `$TMPDIR/aec-patch-*` (`/tmp`) | `template_patch.go:78-94` | as above |
| Shared buildah RUN cache from before per-scope caches (older hosts) | `/var/tmp/buildah-cache-0` | `build_cache.go:128-133` | `/var/tmp` is bind-mounted from `data/os/var-tmp` |
| Guest strings of up to 200 runes, Dockerfile instructions, egress hostnames, guest stdout of platform execs | journald | `guesttext.go:9-23`, `containerfile_guard.go:168-173`, `egressproxy.go:2021`, `guest_trim.go:84` | `/var/log/journal` is bind-mounted from `data/os/journal` |
| Edge access log: method, Host and path of every request | journald | `apps/edge/src/server.ts:801`, `apps/edge/src/directListener.ts:302` | as above |
| Podman store on a host whose `/etc/containers/storage.conf` existed before install | `/var/lib/containers/storage` | `podman_storage.go:73-85` | new hosts get the data-volume store (`host-install.sh` writes the file before any build); old hosts are re-provisioned |
| Regional cache-agent chunks (template and volume chunks) | cache nodes' own data root, `/var/platinum/cache-l2` when co-located | `cmd/cache-agent/main.go:36`, `infra/scripts/install-cache-node.sh:473`, `install-cache-node.sh:946-949` | not covered: cache nodes are phase 3 (same recipe, their own installer) |
| Kernel crash dumps (`kdump-tools`, on by default on Ubuntu servers with enough RAM; per provider image unverified): kernel memory, the volume key included, written by the capture kernel | `/var/crash` on the OS disk | Ubuntu `kdump-tools` | `harden-os` turns `kdump-tools` off; `check` fails while it is active |
| Core dumps of edge-proxy, edge-direct, runner-cache (no `LimitCORE=0`) | `core_pattern` target | their units | not covered: set `LimitCORE=0` on them (follow-up). The host agent, vold, sharedfs and CH have `LimitCORE=0` (`platinum-host-agent.service:84`, `main.go:795-799`) |

Inside the guest, not on the host: `/tmp/.pt-vol-req-*`, `/tmp/.pt-reseed-*`, `/tmp/.pt-agent-*`
and the heredoc temp files are written through vsock into the guest's own disk
(`vol_legacy.go:158`, `clone_hygiene.go:278-279`, `heredoc.go:201`). That disk is on the data
volume.

Host secrets on the OS disk (`/etc/platinum/*`, `/var/lib/platinum/host-api-key`, the sealing
key) are not tenant data. They matter for key management, below.

## Options considered

| option | verdict |
|---|---|
| **dm-crypt / LUKS2 under the data filesystem** | **Chosen.** It covers everything on the volume, including filesystem metadata and free space, with one mechanism. XFS reflink, `O_DIRECT` and `fsync` are untouched, and it is in the stock kernel on every host. |
| fscrypt (per-directory) | Rejected. XFS has no fscrypt support in the pinned 6.8 kernel, and the data filesystem must be XFS because forks and backups need reflink. It also leaves metadata such as sizes and the directory tree in the clear. |
| Self-encrypting drives (Opal, `cryptsetup --hw-opal`) | Not now. Rented NVMe models differ by provider and box. The provider controls the PSID revert. The drive firmware's crypto cannot be verified. Key management has the same problem as LUKS. Keep it as a future zero-CPU option for drive models where the provider documents Opal. |
| Per-sandbox keys (guest-side or per-image dm-crypt) | Rejected for at-rest. A sandbox's root disk is a reflink clone of its template, and CAS chunks are shared between orgs, so per-sandbox keys break the copy-on-write sharing that forks and restores rely on. Per-sandbox crypto-shredding belongs in the storage layer (object storage), not on a host cache. |
| Encrypting the OS root as well | Not now. It needs an initramfs that unlocks with the TPM2. Ubuntu 24.04's initramfs-tools `cryptroot` has no `tpm2-device`, so this means moving to dracut or a UKI. Instead, the paths on the OS disk that carry tenant bytes move onto the encrypted volume. |
| Ephemeral key (a new random key at every boot) | Swap only. On the data volume, a reboot would destroy unsaved vold overlays (`docs/internal/root-disk-unsaved.md`) and the installed `builds/invm-agent`, `pt-ka` and guest `vmlinux`. |

## Design

### Layout

```
nvme0n1p4 + nvme1n1p4 ─ md RAID0 (/dev/md/ptdata) ─ LUKS2 "pt-data-luks" ─ /dev/mapper/ptdata ─ XFS reflink=1 "pt-data" ─ /var/platinum/data
nvme0n1p2, nvme1n1p2  ─ plain dm-crypt, /dev/urandom key per boot (ptswap0, ptswap1) ─ swap
/var/platinum/data/os/{tmp,var-tmp,journal} ─ bind ─ /tmp, /var/tmp, /var/log/journal
```

- **Cipher:** `aes-xts-plain64` with a 512-bit key (AES-256 in XTS), on 4096-byte
  sectors. The 4 KiB sectors halve the number of cipher calls compared with 512-byte ones, and
  XFS already uses 4 KiB blocks. It is safe for the I/O this volume serves:
  - Cloud Hypervisor opens a root disk buffered (`main.go:6211`, no `direct=on`).
  - Volume disks with `direct=on` are ublk nodes, not files on this volume
    (`vol_attach.go:617`).
  - The densify copy's `O_DIRECT` uses 16 MiB blocks (`densify.go:82`).
- **Flags,** persistent in the LUKS2 header so that every open uses them:
  - `no_read_workqueue`: a read is decrypted where it completes, not in kcryptd's queue. Measured:
    a cold 4 KiB read costs 1.0 µs instead of 22.7 µs at QD1, and the boot-shaped
    microbenchmark runs 38.5 ms instead of 138.6 ms.
  - Writes keep the kcryptd queue (no `no_write_workqueue`). Without the queue, every
    buffered write is encrypted by the one writeback thread: buffered writes through XFS fell
    68% instead of 10%. Every big writer on a host is buffered: the root disks, vold overlays
    and snapshots. See [Measured cost](#measured-cost).
  - `allow-discards`: XFS and vold free space constantly, and NVMe needs TRIM to stay fast. The
    price is that an attacker can see which blocks are in use, never what they hold.
- **KDF:** pbkdf2 at 1000 iterations. Every keyslot holds a high-entropy secret, so a slow KDF
  buys nothing and only slows each boot.
- **Old blocks:** before `luksFormat`, `wipefs -a` and then `blkdiscard` run on the new array.
  Both open it exclusively, so they refuse a device that is in use, and neither is ever forced.
  What the partitions held before (an earlier install, an earlier renter) is then not readable
  through the block device. A discard is not an erase: NVMe may keep the old cells. The
  runbook's rescue-mode `nvme sanitize` / `nvme format --ses` is the erase.

### Install flow (`PT_DATA_CRYPT=1`)

`infra/scripts/host-install.sh` and `infra/01-bootstrap.sh` (the one-command `/install.sh`)
both call `infra/scripts/setup-data-dir.sh`. The steps:

1. **Preflight, before any disk is touched**
   (`setup-data-crypt.sh preflight`, called from `setup-data-dir.sh` and
   `setup-data-raid0.sh`). It installs `cryptsetup-bin`, `systemd-cryptsetup` and
   `tpm2-tools`, then refuses the host if:
   - the kernel has no hardware `xts(aes)` (`xts-aes-aesni` or `-vaes`);
   - there is no `/dev/tpmrm0`;
   - the key source is `cp`, which is not built yet.
2. **Build the array** (`setup-data-raid0.sh`): RAID0 across the free NVMe data partitions, as
   before, with three additions:
   - partitions that are already `crypto_LUKS` are never taken;
   - with the switch on, LVM physical volumes are not taken either (Ubuntu's guided install
     puts the root LV on one, and it has no mount point of its own);
   - a locked encrypted `pt-data` is never rebuilt.

   If the format fails, the new array is taken apart again, so a re-run finds the
   partitions free.
3. **Format** (`setup-data-crypt.sh format`):
   1. Refuse a device that something holds (md, LVM, an open mapping), that is mounted, or
      that is active swap.
   2. Write a 64-byte install key to `/run` (tmpfs, mode 0600).
   3. `wipefs -a`, `blkdiscard`, `luksFormat`, then open the volume with the persistent flags.
   4. `systemd-cryptenroll --tpm2-device=auto --tpm2-pcrs=7`.
   5. Check that `cryptsetup open --test-passphrase --token-only` opens it with the TPM alone,
      then remove the install keyslot.
   6. Refuse if any keyslot remains that no token references, then shred the install key.

   On any failure the volume is `luksErase`d and its signature wiped, and the install stops.
   Nothing half-made survives a reboot, and the installer's re-run starts clean.
4. **Write `/etc/crypttab`:**
   `ptdata UUID=<luks> none luks,tpm2-device=auto,headless=true,discard,no-read-workqueue,nofail`.
   - `headless`: a TPM that will not unseal fails the unit at once, instead of waiting at boot
     for a passphrase nobody types.
   - `nofail`: the host still boots and answers SSH. Step 7 explains why `/tmp` does not
     take system services down with it.
5. **Swap** (`setup-data-crypt.sh swap`):
   - every plaintext swap line in `fstab` is commented out;
   - each disk swap partition with a PARTUUID becomes
     `ptswapN /dev/disk/by-partuuid/… /dev/urandom swap,cipher=aes-xts-plain64,size=512,nofail`;
   - anything else is turned off. A swap file is also deleted. An md-array swap is just turned
     off, so that host runs without disk swap;
   - zram is RAM and stays;
   - `RESUME=none` goes into the initramfs. Otherwise every boot waits for the old swap's
     UUID, which a re-keyed partition no longer has.
6. **Mount.** A plaintext data directory that is already mounted (a loop image or an old
   array) is refused first: building the encrypted volume beside it would leave two.
   - `fstab` gets `/dev/mapper/ptdata /var/platinum/data xfs defaults,noatime,nodiratime,nofail`.
   - Before mounting, the empty directory on the OS disk is made immutable (`chattr +i`). A
     writer that runs while the volume is locked gets `EPERM`, instead of writing plaintext
     onto the OS disk under the mount point.
7. **OS directories** (`bind-os-dirs`, only onto the LUKS2 mapper). `/tmp`, `/var/tmp` and
   `/var/log/journal` are bind-mounted from `data/os/*`. A `/tmp` that is already tmpfs is RAM
   and is kept. `01-bootstrap.sh`'s `chown` of `/var/platinum` skips `data/os`.
   - **`/tmp` and `/var/tmp`** are bound at boot by the oneshot service
     `platinum-data-os-binds.service`.
     - The service has `ConditionPathIsMountPoint=/var/platinum/data`, is ordered after the data
       mount and is ordered `Before=local-fs.target`.
     - They are deliberately neither fstab lines nor `tmp.mount`/`var-tmp.mount` files.
       systemd gives such a mount unit a hard dependency on the mount its bind source lives on,
       so a locked volume would fail it. Every `PrivateTmp=` service (logind, resolved,
       timesyncd) hard-requires `/var/tmp`, so those services would fail with it.
     - A bind made at run time has no unit file and carries no such dependency. When the volume
       stays locked, the service is skipped and the OS directories stay. The proof on a real
       host is the locked-volume drill in runbook step 7.
   - **The journal** is an fstab bind with `nofail,x-systemd.requires-mounts-for=/var/platinum/data`.
     When the volume is locked, the journal flush fails and journald keeps the logs in RAM,
     which is safe. journald is restarted onto the new journal.

   Then `harden-os` turns `kdump-tools` off. A crash dump goes to `/var/crash` on the OS disk,
   and it holds the volume key.
8. **Agent guard** (`guard`): a drop-in for `platinum-host-agent.service` with:
   - `RequiresMountsFor=/var/platinum/data`, plus `Requires=` and `After=` on
     `platinum-data-os-binds.service`;
   - `ExecStartPre=/bin/bash … setup-data-crypt.sh check-mount`. It passes only if:
     - `/var/platinum/data` is mounted from `/dev/mapper/ptdata`;
     - that mapping is an active LUKS2 one;
     - `/tmp` and `/var/tmp` are on the volume or in RAM.

     `bash` runs the script, so a roll that loses its exec bit cannot keep the agent down.

   Without the volume the agent does not start. The CP sees a silent host, and its `host_lost`
   path takes over.
9. **Contract** (`check`, also `infra/02-verify.sh` step 7b), all of the following must hold:
   - the data directory is on the LUKS2 mapper, with `aes-xts-plain64`, 4096-byte sectors and
     `no_read_workqueue` on and `no_write_workqueue` off;
   - every keyslot is a token's;
   - crypttab has a TPM2 entry;
   - the agent guard is in place;
   - no disk swap is plaintext;
   - `/tmp`, `/var/tmp` and the journal are on the volume or in RAM;
   - `kdump-tools` is not active.

   The install fails if any of these does not hold. The giga check `hosts.data_crypt_contract`
   (`verify/giga/checks_host_disk_crypt.py`) runs the same `check` on the pre-prod gate's
   lane:
   - an encrypted host must pass it;
   - a host installed without the switch must carry none of its pieces.

`host-install.sh` records `PT_DATA_CRYPT` in `/etc/platinum/host.env` and reads it back on a
re-run. The one-command `/install.sh` rewrites `host.env` without it. Either way, a host whose
disk carries the `pt-data-luks` label is held to the encrypted path whatever the environment
says, so a locked volume can never fall back to the plaintext loop image (layout B). With
`PT_DATA_CRYPT=1`, layout B, a plaintext `pt-data` and a missing TPM2 are all refusals, each
with the next step in its message.

### Boot

`systemd-cryptsetup@ptdata.service` unseals the key with the TPM2 and opens the volume. The
`fstab` mount and the binds follow, then the agent, which checks the mount first. The volume
is local and needs no network. On the loop-device proof the unlock took 104 ms (below).

## Key management

### Keys

- **Volume key:** 512 random bits per host per format, generated by `cryptsetup` on the host.
  It never leaves the host. It exists only wrapped in the LUKS2 header and in kernel memory
  while the volume is open.
- **Unlock factor (keyslot):** what wraps the volume key. One per host. The install-time key
  file is gone before the install ends.
- **No recovery key, on purpose.** The volume is a cache of object storage. A host that can no
  longer open it is re-provisioned empty. A recovery key would be one more secret next to, or
  far from, the disk, and nothing on the disk is worth it.

### Phase 1 (built): TPM2

The unlock factor is sealed to the host's TPM2 with PCR 7, the Secure Boot policy. PCR 7 does
not change on a kernel or initrd update, so a routine host roll never locks a volume. The key
is not next to the disk: the LUKS2 header holds only a TPM-wrapped blob, which no other TPM
can unwrap.

- **Protects against threats 1 and 3,** a drive that leaves the machine. Its data partitions
  are ciphertext; the loop-device proof shows that a different TPM cannot open the volume. Its
  OS slice is not covered, so rotate the host's credentials.
- **Threat 2, a returned server,** is covered only by the decommission step.
- **Does not fully protect against threat 4** (nor threat 2 without the decommission step). Rescue mode or another OS booted on the same
  machine sees the same PCR 7, and can unseal the key if it knows to look. Binding PCRs 4/9/11
  (boot loader, kernel, initrd) would close this, but every kernel update would then need a
  re-seal (systemd-pcrlock or signed PCR policies), and a missed one locks a host. Phase 2
  closes the gap without that fragility.
- **Coverage is unverified.** Which providers expose a TPM2 has not been checked: no fleet
  host was inspected for this change. The installer refuses a host without one. To survey
  the fleet, read-only, run
  `ls /dev/tpmrm0 && systemd-cryptenroll --tpm2-device=list` on each host.

### Phase 2 (designed): a key share from the control plane

The unlock factor becomes `HKDF-SHA256(cp_share ‖ tpm_share, "pt.host-disk.v1" ‖ host_id ‖ generation)`.
On a host with no TPM2, it is `cp_share` alone.

**`cp_share`** is 256 random bits per host and generation:

- **Created** by the CP when the host enrolls.
- **Stored** in the region's DB, sealed with the existing secrets keyring (`apps/api/src/secrets.ts`
  `encryptWithAad`, `kid` beside it, the way `profileArchive.ts` `sealDataKey` does). The AAD
  is `host_id` plus `generation`, so a ciphertext copied to another row does not open. No new
  secret has to go into the environment profiles.
- **Released** by `POST /internal/hosts/self/disk-key`, only if all of these hold:
  - the request carries the host's own `host:*` key;
  - it comes from the host's registered address, as the socket peer at the CP's edge. A
    header the client sets does not count;
  - the host is not retired;
  - `flags.host_disk_keys` is on (off by default).
- **Audited:** every release writes an audit event.
- **Allowlisted:** the route is added to `hostConfinement.ts`.

**`tpm_share`** is sealed with `systemd-creds encrypt --with-key=tpm2`, so phase 2 needs both
factors on a TPM host.

**Unlock unit.** `platinum-data-unlock.service`, ordered `After=network-online.target` and
`Before=` the data mount:

1. It fetches `cp_share`, retrying until the CP answers.
2. It derives the unlock factor and pipes it to `cryptsetup open --key-file=-`. It never
   reaches the disk or argv.

Making the CP a boot dependency costs no availability: a host that cannot reach the CP
cannot take placements anyway.

**Enrollment.** Phase 2 has to handle the install order, because the data volume is built
before the host has an id:

1. The installer keeps the install key in `/run`.
2. Once the agent has registered and `/var/lib/platinum/host-api-key` exists, it fetches
   `cp_share` and adds the derived keyslot.
3. It removes the install keyslot.

A reboot between steps 1 and 3 leaves a volume nobody can open. That host is empty, and the
installer re-run builds it again.

**Why this closes threat 4.**

- A stolen disk contains the host API key, because the OS disk is on the same drives, but it
  does not have the host's address.
- A provider rescue boot has the address, but the operator can revoke the host. Retiring it
  deletes `cp_share`.
- `tpm_share` binds the key to the machine.

### Rotation

| what | how | data rewrite |
|---|---|---|
| Unlock factor (TPM2 re-seal, a new phase-2 generation) | Online, while the TPM still unseals. Phase 1 on systemd 255 (Ubuntu 24.04), with `<dev>` the array: (1) `cryptsetup luksAddKey --token-only <dev> /run/k` adds a temporary key from a 0600 file on tmpfs; (2) `systemd-cryptenroll --unlock-key-file=/run/k --wipe-slot=tpm2 --tpm2-device=auto --tpm2-pcrs=7 <dev>`; (3) `cryptsetup luksRemoveKey <dev> /run/k`; (4) `setup-data-crypt.sh check`. Phase 2: add the new generation's keyslot, verify it, kill the old one | none |
| CP keyring (phase 2) | `PT_SECRETS_PREVIOUS_KEY` flow in `secrets.ts`: re-seal the rows, then drop the old key | none |
| Volume key | Re-provision the host (runbook). `cryptsetup reencrypt` works online but rewrites the whole array under live I/O; for a cache, drain + reformat is cheaper and simpler | the whole array |

### When a host dies or leaves

| event | what happens | operator |
|---|---|---|
| Host down, comes back | TPM unseals, volume opens, agent starts, nothing to do | nothing |
| TPM or motherboard replaced, TPM cleared, PCR 7 changed by a firmware `dbx` update or a Secure Boot shim/SBAT update (SBAT unverified) | `systemd-cryptsetup@ptdata` fails at once (`headless`). The agent does not start (guard), the CP marks the host lost and starts its boxes elsewhere. Unsaved writes on it are lost, as for any lost host | Confirm with `systemctl status systemd-cryptsetup@ptdata` over SSH, then re-provision it empty (runbook, from step 4) |
| Failed drive swapped by the provider | The RAID0 array is gone with it, which happens today too. The data partitions leave as ciphertext. The OS slice on that drive does not: it holds `host.env` | Re-provision (runbook), and rotate that host's credentials (its per-host API key and its S3 keys) |
| Server returned, or a host is decommissioned | — | Before handing it back, drain it, then `cryptsetup luksErase` the data array (crypto-shred: every keyslot gone), then sanitize both drives from rescue mode (`nvme sanitize`, or `nvme format --ses=1`; `blkdiscard` where neither is supported), and rotate the host's credentials. Phase 2: also retire the host (deletes `cp_share`) |
| Host unreachable and will not come back | The drives stay at the provider | Phase 1: the volume opens only on that machine, so ask the provider for a wipe and a TPM clear. Phase 2: retiring the host makes the disk unreadable on its own |

### Crypto-shredding

Destroying a host's data no longer needs a full-drive overwrite. `luksErase` wipes every
keyslot, and the array becomes noise. The loop-device proof shows that even the original TPM
cannot open it afterwards.

For drives that leave without us (threats 1 and 3):

- **Phase 1:** their data partitions need the machine's TPM to open.
- **Phase 2:** they also need the CP's share, which retiring the host deletes. After that, the
  key exists nowhere.

Per sandbox, deletion is still `unlink` plus discard. What a discard misses is ciphertext,
and the host's key is destroyed at decommission at the latest.

## Measured cost

**This is not host hardware.** No sandbox host was available for measurement:

- Production and Staging hosts are off limits.
- Development hosts are read-only for agents, and no repo doc allows benchmarks on them or on
  the bench hosts.

So the measurement used what was available: a Platinum microVM (a PTXP box) with an AMD
EPYC 8434P (Zen 4c), 16 vCPUs, kernel `6.8.0-88-generic` (the same kernel hosts pin,
`infra/pin-host-kernel.sh`), the `xts-aes-aesni` driver, cryptsetup 2.8.4 and fio 3.41.

The device is a 4 GiB RAM disk (`brd`), so it is never the bottleneck. Every difference
below is the encryption alone, which makes these numbers an **upper bound on the relative
cost**, not a prediction of NVMe throughput. The machine has no `/dev/kvm`, so no real
Cloud Hypervisor boot or restore was timed; the restore-shaped microbenchmark below stands in
for it.

**Run:** 2026-12-11T14:05Z, with this command:

```
sudo REPS=3 RUNTIME=10 RREPS=10 bash infra/scripts/data-crypt-bench.sh <out>
```

The same script runs on a host's real array in step 4 of the runbook.

**Configurations:** every LUKS2 one is `aes-xts-plain64`, 512-bit key, 4 KiB sectors.

| name | kcryptd queues |
|---|---|
| wq | the kernel default, both queues on |
| **rnowq** | `no_read_workqueue` only; **this is what the installer sets** |
| nowq | `no_read_workqueue` and `no_write_workqueue` |

**Cipher alone (CPU, no device).** `cryptsetup benchmark -c aes-xts-plain64 -s 512`, N=3:

- 2078–2085 MiB/s encrypt, 2078–2084 MiB/s decrypt, on one core;
- about 0.48 ns per byte: 2 µs of one core per 4 KiB, 0.5 ms per MiB.

**fio on the raw device:** median of N=3 runs, 10 s each after a 2 s ramp, `--direct=1`,
libaio. The buffered row writes through XFS with `--direct=0` and `end_fsync`.

| workload | plain | wq | **rnowq** | nowq |
|---|---|---|---|---|
| seq read 1 MiB, QD32, 1 job (MB/s) | 6326 | 5717 | **1848** | 1944 |
| seq read 1 MiB, QD32, 8 jobs (MB/s) | 37139 | 20730 | **12532** | 13971 |
| seq write 1 MiB, QD32, 1 job (MB/s) | 4649 | 6500 | **5992** | 1895 |
| buffered write through XFS, 8 jobs (MB/s) | 7819 | 6972 | **7064** | 2505 |
| rand read 4 KiB, QD32 × 4 jobs (k IOPS) | 855.7 | 369.5 | **490.9** | 490.3 |
| rand write 4 KiB, QD32 × 4 jobs (k IOPS) | 839.0 | 187.8 | **189.2** | 441.5 |
| rand read 4 KiB, QD1: p50 latency (µs) | 0.9 | 22.7 | **1.0** | 1.0 |

**Restore-shaped microbenchmark** on XFS `reflink=1`, N=10 per configuration, median ms
(p90 in the raw output). Each step is cold: the files are dropped from the page cache first.

| step | plain | wq | **rnowq** | nowq |
|---|---|---|---|---|
| reflink-clone a 1 GiB rootfs (`restore_clone`) | 31.7 | 29.5 | **29.6** | 28.3 |
| read a 1 GiB memory image, 1 MiB reads | 176.0 | 709.8 | **540.0** | 540.9 |
| 4096 random 4 KiB reads of the clone (boot reads) | 24.9 | 138.6 | **38.5** | 38.6 |
| 16384 random 4 KiB copy-on-write writes, then `fsync` | 2786 | 2838 | **2819** | 2749 |

**What follows for a host:**

- **Clone and restore setup:** no cost. A reflink clone is metadata-only (29.6 ms against
  31.7 ms plain).
- **Reads:** each cold byte costs the cipher's ~0.48 ns/byte of one core.
  - Cold boot reads: +3.3 µs per 4 KiB.
  - A cold 1 GiB memory image: +364 ms on a RAM disk.
  - On NVMe the device time comes on top and overlaps part of it. Not measured on NVMe; step 4
    of the runbook measures it.
  - A page-cache hit costs nothing, because the page cache holds plaintext. Warm restores
    (`warmSnapshotPageCache`) and hot templates do not decrypt at all.
- **Why rnowq:**
  - It matches nowq on every read row, and beats the default queues on random and cold reads:
    +3.3 µs per boot read against +27 µs with the queues on.
  - It keeps buffered writes at 7064 MB/s, against 2505 MB/s for nowq.
  - What it gives up:
    - Sequential `O_DIRECT` reads lose the queue's parallelism: one stream reaches 1848 MB/s
      against 5717 MB/s, and eight streams 12532 MB/s against 20730 MB/s (−40%). The densify
      copy is the only such reader on a host, and it runs at idle priority.
    - `O_DIRECT` 4 KiB random writes are capped at about 189 k IOPS per volume. No large
      writer on a host uses `O_DIRECT` 4 KiB writes.
- **CPU:** about one core per 2 GB/s of encrypted cold I/O, from the cipher rate above.
- **Loop-device proof:** the boot unlock (`systemd-cryptsetup attach`, the TPM2 token only)
  took 104 ms with a software TPM (`swtpm`). A hardware TPM's unseal is slower; that time is
  not measured.

**Not measured, and where it gets measured:**

| missing number | where it comes from |
|---|---|
| NVMe throughput and latency, encrypted and plain | runbook step 4, on the first drained Development host |
| A real Cloud Hypervisor boot (`waitGuestReady`) and snapshot restore on an encrypted host | the first Development host's own timings against the fleet, after the runbook |
| A hardware TPM2 unseal at boot | runbook step 7, after `sudo reboot` |

## Rollout

1. Merge with the switch off. No host changes; this is the PR.
2. Survey TPM2 presence per provider, read-only (command above). Hosts without one wait for
   phase 2.
3. On one Development host with a TPM2:
   - run the [runbook](host-disk-encryption-runbook.md), including the real-NVMe benchmark in
     its step 4;
   - put the measured numbers in this doc;
   - reboot it twice to prove the unattended unlock.
4. Staging, then Production, one host at a time by the runbook. Drain capacity bounds the
   pace. The owner decides when each environment starts.
5. Phase 2 (CP share), then cache nodes (phase 3, same recipe in `install-cache-node.sh`).
   Then `LimitCORE=0` on the edge and runner-cache units.

Until every host of an environment is encrypted, the DPA claim does not hold for that
environment. `setup-data-crypt.sh check` (and `02-verify.sh` 7b) is the per-host proof.
