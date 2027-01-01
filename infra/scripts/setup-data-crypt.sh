#!/usr/bin/env bash
# Encryption at rest for a sandbox host's data volume and swap
# (docs/internal/host-disk-encryption.md). Off unless the installer runs with
# PT_DATA_CRYPT=1; setup-data-raid0.sh and setup-data-dir.sh call it then.
#
#   setup-data-crypt.sh preflight          AES-NI, the tools and the key source, before
#                                          any disk is touched
#   setup-data-crypt.sh format <blockdev>  LUKS2 on a NEW, unused data volume, its key
#                                          sealed to this host's TPM2, opened as
#                                          /dev/mapper/ptdata (printed on stdout)
#   setup-data-crypt.sh swap               every disk swap becomes dm-crypt with a
#                                          new random key each boot, or is turned off
#   setup-data-crypt.sh bind-os-dirs       /tmp, /var/tmp and the journal, which carry
#                                          tenant bytes, move onto the encrypted volume
#   setup-data-crypt.sh harden-os          no kernel crash dumps (they hold the key) on
#                                          the plaintext OS disk
#   setup-data-crypt.sh guard              the host agent refuses to start unless the
#                                          data dir, /tmp and /var/tmp are encrypted
#   setup-data-crypt.sh seal-mountpoint    the empty mount point under the volume refuses writes
#   setup-data-crypt.sh check-mount        exit 0 only if the agent may start (its guard)
#   setup-data-crypt.sh check              the whole contract (02-verify.sh, the runbook)
#
# The key: cryptsetup makes a random 512-bit volume key that never leaves this
# host. The only keyslot that opens it is a TPM2 one (systemd-cryptenroll), so a
# drive that leaves this machine is ciphertext. The install-time key lives in
# /run (tmpfs) for the seconds between luksFormat and the TPM2 enrollment and is
# removed from the header once the TPM2 slot is proven to open it. There is no
# recovery key on purpose: the volume is a cache of object storage, and a host
# whose TPM no longer opens it is re-provisioned empty (the runbook).
#
# PT_DATA_CRYPT_KEY_SOURCE picks the unlock factor. tpm2 is the only one built;
# cp (the control plane releasing a per-host key to the host at boot) is the
# design's phase 2, and asking for it refuses rather than install something else.
set -euo pipefail

NAME=ptdata                       # /dev/mapper/ptdata, systemd-cryptsetup@ptdata.service
LUKS_LABEL=pt-data-luks           # the LUKS2 header label; the XFS inside is pt-data
DATA_DIR="${PT_DATA_DIR:-/var/platinum/data}"
CRYPTTAB="${CRYPTTAB:-/etc/crypttab}"
FSTAB="${FSTAB:-/etc/fstab}"
SYSTEMD_DIR="${SYSTEMD_DIR:-/etc/systemd/system}"
INITRAMFS_CONF_DIR="${INITRAMFS_CONF_DIR:-/etc/initramfs-tools/conf.d}"
KEY_DIR="${PT_DATA_CRYPT_KEY_DIR:-/run}"
KEY_SOURCE="${PT_DATA_CRYPT_KEY_SOURCE:-tpm2}"
# PCR 7 is the Secure Boot policy: stable across kernel and initrd updates, so a
# routine host roll never locks the volume. See the design doc for what it does
# and does not protect against.
TPM2_PCRS="${PT_DATA_CRYPT_TPM2_PCRS:-7}"
TPM_DEV="${PT_TPM_DEV:-/dev/tpmrm0}"
SYS_BLOCK="${PT_SYS_BLOCK:-/sys/class/block}"
PROC_SWAPS="${PROC_SWAPS:-/proc/swaps}"
SELF="$(cd "$(dirname "${BASH_SOURCE[0]:-$0}")" && pwd)/$(basename "${BASH_SOURCE[0]:-$0}")"

say()  { printf '[data-crypt] %s\n' "$*" >&2; }
die()  { printf '[data-crypt] FATAL: %s\n' "$*" >&2; exit 1; }

