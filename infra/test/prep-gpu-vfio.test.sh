#!/usr/bin/env bash
# prep-gpu-vfio.sh binds the NVIDIA GPU and its same-slot companions to vfio-pci,
# never the BMC display adapter, a NIC, a disk controller or a device that only
# shares a vendor:device id; loads vfio-pci from the initramfs before udev; and
# rebuilds the initramfs of the PINNED kernel, then unpacks it and compares it with
# the files on disk. It fails loudly, writing nothing, on a host with no GPU, no
# GPU host-agent would offer or another file's vfio-pci options, and on a failed write.
# Runs over a fake sysfs tree; writes go to a scratch root.
# shellcheck disable=SC2015 # pass/fail always return 0
set -u
cd "$(dirname "$0")/.." || exit 1
PASS=0; FAIL=0; pass() { echo "  PASS $1"; PASS=$((PASS+1)); }; fail() { echo "  FAIL $1"; FAIL=$((FAIL+1)); }
W=$(mktemp -d); trap 'rm -rf "$W"' EXIT

# dev <sysfs> <bdf> <class> <vendor> <device> [iommu_group]; an NVIDIA GPU can
# reset itself ("flr bus") until resets says otherwise.
dev() {
  local d="$1/bus/pci/devices/$2"
  mkdir -p "$d"
  echo "$3" > "$d/class"; echo "$4" > "$d/vendor"; echo "$5" > "$d/device"
  case "$3 $4" in 0x03*" 0x10de") echo "flr bus" > "$d/reset_method" ;; esac
  if [ -n "${6:-}" ]; then
    mkdir -p "$1/kernel/iommu_groups/$6/devices"
    ln -s "../../../kernel/iommu_groups/$6" "$d/iommu_group"
    ln -s "../../../../bus/pci/devices/$2" "$1/kernel/iommu_groups/$6/devices/$2"
  fi
}
# drv <sysfs> <bdf> <driver>: the device is bound to a host driver.
drv() { mkdir -p "$1/bus/pci/drivers/$3"; ln -s "../../../bus/pci/drivers/$3" "$1/bus/pci/devices/$2/driver"; }
# resets <sysfs> <bdf> <methods>: what the kernel offers to reset the device with.
resets() { echo "$3" > "$1/bus/pci/devices/$2/reset_method"; }
run() { PT_GPU_SYSFS="$1" PT_GPU_ROOT="$2" bash scripts/prep-gpu-vfio.sh > "$2.out" 2>&1; }
ids_in() { sed -n 's/^options vfio-pci ids=//p' "$1/etc/modprobe.d/platinum-vfio.conf" 2>/dev/null; }
BL=etc/modprobe.d/platinum-vfio-blacklist.conf

echo "== GPU host: NVIDIA GPU + audio in one group, NVIDIA NIC/NVMe on the slot, ASPEED BMC, NIC"
S="$W/gpu-sys"; R="$W/gpu-root"; mkdir -p "$R/etc/initramfs-tools"
printf '# operator list\nraid1\n' > "$R/etc/initramfs-tools/modules"
dev "$S" 0000:41:00.0 0x030200 0x10de 0x2330 30   # NVIDIA GPU (3D controller)
dev "$S" 0000:41:00.1 0x040300 0x10de 0x22a3 30   # its HDMI audio, same group
dev "$S" 0000:41:00.3 0x020000 0x10de 0x1021 31   # NVIDIA NIC on the slot: never a companion
dev "$S" 0000:41:00.4 0x010802 0x10de 0x1022 32   # NVIDIA NVMe on the slot: never a companion
dev "$S" 0000:02:00.0 0x030000 0x1a03 0x2000 5    # ASPEED BMC VGA
dev "$S" 0000:03:00.0 0x020000 0x8086 0x1521 6    # NIC
dev "$S" 0000:40:01.0 0x060400 0x1022 0x1483 30   # root port bridge in the GPU group
if run "$S" "$R"; then pass "exits 0"; else fail "exits $? ($(cat "$R.out"))"; fi
ids=$(ids_in "$R")
[ "$ids" = "10de:22a3,10de:2330" ] && pass "binds the GPU and its audio ($ids)" || fail "ids=$ids"
case "$ids" in *1a03*|*8086*|*1022*|*1021*) fail "touched a non-companion device: $ids" ;; *) pass "ASPEED, NICs, NVMe and bridge left alone" ;; esac
grep -q 'skip 0000:41:00.3 (same slot, class 0x020000 is not a GPU companion' "$R.out" && pass "rejects the same-slot NVIDIA NIC by class" || fail "NIC not rejected by class"
grep -q 'skip 0000:41:00.4 (same slot, class 0x010802 is not a GPU companion' "$R.out" && pass "rejects the same-slot NVIDIA NVMe by class" || fail "NVMe not rejected by class"
ok=1; for d in snd_hda_intel i2c_nvidia_gpu ucsi_ccg xhci_pci nouveau nvidia; do
  grep -qx "softdep $d pre: vfio-pci" "$R/$BL" || { fail "no softdep for $d"; ok=0; }
