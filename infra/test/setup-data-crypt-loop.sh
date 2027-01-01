#!/usr/bin/env bash
# shellcheck disable=SC2015,SC2012  # die() always exits; the tpmrm glob is ours
# End-to-end proof of infra/scripts/setup-data-crypt.sh with the REAL cryptsetup,
# systemd-cryptenroll and systemd-cryptsetup, on loop devices and a software TPM
# (swtpm through tpm_vtpm_proxy). Manual and root-only: it is not a *.test.sh,
# so CI does not run it. Run it on a disposable machine, never on a host that
# carries sandboxes:
#   sudo bash infra/test/setup-data-crypt-loop.sh [workdir]
# Needs: cryptsetup-bin systemd-cryptsetup tpm2-tools swtpm swtpm-tools mdadm xfsprogs jq.
# Proves, in order:
#   1. format on an md RAID0 of two loop devices (the layout-A shape) leaves one
#      keyslot, a systemd-tpm2 token, persistent no-workqueue + discard flags;
#   2. data written through the mapper is ciphertext on the md device;
#   3. systemd-cryptsetup attach with the crypttab line the script wrote opens it
#      with nothing but the TPM (what systemd-cryptsetup@ptdata does at boot);
#   4. check-mount / check pass on the volume itself (this machine's own /tmp,
#      /var/tmp and journal are not bound, and both say exactly that), and
#      check-mount refuses once it is closed;
#   5. another TPM (the drive moved to another machine) cannot open it;
#   6. luksErase (crypto-shred) and even this TPM cannot open it any more;
#   7. swap: a plaintext swap partition comes back as a urandom-keyed mapping;
#   8. systemd's own generators turn the written crypttab and fstab into the
#      boot units the design relies on (TPM2 unlock, nofail data mount, the
#      journal bind requiring it, encrypted swap).
set -euo pipefail
[ "$(id -u)" = 0 ] || { echo "run as root"; exit 1; }
here="$(cd "$(dirname "$0")" && pwd)"
crypt="$here/../scripts/setup-data-crypt.sh"
W="${1:-$(mktemp -d)}"; mkdir -p "$W"
pass=0
ok()   { pass=$((pass + 1)); echo "ok   $*"; }
die()  { echo "FAIL $*"; exit 1; }
[ ! -e /dev/mapper/ptdata ] || die "/dev/mapper/ptdata exists already; this needs a machine without one"
# The software TPM is linked at /dev/tpmrm0; never over a real one.
[ ! -e /dev/tpmrm0 ] || die "this machine has a TPM (/dev/tpmrm0); run on one without: the test puts a software TPM there"

SWTPM_PID=""; L1=""; L2=""; L3=""; MD=/dev/md/pt-crypt-e2e
cleanup() {
  set +e
  mountpoint -q "$W/mnt" && umount "$W/mnt"
  chattr -i "$W/mnt" 2>/dev/null
  for m in ptdata ptswap0; do [ -e "/dev/mapper/$m" ] && { swapoff "/dev/mapper/$m" 2>/dev/null; cryptsetup close "$m"; }; done
  [ -e "$MD" ] && mdadm --stop "$MD" >/dev/null 2>&1
  for l in $L1 $L2 $L3; do [ -n "$l" ] && losetup -d "$l"; done
  [ -n "$SWTPM_PID" ] && kill "$SWTPM_PID" 2>/dev/null
  [ -L /dev/tpmrm0 ] && rm -f /dev/tpmrm0
  rm -f "$W"/disk*.img "$W"/swap.img
}
trap cleanup EXIT