# Replace a config file in one rename, never half-written.
replace_file() {  # $1=target $2=new content file $3=mode
  local t
  t="$(mktemp "$(dirname "$1")/.$(basename "$1").XXXXXX")"
  cat "$2" > "$t"; chmod "${3:-0644}" "$t"; mv -f "$t" "$1"
}

# ── preflight ────────────────────────────────────────────────────────────────
ensure_tools() {
  local missing=()
  command -v cryptsetup >/dev/null 2>&1 || missing+=(cryptsetup-bin)
  command -v jq >/dev/null 2>&1 || missing+=(jq)
  if [ "$KEY_SOURCE" = tpm2 ]; then
    command -v systemd-cryptenroll >/dev/null 2>&1 || missing+=(systemd-cryptsetup)
    command -v tpm2_getcap >/dev/null 2>&1 || missing+=(tpm2-tools)
  fi
  if [ "${#missing[@]}" -gt 0 ] && command -v apt-get >/dev/null 2>&1; then
    say "installing ${missing[*]}"
    DEBIAN_FRONTEND=noninteractive apt-get install -y -q --no-install-recommends "${missing[@]}" >/dev/null
  fi
  command -v cryptsetup >/dev/null 2>&1 || die "cryptsetup is missing"
}

# Software AES is ~10x slower than AES-NI and would tax every sandbox boot and
# restore; refuse a host whose kernel has no accelerated XTS rather than ship it.
need_hw_aes() {
  modprobe dm_crypt 2>/dev/null || true
  modprobe aesni_intel 2>/dev/null || true
  grep -qE '^driver *: *xts-aes-(aesni|vaes)' "${PROC_CRYPTO:-/proc/crypto}" \
    || die "no hardware-accelerated xts(aes) in the kernel (no xts-aes-aesni/vaes driver in /proc/crypto)"
}

need_key_source() {
  case "$KEY_SOURCE" in
    tpm2)
      [ -c "$TPM_DEV" ] || die "PT_DATA_CRYPT_KEY_SOURCE=tpm2 but this host has no TPM2 ($TPM_DEV). Install without PT_DATA_CRYPT, or wait for the cp key source (docs/internal/host-disk-encryption.md, phase 2)."
      [ -n "$(systemd-cryptenroll --tpm2-device=list 2>/dev/null | sed 1d)" ] \
        || die "systemd-cryptenroll lists no TPM2 device"
      ;;
    cp) die "PT_DATA_CRYPT_KEY_SOURCE=cp is phase 2 of docs/internal/host-disk-encryption.md and is not built yet" ;;
    *)  die "unknown PT_DATA_CRYPT_KEY_SOURCE '$KEY_SOURCE' (tpm2)" ;;
  esac
}

# ── format ───────────────────────────────────────────────────────────────────
crypttab_line() {  # $1=LUKS UUID
  # headless: a TPM that will not unseal fails the unit at once instead of
  # waiting forever for a passphrase nobody types. nofail: the host still boots
  # and answers SSH; the agent stays down (guard) and the CP moves its boxes.
  printf '%s UUID=%s none luks,tpm2-device=auto,headless=true,discard,no-read-workqueue,nofail\n' "$NAME" "$1"
}

crypttab_set() {  # $1=LUKS UUID — exactly one uncommented entry for $NAME
  local tmp
  tmp="$(mktemp)"
  if [ -f "$CRYPTTAB" ]; then awk -v n="$NAME" '$1 != n' "$CRYPTTAB" > "$tmp"; fi
  crypttab_line "$1" >> "$tmp"
  replace_file "$CRYPTTAB" "$tmp" 0644; rm -f "$tmp"
}