done; [ "$ok" = 1 ] && pass "vfio-pci loads before snd_hda_intel, i2c_nvidia_gpu, ucsi_ccg, xhci_pci and the GPU drivers"
ok=1; for d in nouveau nvidia nvidia_drm nvidia_modeset nvidia_uvm; do
  grep -qx "blacklist $d" "$R/$BL" || { fail "$d not blacklisted"; ok=0; }
done; [ "$ok" = 1 ] && pass "nouveau and nvidia* blacklisted"
[ ! -e "$R/etc/modprobe.d/vfio.conf" ] && pass "writes platinum-vfio.conf, not vfio.conf" || fail "wrote vfio.conf"
grep -qx 'vfio_pci' "$R/etc/modules-load.d/platinum-vfio.conf" && pass "vfio modules load at boot" || fail "modules-load.d"
mods=$(grep -v '^#' "$R/etc/initramfs-tools/modules")
[ "$mods" = "$(printf 'raid1\nvfio\nvfio_iommu_type1\nvfio_pci')" ] && pass "initramfs-tools/modules gets the vfio modules, keeps raid1" || fail "initramfs modules: $mods"
H="$R/etc/initramfs-tools/hooks/platinum-vfio"; T="$R/etc/initramfs-tools/scripts/init-top/platinum-vfio"
[ -x "$H" ] && sh -n "$H" && grep -q '^manual_add_modules vfio vfio_iommu_type1 vfio_pci$' "$H" && pass "hook adds the vfio modules to the initramfs" || fail "hook file"
[ -x "$T" ] && sh -n "$T" && grep -q '^modprobe -q vfio-pci' "$T" && pass "init-top script loads vfio-pci" || fail "init-top file"
[ "$(sh "$T" prereqs)" = "" ] && [ "$(sh "$H" prereqs)" = "" ] && pass "hook and init-top answer prereqs" || fail "prereqs"
mine=platinum-vfio udev=udev   # initramfs-tools runs prereq-free init-top scripts by name
[[ "$mine" < "$udev" ]] && pass "init-top/platinum-vfio sorts before init-top/udev" || fail "init-top order"
grep -q 'initramfs not rebuilt' "$R.out" && pass "no initramfs rebuild outside /" || fail "initramfs line missing"
grep -q 'WARN' "$R.out" && fail "unexpected warning: $(grep WARN "$R.out")" || pass "bridge in the group is not a warning"
grep -q '1 of 1 GPU(s) pass' "$R.out" && pass "counts the GPU host-agent will offer" || fail "no qualify count"
[ -z "$(find "$R" -name '.platinum-vfio.*')" ] && pass "no temp files left" || fail "temp files left"
before=$(cat "$R"/etc/modprobe.d/* "$R"/etc/modules-load.d/* "$R"/etc/initramfs-tools/modules "$H" "$T")
run "$S" "$R"; after=$(cat "$R"/etc/modprobe.d/* "$R"/etc/modules-load.d/* "$R"/etc/initramfs-tools/modules "$H" "$T")
[ "$before" = "$after" ] && pass "second run writes the same files" || fail "not idempotent"
[ "$(grep -c '^vfio_pci$' "$R/etc/initramfs-tools/modules")" = 1 ] && pass "second run does not duplicate initramfs modules" || fail "initramfs modules duplicated"

echo "== older and hand-written vfio.conf"
printf '# Platinum GPU passthrough: written by infra/scripts/prep-gpu-vfio.sh\noptions vfio-pci ids=dead:beef\n' > "$R/etc/modprobe.d/vfio.conf"
run "$S" "$R"
[ ! -e "$R/etc/modprobe.d/vfio.conf" ] && pass "removes this script's older vfio.conf" || fail "older vfio.conf kept"
printf '# operator: no vfio-pci options here\nblacklist foo\n' > "$R/etc/modprobe.d/vfio.conf"
run "$S" "$R" && grep -q 'vfio.conf was not written by this script: left as is' "$R.out" && grep -qx 'blacklist foo' "$R/etc/modprobe.d/vfio.conf" && pass "keeps a hand-written vfio.conf with no vfio-pci options" || fail "hand-written vfio.conf: $(tail -1 "$R.out")"

echo "== another modprobe.d file sets vfio-pci options"
# conflict <name> <file> <content>: refused, naming the file, which is left alone.
conflict() {
  local r="$W/conf-$1" f; f="$r/etc/modprobe.d/$2"
  mkdir -p "$r/etc/modprobe.d"; printf '%b' "$3" > "$f"; cp "$f" "$r.orig"
  if run "$S" "$r"; then fail "$1: exited 0"; return; fi
  grep -q "FATAL $f sets options for vfio-pci" "$r.out" || { fail "$1: message: $(tail -1 "$r.out")"; return; }
  cmp -s "$f" "$r.orig" || { fail "$1: changed the operator's file"; return; }
  [ "$(find "$r" -type f)" = "$f" ] || { fail "$1: wrote files: $(find "$r" -type f)"; return; }
  pass "$1: refused, $2 named and untouched, nothing written"
}
conflict dash     zz-gpu.conf   'options vfio-pci ids=dead:beef\n'
conflict under    aa-gpu.conf   '# mine\n\toptions  vfio_pci\tdisable_vga=1\n'
conflict wrapped  zz-gpu.conf   'options \\\n vfio-pci \\\n ids=dead:beef\n'
conflict no-eol   zz-gpu.conf   'options vfio-pci ids=dead:beef'
conflict own-vfio vfio.conf     'options vfio-pci ids=dead:beef\n'
R="$W/conf-ok"; mkdir -p "$R/etc/modprobe.d"
printf '# options vfio-pci ids=dead:beef\noptions vfio_iommu_type1 allow_unsafe_interrupts=1\nsoftdep foo pre: vfio-pci\n' > "$R/etc/modprobe.d/zz-gpu.conf"
printf 'options vfio-pci ids=dead:beef\n' > "$R/etc/modprobe.d/zz-gpu.conf.bak"   # modprobe reads *.conf only
run "$S" "$R" && pass "comments, other modules' options and non-.conf files are no conflict" || fail "false conflict: $(tail -1 "$R.out")"

echo "== pinned kernel: its initramfs is rebuilt and checked, plus the running one's"
# A fake image is a tar of what unmkinitramfs unpacks: early/ and main/, the
# files under main/ copied from the root like mkinitramfs does. IMG_EDIT is run
# in that tree before it is packed; UPD_NOOP exits 0 and leaves the old image.
FAKE="$W/bin"; mkdir -p "$FAKE"
cat > "$FAKE/update-initramfs" <<'EOF'
#!/usr/bin/env bash
set -e
echo "$*" >> "$UPD_LOG"
[ -z "${UPD_NOOP:-}" ] || exit 0
t=$(mktemp -d "$UPD_LOG.tree.XXXXXX"); cd "$t"
mkdir -p early/kernel/x86/microcode main/etc/modprobe.d main/scripts/init-top "main/usr/lib/modules/$3/kernel/drivers/vfio/pci"
echo ucode > early/kernel/x86/microcode/AuthenticAMD.bin
cp "$PT_GPU_ROOT"/etc/modprobe.d/*.conf main/etc/modprobe.d/
cp "$PT_GPU_ROOT"/etc/initramfs-tools/scripts/init-top/* main/scripts/init-top/
echo ko > "main/usr/lib/modules/$3/kernel/drivers/vfio/pci/vfio-pci.ko.zst"
KVER="$3" bash -ec "${IMG_EDIT:-:}"
tar -cf "$PT_GPU_ROOT/boot/initrd.img-$3" -- *
EOF
cat > "$FAKE/lsinitramfs" <<'EOF'
#!/usr/bin/env bash
tar -tf "$1" | sed -E 's#^(early[0-9]*|main)/##'
EOF
cat > "$FAKE/unmkinitramfs" <<'EOF'
#!/usr/bin/env bash
mkdir -p "$2" && tar -xf "$1" -C "$2"
EOF
chmod +x "$FAKE"/*
pinned() { # <root> [env...]
  local r="$1"; shift
  mkdir -p "$r.tmp"
  env UPD_LOG="$r.upd" TMPDIR="$r.tmp" PT_GPU_SYSFS="$S" PT_GPU_ROOT="$r" \
    PT_GPU_UPDATE_INITRAMFS="$FAKE/update-initramfs" PT_GPU_LSINITRAMFS="$FAKE/lsinitramfs" \
    PT_GPU_UNMKINITRAMFS="$FAKE/unmkinitramfs" PT_GPU_RUNNING_KVER=6.11.0-99-generic "$@" \
    bash scripts/prep-gpu-vfio.sh > "$r.out" 2>&1
}
mkroot() { mkdir -p "$1/etc/default" "$1/boot" "$1/lib/modules/6.8.0-88-generic" "$1/lib/modules/6.11.0-99-generic" "$1/lib/modules/6.12.0-1-generic"
  echo 'GRUB_DEFAULT="Advanced options for Ubuntu>Ubuntu, with Linux 6.8.0-88-generic"' > "$1/etc/default/grub"
  touch "$1/boot/initrd.img-6.8.0-88-generic"; }
# refused <root> <what> <message> [env...]: the run fails, says why, leaves no temp dir.
refused() {
  local r="$1" what="$2" msg="$3"; shift 3
  if pinned "$r" "$@"; then fail "$what: exited 0"; return; fi
  grep -q "FATAL .*$msg" "$r.out" || { fail "$what: message: $(tail -2 "$r.out")"; return; }
  [ -z "$(ls -A "$r.tmp")" ] || { fail "$what: left $(ls -A "$r.tmp")"; return; }
  pass "$what: refused"
}
R="$W/pin-root"; mkroot "$R"
if pinned "$R"; then pass "exits 0"; else fail "exits $? ($(cat "$R.out"))"; fi
[ "$(cat "$R.upd")" = "$(printf -- '-u -k 6.8.0-88-generic\n-c -k 6.11.0-99-generic')" ] && pass "updates the pinned kernel's initramfs, creates the running one's, never just the newest" || fail "update-initramfs calls: $(cat "$R.upd")"
grep -q 'target kernel 6.8.0-88-generic (pinned in GRUB_DEFAULT)' "$R.out" && pass "names the pinned target" || fail "target line"
[ "$(grep -c 'carries vfio-pci' "$R.out")" = 2 ] && pass "checks both initramfs images" || fail "initramfs check"
[ -z "$(ls -A "$R.tmp")" ] && pass "removes the unpacked images" || fail "left $(ls -A "$R.tmp")"
R="$W/pin-flat"; mkroot "$R"
pinned "$R" IMG_EDIT='mv main/* .; rmdir main; rm -r early' && pass "reads a single-archive image (no early/ and main/)" || fail "single archive: $(tail -1 "$R.out")"
R="$W/pin-env"; mkroot "$R"
pinned "$R" PT_GPU_KVER=6.12.0-1-generic && head -1 "$R.upd" | grep -qx -- '-c -k 6.12.0-1-generic' && pass "PT_GPU_KVER overrides the pinned kernel" || fail "PT_GPU_KVER: $(cat "$R.upd" 2>/dev/null)"

echo "== an initramfs that would not bind the GPUs"
R="$W/img-stale"; mkroot "$R"; pinned "$R"
sed -i.bak 's/ids=.*/ids=dead:beef/' "$R/etc/modprobe.d/platinum-vfio.conf"; rm "$R/etc/modprobe.d/platinum-vfio.conf.bak"
(export UPD_LOG="$R.upd" PT_GPU_ROOT="$R"; "$FAKE/update-initramfs" -u -k 6.8.0-88-generic)   # an image from a run with other ids
refused "$R" "update-initramfs exits 0 but leaves the old image" 'carries an old etc/modprobe.d/platinum-vfio.conf that differs' UPD_NOOP=1
R="$W/img-bl"; mkroot "$R"
refused "$R" "stale blacklist" 'platinum-vfio-blacklist.conf that differs' IMG_EDIT='echo "# old" >> main/etc/modprobe.d/platinum-vfio-blacklist.conf'
R="$W/img-top"; mkroot "$R"
refused "$R" "stale init-top script" 'init-top/platinum-vfio that differs' IMG_EDIT='echo "exit 0" > main/scripts/init-top/platinum-vfio'
R="$W/img-early"; mkroot "$R"
refused "$R" "stale copy in an early archive" 'platinum-vfio.conf that differs' IMG_EDIT='mkdir -p early2/etc/modprobe.d; echo old > early2/etc/modprobe.d/platinum-vfio.conf'
R="$W/img-stale-other"; mkroot "$R"
refused "$R" "stale conflicting modprobe.d file inside initramfs" 'zz-operator\.conf setting options for vfio-pci' IMG_EDIT='printf "options vfio-pci ids=dead:beef\n" > main/etc/modprobe.d/zz-operator.conf'
R="$W/img-noconf"; mkroot "$R"
refused "$R" "no ids file" 'has no etc/modprobe.d/platinum-vfio.conf' IMG_EDIT='rm main/etc/modprobe.d/platinum-vfio.conf'
R="$W/img-noko"; mkroot "$R"
refused "$R" "no vfio-pci module" 'has no vfio-pci module' IMG_EDIT='rm main/usr/lib/modules/*/kernel/drivers/vfio/pci/vfio-pci.ko.zst'
R="$W/img-otherko"; mkroot "$R"
# shellcheck disable=SC2016 # KVER is set where IMG_EDIT runs
refused "$R" "vfio-pci of another kernel only" 'has no vfio-pci module for 6.8.0-88-generic' IMG_EDIT='mv "main/usr/lib/modules/$KVER" main/usr/lib/modules/5.0.0-1-generic'
R="$W/img-none"; mkroot "$R"; rm "$R/boot/initrd.img-6.8.0-88-generic"
refused "$R" "no image after the rebuild" 'is missing or empty' UPD_NOOP=1

echo "== a host whose initramfs cannot be built or checked: nothing written"
untouched() { [ ! -e "$1/etc/modprobe.d" ] && [ ! -e "$1/etc/initramfs-tools" ] && [ ! -e "$1.upd" ] && pass "and wrote and built nothing" || fail "wrote or built before refusing"; }
R="$W/no-unmk"; mkroot "$R"; refused "$R" "no unmkinitramfs" 'no-such-unmk not found' PT_GPU_UNMKINITRAMFS=no-such-unmk; untouched "$R"
R="$W/no-ls"; mkroot "$R"; refused "$R" "no lsinitramfs" 'no-such-ls not found' PT_GPU_LSINITRAMFS=no-such-ls; untouched "$R"
R="$W/pin-missing"; mkroot "$R"; rm -rf "$R/lib/modules/6.8.0-88-generic"
refused "$R" "a pinned kernel with no modules" 'has no /lib/modules/6.8.0-88-generic'; untouched "$R"
R="$W/pin-builtin"; mkroot "$R"; echo kernel/drivers/vfio/pci/vfio-pci.ko > "$R/lib/modules/6.8.0-88-generic/modules.builtin"
refused "$R" "a built-in vfio-pci" 'vfio-pci built in.*vfio-pci.ids=10de:22a3,10de:2330 on the kernel command line'; untouched "$R"

echo "== vendor:device shared with a device that is not bound here"
S="$W/dup-sys"; R="$W/dup-root"; mkdir -p "$R"
dev "$S" 0000:41:00.0 0x030200 0x10de 0x2330 30
dev "$S" 0000:41:00.1 0x040300 0x10de 0x22a3 30
dev "$S" 0000:05:00.0 0x040300 0x10de 0x22a3 7    # same id as the GPU's audio, elsewhere
if run "$S" "$R"; then fail "exited 0 with an id collision"; else pass "exits non-zero"; fi
grep -q 'FATAL 0000:05:00.0 (10de:22a3.*shares its vendor:device with 0000:41:00.1' "$R.out" && pass "names both devices" || fail "message: $(tail -1 "$R.out")"
[ ! -e "$R/etc" ] && pass "wrote nothing" || fail "wrote config despite the collision"

echo "== a failed write exits non-zero"
S="$W/off-sys"
dev "$S" 0000:41:00.0 0x030000 0x10de 0x2684
dev "$S" 0000:41:00.1 0x040300 0x10de 0x22ba
R="$W/ro-root"; mkdir -p "$R/etc"; echo x > "$R/etc/modprobe.d"   # a file where the directory goes
if run "$S" "$R"; then fail "exited 0 when /etc/modprobe.d cannot be written"; else pass "first write failing exits non-zero"; fi
grep -q 'done:' "$R.out" && fail "kept going after the failed write" || pass "stops at the failed write"
R="$W/ro2-root"; mkdir -p "$R/etc"; echo x > "$R/etc/modules-load.d"
if run "$S" "$R"; then fail "exited 0 when /etc/modules-load.d cannot be written"; else pass "a later write failing exits non-zero"; fi
[ -z "$(find "$R" -name '.platinum-vfio.*')" ] && pass "no temp files left" || fail "temp files left"
R="$W/dir-root"; mkdir -p "$R/etc/modprobe.d/platinum-vfio.conf"   # mv would move the file into it
if run "$S" "$R"; then fail "exited 0 with a directory where a file goes"; else pass "a directory at the destination exits non-zero"; fi
grep -q 'FATAL .*/platinum-vfio.conf is a directory' "$R.out" && [ -z "$(ls -A "$R/etc/modprobe.d/platinum-vfio.conf")" ] && pass "names it and puts nothing in it" || fail "directory: $(tail -1 "$R.out")"

echo "== an initramfs-tools/modules that cannot be read is not replaced"
R="$W/moddir-root"; mkdir -p "$R/etc/initramfs-tools/modules"   # cat fails, for root too
if run "$S" "$R"; then fail "exited 0 when reading modules failed"; else pass "a failed read exits non-zero"; fi
grep -q 'FATAL reading .*/initramfs-tools/modules failed' "$R.out" && [ ! -e "$R/etc/modprobe.d" ] && pass "says why, wrote nothing" || fail "failed read: $(tail -1 "$R.out")"
if [ "$(id -u)" = 0 ]; then echo "  SKIP unreadable modules file: root reads everything"; else
  R="$W/modperm-root"; mkdir -p "$R/etc/initramfs-tools"; M="$R/etc/initramfs-tools/modules"; echo raid1 > "$M"; chmod 000 "$M"
  if run "$S" "$R"; then fail "exited 0 with an unreadable modules file"; else pass "an unreadable file exits non-zero"; fi
  chmod 600 "$M"
  grep -q 'FATAL .*/initramfs-tools/modules exists but cannot be read' "$R.out" && [ "$(cat "$M")" = raid1 ] && [ ! -e "$R/etc/modprobe.d" ] && pass "keeps the operator's list, wrote nothing" || fail "unreadable: $(tail -1 "$R.out")"
fi

echo "== two GPUs share a group with a host device: none would be offered"
S="$W/shared-sys"; R="$W/shared-root"; mkdir -p "$R"
dev "$S" 0000:41:00.0 0x030200 0x10de 0x2330 30
dev "$S" 0000:41:00.1 0x040300 0x10de 0x22a3 30
dev "$S" 0000:41:00.2 0x0c0330 0x1912 0x0014 30   # non-NVIDIA USB on the slot, same group
drv "$S" 0000:41:00.2 xhci_hcd
dev "$S" 0000:42:00.0 0x030200 0x10de 0x2330 30   # second GPU, same group
if run "$S" "$R"; then fail "exited 0 with no usable GPU"; else pass "exits non-zero"; fi
grep -q 'shares iommu_group 30 with GPU 0000:42:00.0: host-agent offers neither' "$R.out" && pass "says host-agent excludes both GPUs" || fail "no shared-group reason"
grep -q 'also holds 0000:41:00.2 (1912:0014) on host driver xhci_hcd' "$R.out" && pass "names the foreign group member" || fail "no foreign-member reason"
grep -q 'FATAL none of the 2 GPU(s) would be offered' "$R.out" && pass "refuses 0 usable GPUs" || fail "message: $(tail -1 "$R.out")"
[ ! -e "$R/etc" ] && pass "wrote nothing" || fail "wrote config with no usable GPU"

echo "== one usable GPU, one not (host device in its group)"
S="$W/mixed-sys"; R="$W/mixed-root"; mkdir -p "$R"
dev "$S" 0000:41:00.0 0x030200 0x10de 0x2330 30
dev "$S" 0000:61:00.0 0x030200 0x10de 0x2330 40
dev "$S" 0000:62:00.0 0x020000 0x8086 0x1521 40   # NIC in the second GPU's group
drv "$S" 0000:62:00.0 igb
if run "$S" "$R"; then pass "exits 0"; else fail "exits $? ($(cat "$R.out"))"; fi
grep -q 'WARN 0000:61:00.0 will NOT be offered by host-agent: iommu_group 40 also holds 0000:62:00.0' "$R.out" && pass "warns about the unusable GPU" || fail "no warning"
grep -q '1 of 2 GPU(s) pass' "$R.out" && pass "counts 1 of 2" || fail "count"

echo "== a GPU the kernel cannot reset"
S="$W/reset-sys"; dev "$S" 0000:41:00.0 0x030200 0x10de 0x2330 30
noreset() { # <name> <what the message says the kernel offers>
  local r="$W/reset-$1"; mkdir -p "$r"
  if run "$S" "$r"; then fail "$1: exited 0"; return; fi
  grep -q "no function or bus reset (kernel offers: $2)" "$r.out" && [ ! -e "$r/etc" ] && pass "$1 reset_method: refused, nothing written" || fail "$1: $(tail -2 "$r.out")"
}
resets "$S" 0000:41:00.0 pm; noreset pm-only pm
resets "$S" 0000:41:00.0 ""; noreset empty none
rm "$S/bus/pci/devices/0000:41:00.0/reset_method"; noreset missing none
R="$W/reset-ok"; mkdir -p "$R"; resets "$S" 0000:41:00.0 "pm bus"
run "$S" "$R" && pass "a bus reset beside pm is enough" || fail "pm bus: $(tail -2 "$R.out")"

echo "== IOMMU still off (first install, before the reboot)"
S="$W/off-sys"; R="$W/off-root"; mkdir -p "$R"
run "$S" "$R"
[ "$(ids_in "$R")" = "10de:22ba,10de:2684" ] && pass "binds the slot's functions without groups" || fail "ids without groups"
grep -q 'IOMMU not on yet' "$R.out" && pass "says the IOMMU turns on at the reboot" || fail "no IOMMU-off note"

echo "== IOMMU off in the firmware: no ACPI table for it"
mkdir -p "$S/firmware/acpi/tables"; R="$W/fw-root"; mkdir -p "$R"
if run "$S" "$R"; then fail "exited 0 with the IOMMU off in the firmware"; else pass "exits non-zero"; fi
grep -q "FATAL the IOMMU is off in this host's firmware" "$R.out" && pass "says why" || fail "message: $(cat "$R.out")"
[ ! -e "$R/etc" ] && pass "wrote nothing" || fail "wrote config on a host that cannot pass a GPU"
for t in DMAR IVRS; do
  : > "$S/firmware/acpi/tables/$t"; R="$W/fw-$t"; mkdir -p "$R"
  run "$S" "$R" && pass "$t present: goes on" || fail "$t present: $(cat "$R.out")"
  rm "$S/firmware/acpi/tables/$t"
done
rm -r "$S/firmware"

echo "== dry run writes nothing"
R="$W/dry-root"; mkdir -p "$R"
PT_DRY_RUN=1 PT_GPU_SYSFS="$S" PT_GPU_ROOT="$R" bash scripts/prep-gpu-vfio.sh > "$R.out" 2>&1
[ -z "$(ls -A "$R")" ] && grep -q '^options vfio-pci ids=10de' "$R.out" && pass "prints, writes nothing" || fail "dry run wrote or printed wrong"

echo "== no GPU: only the BMC and a NIC"
S="$W/none-sys"; R="$W/none-root"; mkdir -p "$R"
dev "$S" 0000:02:00.0 0x030000 0x1a03 0x2000 5
dev "$S" 0000:03:00.0 0x020000 0x8086 0x1521 6
if run "$S" "$R"; then fail "exited 0 with no GPU"; else pass "exits non-zero"; fi
grep -q 'FATAL no NVIDIA GPU' "$R.out" && pass "says why" || fail "message: $(cat "$R.out")"
[ ! -e "$R/etc" ] && pass "wrote nothing" || fail "wrote config on a GPU-less host"

echo "prep-gpu-vfio: $PASS passed, $FAIL failed"
[ "$FAIL" -eq 0 ]
