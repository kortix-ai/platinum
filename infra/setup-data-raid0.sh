#!/usr/bin/env bash
# Build the FULL-capacity SINGLE data volume: RAID0 across every free large NVMe data
# partition -> xfs(reflink=1) labelled `pt-data`, which 01-bootstrap.sh then mounts
# at /var/platinum/data (native, no loop, whole disk). Run ONCE on a host installed with
# a SMALL OS slice (the rest of both drives left as free data partitions — see
# docs/host-disk-layout.md). For a stock whole-disk-RAID1 install there's nothing to do
# here (bootstrap uses the auto-full loop; full raw capacity needs the OS-small reinstall).
#
# SAFETY: only consumes NVMe partitions that are >100 GiB, NOT mounted, and NOT a member
# of any md/RAID array — so it can never touch the partition(s) holding the running OS.
set -euo pipefail
[ "$(id -u)" = 0 ] || { echo "must run as root"; exit 1; }
LABEL=pt-data

if blkid -L "$LABEL" >/dev/null 2>&1; then
  echo "pt-data already exists: $(blkid -L "$LABEL") — nothing to do."; exit 0
fi
# An encrypted pt-data that is locked shows no pt-data label. It is never a
# reason to build a new one (docs/internal/host-disk-encryption.md).
if blkid -L pt-data-luks >/dev/null 2>&1; then
  echo "[data-crypt] an encrypted pt-data exists on $(blkid -L pt-data-luks) and is locked — not rebuilding it."; exit 0
fi
CRYPT_SH="$(cd "$(dirname "$0")" && pwd)/scripts/setup-data-crypt.sh"

# Candidate data partitions: NVMe parts, unmounted, not RAID members, >100 GiB.
# Per-device probes (lsblk -dno COLUMN <dev>) — NOT `lsblk -rno … | awk '$4==…'`:
# a clean data partition has BLANK FSTYPE+MOUNTPOINT, those empty columns collapse
# under awk's default field-splitting, $4 shifts off "part", and detection silently
# found NOTHING (the node-2 install bug). One column per probe = position-proof.
parts=()
for dev in /dev/nvme*n*p[0-9]*; do
  [ -b "$dev" ] || continue
  [ "$(lsblk -dno TYPE "$dev" 2>/dev/null)" = part ] || continue
  [ -n "$(lsblk -dno MOUNTPOINT "$dev" 2>/dev/null)" ] && continue
  [ "$(lsblk -dno FSTYPE "$dev" 2>/dev/null)" = linux_raid_member ] && continue
  [ "$(lsblk -dno FSTYPE "$dev" 2>/dev/null)" = crypto_LUKS ] && continue
  # Encrypted builds never take an LVM physical volume (Ubuntu's guided install
  # puts the root LV on one, with no mount point of its own).
  [ "${PT_DATA_CRYPT:-}" = 1 ] && [ "$(lsblk -dno FSTYPE "$dev" 2>/dev/null)" = LVM2_member ] && continue
  sz=$(blockdev --getsize64 "$dev" 2>/dev/null || echo 0)
  [ "$sz" -lt $((100*1024*1024*1024)) ] && continue
  parts+=("$dev")
done

if [ "${#parts[@]}" -eq 0 ]; then
  echo "No free large NVMe data partitions found — looks like a stock whole-disk install."
  echo "Full capacity needs an OS-small reinstall (docs/host-disk-layout.md); bootstrap will"
  echo "use the auto-full loop meanwhile."
  lsblk; exit 1
fi

# PT_DATA_CRYPT=1: refuse a host that cannot carry the encrypted volume (no
# TPM2, no AES-NI) before a single partition is wiped.
if [ "${PT_DATA_CRYPT:-}" = 1 ]; then bash "$CRYPT_SH" preflight; fi

echo "Will build '$LABEL' (RAID0, xfs reflink=1) from:"; printf '   %s (%s GiB)\n' \
  $(for p in "${parts[@]}"; do echo "$p $(( $(blockdev --getsize64 "$p")/1024/1024/1024 ))"; done)
if [ "${1:-}" != "--yes" ]; then read -rp "These will be WIPED. Proceed? (y/N) " a; [ "$a" = y ] || { echo aborted; exit 1; }; fi

if [ "${#parts[@]}" -ge 2 ]; then
  TARGET=/dev/md/ptdata
  # --homehost=any: do NOT stamp the array with the machine's hostname. mdadm aborts
  # with "hostname contains invalid characters" on some hosts, and a hostname-pinned
  # array also won't auto-assemble after a rename/reimage. The data volume is host-
  # agnostic (reproducible from S3 CAS), so make it homehost-independent.
  mdadm --create "$TARGET" --level=0 --raid-devices="${#parts[@]}" \
    --homehost=any --name=ptdata --run "${parts[@]}"
  mdadm --detail --scan | grep -i ptdata >> /etc/mdadm/mdadm.conf 2>/dev/null || true
  update-initramfs -u >/dev/null 2>&1 || true
else
  TARGET="${parts[0]}"   # single data partition — no RAID needed, still one volume
fi
if [ "${PT_DATA_CRYPT:-}" = 1 ]; then
  # LUKS2 under the filesystem; TARGET becomes /dev/mapper/ptdata. A failed
  # format leaves no volume (setup-data-crypt.sh wipes it); take the new array
  # apart too, so the installer's re-run finds the free partitions again.
  ARRAY="$TARGET"
  if ! TARGET=$(bash "$CRYPT_SH" format "$ARRAY"); then
    if [ "${#parts[@]}" -ge 2 ]; then
      mdadm --stop "$ARRAY" >/dev/null 2>&1 || true
      mdadm --zero-superblock "${parts[@]}" >/dev/null 2>&1 || true
      sed -i '/name=[^ ]*ptdata/d' /etc/mdadm/mdadm.conf 2>/dev/null || true
    fi
    echo "[data-crypt] FATAL: the encrypted data volume was not built (above); the data partitions are free again" >&2
    exit 1
  fi
  echo "Building $LABEL on $TARGET (LUKS2, key sealed to this host's TPM2)"
fi
mkfs.xfs -m reflink=1 -L "$LABEL" -f "$TARGET"
# The partitions just wiped may still be named in /etc/fstab (a Scaleway install
# mounts its data partition at /data). Their UUIDs are gone now, and a boot
# would hang on them in emergency mode, so drop those entries.
bash "$(dirname "$0")/scripts/fstab-drop-stale.sh" || true
sz=$(blockdev --getsize64 "$TARGET" 2>/dev/null || echo 0)
echo "Done: $LABEL on $TARGET (~$(( sz/1000000000 )) GB / $(( sz/1000000000000 )).$(( sz/100000000000%10 )) TB)."
echo "Run install.sh / 01-bootstrap.sh next — it auto-mounts LABEL=$LABEL at /var/platinum/data"
echo "(native xfs reflink, full disk; no loop)."