# Why a device must not be formatted: something holds it (an md array, LVM, an
# open mapping), it or a child is mounted, or it is swap. Empty when it is free.
dev_in_use() {  # $1=dev
  local real b
  real="$(readlink -f "$1")"; b="$(basename "$real")"
  local h; h="$(find "$SYS_BLOCK/$b/holders" -mindepth 1 -maxdepth 1 -printf '%f ' 2>/dev/null || true)"
  if [ -n "$h" ]; then echo "held by $h"; return; fi
  if [ -n "$(lsblk -nro MOUNTPOINT "$real" 2>/dev/null | tr -d '[:space:]')" ]; then echo "mounted"; return; fi
  if awk -v d="$real" '$1 == d { f = 1 } END { exit !f }' "$PROC_SWAPS" 2>/dev/null; then echo "active swap"; return; fi
}

cmd_format() {
  local dev=${1:-}
  [ -b "$dev" ] || die "format needs a block device, got '$dev'"
  [ "$(id -u)" = 0 ] || die "must run as root"
  ensure_tools; need_hw_aes; need_key_source
  if cryptsetup isLuks "$dev" 2>/dev/null; then
    die "$dev is already LUKS; this never reformats an existing volume (re-provision by the runbook)"
  fi
  local busy; busy="$(dev_in_use "$dev")"
  [ -z "$busy" ] || die "$dev is in use ($busy); refusing to format it"
  [ ! -e "/dev/mapper/$NAME" ] || die "/dev/mapper/$NAME already exists"

  local kf
  kf="$(umask 077; mktemp "$KEY_DIR/pt-data-crypt.XXXXXX")"
  # shellcheck disable=SC2064
  trap "shred -u '$kf' 2>/dev/null || rm -f '$kf'" EXIT
  head -c 64 /dev/urandom > "$kf"

  # Old signatures off, then the old blocks discarded, so what the partitions
  # held before does not sit in plain sight under the new ciphertext. Both open
  # the device exclusively and refuse one in use. A discard is best effort, not
  # an erase (the runbook's rescue-mode sanitize is): NVMe may keep the cells.
  wipefs -a "$dev" >/dev/null || die "wipefs refused $dev (in use?)"
  blkdiscard "$dev" 2>/dev/null || say "could not discard $dev; its old blocks stay until overwritten"
  say "LUKS2 aes-xts-plain64 (512-bit key, 4 KiB sectors) on $dev"
  # pbkdf2 at 1000 iterations: every keyslot holds a high-entropy secret (the
  # install key, the TPM2-unsealed key), so a slow KDF buys nothing and would
  # only lengthen every boot.
  cryptsetup luksFormat --batch-mode --type luks2 --cipher aes-xts-plain64 --key-size 512 \
    --sector-size 4096 --pbkdf pbkdf2 --pbkdf-force-iterations 1000 \
    --label "$LUKS_LABEL" --key-file "$kf" "$dev" >&2
  # --persistent stores the flags in the LUKS2 header, so every later open
  # (systemd-cryptsetup at boot included) uses them. Reads skip the kcryptd
  # queue (a cold 4 KiB read costs ~3 us more than plaintext instead of ~27);
  # writes keep it: without it every buffered write is encrypted by the one
  # writeback thread and writeback fell 68% (data-crypt-bench.sh, the design doc).
  cryptsetup open --key-file "$kf" --allow-discards \
    --perf-no_read_workqueue --persistent "$dev" "$NAME" >&2

  # Anything below failing leaves a volume only the /run key opens. Destroy it,
  # header and signature included, so the installer's re-run starts clean and
  # nothing half-made survives a reboot.
  fail_wipe() {
    udevadm settle 2>/dev/null || true   # udev still probing the mapping would keep it open
    cryptsetup close "$NAME" 2>/dev/null || true
    cryptsetup luksErase --batch-mode "$dev" >/dev/null 2>&1 || true
    wipefs -a "$dev" >/dev/null 2>&1 || true
    die "$1 — $dev wiped; fix the cause and run the installer again"
  }
  say "sealing the key to this host's TPM2 (PCRs $TPM2_PCRS)"
  systemd-cryptenroll --unlock-key-file="$kf" --tpm2-device=auto --tpm2-pcrs="$TPM2_PCRS" "$dev" >&2 \
    || fail_wipe "TPM2 enrollment failed"
  cryptsetup open --test-passphrase --token-only "$dev" >&2 \
    || fail_wipe "the TPM2 keyslot does not open $dev"
  cryptsetup luksRemoveKey --batch-mode "$dev" "$kf" >&2 \
    || fail_wipe "could not remove the install-time keyslot"
  local bare
  bare="$(bare_keyslots "$dev")" || fail_wipe "could not read the LUKS2 header"
  [ -z "$bare" ] || fail_wipe "keyslot(s) $bare open $dev without the TPM2"

  local uuid
  uuid="$(cryptsetup luksUUID "$dev")"
  crypttab_set "$uuid"
  say "crypttab: $NAME UUID=$uuid (tpm2-device=auto)"
  echo "/dev/mapper/$NAME"
}

