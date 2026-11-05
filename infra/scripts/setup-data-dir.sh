#!/usr/bin/env bash
# The host data dir: /var/platinum/data on XFS with reflink=1. Forks and backups
# copy rootfs files with `cp --reflink=always` and refuse a full byte copy, so a
# data dir on ext4 (the stock Scaleway root) breaks both. Shared by
# infra/01-bootstrap.sh (the served /install.sh) and infra/scripts/host-install.sh.
# Idempotent: re-runs grow the loop image online.
set -euo pipefail
log()  { printf "\n\033[36m▶ %s\033[0m\n" "$*"; }
ok()   { printf "\033[32m✓ %s\033[0m\n" "$*"; }
warn() { printf "\033[33m⚠ %s\033[0m\n" "$*"; }

# Disk strategy — use the FULL disk, two auto-detected paths (docs/host-disk-layout.md):
#
#  (A) NATIVE (preferred — full 2-drive capacity): if the OS was installed with a
#      dedicated data volume labelled `pt-data` (the bulk of BOTH NVMes as one
#      partition / md-RAID0 / lvm), use it directly as xfs reflink=1 — no loop, best
#      I/O, the WHOLE disk. New nodes SHOULD ship this way: a tiny mirrored OS slice +
#      the rest of both drives as one big `pt-data` volume = ~7.5 TB usable.
#
#  (B) LOOP FALLBACK (stock Scaleway install): the default Elastic Metal install
#      RAID1-mirrors both NVMes into one ext4 root, and ext4 has NO reflink. Rather
#      than reinstall, host one xfs(reflink=1) image on the root fs, loop-mount it, and
#      size it to the WHOLE filesystem minus a 10% (>=80 GB) OS reserve. NO hardcoded
#      cap (the old fixed 1 TiB stranded most of a multi-TB host — 957 GB of 3.5 TB);
#      a re-run grows it online. This uses all the install exposes (~half the raw disk,
#      since RAID1 mirrors it) — reclaiming the mirrored half = reinstall with the (A)
#      layout. Override the loop size with DATA_DISK_SIZE_GB only to pin smaller.
mkdir -p /var/platinum/data
# (A0) One-command full-disk: if the data drives shipped as FREE partitions (the
# recommended small-OS layout — see docs/host-disk-layout.md) and pt-data isn't
# built yet, build it NOW so `curl …/install.sh | sudo bash` (which calls this
# script) lands on the WHOLE disk with NO manual setup-data-raid0 step. This is the
# fix for "the one-command install only gave half the disk": the installer never
# called setup-data-raid0, so a small-OS host silently fell to the loop fallback.
# No-op when pt-data already exists OR there are no free data parts (stock whole-
# disk RAID1 install → path (B) loop below, unchanged).
if ! blkid -L pt-data >/dev/null 2>&1; then
  _sdr_dir="$(cd "$(dirname "${BASH_SOURCE[0]:-$0}")/.." && pwd)"
  if [ -f "$_sdr_dir/setup-data-raid0.sh" ]; then
    bash "$_sdr_dir/setup-data-raid0.sh" --yes 2>&1 | grep -iE "Done:|No free|reflink|Building" || true
  fi
fi
DATA_DEV="$(blkid -L pt-data 2>/dev/null || true)"
if [ -n "$DATA_DEV" ]; then
  # ── (A) native dedicated data volume — full disk, no loop ──
  blkid "$DATA_DEV" 2>/dev/null | grep -q 'TYPE="xfs"' || { mkfs.xfs -m reflink=1 -f "$DATA_DEV" >/dev/null; ok "Formatted $DATA_DEV (xfs reflink=1)"; }
  grep -q " /var/platinum/data " /etc/fstab || echo "LABEL=pt-data /var/platinum/data xfs defaults,noatime,nodiratime 0 0" >> /etc/fstab
  mountpoint -q /var/platinum/data || mount /var/platinum/data
  ok "/var/platinum/data on NATIVE xfs reflink ($DATA_DEV — full disk)"
else
  # ── (B) auto-full xfs loop image on the root fs ──
  DATA_IMG="/var/platinum/data.xfs"
  data_parent=$(dirname "$DATA_IMG")
  fs_total_gb=$(df --block-size=G --output=size "$data_parent" 2>/dev/null | tail -1 | tr -dc '0-9')
  os_reserve_gb=$(( ${fs_total_gb:-0} / 10 )); [ "$os_reserve_gb" -lt 80 ] && os_reserve_gb=80
  auto_gb=$(( ${fs_total_gb:-0} - os_reserve_gb ))
  [ "${auto_gb:-0}" -lt 256 ] && auto_gb=512   # df failed / tiny fs -> safe floor, never a sliver
  DATA_SIZE_GB="${DATA_DISK_SIZE_GB:-$auto_gb}"
  if ! mountpoint -q /var/platinum/data; then
    if [ ! -f "$DATA_IMG" ]; then
      truncate -s "${DATA_SIZE_GB}G" "$DATA_IMG"
      mkfs.xfs -m reflink=1 -f "$DATA_IMG" >/dev/null
      ok "Created ${DATA_SIZE_GB} GB xfs loop image (reflink=1; no native data vol present)"
    fi
    grep -q "$DATA_IMG /var/platinum/data " /etc/fstab || \
      echo "$DATA_IMG /var/platinum/data xfs loop,defaults,noatime,nodiratime 0 0" >> /etc/fstab
    mount /var/platinum/data || mount -o loop "$DATA_IMG" /var/platinum/data
    ok "/var/platinum/data mounted (xfs reflink=1 loop, ${DATA_SIZE_GB}G)"
  fi
  # Online auto-grow to the full fs on every re-run.
  if mountpoint -q /var/platinum/data; then
    cur_bytes=$(stat -c %s "$DATA_IMG" 2>/dev/null || echo 0)
    want_bytes=$(( DATA_SIZE_GB * 1024 * 1024 * 1024 ))
    if [ "$cur_bytes" -lt "$want_bytes" ]; then
      log "Growing $DATA_IMG: $((cur_bytes / 1024 / 1024 / 1024))G -> ${DATA_SIZE_GB}G (online)"
      truncate -s "${DATA_SIZE_GB}G" "$DATA_IMG"
      loop_dev=$(losetup -j "$DATA_IMG" | head -1 | cut -d: -f1)
      if [ -n "$loop_dev" ]; then losetup -c "$loop_dev"; xfs_growfs /var/platinum/data >/dev/null; ok "XFS grown to ${DATA_SIZE_GB}G on $loop_dev"; else warn "no loop device for $DATA_IMG — re-mount may be needed"; fi
    fi
  fi
fi
