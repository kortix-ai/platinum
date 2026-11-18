#!/bin/sh
# Bring a guest booted before the disk-backed /tmp onto it, without touching
# what runs there now. Run as root inside the guest; the script is
# self-contained, so it can go over exec as one command string:
#
#   pt sandbox exec <id> "$(cat infra/scripts/pt-tmp-migrate.sh)"
#
# It never remounts a live /tmp: a process holding a file or socket there
# would keep the RAM copy and lose the path. Instead:
#   1. /sbin/pt-init gets the same pt-tmp block new templates bake in, in
#      place of its tmpfs line, so the next cold boot (resize, restore, host
#      loss) mounts /tmp on disk. /tmp is empty at boot, so nothing is lost.
#   2. While /tmp is still a tmpfs, the pt-tmp sweeper runs now and hourly,
#      so stale files stop holding RAM before that boot comes.
# Running it twice changes nothing.
set -eu
pt_init=${PT_INIT:-/sbin/pt-init}
pt_mounts=${PT_MOUNTS:-/proc/mounts}
old='mount -t tmpfs -o size=50%,mode=1777,nosuid,nodev tmpfs /tmp 2>/dev/null'

# Byte-identical to the block in template-from-docker.sh and
# build-guest-rootfs.sh (infra/test/pt-tmp-migrate.test.sh enforces it).
block=$(cat <<'PT_TMP'
# >>> pt-tmp — keep byte-identical in build-guest-rootfs.sh and
# template-from-docker.sh (infra/test/guest-tmp-on-disk.test.sh enforces it).
#
# /tmp on a size-capped DISK image, not on RAM. The rootfs is a fixed-size
# ext4; guest services that leak temp files (bun PTY mmap detritus, browser
# caches, opencode logs) used to fill it and wedge every SQLite user with
# ENOSPC, so /tmp needs its own cap. It used to get that cap from a tmpfs at
# 50% of RAM, and that cost RAM: a VM has no swap and a memory snapshot keeps
# tmpfs across stop/start, so every byte an agent writes to /tmp (virtualenvs,
# pip caches, uploads) is RAM the workload can never use again. Prod
# 2026-09-24: 2 of 17 active 4 GiB sandboxes had /tmp at 100% (1.96 GiB) and
# ran their agents out of memory.
#
# The image is capped at 25% of the rootfs (at least 1 GiB, never within
# 1 GiB of a full disk), recreated empty on every boot like a tmpfs, and
# mounted with `discard` so deleting a file returns its blocks to the rootfs.
# An image without mkfs.ext4, truncate or a loop device keeps the old tmpfs.
#
# A memory snapshot means a long-lived guest may never boot again, so an
# empty /tmp at boot is not a cleanup. Every hour, the sweeper deletes what
# nobody read, wrote or changed in 10 days (systemd-tmpfiles' /tmp default).
# `relatime` keeps atime current for files in use. The sweep needs GNU find:
# busybox 1.36 matches `-ctime +10` on a file changed today (Alpine 3.20,
# 2026-09-24), which would delete a just-extracted archive that keeps its
# original mtimes. Without GNU find or flock the sweep does nothing.
#
# Age alone lets one busy session fill the cap in a day. Above 80% full, the
# sweep also deletes the least recently read files until their disk blocks
# bring /tmp down to 60%. It never touches a file read, written or changed in
# the last hour, nor a name with a newline (the list is newline-separated).
#
# Either way a file goes only if `flock -n` can take it: a lock means someone
# is using it, whatever its timestamps say (the net keepalive holds
# /tmp/pt-ka.lock for its whole life and never touches it). Symlinks are not
# probed, since flock on a dangling one would create its target.
pt_tmp_img=${PT_TMP_IMG:-/var/lib/pt-tmp.ext4}
pt_tmp_dev=${PT_TMP_DEV:-/dev}
pt_tmp_on_disk() {
  command -v mkfs.ext4 >/dev/null 2>&1 || return 1
  command -v truncate >/dev/null 2>&1 || return 1
  [ -e "$pt_tmp_dev/loop-control" ] || [ -e "$pt_tmp_dev/loop0" ] || return 1
  set -- $(df -Pk / 2>/dev/null | awk 'NR==2 {print $2, $4}')
  [ -n "${2:-}" ] || return 1
  pt_tmp_cap=$(( $1 / 4 ))
  [ "$pt_tmp_cap" -ge 1048576 ] || pt_tmp_cap=1048576
  [ "$pt_tmp_cap" -le $(( $2 - 1048576 )) ] || pt_tmp_cap=$(( $2 - 1048576 ))
  [ "$pt_tmp_cap" -ge 262144 ] || return 1
  mkdir -p "${pt_tmp_img%/*}" && rm -f "$pt_tmp_img" \
    && truncate -s "$(( pt_tmp_cap * 1024 ))" "$pt_tmp_img" \
    && mkfs.ext4 -q -F -m 0 -O ^has_journal -E lazy_itable_init=1,nodiscard "$pt_tmp_img" \
    && mount -t ext4 -o loop,relatime,nosuid,nodev "$pt_tmp_img" /tmp \
    && chmod 1777 /tmp && return 0
  rm -f "$pt_tmp_img"
  return 1
}
pt_tmp_used() { df -Pk "$1" 2>/dev/null | awk 'NR==2 && $2 > 0 {print int($3 * 100 / $2)}'; }
pt_tmp_sweep() {
  # /tmp is mounted without discard: online discard on the loop device becomes
  # fallocate(PUNCH_HOLE) on its image in /, issued without freeze protection,
  # so it wrote into / while vold held it frozen for a commit (prod 2026-11-04,
  # ext4_journal_check_start warning). The space of deleted files goes back to
  # / here instead, once an hour.
  command -v fstrim >/dev/null 2>&1 && fstrim "$1" >/dev/null 2>&1
  find --version 2>/dev/null | grep -q 'GNU findutils' || return 0
  command -v flock >/dev/null 2>&1 || return 0
  find "$1" -xdev -mindepth 1 -atime +10 -mtime +10 -ctime +10 \
    \( -type l -delete -o -type f -exec flock -n {} rm -f -- {} \; \)
  find "$1" -xdev -mindepth 1 -type d -empty -mtime +10 -ctime +10 -delete
  [ "$(pt_tmp_used "$1")" -gt 80 ] 2>/dev/null || return 0
  pt_tmp_need=$(df -Pk "$1" | awk 'NR==2 {print int(($3 - $2 * 0.6) * 1024)}')
  find "$1" -xdev -mindepth 1 -type f -amin +60 -mmin +60 -cmin +60 \
      ! -name "$(printf '*\n*')" -printf '%A@\t%b\t%p\n' \
    | sort -n \
    | awk -F '\t' -v need="$pt_tmp_need" 'freed >= need {exit}
        {freed += $2 * 512; sub(/^[^\t]*\t[^\t]*\t/, ""); print}' \
    | while IFS= read -r f; do flock -n "$f" rm -f -- "$f"; done
}
# Built in the BACKGROUND: the image's mkfs + loop mount is ~100 ms that nothing
# before invm-agent needs (measured in a dev guest 2026-10-28: truncate 5 ms,
# mkfs 81 ms, loop mount 21 ms on a 10 GiB root, more on a larger one), so it
# runs while the rest of boot does and is waited for just before invm-agent
# starts -- the moment the sandbox can be reached at all (wait "$PT_TMP_PID").
#
# What the image itself shipped in /tmp is hidden by that mount, so
# template-from-docker.sh moves it to /var/lib/pt-image-tmp at build time and it
# is copied into the fresh /tmp here, as Docker would show it. Only onto a fresh
# mount, never into the rootfs's own /tmp directory.
pt_tmp_seed=${PT_TMP_SEED:-/var/lib/pt-image-tmp}
pt_tmp_seed() {
  [ -d "$pt_tmp_seed" ] || return 0
  awk '$2 == "/tmp" {f = 1} END {exit !f}' "${PT_TMP_MOUNTS:-/proc/mounts}" 2>/dev/null || return 0
  cp -a "$pt_tmp_seed/." /tmp/ 2>/dev/null
  chmod 1777 /tmp
}
( { pt_tmp_on_disk >/dev/null 2>&1 \
  || mount -t tmpfs -o size=50%,mode=1777,nosuid,nodev tmpfs /tmp 2>/dev/null; }; pt_tmp_seed ) &
PT_TMP_PID=$!
( while sleep 3600; do pt_tmp_sweep /tmp; done ) >/dev/null 2>&1 &
# <<< pt-tmp
PT_TMP
)