# Keyslots no token references: a slot a passphrase or a key file opens.
bare_keyslots() {  # $1=dev → space-separated slot ids, empty when every slot is a token's
  cryptsetup luksDump --dump-json-metadata "$1" | jq -r '
    ([.tokens[]?.keyslots[]?] | unique) as $t
    | [.keyslots | keys[] | select(. as $k | $t | index($k) | not)] | join(" ")'
}

# ── swap ─────────────────────────────────────────────────────────────────────
# Guest RAM can be paged out (pt-vms.slice sets no MemorySwapMax), so a plaintext
# swap partition is customer memory at rest. Each disk swap partition becomes a
# plain dm-crypt mapping keyed from /dev/urandom at every boot (nothing to keep,
# nothing to steal); anything that is not a partition with a PARTUUID (a swap
# file, an md array) is turned off, and a swap file is deleted. zram is RAM and
# stays.
cmd_swap() {
  [ "$(id -u)" = 0 ] || die "must run as root"
  local name typ n=0 kept=() off=() new=()
  while read -r name typ; do
    [ -n "$name" ] || continue
    case "$name" in /dev/zram*) kept+=("$name"); continue ;; esac
    if [ "$(lsblk -dno TYPE "$name" 2>/dev/null)" = crypt ]; then kept+=("$name"); continue; fi
    swapoff "$name"
    local pu=""
    if [ "$typ" = partition ]; then
      # blkid probes the partition table itself; lsblk needs udev's database.
      pu="$(blkid -s PARTUUID -o value "$name" 2>/dev/null || true)"
      [ -n "$pu" ] || pu="$(lsblk -dno PARTUUID "$name" 2>/dev/null || true)"
      pu="${pu//[[:space:]]/}"
    fi
    if [ -n "$pu" ]; then new+=("$pu"); else off+=("$name"); fi
    # A swap file keeps the pages it held; remove it with the swap.
    if [ "$typ" = file ] && [ -f "$name" ]; then rm -f "$name"; fi
  done < <(swapon --show=NAME,TYPE --noheadings --raw 2>/dev/null)

  # Comment out every plaintext swap entry, active or not: one left would page
  # guest memory to the disk in the clear after the next boot.
  local changed=0
  if [ -f "$FSTAB" ]; then
    local tmp; tmp="$(mktemp)"
    awk '$1 !~ /^#/ && $3 == "swap" && $1 !~ /^\/dev\/mapper\/ptswap/ && $1 !~ /^\/dev\/zram/ { print "# " $0 " # pt-data-crypt: plaintext swap off"; next } { print }' "$FSTAB" > "$tmp"
    if ! cmp -s "$tmp" "$FSTAB"; then cp "$FSTAB" "$FSTAB.pt-bak.$(date +%s)"; replace_file "$FSTAB" "$tmp" 0644; changed=1; fi
    rm -f "$tmp"
  fi
  # Next free ptswapN.
  while grep -qE "^ptswap${n}[[:space:]]" "$CRYPTTAB" 2>/dev/null; do n=$((n + 1)); done
  local pu map
  for pu in "${new[@]}"; do
    map="ptswap$n"; n=$((n + 1)); changed=1
    printf '%s /dev/disk/by-partuuid/%s /dev/urandom swap,cipher=aes-xts-plain64,size=512,nofail\n' "$map" "$pu" >> "$CRYPTTAB"
    printf '/dev/mapper/%s none swap sw,nofail 0 0\n' "$map" >> "$FSTAB"
    say "swap PARTUUID=$pu -> /dev/mapper/$map (random key every boot)"
    if systemctl daemon-reload 2>/dev/null && systemctl start "systemd-cryptsetup@$map.service" 2>/dev/null \
       && swapon "/dev/mapper/$map" 2>/dev/null; then :; else
      say "  $map comes up on the next boot (could not start it now)"
    fi
  done
  # The initramfs would wait at every boot for the old swap's UUID to resume
  # from (a re-keyed partition has none); and resuming from encrypted swap
  # with a throwaway key is impossible anyway.
  if [ "$changed" = 1 ] && [ -d "$INITRAMFS_CONF_DIR" ]; then
    printf 'RESUME=none\n' > "$INITRAMFS_CONF_DIR/resume"
    update-initramfs -u >/dev/null 2>&1 || say "update-initramfs failed; the next boot may wait for the old swap"
  fi
  [ "${#off[@]}" -eq 0 ] || say "swap turned off (not a partition with a PARTUUID): ${off[*]}"
  [ "${#kept[@]}" -eq 0 ] || say "swap kept (RAM or already encrypted): ${kept[*]}"
}