start_tpm() {  # $1 = state dir → a fresh /dev/tpmrmN backed by swtpm
  [ -n "$SWTPM_PID" ] && { kill "$SWTPM_PID"; sleep 1; }
  mkdir -p "$1"
  modprobe tpm_vtpm_proxy
  local before; before="$(ls /dev/tpmrm* 2>/dev/null || true)"
  swtpm chardev --vtpm-proxy --tpm2 --tpmstate dir="$1" --flags startup-clear > "$W/swtpm.log" 2>&1 &
  SWTPM_PID=$!
  for _ in $(seq 1 50); do
    TPMRM="$(comm -13 <(printf '%s\n' "$before" | sort) <(ls /dev/tpmrm* 2>/dev/null | sort) | head -1)"
    [ -n "$TPMRM" ] && break; sleep 0.1
  done
  [ -c "${TPMRM:-}" ] || die "swtpm gave no /dev/tpmrm device"
  # systemd and tpm2-tss look at /dev/tpmrm0; point it at this one if it is not.
  [ "$TPMRM" = /dev/tpmrm0 ] || ln -sf "$TPMRM" /dev/tpmrm0
}

modprobe dm_crypt; modprobe aesni_intel 2>/dev/null || true
start_tpm "$W/tpm-a"
truncate -s 1G "$W/disk1.img" "$W/disk2.img"
L1=$(losetup --show -f "$W/disk1.img"); L2=$(losetup --show -f "$W/disk2.img")
mdadm --create "$MD" --level=0 --raid-devices=2 --homehost=any --name=pt-crypt-e2e --run "$L1" "$L2" >/dev/null 2>&1
export CRYPTTAB="$W/crypttab" FSTAB="$W/fstab" SYSTEMD_DIR="$W/systemd" PT_DATA_DIR="$W/mnt"
: > "$CRYPTTAB"; : > "$FSTAB"

# 1. format
out="$(bash "$crypt" format "$MD" 2>"$W/format.log")" || { cat "$W/format.log"; die "format"; }
[ "$out" = /dev/mapper/ptdata ] || die "format printed '$out'"
ok "format: $(grep -c . "$W/format.log") log lines, mapper $out"
dump="$(cryptsetup luksDump "$MD")"
[ "$(cryptsetup luksDump --dump-json-metadata "$MD" | jq '.keyslots | length')" = 1 ] || die "not exactly one keyslot"
grep -q 'systemd-tpm2' <<<"$dump" || die "no systemd-tpm2 token"
grep -qE 'Flags:.*allow-discards' <<<"$dump" && grep -qE 'Flags:.*no-read-workqueue' <<<"$dump" && ! grep -qE 'Flags:.*no-write-workqueue' <<<"$dump" \
  || die "persistent flags missing: $(grep Flags <<<"$dump")"
grep -qE 'sector: *4096' <<<"$dump" || die "sector size not 4096"
ok "header: 1 keyslot (TPM2 token), $(grep -m1 'Flags:' <<<"$dump" | tr -s ' \t' ' '), cipher $(grep -m1 'cipher:' <<<"$dump" | awk '{print $2}'), 4096-byte sectors"
ok "crypttab: $(cat "$CRYPTTAB")"

# 2. ciphertext at rest
mkfs.xfs -q -f -m reflink=1 -L pt-data /dev/mapper/ptdata
mkdir -p "$W/mnt"
bash "$crypt" seal-mountpoint 2>/dev/null
if touch "$W/mnt/leak" 2>/dev/null; then die "the unmounted mount point accepted a write"; fi
ok "unmounted mount point refuses writes (chattr +i)"
mount /dev/mapper/ptdata "$W/mnt"
canary() { { yes PT-PLAINTEXT-CANARY-7f3a || true; } | head -c 64M; }
canary > "$W/mnt/canary"; sync
grep -q PT-PLAINTEXT-CANARY-7f3a "$W/mnt/canary" || die "canary not readable through the mapper"
if grep -aq PT-PLAINTEXT-CANARY-7f3a "$MD"; then die "plaintext canary found on the raw device"; fi
ok "64 MiB canary readable through the mapper, absent from the raw md device"

# 4a. check-mount / check while open
bash "$crypt" guard 2>/dev/null; grep -qx "RequiresMountsFor=$W/mnt" "$W/systemd/platinum-host-agent.service.d/10-data-crypt.conf" || die "guard"
bash "$crypt" check-mount 2> "$W/check-mount.log" && die "check-mount passed although /tmp is not on the volume"
grep -qx "/tmp is on the OS disk, not the encrypted volume (did platinum-data-os-binds.service run?)" "$W/check-mount.log" \
  || { cat "$W/check-mount.log"; die "check-mount refused for another reason than the unbound /tmp"; }