if grep -q '^# >>> pt-tmp' "$pt_init"; then
  echo "pt-init: already mounts /tmp on disk"
elif [ "$(grep -cxF -- "$old" "$pt_init")" = 1 ]; then
  new="$pt_init.pt-tmp.$$"
  trap 'rm -f "$new"' EXIT
  # The block builds /tmp in the background; templates wait for it just before
  # invm-agent starts. An old pt-init has no such wait, so the migrated one
  # waits right here: the same synchronous /tmp it had, never a half-built one.
  OLD=$old BLOCK=$block WAIT='wait "$PT_TMP_PID" 2>/dev/null' \
    awk '$0 == ENVIRON["OLD"] {print ENVIRON["BLOCK"]; print ENVIRON["WAIT"]; next} {print}' "$pt_init" > "$new"
  chmod "$(stat -c %a "$pt_init")" "$new"
  sh -n "$new"
  mv -f "$new" "$pt_init"
  sync
  echo "pt-init: patched; the next cold boot mounts /tmp on disk"
else
  echo "pt-init: no tmpfs /tmp line; left alone"
fi

if [ "$(awk '$2 == "/tmp" {t = $3} END {print t}' "$pt_mounts")" = tmpfs ]; then
  if find --version 2>/dev/null | grep -q 'GNU findutils' \
      && command -v flock >/dev/null && command -v setsid >/dev/null; then
    sweep=$(printf '%s\n' "$block" | sed -n '/^pt_tmp_used() {/p; /^pt_tmp_sweep() {/,/^}/p')
    eval "$sweep"
    pt_tmp_sweep /tmp || true
    # setsid: exec kills its process group on return. The lock keeps one loop.
    setsid sh -c "$sweep"'
      exec 9>/run/pt-tmp-sweep.lock && flock -n 9 || exit 0
      while sleep 3600; do pt_tmp_sweep /tmp; done' </dev/null >/dev/null 2>&1 &
    # Let setsid land before this exec returns and its group is killed (the
    # race startGuestNetKeepalive documents: an un-slept launch dies ~half
    # the time).
    sleep 0.2
    echo "sweeper: swept now, and hourly until the next cold boot"
  else
    echo "sweeper: needs GNU find, flock and setsid; not started"
  fi