# ── OS directories ───────────────────────────────────────────────────────────
# The OS paths outside the data dir that hold tenant bytes
# (docs/internal/host-disk-encryption.md, inventory): rootless build contexts,
# git clones and template.patch trees in /tmp (build_rootless.go
# rootlessWorkRoot, template_patch.go), the pre-scope buildah cache in /var/tmp,
# and guest error text, Dockerfile lines and edge request paths in the journal.
# Each is bind-mounted from a directory on the encrypted volume; one that is
# already tmpfs is RAM and stays.
#   /tmp and /var/tmp: bound by a oneshot service (BINDS_UNIT) with
#     ConditionPathIsMountPoint, so a locked volume SKIPS the binds and the OS
#     directories stay. Not tmp.mount/var-tmp.mount unit files: a bind's source
#     under the volume gives a mount unit a hard dependency on the data mount, a
#     locked volume would fail it, and every PrivateTmp= service (logind,
#     resolved, timesyncd) hard-requires /var/tmp. Mounts made at run time have
#     no unit file and so no such dependency. The agent's guard requires the
#     service and refuses to start on the OS /tmp.
#   the journal: an fstab bind that requires the volume; when it fails, the
#     journal flush fails and journald keeps the logs in RAM, which is safe.
OS_BINDS="/tmp:1777:root /var/tmp:1777:root /var/log/journal:2755:systemd-journal"
os_src() {  # $1=target → its directory on the volume, under one os/ dir that
  # 01-bootstrap.sh's chown of /var/platinum skips
  case "$1" in /var/tmp) echo "$DATA_DIR/os/var-tmp" ;; *) echo "$DATA_DIR/os/$(basename "$1")" ;; esac
}
BINDS_UNIT=platinum-data-os-binds.service
unit_name() {  # $1=path → its mount unit name
  if command -v systemd-escape >/dev/null 2>&1; then systemd-escape -p --suffix=mount "$1"
  else local p="${1#/}"; echo "${p//\//-}.mount"; fi
}
write_binds_unit() {  # $@ = "target=src" pairs
  local tmp pair
  tmp="$(mktemp)"
  {
    cat <<EOF
# Written by infra/scripts/setup-data-crypt.sh (PT_DATA_CRYPT=1): /tmp and
# /var/tmp on the encrypted data volume. Skipped, never failed, when the volume
# did not open; a run-time bind leaves no mount unit that services hard-require.
[Unit]
Description=/tmp and /var/tmp on the encrypted data volume
DefaultDependencies=no
ConditionPathIsMountPoint=$DATA_DIR
Wants=$(unit_name "$DATA_DIR")
After=$(unit_name "$DATA_DIR")
Before=local-fs.target
# Down before the data mount at shutdown, so the volume unmounts and closes cleanly.
Conflicts=umount.target
Before=umount.target
[Service]
Type=oneshot
RemainAfterExit=yes
EOF
    for pair in "$@"; do
      printf "ExecStart=/bin/sh -c 'mountpoint -q %s || mount --bind %s %s'\n" "${pair%%=*}" "${pair#*=}" "${pair%%=*}"
    done
    for pair in "$@"; do
      printf 'ExecStop=-/bin/umount -l %s\n' "${pair%%=*}"
    done
    printf '[Install]\nWantedBy=local-fs.target\n'
  } > "$tmp"
  mkdir -p "$SYSTEMD_DIR"
  replace_file "$SYSTEMD_DIR/$BINDS_UNIT" "$tmp" 0644; rm -f "$tmp"
}
cmd_bind_os_dirs() {
  [ "$(id -u)" = 0 ] || die "must run as root"
  # The encrypted volume itself, not merely something mounted there (a
  # plaintext loop image would turn these binds into plaintext ones).
  cmd_check_data_mount || die "$DATA_DIR is not the encrypted volume; not binding OS directories onto it"
  local spec target mode grp src fstype journal=0 binds=()
  for spec in $OS_BINDS; do
    IFS=: read -r target mode grp <<<"$spec"
    fstype="$(findmnt -rno FSTYPE --mountpoint "$target" 2>/dev/null || true)"
    if [ "$fstype" = tmpfs ]; then say "$target is tmpfs (RAM): kept"; continue; fi
    if [ -n "$fstype" ] && ! is_on_volume "$target"; then
      die "$target is its own $fstype mount, not on the encrypted volume; move it by hand (docs/internal/host-disk-encryption.md)"
    fi
    src="$(os_src "$target")"
    mkdir -p "$src" "$target"
    chmod 0755 "$DATA_DIR/os"
    chown "root:$grp" "$src" 2>/dev/null || chown root "$src"
    chmod "$mode" "$src"
    if [ "$target" = /var/log/journal ]; then
      if ! awk -v t="$target" '$1 !~ /^#/ && $2 == t { f = 1 } END { exit !f }' "$FSTAB" 2>/dev/null; then
        printf '%s %s none bind,nofail,x-systemd.requires-mounts-for=%s 0 0\n' "$src" "$target" "$DATA_DIR" >> "$FSTAB"
      fi
    else
      binds+=("$target=$src")
    fi
    if [ -z "$fstype" ]; then
      mount --bind "$src" "$target"
      [ "$target" = /var/log/journal ] && journal=1
      say "$target -> $src"
    fi
  done
  if [ "${#binds[@]}" -gt 0 ]; then
    write_binds_unit "${binds[@]}"
    systemctl daemon-reload 2>/dev/null || true
    systemctl enable "$BINDS_UNIT" >/dev/null 2>&1 || say "could not enable $BINDS_UNIT; enable it before the next boot"
  fi
  if [ "$journal" = 1 ]; then
    systemd-tmpfiles --create --prefix /var/log/journal >/dev/null 2>&1 || true
    systemctl restart systemd-journald 2>/dev/null || say "journald not restarted: it writes the new journal after the next boot"
  fi
}