# /tmp, /var/tmp and the journal are not bound here (bind-os-dirs would mount
# over this machine's own /tmp), so check must name exactly those three and
# pass everything else.
bash "$crypt" check > "$W/check.log" 2>&1 && die "check passed although /tmp is not on the volume"
fails="$(grep 'FAIL' "$W/check.log" | sed 's/^ *FAIL //' | sort | tr '\n' '|')"
[ "$fails" = "/tmp is on the OS disk in the clear|/var/log/journal is on the OS disk in the clear|/var/tmp is on the OS disk in the clear|" ] \
  || { cat "$W/check.log"; die "check failed on more than the unbound OS dirs"; }
ok "check: $(grep -c '^  ok' "$W/check.log") ok; FAIL only for the 3 OS dirs this machine does not bind"
umount "$W/mnt"; cryptsetup close ptdata
bash "$crypt" check-mount 2> "$W/check-mount.log" && die "check-mount passed with the volume closed"
grep -q "is not mounted from /dev/mapper/ptdata" "$W/check-mount.log" || { cat "$W/check-mount.log"; die "check-mount: wrong reason"; }
ok "check-mount refuses once the volume is closed"

# 3. unattended unlock exactly as at boot: the crypttab line, TPM only
read -r name src key opts < "$CRYPTTAB"
uuid="${src#UUID=}"; [ "$(cryptsetup luksUUID "$MD")" = "$uuid" ] || die "crypttab UUID mismatch"
t0=$(date +%s%N)
/usr/lib/systemd/systemd-cryptsetup attach "$name" "$MD" "$key" "$opts" > "$W/attach.log" 2>&1 || { cat "$W/attach.log"; die "systemd-cryptsetup attach"; }
t1=$(date +%s%N)
mount /dev/mapper/ptdata "$W/mnt"
cmp -s <(head -c 64M "$W/mnt/canary") <(canary) || die "canary changed across the unlock"
ok "boot unlock (systemd-cryptsetup attach, TPM2 only) in $(( (t1 - t0) / 1000000 )) ms, canary intact"
umount "$W/mnt"; cryptsetup close ptdata

# 5. another machine's TPM
start_tpm "$W/tpm-b"
if cryptsetup open --test-passphrase --token-only "$MD" 2>/dev/null; then die "another TPM opened the volume"; fi
ok "a different TPM cannot open it (the drive off this machine is ciphertext)"

# 6. crypto-shred
start_tpm "$W/tpm-a"
cryptsetup open --test-passphrase --token-only "$MD" || die "the original TPM no longer opens it before the shred"
cryptsetup luksErase --batch-mode "$MD"
if cryptsetup open --test-passphrase --token-only "$MD" 2>/dev/null; then die "opened after luksErase"; fi
ok "luksErase: the original TPM cannot open it any more (crypto-shredded)"

