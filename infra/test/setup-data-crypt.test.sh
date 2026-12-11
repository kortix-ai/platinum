#!/usr/bin/env bash
# shellcheck disable=SC2034,SC2016,SC2329  # variables and stubs used inside expect's eval'd assertions
# Encryption at rest for a host's data volume (infra/scripts/setup-data-crypt.sh,
# docs/internal/host-disk-encryption.md), driven with stubbed cryptsetup,
# systemd-cryptenroll, swapon, findmnt and friends, so it runs anywhere without root:
#   - format: refuses a device in use; wipes signatures and discards before
#     LUKS2 aes-xts 512/4096 with persistent no_read_workqueue (writes keep the
#     kcryptd queue); the key sealed to the TPM2, the TPM2 slot proven before the
#     install key is removed; a headless TPM2 crypttab entry; the /run key gone;
#     refuses with no TPM2, no AES-NI or the unbuilt cp source before touching
#     the disk; erases header and signature when the TPM2 slot does not open it.
#   - swap: every plaintext disk swap is commented out of fstab; partitions come
#     back as /dev/urandom-keyed dm-crypt, a swap file is turned off and deleted,
#     zram is kept, RESUME=none; a re-run changes nothing.
#   - bind-os-dirs: /tmp and /var/tmp bound by a oneshot service that a locked
#     volume skips (no tmp.mount/var-tmp.mount files: their bind source would
#     hard-require the data mount), the journal as a hard bind; refused unless
#     the data dir is the mapper.
#   - harden-os, guard, check-mount: no kdump; the agent needs the data mount,
#     /tmp and /var/tmp on the volume.
#   - setup-data-dir.sh: PT_DATA_CRYPT=1 refuses a plaintext pt-data, a host
#     without one, a locked one and a plaintext data dir already mounted; runs
#     the encrypted branch in order and fails when the contract fails.
#   - setup-data-raid0.sh / host-install.sh wiring.
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
crypt="$here/../scripts/setup-data-crypt.sh"
datadir="$here/../scripts/setup-data-dir.sh"
raid0="$here/../setup-data-raid0.sh"
hostinstall="$here/../scripts/host-install.sh"
d="$(mktemp -d)"; trap 'rm -rf "$d"' EXIT
pass=0; failn=0
ok()   { pass=$((pass + 1)); }
fail() { echo "FAIL: $*"; failn=$((failn + 1)); }
expect() { if eval "$2"; then ok; else fail "$1"; fi; }

[ -f "$crypt" ] || { echo "FAIL: $crypt is missing (no encryption at rest in the installer)"; exit 1; }
mkdir -p "$d/bin" "$d/run" "$d/sd" "$d/sys" "$d/initramfs"
LOG="$d/log"
# ── stubs ────────────────────────────────────────────────────────────────────
cat > "$d/bin/cryptsetup" <<'EOF'
#!/usr/bin/env bash
echo "cryptsetup $*" >> "$LOG"
case "$1" in
  isLuks) exit 1 ;;
  luksUUID) echo 11111111-2222-3333-4444-555555555555 ;;
  luksRemoveKey)
    kf="${*: -1}"; [ "$(wc -c < "$kf")" = 64 ] || { echo "install key not 64 bytes at removal" >> "$LOG"; exit 9; }
    touch "$STATE/removed" ;;
  luksDump)
    if [ -f "$STATE/removed" ] && [ -z "${BARE_AFTER:-}" ]; then
      echo '{"keyslots":{"1":{}},"tokens":{"0":{"type":"systemd-tpm2","keyslots":["1"]}}}'
    else
      echo '{"keyslots":{"0":{},"1":{}},"tokens":{"0":{"type":"systemd-tpm2","keyslots":["1"]}}}'
    fi ;;
  open)
    case " $* " in *" --token-only "*) exit "${TOKEN_RC:-0}" ;; esac ;;
  status) printf '%s\n' "${STATUS_OUT:-}" ;;