# A kernel crash dump (kdump-tools, on by default on Ubuntu servers with enough
# RAM) is written by the capture kernel to /var/crash on the OS disk, which
# never sees the encrypted volume, and holds kernel memory: the volume key.
cmd_harden_os() {
  if systemctl is-enabled --quiet kdump-tools 2>/dev/null; then
    systemctl disable --now kdump-tools >/dev/null 2>&1 || die "could not turn kdump-tools off"
    say "kdump-tools turned off: a crash dump on the OS disk would hold the volume key"
  fi
}

# ── guard ────────────────────────────────────────────────────────────────────
# No sandbox byte may land on the OS disk because the volume did not open:
# the agent needs the mounts and refuses to start on anything but the mapper.
# bash runs the script, so a roll that rsyncs /opt/platinum without the exec
# bit cannot keep the agent down.
cmd_guard() {
  local d="$SYSTEMD_DIR/platinum-host-agent.service.d" tmp req=""
  mkdir -p "$d"; tmp="$(mktemp)"
  # The binds service exists unless /tmp and /var/tmp are both tmpfs.
  [ -f "$SYSTEMD_DIR/$BINDS_UNIT" ] && req="$BINDS_UNIT"
  {
    cat <<EOF
# Written by infra/scripts/setup-data-crypt.sh (PT_DATA_CRYPT=1). The data dir is
# the encrypted volume /dev/mapper/$NAME, and /tmp and /var/tmp live on it;
# without them the agent does not start, so nothing a sandbox writes can land on
# the OS disk in the clear.
[Unit]
RequiresMountsFor=$DATA_DIR
EOF
    [ -z "$req" ] || printf 'Requires=%s\nAfter=%s\n' "$req" "$req"
    printf '[Service]\nExecStartPre=/bin/bash %s check-mount\n' "$SELF"
  } > "$tmp"
  replace_file "$d/10-data-crypt.conf" "$tmp" 0644; rm -f "$tmp"
  systemctl daemon-reload 2>/dev/null || true
  say "host agent guarded: $d/10-data-crypt.conf"
}

