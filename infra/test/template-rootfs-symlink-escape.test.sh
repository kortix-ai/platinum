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
EOF
bash "$T/run.sh" > "$T/out" 2>&1

if [ -z "$(find "$H" -type f)" ] && [ ! -e "$H/pwn" ]; then pass "nothing was written to the host side of any link"
else bad "a write escaped the rootfs:"; find "$H" -type f | sed 's/^/        /'; fi
if grep -qx 'sbin=0' "$T/out" && [ "$(cat "$R$H/cron.hourly/pt-app" 2>/dev/null)" = app ]; then
  pass "an absolute /sbin link resolves inside the rootfs (the guest's view), and the write lands there"
else bad "absolute /sbin: $(cat "$T/out")"; fi
if grep -qx 'hosts=0' "$T/out" && [ -f "$R/etc/hosts" ] && [ ! -L "$R/etc/hosts" ] && [ "$(cat "$R/etc/hosts")" = hosts ]; then
  pass "a symlinked /etc/hosts is replaced by a regular file, never written through"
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