esac
exit 0
EOF
cat > "$d/bin/systemd-cryptenroll" <<'EOF'
#!/usr/bin/env bash
echo "systemd-cryptenroll $*" >> "$LOG"
if [ "$1" = --tpm2-device=list ]; then echo "PATH DEVICE DRIVER"; echo "/dev/tpmrm0 MSFT0101:00 tpm_tis"; exit 0; fi
for a in "$@"; do case "$a" in --unlock-key-file=*) [ -s "${a#*=}" ] || exit 7 ;; esac; done
exit 0
EOF
cat > "$d/bin/swapon" <<'EOF'
#!/usr/bin/env bash
if [ "${1:-}" = "--show=NAME,TYPE" ]; then cat "$STATE/swaps" 2>/dev/null; exit 0; fi
if [ "${1:-}" = "--show=NAME" ]; then awk '{print $1}' "$STATE/swaps" 2>/dev/null; exit 0; fi
echo "swapon $*" >> "$LOG"
EOF
cat > "$d/bin/lsblk" <<'EOF'
#!/usr/bin/env bash
col=$2; dev=$3
case "$col:$dev" in
  TYPE:/dev/zram0) echo disk ;; TYPE:/dev/dm-*) echo crypt ;; TYPE:*) echo part ;;
  PARTUUID:/dev/nvme1n1p2) echo bbbb-0002 ;;
  *) echo "" ;;
esac
EOF
cat > "$d/bin/blkid" <<'EOF'
#!/usr/bin/env bash
[ "$1 $2" = "-L pt-data-luks" ] && [ -n "${LUKS_DEV:-}" ] && { echo "$LUKS_DEV"; exit 0; }
[ "$1 $2" = "-s PARTUUID" ] && [ "${5:-}" = /dev/nvme0n1p2 ] && { echo aaaa-0001; exit 0; }
exit 2
EOF
cat > "$d/bin/findmnt" <<'EOF'
#!/usr/bin/env bash
case "$*" in
  *"-rno SOURCE --mountpoint"*) printf '%s\n' "${FINDMNT_OUT:-}" ;;
  *"-rno FSTYPE --mountpoint /tmp") [ -n "${TMP_TMPFS:-}" ] && echo tmpfs ;;
  *"-rno SOURCE --target "*) printf '%s\n' "${TARGET_SRC:-}" ;;
esac
exit 0
EOF
cat > "$d/bin/mountpoint" <<'EOF'
#!/usr/bin/env bash
for m in ${MOUNTED:-}; do [ "${*: -1}" = "$m" ] && exit 0; done
exit 1
EOF
cat > "$d/bin/systemctl" <<'EOF'
#!/usr/bin/env bash
echo "systemctl $*" >> "$LOG"
case "$*" in
  "is-enabled --quiet kdump-tools") [ -n "${KDUMP_ON:-}" ] ;;
  "is-active --quiet kdump-tools") [ -n "${KDUMP_ON:-}" ] ;;
  "disable --now kdump-tools") exit 0 ;;
  enable*) exit 0 ;;
  *) exit 1 ;;
esac
EOF
for s in swapoff modprobe chattr apt-get blkdiscard wipefs mount chown systemd-tmpfiles update-initramfs udevadm; do
  printf '#!/usr/bin/env bash\necho "%s $*" >> "$LOG"\nexit 0\n' "$s" > "$d/bin/$s"
done
printf '#!/usr/bin/env bash\n[ "$1" = -u ] && echo 0 && exit 0\nexec /usr/bin/id "$@"\n' > "$d/bin/id"
chmod +x "$d/bin/"*
printf 'name : xts(aes)\ndriver       : xts-aes-aesni\n' > "$d/crypto-hw"
printf 'name : xts(aes)\ndriver       : xts(ecb(aes-generic))\n' > "$d/crypto-sw"
: > "$d/swaps"

export PATH="$d/bin:$PATH" LOG STATE="$d/state" CRYPTTAB="$d/crypttab" FSTAB="$d/fstab" \
  SYSTEMD_DIR="$d/sd" PT_DATA_CRYPT_KEY_DIR="$d/run" PROC_CRYPTO="$d/crypto-hw" PT_TPM_DEV=/dev/null \
  PT_SYS_BLOCK="$d/sys" PROC_SWAPS="$d/swaps" INITRAMFS_CONF_DIR="$d/initramfs"