# True when path $1 lives on the encrypted volume: findmnt names the mapper,
# with the bind's subdirectory in brackets.
is_on_volume() {
  local src
  src="$(findmnt -rno SOURCE --target "$1" 2>/dev/null || true)"
  case "$src" in "/dev/mapper/$NAME"|"/dev/mapper/${NAME}["*) return 0 ;; esac
  return 1
}
# /tmp and /var/tmp are on the volume, or RAM.
os_tmp_ok() {  # $1=target
  [ "$(findmnt -rno FSTYPE --mountpoint "$1" 2>/dev/null || true)" = tmpfs ] || is_on_volume "$1"
}

# Called before mounting: the empty directory under the mount point is made
# immutable, so a writer that runs while the volume is locked gets EPERM
# instead of writing plaintext onto the OS disk.
cmd_seal_mountpoint() {
  mkdir -p "$DATA_DIR"
  if mountpoint -q "$DATA_DIR"; then return 0; fi
  if [ -n "$(ls -A "$DATA_DIR" 2>/dev/null)" ]; then
    die "$DATA_DIR on the OS disk is not empty; refusing to hide plaintext under the encrypted mount"
  fi
  chattr +i "$DATA_DIR" 2>/dev/null || say "could not chattr +i $DATA_DIR (filesystem without attributes); the agent guard still applies"
}

cmd_check_data_mount() {
  local src
  src="$(findmnt -rno SOURCE --mountpoint "$DATA_DIR" 2>/dev/null || true)"
  [ "$src" = "/dev/mapper/$NAME" ] || { echo "$DATA_DIR is not mounted from /dev/mapper/$NAME (source: '${src:-none}')" >&2; return 1; }
  grep -qE 'type: +LUKS2' <<<"$(cryptsetup status "$NAME" 2>/dev/null || true)" \
    || { echo "/dev/mapper/$NAME is not an active LUKS2 mapping" >&2; return 1; }
}
# The agent's ExecStartPre.
cmd_check_mount() {
  cmd_check_data_mount || return 1
  local t
  for t in /tmp /var/tmp; do
    os_tmp_ok "$t" || { echo "$t is on the OS disk, not the encrypted volume (did $BINDS_UNIT run?)" >&2; return 1; }
  done
}

