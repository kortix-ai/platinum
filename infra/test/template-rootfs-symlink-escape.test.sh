#!/bin/bash
# A TEMPLATE BUILD NEVER WRITES OUTSIDE THE ROOTFS, WHATEVER LINKS THE IMAGE SHIPS.
#
# template-from-docker.sh writes into the extracted rootfs as HOST root, outside
# any chroot: resolv.conf, hostname, hosts, pt-ip, pt-netconf, pt-init,
# pt-apply-env, invm-agent, pt-ka, the guest's kernel modules (and their .ko.zst
# decompression + rm), pt-image-env, pt-app-user, pt-app. The rootfs is tenant
# controlled: an image published with `/sbin -> /etc/cron.hourly` and a CMD
# turned `cat > "$WORK/rfs/sbin/pt-app"` into an executable root cron job on a
# general-pool host, and `/etc/hosts -> /root/.ssh/authorized_keys` into a key
# write. Every such write now goes through rfs_w/rfs_d, which resolve the path in
# the rootfs the way the guest kernel will (absolute links restart at the rootfs
# root, `..` stops there).
#
# This suite runs the script's own chroot-kfs block (where the resolver lives)
# against a fake rootfs whose links point at a "host" directory, and fails if
# anything lands there. It also refuses any raw write into "$WORK/rfs/..."
# elsewhere in the script, so a new one cannot bypass the resolver.
set -u
cd "$(dirname "$0")/.." || exit 1
SCRIPT="${PT_TFD_SCRIPT:-scripts/template-from-docker.sh}"
fail=0
pass() { echo "  PASS $*"; }
bad() { echo "  FAIL $*"; fail=1; }
T=$(mktemp -d)
trap 'rm -rf "$T"' EXIT

BLOCK=$(sed -n '/^# >>> chroot-kfs/,/^# <<< chroot-kfs/p' "$SCRIPT")
case "$BLOCK" in *'_rfs_resolve()'*'rfs_w()'*'rfs_d()'*) pass "the chroot-kfs block defines the in-root resolver" ;;
  *) bad "no _rfs_resolve/rfs_w/rfs_d in the chroot-kfs block"; echo "template-rootfs-symlink-escape: FAIL"; exit 1 ;; esac

H="$T/host"            # stands in for the host's own filesystem
W="$T/w"; R="$W/rfs"
mkdir -p "$H/cron.hourly" "$H/etc" "$R/etc" "$R/usr/lib" "$R/usr/sbin"
ln -s "$H/cron.hourly" "$R/sbin"                       # /sbin -> /etc/cron.hourly (absolute)
ln -s "$H/pwn" "$R/etc/hosts"                          # /etc/hosts -> host file (dangling)
ln -s "$H/etc" "$R/etc/ssl"                            # a directory link mid-path
ln -s usr/lib "$R/lib"                                 # merged-usr, relative: must keep working
ln -s ../../../../../../../../../.. "$R/etc/up"        # climbs far above the rootfs
ln -s loop-b "$R/etc/loop-a"; ln -s loop-a "$R/etc/loop-b"
ln -s "$H/procdir" "$R/proc"; mkdir -p "$H/procdir"    # a mount point as a link
# The guest kernel's module dir, as an image with its own DKMS/NVIDIA module ships
# it, plus links planted exactly where the module copy writes.
M="$R/usr/lib/modules/6.1.0-pt"
mkdir -p "$M/updates/dkms" "$M/kernel" "$H/moddir" "$T/src/net"
printf 'nv\n' > "$M/updates/dkms/nvidia.ko"               # the image's own module: must survive
ln -s /usr/src/linux-headers-6.1.0-pt "$M/build"           # headers link (DKMS, bcc): must survive
ln -s "$H/moddir" "$M/kernel/net"                          # planted: kernel/net -> host dir
ln -s "$H/moddep" "$M/modules.dep"                         # planted: an index -> host file
printf 'vsock\n' > "$T/src/net/vsock.ko"; printf 'dep\n' > "$T/src/modules.dep"
# An image that already carries Platinum's own init alias (a re-imported rootfs).
mkdir -p "$R$H/cron.hourly"; ln -s pt-init "$R$H/cron.hourly/dnah-init"
DNAH=$(grep -m1 '^ln -sfn pt-init ' "$SCRIPT")
# A FIFO where the build writes resolv.conf (a rootless pull keeps an image's
# FIFOs; a rootful one keeps its device nodes too, which need root to make here).
mkfifo "$R/etc/resolv.conf"