fi
# A disk-backed /tmp from before 2026-11-04 is mounted with discard, and its
# discards reach / as punch holes that skip freeze protection (they wrote into
# / while vold held it frozen for a commit). Drop it live: a remount keeps
# every open file and socket. The next cold boot mounts it without discard.
if awk '$2 == "/tmp" && $3 == "ext4" && $4 ~ /(^|,)discard(,|$)/ {f = 1} END {exit !f}' "$pt_mounts"; then
  if mount -o remount,nodiscard /tmp 2>/dev/null; then
    echo "/tmp: discard dropped"
  else
    echo "/tmp: still mounted with discard (remount refused)"
  fi
fi
if grep -q '^# >>> pt-tmp' "$pt_init" && grep -q 'loop,discard,relatime' "$pt_init"; then
  nd="$pt_init.nodiscard.$$"
  sed 's/loop,discard,relatime/loop,relatime/' "$pt_init" > "$nd" \
    && chmod "$(stat -c %a "$pt_init" 2>/dev/null || stat -f %Lp "$pt_init")" "$nd" && sh -n "$nd" \
    && mv -f "$nd" "$pt_init" && sync && echo "pt-init: /tmp mounts without discard from the next cold boot"
  rm -f "$nd"
fi
df -Pm /tmp | awk 'NR == 2 {print "/tmp: " $3 " of " $2 " MB used"}'