# 7. swap
truncate -s 256M "$W/swap.img"; L3=$(losetup --show -fP "$W/swap.img")
printf 'label: gpt\n,,S\n' | sfdisk -q "$L3"
partx -u "$L3" 2>/dev/null || true
P="${L3}p1"; for _ in $(seq 1 20); do [ -b "$P" ] && break; sleep 0.1; done
[ -b "$P" ] || die "no partition node $P"
mkswap -q "$P" >/dev/null; swapon "$P"
printf 'UUID=%s none swap sw 0 0\n' "$(blkid -s UUID -o value "$P")" > "$FSTAB"
bash "$crypt" swap 2> "$W/swap.log" || { cat "$W/swap.log"; die "swap"; }
grep -q '^# UUID=' "$FSTAB" && grep -q '^/dev/mapper/ptswap0 none swap' "$FSTAB" || die "fstab not rewritten: $(cat "$FSTAB")"
read -r sname ssrc skey sopts < <(grep '^ptswap0 ' "$CRYPTTAB")
[ "${ssrc#/dev/disk/by-partuuid/}" = "$(blkid -s PARTUUID -o value "$P")" ] || die "swap crypttab PARTUUID mismatch"
/usr/lib/systemd/systemd-cryptsetup attach "$sname" "$P" "$skey" "$sopts" > "$W/attach-swap.log" 2>&1 || { cat "$W/attach-swap.log"; die "swap attach"; }
mkswap -q /dev/mapper/ptswap0 >/dev/null; swapon /dev/mapper/ptswap0
grep -q "$(readlink -f /dev/mapper/ptswap0)" /proc/swaps || die "encrypted swap not active"
grep -q "^$P " /proc/swaps && die "the plaintext partition is still swap"
[ "$(cryptsetup status ptswap0 | sed -n 's/^ *type: *//p')" = PLAIN ] || die "swap mapping is not plain dm-crypt"
ok "swap: plaintext partition off, /dev/mapper/ptswap0 ($(cryptsetup status ptswap0 | sed -n 's/^ *cipher: *//p'), random key) active"
swapoff /dev/mapper/ptswap0

# 8. The boot units, from systemd's generators run offline on the files as the
#    installer writes them (crypttab from format + swap above; fstab lines as
#    setup-data-dir.sh and bind-os-dirs write them).
G=/usr/lib/systemd/system-generators
if [ -x "$G/systemd-fstab-generator" ] && [ -x "$G/systemd-cryptsetup-generator" ]; then
  cat > "$W/fstab-boot" <<'EOF'
/dev/mapper/ptdata /var/platinum/data xfs defaults,noatime,nodiratime,nofail 0 0
/var/platinum/data/os/journal /var/log/journal none bind,nofail,x-systemd.requires-mounts-for=/var/platinum/data 0 0
/dev/mapper/ptswap0 none swap sw,nofail 0 0
EOF
  mkdir -p "$W/gen/n" "$W/gen/e" "$W/gen/l"
  SYSTEMD_FSTAB="$W/fstab-boot" "$G/systemd-fstab-generator" "$W/gen/n" "$W/gen/e" "$W/gen/l" 2> "$W/gen.log" || { cat "$W/gen.log"; die "fstab generator"; }
  SYSTEMD_CRYPTTAB="$CRYPTTAB" "$G/systemd-cryptsetup-generator" "$W/gen/n" "$W/gen/e" "$W/gen/l" 2>> "$W/gen.log" || { cat "$W/gen.log"; die "cryptsetup generator"; }
  n="$W/gen/n"
  grep -q 'tpm2-device=auto' "$n/systemd-cryptsetup@ptdata.service" || die "no TPM2 unlock unit for ptdata"
  grep -q 'headless=true' "$n/systemd-cryptsetup@ptdata.service" || die "the ptdata unlock is not headless"
  grep -qx 'What=/dev/mapper/ptdata' "$n/var-platinum-data.mount" || die "no data mount unit"
  [ ! -e "$n/local-fs.target.requires/var-platinum-data.mount" ] || die "the data mount is required by local-fs.target (a locked volume would stop the boot)"
  grep -q 'RequiresMountsFor=/var/platinum/data' "$n/var-log-journal.mount" || die "the journal bind does not require the data volume"
  grep -q '/dev/urandom' "$n/systemd-cryptsetup@ptswap0.service" || die "no random-key unlock unit for ptswap0"
  # The fstab generator skips swap when it believes it runs in a container.
  if grep -q 'Running in a container, ignoring swap entry' "$W/gen.log"; then
    swapnote="swap unit not generated here (generator: container)"
  else
    [ -e "$n/dev-mapper-ptswap0.swap" ] || die "no swap unit on the ptswap0 mapper"
    swapnote="swap on the ptswap0 mapper"
  fi
  ok "generators: TPM2 headless unlock unit, data mount not required for boot, journal bind requires it, urandom-keyed ptswap0 unlock, $swapnote"
else
  echo "skip generators: $G/systemd-fstab-generator or systemd-cryptsetup-generator missing"
fi

echo "setup-data-crypt-loop: $pass passed"