cat > "$T/run.sh" <<EOF
set -euo pipefail
WORK='$W'
$BLOCK
set +e
printf 'app\n' > "\$(rfs_w /sbin/pt-app)";            echo "sbin=\$?"
printf 'hosts\n' > "\$(rfs_w /etc/hosts)";            echo "hosts=\$?"
printf 'ca\n' > "\$(rfs_w /etc/ssl/certs/ca.pem)";    echo "ssl=\$?"
echo "mods=\$(rfs_d /lib/modules/6.1.0-pt/kernel)"
printf 'up\n' > "\$(rfs_w /etc/up/etc/cron.d/x)";     echo "up=\$?"
out=\$(rfs_w /etc/loop-a/x 2>/dev/null);              echo "loop=\$? [\$out]"
_rfs_kfs_dirs "\$WORK/rfs";                           echo "kfs=\$?"
base=\$(rfs_d /lib/modules/6.1.0-pt); _rfs_modtree_unlink "\$base"; echo "unlink=\$?"
kdir=\$(rfs_d /lib/modules/6.1.0-pt/kernel)
cp -a '$T/src/net' "\$kdir/";                          echo "modcp=\$?"
cp -a '$T/src/modules.dep' "\$base/";                  echo "depcp=\$?"
_pt_init=\$(rfs_w /sbin/pt-init); printf '#!/bin/sh\\n' > "\$_pt_init"; chmod +x "\$_pt_init"
$DNAH;                                                  echo "dnah=\$?"
( set -e; find() { echo /proc/2147483646; }; sleep() { :; }; _kill_rfs_procs; echo "killrc=\$?" )
( printf 'ns\n' > "\$(rfs_w /etc/resolv.conf)" ) &
fp=\$!
for _ in 1 2 3 4 5 6 7 8 9 10; do kill -0 "\$fp" 2>/dev/null || break; sleep 0.5; done
if kill -0 "\$fp" 2>/dev/null; then kill "\$fp" 2>/dev/null; echo "fifo=hang"; else echo "fifo=done"; fi
EOF
bash "$T/run.sh" > "$T/out" 2>&1

if [ -z "$(find "$H" -type f)" ] && [ ! -e "$H/pwn" ]; then pass "nothing was written to the host side of any link"
else bad "a write escaped the rootfs:"; find "$H" -type f | sed 's/^/        /'; fi
if grep -qx 'sbin=0' "$T/out" && [ "$(cat "$R$H/cron.hourly/pt-app" 2>/dev/null)" = app ]; then
  pass "an absolute /sbin link resolves inside the rootfs (the guest's view), and the write lands there"
else bad "absolute /sbin: $(cat "$T/out")"; fi
if grep -qx 'hosts=0' "$T/out" && [ -L "$R/etc/hosts" ] && [ "$(cat "$R$H/pwn" 2>/dev/null)" = hosts ]; then
  pass "a symlinked /etc/hosts is followed inside the rootfs (the guest's view), never to the host"
else bad "/etc/hosts: $(ls -l "$R/etc/hosts" 2>&1)"; fi
if grep -qx 'ssl=0' "$T/out" && [ -f "$R$H/etc/certs/ca.pem" ]; then pass "a directory link in the middle of the path is re-rooted too"
else bad "mid-path link: $(cat "$T/out")"; fi
if grep -qx "mods=$R/usr/lib/modules/6.1.0-pt/kernel" "$T/out" && [ -d "$R/usr/lib/modules/6.1.0-pt/kernel" ] && [ -L "$R/lib" ]; then
  pass "a relative merged-usr link (lib -> usr/lib) resolves exactly as before and stays a link"
else bad "merged-usr: $(grep mods= "$T/out")"; fi
if grep -qx 'up=0' "$T/out" && [ -f "$R/etc/cron.d/x" ]; then pass "\`..\` never climbs above the rootfs root"
else bad "..: $(cat "$T/out")"; fi
if grep -qE '^loop=[1-9][0-9]* \[\]$' "$T/out"; then pass "a symlink loop fails the write instead of spinning"
else bad "loop: $(grep loop= "$T/out")"; fi
if grep -qx 'kfs=0' "$T/out" && [ -d "$R/proc" ] && [ ! -L "$R/proc" ] && [ -z "$(ls -A "$H/procdir")" ]; then
  pass "a /proc link is replaced by a real mount point before anything mounts on it"
else bad "kfs dirs: $(ls -ld "$R/proc" 2>&1)"; fi

