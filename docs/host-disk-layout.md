# Host disk layout

Platinum hosts need a **reflink-capable** filesystem at `/var/platinum/data` (XFS) —
`restore_clone` reflink-clones template rootfs for sub-second forks — and should use
the **full disk**. All local data (template rootfs, CAS chunks, snapshots, per-sandbox
writable disks) is **reproducible** (rootfs from S3 CAS, memory dumps re-baked on demand), so local
redundancy buys little; mirroring half the disk away (RAID1) is wasted capacity for this
workload.

`infra/01-bootstrap.sh` auto-detects two layouts:

## (A) NATIVE — preferred, full 2-drive capacity

Install the OS with a dedicated data volume **labelled `pt-data`**: a tiny mirrored
OS slice + the rest of BOTH NVMes as one volume (md-RAID0 or LVM), `mkfs.xfs -m reflink=1
-L pt-data`. Bootstrap finds the label and mounts it directly — **no loop, best I/O,
the whole disk**.

Recommended partitioning for a 2 × 3.84 TB NVMe Scaleway bare-metal node (~7.5 TB usable):

| partition | size | use |
|---|---|---|
| `nvmeXn1p1` | 512 MB | EFI (one used) |
| `nvmeXn1p2` | 4 GB | swap (each) |
| `nvme0n1p3` + `nvme1n1p3` | ~64 GB | **RAID1** → `/` (OS — small, so the mirror is cheap) |
| `nvme0n1p4` + `nvme1n1p4` | rest (~3.78 TB ea) | **RAID0** → `mkfs.xfs -m reflink=1 -L pt-data` |

```
mdadm --create /dev/md/data --level=0 --raid-devices=2 /dev/nvme0n1p4 /dev/nvme1n1p4
mkfs.xfs -m reflink=1 -L pt-data /dev/md/data
```

Set this via the Scaleway install **partitioning** config (console "custom partitioning"
or the install API `partitioning` field) — it must be done at OS-install time, before
`install.sh` runs. **RAID0** (not RAID1) because sandbox data is reproducible: a disk loss
= reschedule + re-fetch from S3, not data loss. The bootstrap then uses the volume natively.

## Procedure — reinstall this host / add a new host at full capacity

Reimaging a Scaleway bare-metal box is a **Scaleway console/API operation** (it wipes +
re-images the OS) — it cannot be done over SSH, because the OS lives on the disk being
repartitioned. Steps (≈10–20 min; the box comes back empty and re-fetches templates from
S3 CAS — re-bake the default-template warm template after):

1. **Scaleway console → the server → Install/Reinstall**, OS = Ubuntu, and choose **custom
   partitioning**: leave the OS on a small RAID1 slice (~64 GB) and leave the rest of BOTH
   NVMes as free partitions (do NOT let it RAID1 the whole disk). If the console can't
   express it, install default, then on first boot the OS-small layout is what matters —
   the data partitions must be free + unmounted.
2. **Run the one-command installer — that's the whole thing:**
   ```
   curl -fsSL -H "Authorization: Bearer <BOOTSTRAP_TOKEN>" https://api.<dom>/install.sh \
     | sudo bash -s -- <BOOTSTRAP_TOKEN> [API_URL] [REGION] [ZONE]
   ```
   `01-bootstrap.sh` (which the installer calls) **auto-detects the free NVMe data
   partitions and builds the full-capacity `pt-data` volume itself** (RAID0 → xfs
   reflink=1, the WHOLE disk) before mounting it natively at `/var/platinum/data`
   (path A): full ~7.5 TB, no loop. **No manual `setup-data-raid0.sh` step** — the
   installer used to skip it, silently landing a small-OS host on the half-disk loop;
   the bootstrap now runs it for you. No free data parts (stock whole-disk RAID1
   install) → it falls back to the auto-full loop, path B.

   (`setup-data-raid0.sh` is still runnable standalone — e.g. to (re)build the volume
   without a full reinstall — but the one-command no longer requires it. Safe: only
   touches >100 GiB NVMe partitions that are unmounted and not in any md array.)

To automate end-to-end (`+ provision host` rents + installs + self-bootstraps), implement
`POST /v1/admin/hosts/providers/scaleway/provision` (cluster.ts, currently 501) with the
above partitioning baked into the install `partitioning` field — needs a Scaleway API key.

## (B) LOOP FALLBACK — stock Scaleway install, zero reinstall

The default bare-metal install RAID1-mirrors both NVMes into one **ext4** root, which has
**no reflink**. Bootstrap hosts an `xfs(reflink=1)` image on the root fs and loop-mounts it,
**auto-sized to the whole filesystem** minus a 10% (≥80 GB) OS reserve. No hardcoded cap (the
old fixed 1 TiB stranded most of a multi-TB host — 957 GB of 3.5 TB, then refused all
placement once `disk_allocated` hit the sliver); a bootstrap re-run grows it online.

This uses everything the install exposes — but RAID1 mirrors the disk, so that's only ~half
the raw capacity. **Reclaiming the mirrored half = reinstall with layout (A).**

On an older host that already has data directly in `/var/platinum/data`, bootstrap migrates
the tree through a temporary XFS mount and byte-verifies it before installing the final mount.
It fails closed if the host-agent/Cloud Hypervisor is still active or if both the old tree and
the loop image contain data: drain and stop the host first; never merge two live data roots.

### Growing an existing layout-(B) host online (non-destructive)
```
truncate -s <N>G /var/platinum/data.xfs
losetup -c "$(losetup -j /var/platinum/data.xfs | cut -d: -f1)"
xfs_growfs /var/platinum/data
sudo systemctl restart platinum-host-agent   # re-registers disk_total (read at startup, not per-heartbeat)
```
Going from (B) to full-disk (A) requires a reinstall: drain the host first
(`POST /v1/admin/hosts/:id/drain` — ephemeral sandboxes auto-stop + cold-migrate off once a
second host exists), reinstall with layout (A), re-run `install.sh`.

## Capacity reality (app default box = 2 vCPU / 6 GB / 20 GB)

**RAM is the per-host ceiling**, not disk: 377 GB ÷ 6 GB ≈ **62 boxes**, needing ~1.24 TB of
disk-quota. So even layout (B)'s ~half-disk (e.g. 3 TB on a 3.5 TB RAID1 root) is 2–3× more
disk than a RAM-full host can use. Layout (A)'s full capacity matters for larger-disk boxes,
many custom templates, or headroom — not for raw app box count, which is RAM-bound.

CPU is a non-issue: the host registers `cpu_total` at 5× overcommit (480 vCPU on 96 threads)
and real usage is ~0.12 cores/idle-box; the `overcommit.host_cpu_refuse_pct` (85%) guard is
the backstop.