# ── check ────────────────────────────────────────────────────────────────────
# shellcheck disable=SC2015  # ok and bad always return 0
cmd_check() {
  local fails=0 st dev
  ok()  { printf '  ok   %s\n' "$*"; }
  bad() { printf '  FAIL %s\n' "$*"; fails=1; }
  if cmd_check_data_mount 2>/dev/null; then ok "$DATA_DIR on /dev/mapper/$NAME (LUKS2)"; else bad "$DATA_DIR is not on the encrypted volume"; fi
  st="$(cryptsetup status "$NAME" 2>/dev/null || true)"
  grep -q 'cipher: *aes-xts-plain64' <<<"$st" && ok "cipher aes-xts-plain64" || bad "cipher is not aes-xts-plain64"
  grep -q 'sector size: *4096' <<<"$st" && ok "4096-byte sectors" || bad "sector size is not 4096"
  grep -qE 'flags:.*no_read_workqueue' <<<"$st" && ok "reads bypass the kcryptd queue (no_read_workqueue)" || bad "no_read_workqueue is off"
  grep -qE 'flags:.*no_write_workqueue' <<<"$st" && bad "no_write_workqueue is on (serializes writeback)" || ok "writes keep the kcryptd queue"
  dev="$(sed -n 's/^ *device: *//p' <<<"$st" | head -1)"
  if [ -n "$dev" ]; then
    local bare; bare="$(bare_keyslots "$dev" 2>/dev/null || echo '?')"
    [ -z "$bare" ] && ok "every keyslot is a token's (no passphrase or key file opens it)" || bad "keyslot(s) without a token: $bare"
  fi
  awk -v n="$NAME" '$1 == n && $4 ~ /tpm2-device=/' "$CRYPTTAB" 2>/dev/null | grep -q . \
    && ok "crypttab unlocks $NAME with the TPM2" || bad "no TPM2 crypttab entry for $NAME"
  grep -qs "check-mount" "$SYSTEMD_DIR/platinum-host-agent.service.d/10-data-crypt.conf" \
    && ok "the host agent is guarded" || bad "no host agent guard drop-in"
  local spec target
  for spec in $OS_BINDS; do
    target="${spec%%:*}"
    os_tmp_ok "$target" && ok "$target on the encrypted volume (or RAM)" || bad "$target is on the OS disk in the clear"
  done
  local name plain=""
  while read -r name; do
    [ -n "$name" ] || continue
    case "$name" in /dev/zram*) continue ;; esac
    [ "$(lsblk -dno TYPE "$name" 2>/dev/null)" = crypt ] || plain="$plain $name"
  done < <(swapon --show=NAME --noheadings --raw 2>/dev/null)
  [ -z "$plain" ] && ok "no plaintext disk swap" || bad "plaintext swap:$plain"
  if systemctl is-active --quiet kdump-tools 2>/dev/null || [ "$(cat "${KEXEC_CRASH_LOADED:-/sys/kernel/kexec_crash_loaded}" 2>/dev/null)" = 1 ]; then
    bad "kdump-tools is active or a crash kernel is loaded (crash dumps on the OS disk hold the key)"
  else
    ok "no kernel crash dumps to the OS disk"
  fi
  return "$fails"
}

case "${1:-}" in
  preflight)       ensure_tools; need_hw_aes; need_key_source; say "preflight ok (key source $KEY_SOURCE)" ;;
  format)          shift; cmd_format "$@" ;;
  swap)            cmd_swap ;;
  bind-os-dirs)    cmd_bind_os_dirs ;;
  harden-os)       cmd_harden_os ;;
  guard)           cmd_guard ;;
  seal-mountpoint) cmd_seal_mountpoint ;;
  check-mount)     cmd_check_mount ;;
  check)           cmd_check ;;
  *) echo "usage: $0 preflight | format <blockdev> | swap | bind-os-dirs | harden-os | guard | seal-mountpoint | check-mount | check" >&2; exit 2 ;;
esac