reset() { rm -rf "$STATE" "$CRYPTTAB" "$LOG" "$d/run"/* "$d/sys"/*; mkdir -p "$STATE"; : > "$LOG"; unset TOKEN_RC BARE_AFTER PT_DATA_CRYPT_KEY_SOURCE; export PROC_CRYPTO="$d/crypto-hw" PT_TPM_DEV=/dev/null; }
line_of() { { grep -n -- "$1" "$LOG" || true; } | head -1 | cut -d: -f1; }

# A block device to name. Every command that could touch it (cryptsetup,
# wipefs, blkdiscard, systemd-cryptenroll, mount, chattr) is a stub above,
# first in PATH.
BDEV="$(find /dev -maxdepth 1 -type b 2>/dev/null | head -1)"
if [ -z "$BDEV" ]; then fail "no block device node in /dev to name: the format cases cannot run"; else
BNAME="$(basename "$(readlink -f "$BDEV")")"
# ── format: the happy path ───────────────────────────────────────────────────
reset
out="$(bash "$crypt" format "$BDEV" 2>"$d/err")" && rc=0 || rc=$?
expect "format exits 0 (rc=$rc: $(tail -2 "$d/err"))" '[ "$rc" = 0 ]'
expect "format prints the mapper" '[ "$out" = /dev/mapper/ptdata ]'
expect "LUKS2 aes-xts-plain64 512-bit 4K sectors, labelled" 'grep -q -- "luksFormat --batch-mode --type luks2 --cipher aes-xts-plain64 --key-size 512 --sector-size 4096 .*--label pt-data-luks" "$LOG"'
expect "opened with persistent no_read_workqueue and discards" 'grep -qE -- "open --key-file .* --allow-discards --perf-no_read_workqueue --persistent .* ptdata" "$LOG"'
expect "writes keep the kcryptd queue (no_write_workqueue serializes writeback)" '! grep -q -- "--perf-no_write_workqueue" "$LOG"'
expect "key sealed to the TPM2 on PCR 7" 'grep -q -- "--tpm2-device=auto --tpm2-pcrs=7" "$LOG"'
expect "signatures wiped, then blocks discarded (exclusive, never forced), before the format" '[ -n "$(line_of "wipefs -a $BDEV")" ] && [ -n "$(line_of "blkdiscard $BDEV")" ] && [ "$(line_of "wipefs -a")" -lt "$(line_of blkdiscard)" ] && [ "$(line_of blkdiscard)" -lt "$(line_of luksFormat)" ] && ! grep -q "blkdiscard -f" "$LOG"'
lf=$(line_of luksFormat); le=$(line_of "tpm2-pcrs"); lt=$(line_of "token-only"); lr=$(line_of luksRemoveKey)
expect "format < enroll < TPM2-only open < install key removed" '[ -n "$lf" ] && [ -n "$le" ] && [ -n "$lt" ] && [ -n "$lr" ] && [ "$lf" -lt "$le" ] && [ "$le" -lt "$lt" ] && [ "$lt" -lt "$lr" ]'
expect "crypttab: headless TPM2 entry with the perf flags" 'grep -qx "ptdata UUID=11111111-2222-3333-4444-555555555555 none luks,tpm2-device=auto,headless=true,discard,no-read-workqueue,nofail" "$CRYPTTAB"'
expect "the install key does not outlive the format" '[ -z "$(ls -A "$d/run")" ]'
expect "nothing wiped on success" '! grep -q luksErase "$LOG"'
echo "other UUID=x none luks" >> "$CRYPTTAB"
rm -rf "$STATE"; mkdir -p "$STATE"; : > "$LOG"; bash "$crypt" format "$BDEV" >/dev/null 2>&1 || true
expect "one ptdata crypttab entry, other entries kept" '[ "$(grep -c "^ptdata " "$CRYPTTAB")" = 1 ] && grep -q "^other " "$CRYPTTAB"'

# ── format: refusals before the disk is touched ─────────────────────────────
untouched() { ! grep -qE "luksFormat|wipefs|blkdiscard" "$LOG"; }
reset; mkdir -p "$d/sys/$BNAME/holders/dm-7"
if bash "$crypt" format "$BDEV" >/dev/null 2>"$d/err"; then fail "format of a device something holds (LVM, md) succeeded"; else ok; fi
expect "held device: refused, untouched" 'grep -q "in use (held by dm-7" "$d/err" && untouched'
reset; readlink -f "$BDEV" | awk '{print $1" partition 4194300 0 -2"}' > "$d/swaps"
if bash "$crypt" format "$BDEV" >/dev/null 2>"$d/err"; then fail "format of an active swap device succeeded"; else ok; fi
expect "active swap: refused, untouched" 'grep -q "active swap" "$d/err" && untouched'
: > "$d/swaps"
reset; export PT_TPM_DEV="$d/no-tpm"
if bash "$crypt" format "$BDEV" >/dev/null 2>"$d/err"; then fail "format without a TPM2 succeeded"; else ok; fi
expect "no TPM2: says so, untouched" 'grep -q "no TPM2" "$d/err" && untouched'
reset; export PROC_CRYPTO="$d/crypto-sw"
if bash "$crypt" format "$BDEV" >/dev/null 2>"$d/err"; then fail "format with software AES succeeded"; else ok; fi
expect "software AES: refused, untouched" 'grep -q "hardware-accelerated" "$d/err" && untouched'
reset; export PT_DATA_CRYPT_KEY_SOURCE=cp
if bash "$crypt" format "$BDEV" >/dev/null 2>"$d/err"; then fail "format with the cp key source succeeded"; else ok; fi
expect "cp key source: refused as not built, untouched" 'grep -q "phase 2" "$d/err" && untouched'

# ── format: a TPM2 slot that does not open it, or a bare slot left ──────────
reset; export TOKEN_RC=1
if bash "$crypt" format "$BDEV" >/dev/null 2>"$d/err"; then fail "format succeeded although the TPM2 slot does not open the volume"; else ok; fi
expect "TPM2 slot fails: install key not removed, keyslots erased, then the header signature, no crypttab" '! grep -q luksRemoveKey "$LOG" && [ -n "$(line_of luksErase)" ] && [ "$(grep -n "wipefs -a" "$LOG" | tail -1 | cut -d: -f1)" -gt "$(line_of luksErase)" ] && [ ! -s "$CRYPTTAB" ]'
expect "TPM2 slot fails: the install key is still shredded" '[ -z "$(ls -A "$d/run")" ]'
reset; export BARE_AFTER=1
if bash "$crypt" format "$BDEV" >/dev/null 2>"$d/err"; then fail "format succeeded with a keyslot no token references"; else ok; fi
expect "bare keyslot left: wiped" 'grep -q "without the TPM2" "$d/err" && grep -q luksErase "$LOG"'
fi

# ── swap ─────────────────────────────────────────────────────────────────────
reset
: > "$d/swap.img"
printf '/dev/nvme0n1p2 partition\n/dev/nvme1n1p2 partition\n%s file\n/dev/zram0 partition\n' "$d/swap.img" > "$STATE/swaps"
cat > "$FSTAB" <<EOF
UUID=root / ext4 defaults 0 1
UUID=aaa none swap sw 0 0
/dev/nvme1n1p2 none swap sw 0 0
$d/swap.img none swap sw 0 0
# UUID=old none swap sw 0 0
EOF
bash "$crypt" swap 2>"$d/err" || fail "swap exited nonzero: $(cat "$d/err")"
expect "every plaintext swap line commented out" '[ "$(grep -cE "^[^#].* swap " "$FSTAB" | tr -d " ")" = 2 ] && ! grep -qE "^(UUID=aaa|/dev/nvme1n1p2|$d/swap.img) " "$FSTAB"'
expect "root entry untouched" 'grep -qx "UUID=root / ext4 defaults 0 1" "$FSTAB"'
expect "partitions become urandom-keyed dm-crypt swap (PARTUUID from blkid, then lsblk)" 'grep -qx "ptswap0 /dev/disk/by-partuuid/aaaa-0001 /dev/urandom swap,cipher=aes-xts-plain64,size=512,nofail" "$CRYPTTAB" && grep -qx "ptswap1 /dev/disk/by-partuuid/bbbb-0002 /dev/urandom swap,cipher=aes-xts-plain64,size=512,nofail" "$CRYPTTAB"'
expect "fstab swaps on the mappers" 'grep -qx "/dev/mapper/ptswap0 none swap sw,nofail 0 0" "$FSTAB" && grep -qx "/dev/mapper/ptswap1 none swap sw,nofail 0 0" "$FSTAB"'
expect "disk swaps off now, zram kept" 'grep -q "swapoff /dev/nvme0n1p2" "$LOG" && grep -q "swapoff $d/swap.img" "$LOG" && ! grep -q "swapoff /dev/zram0" "$LOG"'
expect "the swap file is reported off and deleted" 'grep -q "turned off.*swap.img" "$d/err" && [ ! -e "$d/swap.img" ]'
expect "initramfs stops waiting to resume from the old swap" 'grep -qx "RESUME=none" "$d/initramfs/resume" && grep -q "update-initramfs -u" "$LOG"'
cp "$FSTAB" "$d/fstab.1"; cp "$CRYPTTAB" "$d/crypttab.1"
printf '/dev/dm-1 partition\n/dev/dm-2 partition\n/dev/zram0 partition\n' > "$STATE/swaps"; : > "$LOG"
bash "$crypt" swap 2>/dev/null || fail "swap re-run exited nonzero"
expect "swap re-run is a no-op" 'cmp -s "$FSTAB" "$d/fstab.1" && cmp -s "$CRYPTTAB" "$d/crypttab.1" && ! grep -qE "swapoff|update-initramfs" "$LOG"'

# ── bind-os-dirs ─────────────────────────────────────────────────────────────
mkdir -p "$d/data"; : > "$FSTAB"; : > "$LOG"; export PT_DATA_DIR="$d/data" TMP_TMPFS=1
export FINDMNT_OUT=/dev/sda1 STATUS_OUT="type:    LUKS2"
if bash "$crypt" bind-os-dirs 2>"$d/err"; then fail "bind-os-dirs bound OS dirs onto a data dir that is not the encrypted volume"; else ok; fi
expect "not the mapper: nothing bound" '! grep -q "mount --bind" "$LOG" && [ ! -s "$FSTAB" ]'
export FINDMNT_OUT=/dev/mapper/ptdata STATUS_OUT="/dev/mapper/ptdata is active and is in use.
  type:    LUKS2"
bash "$crypt" bind-os-dirs 2>"$d/err" || fail "bind-os-dirs exited nonzero: $(cat "$d/err")"
u="$d/sd/platinum-data-os-binds.service"
expect "/var/tmp: bound from the volume by the oneshot service" 'grep -qxF "ExecStart=/bin/sh -c '"'"'mountpoint -q /var/tmp || mount --bind $d/data/os/var-tmp /var/tmp'"'"'" "$u" && grep -qx "Type=oneshot" "$u" && grep -qx "WantedBy=local-fs.target" "$u"'
expect "at shutdown the binds come down before the data mount" 'grep -qx "Conflicts=umount.target" "$u" && grep -qx "Before=umount.target" "$u" && grep -qx "ExecStop=-/bin/umount -l /var/tmp" "$u"'
expect "the service is skipped, not failed, on a locked volume, and before local-fs" 'grep -qx "ConditionPathIsMountPoint=$d/data" "$u" && grep -q "^After=.*\.mount$" "$u" && grep -qx "Before=local-fs.target" "$u" && ! grep -q "^Requires=" "$u"'
expect "no tmp.mount/var-tmp.mount files and no fstab lines (either would hard-require the data mount)" '[ ! -e "$d/sd/tmp.mount" ] && [ ! -e "$d/sd/var-tmp.mount" ] && ! grep -qE " /(var/)?tmp " "$FSTAB"'
expect "the journal bound from the volume, hard" 'grep -qx "$d/data/os/journal /var/log/journal none bind,nofail,x-systemd.requires-mounts-for=$d/data 0 0" "$FSTAB"'
expect "a tmpfs /tmp is RAM and kept" '! grep -q "mountpoint -q /tmp " "$u" && grep -q "/tmp is tmpfs" "$d/err"'
expect "mounted now, the service enabled, journald restarted onto it" 'grep -q "mount --bind $d/data/os/var-tmp /var/tmp" "$LOG" && grep -q "systemctl enable platinum-data-os-binds.service" "$LOG" && grep -q "systemctl restart systemd-journald" "$LOG"'
expect "var-tmp is world-writable sticky" '[ "$(stat -c %a "$d/data/os/var-tmp")" = 1777 ]'
unset TMP_TMPFS; bash "$crypt" bind-os-dirs 2>/dev/null || fail "bind-os-dirs re-run exited nonzero"
expect "a disk /tmp is bound by the service too, and a re-run adds no duplicate journal line" 'grep -q "mount --bind $d/data/os/tmp /tmp" "$u" && [ "$(grep -c " /var/log/journal " "$FSTAB")" = 1 ]'
grep -q -- '-path /var/platinum/data/os' "$here/../01-bootstrap.sh" || fail "01-bootstrap.sh would chown the bound /tmp and journal to platinum"

# ── harden-os, guard, check-mount, check ─────────────────────────────────────
: > "$LOG"; KDUMP_ON=1 bash "$crypt" harden-os 2>/dev/null || fail "harden-os exited nonzero"
expect "kdump turned off (a crash dump on the OS disk holds the key)" 'grep -q "systemctl disable --now kdump-tools" "$LOG"'
: > "$LOG"; bash "$crypt" harden-os 2>/dev/null; expect "kdump already off: nothing done" '! grep -q "disable" "$LOG"'
bash "$crypt" guard 2>/dev/null
g="$d/sd/platinum-host-agent.service.d/10-data-crypt.conf"
expect "agent drop-in requires the data mount and the binds service" 'grep -qx "RequiresMountsFor=$d/data" "$g" && grep -qx "Requires=platinum-data-os-binds.service" "$g" && grep -qx "After=platinum-data-os-binds.service" "$g"'
expect "agent drop-in runs check-mount through bash, by absolute path" 'grep -qE "^ExecStartPre=/bin/bash /.*/setup-data-crypt.sh check-mount$" "$g"'
export FINDMNT_OUT=/dev/sda1
if bash "$crypt" check-mount 2>/dev/null; then fail "check-mount passed on a plaintext mount"; else ok; fi
export FINDMNT_OUT=/dev/mapper/ptdata STATUS_OUT="/dev/mapper/ptdata is inactive."
if bash "$crypt" check-mount 2>/dev/null; then fail "check-mount passed with no LUKS2 mapping"; else ok; fi
export STATUS_OUT="/dev/mapper/ptdata is active and is in use.
  type:    LUKS2" TARGET_SRC=/dev/vda1
if bash "$crypt" check-mount 2>"$d/err"; then fail "check-mount passed with /tmp on the OS disk"; else ok; fi
expect "check-mount names the unbound /tmp" 'grep -q "/tmp is on the OS disk" "$d/err"'
export TARGET_SRC="/dev/mapper/ptdata[/os/tmp]"
if bash "$crypt" check-mount 2>/dev/null; then ok; else fail "check-mount refused the encrypted mount with /tmp on the volume"; fi
export TARGET_SRC=/dev/vda1
expect "check flags OS dirs that are not on the volume" '{ bash "$crypt" check 2>/dev/null || true; } | grep -q "FAIL /tmp is on the OS disk in the clear"'
expect "check flags an active kdump" '{ KDUMP_ON=1 bash "$crypt" check 2>/dev/null || true; } | grep -q "FAIL kdump-tools is active"'
echo 1 > "$d/kexec_crash_loaded"
expect "check flags a loaded crash kernel" '{ KEXEC_CRASH_LOADED="$d/kexec_crash_loaded" bash "$crypt" check 2>/dev/null || true; } | grep -q "FAIL kdump-tools is active or a crash kernel is loaded"'
unset TARGET_SRC PT_DATA_DIR

# ── setup-data-dir.sh: PT_DATA_CRYPT=1 takes the mapper or nothing ───────────
grep -q '^data_crypt_dev()' "$datadir" || fail "setup-data-dir.sh has no data_crypt_dev (PT_DATA_CRYPT ignored)"
eval "$(sed -n '/^data_crypt_dev()/,/^}/p;/^data_crypt_refuse_plain_mount()/,/^}/p;/^data_crypt_mount()/,/^}/p;/^fstab_has_data_entry()/,/^}/p' "$datadir")"
: > "$d/dm-3"; ln -s "$d/dm-3" "$d/mapper-ptdata"; export PT_DATA_MAPPER="$d/mapper-ptdata"
if (data_crypt_dev /dev/md127) >/dev/null 2>"$d/err"; then fail "a plaintext pt-data was accepted"; else ok; fi
expect "plaintext pt-data: points at the re-provision runbook" 'grep -q "not encrypted" "$d/err"'
if (data_crypt_dev "") >/dev/null 2>"$d/err"; then fail "no data volume: fell back (loop image)"; else ok; fi
expect "no data volume: refuses the loop fallback" 'grep -q "loop image fallback" "$d/err"'
if (LUKS_DEV=/dev/md127; export LUKS_DEV; data_crypt_dev "") >/dev/null 2>"$d/err"; then fail "a locked encrypted volume was accepted"; else ok; fi
expect "locked volume: says locked" 'grep -q "is locked" "$d/err"'
expect "the open mapper is accepted" '[ "$(data_crypt_dev "$d/dm-3")" = "$d/mapper-ptdata" ]'
expect "a locked encrypted volume forces crypt mode even without the switch" 'grep -q "blkid -L pt-data-luks >/dev/null 2>&1; then PT_DATA_CRYPT=1" "$datadir"'
export MOUNTED=/var/platinum/data FINDMNT_OUT=/dev/loop0
if (data_crypt_refuse_plain_mount) 2>"$d/err"; then fail "a plaintext data dir already mounted (loop image) was kept beside a new encrypted one"; else ok; fi
expect "plaintext data dir mounted: refused with the runbook" 'grep -q "in the clear" "$d/err"'
export FINDMNT_OUT="$d/dm-3"
if (data_crypt_refuse_plain_mount) 2>/dev/null; then ok; else fail "the encrypted data dir itself was refused"; fi
unset MOUNTED
if (data_crypt_refuse_plain_mount) 2>/dev/null; then ok; else fail "an unmounted data dir was refused"; fi
# The encrypted branch, in order, with a stub setup-data-crypt.sh.
printf '#!/usr/bin/env bash\necho "crypt $*" >> "$LOG"\n[ "$1" = check ] && exit "${CHECK_RC:-0}"\nexit 0\n' > "$d/crypt-stub.sh"
CRYPT_SH="$d/crypt-stub.sh"; : > "$FSTAB"; : > "$LOG"
mount_data_or_die() { echo "mounted-check $1" >> "$LOG"; }
mount() { echo "mount $*" >> "$LOG"; }
(data_crypt_mount "$d/mapper-ptdata") >/dev/null 2>&1 || fail "data_crypt_mount exited nonzero"
order="$({ grep -E '^(crypt|mount|mounted-check)' "$LOG" || true; } | sed 's/ \/.*//' | tr '\n' ',')"
expect "encrypted branch order: swap, seal, mount, bind, harden, guard, check (got $order)" '[ "$order" = "crypt swap,crypt seal-mountpoint,mount,mounted-check,crypt bind-os-dirs,crypt harden-os,crypt guard,crypt check," ]'
expect "fstab: the mapper with nofail" 'grep -qx "$d/mapper-ptdata /var/platinum/data xfs defaults,noatime,nodiratime,nofail 0 0" "$FSTAB"'
if (CHECK_RC=1; export CHECK_RC; data_crypt_mount "$d/mapper-ptdata") >/dev/null 2>&1; then fail "a failed contract check did not fail the install"; else ok; fi
unset -f mount mount_data_or_die

# ── setup-data-raid0.sh / host-install.sh wiring ─────────────────────────────
pf=$({ grep -n 'CRYPT_SH" preflight' "$raid0" || true; } | head -1 | cut -d: -f1)
mk=$({ grep -n 'mdadm --create' "$raid0" || true; } | head -1 | cut -d: -f1)
expect "raid0: preflight runs before mdadm --create" '[ -n "$pf" ] && [ -n "$mk" ] && [ "$pf" -lt "$mk" ]'
expect "raid0: crypto_LUKS partitions are skipped" 'grep -q "= crypto_LUKS \] && continue" "$raid0"'
expect "raid0: encrypted builds skip LVM physical volumes" 'grep -q "= LVM2_member \] && continue" "$raid0"'
expect "raid0: a locked encrypted pt-data is never rebuilt" 'grep -q "blkid -L pt-data-luks" "$raid0"'
expect "raid0: a failed format takes the new array apart" 'grep -q "mdadm --zero-superblock" "$raid0"'
expect "host-install: PT_DATA_CRYPT carried into host.env and read back on a re-run" 'grep -q "PT_RESUME_READAHEAD_AFTER_READY PT_DATA_CRYPT PT_CPU_GOVERNOR)$" "$hostinstall" && grep -qF "sed -n '"'"'s/^PT_DATA_CRYPT=//p'"'"' /etc/platinum/host.env" "$hostinstall"'
expect "host-install: with the switch, setup-data-dir.sh always runs (no reflink-probe shortcut)" 'grep -A1 -x "if \[ \"\$PT_DATA_CRYPT\" = 1 \]; then" "$hostinstall" | grep -q "setup-data-dir.sh"'

echo "setup-data-crypt: $pass passed, $failn failed"
[ "$failn" -eq 0 ]