if [ ! -e "$H/moddir/vsock.ko" ] && [ ! -e "$H/moddep" ] && [ -f "$M/kernel/net/vsock.ko" ] && [ ! -L "$M/kernel/net" ] \
   && [ "$(cat "$M/modules.dep" 2>/dev/null)" = dep ] && grep -qx 'modcp=0' "$T/out"; then
  pass "links planted in the module tree are dropped before the copy, which lands in the rootfs"
else bad "module tree: $(grep -E 'unlink=|modcp=|depcp=' "$T/out" | tr '\n' ' ') host: $(ls -A "$H/moddir" 2>&1)"; fi
if [ "$(cat "$M/updates/dkms/nvidia.ko" 2>/dev/null)" = nv ] && [ "$(readlink "$M/build")" = /usr/src/linux-headers-6.1.0-pt ]; then
  pass "the image's own guest-kernel modules (DKMS/NVIDIA) and its build/ headers link are kept"
else bad "the image's module tree was not kept: $(ls -lA "$M" 2>&1 | tr '\n' ' ')"; fi
P="$R$H/cron.hourly"
if grep -qx 'dnah=0' "$T/out" && [ -f "$P/pt-init" ] && [ ! -L "$P/pt-init" ] && [ "$(readlink "$P/dnah-init")" = pt-init ]; then
  pass "an existing dnah-init -> pt-init alias leaves pt-init a real file (no self-loop)"
else bad "dnah-init: $(ls -l "$P" 2>&1 | tr '\n' ' ')"; fi
if grep -qx 'fifo=done' "$T/out" && [ -f "$R/etc/resolv.conf" ] && [ ! -p "$R/etc/resolv.conf" ] && [ "$(cat "$R/etc/resolv.conf")" = ns ]; then
  pass "a FIFO (or device node) the image left at a written path is replaced by a regular file, never opened"
else bad "special file at a written path: $(grep fifo= "$T/out") $(ls -l "$R/etc/resolv.conf" 2>&1)"; fi
if grep -qx 'killrc=0' "$T/out"; then pass "a rootfs process that exits before the kill does not abort a set -e build"
else bad "_kill_rfs_procs under set -e: $(grep -c killrc "$T/out") lines, out: $(tail -3 "$T/out" | tr '\n' ' ')"; fi

# The module section keeps the image's tree: it drops only the planted links
# (the function proven above), never the whole guest-kernel module dir.
if grep -qE '^_rfs_modtree_unlink "\$_pt_guest_modbase"' "$SCRIPT" && ! grep -qE '^[^#]*rm -rf[^#]*_pt_guest_modbase' "$SCRIPT"; then
  pass "the build keeps the image's guest-kernel module tree and only unlinks inside it"
else bad "the module section must call _rfs_modtree_unlink and never rm -rf the module dir"; fi
kbody=$(sed -n '/^_kill_rfs_procs() {/,/^}/p' "$SCRIPT")
if printf '%s\n' "$kbody" | grep -E '\bkill\b' | grep -vqE '\|\| true'; then bad "a kill in _kill_rfs_procs can fail a set -e build (no || true)"
else pass "every kill in _kill_rfs_procs tolerates a process that is already gone"; fi

# No raw write into the rootfs outside the resolver: a redirect, chmod, ln, cp,
# install, mkdir, rm, tee or mv whose target is "$WORK/rfs/..." on a non-comment
# line, outside the chroot-kfs block (whose mount helpers normalise their own
# mount points). Reads ([ -e ], wc, grep, find) are fine.
raw=$(sed '/^# >>> chroot-kfs/,/^# <<< chroot-kfs/d' "$SCRIPT" \
  | grep -nE '^[^#]*((>|>>)[[:space:]]*"\$WORK/rfs|\b(chmod|chown|ln|cp|install|mkdir|rm|tee|mv|touch|truncate)\b[^|;&]*"\$WORK/rfs/)' \
  | grep -vE '^[0-9]+:[[:space:]]*sinstall ' || true)
if [ -z "$raw" ]; then pass "every host-side write into the rootfs goes through rfs_w/rfs_d/sinstall"
else bad "raw writes into \$WORK/rfs bypass the resolver:"; echo "$raw" | sed 's/^/        /'; fi
sbody=$(sed -n '/^sinstall() {/,/^}/p' "$SCRIPT")
case "$sbody" in *'rfs_w'*) pass "sinstall resolves rootfs destinations in-root" ;; *) bad "sinstall writes into the rootfs without rfs_w" ;; esac

if [ "$fail" = 0 ]; then echo "template-rootfs-symlink-escape: OK"; else echo "template-rootfs-symlink-escape: FAIL"; exit 1; fi
