#!/bin/bash
# A GUEST BOOTS WITH WHAT SYSTEMD AND UDEV GIVE A NORMAL VM (platinum#1444).
#
# pt-init runs no systemd, so nothing applied the image's sysctl.d, mounted
# binfmt_misc or opened /dev/fuse to non-root users. Both pt-init writers embed
# the same pt-vm-baseline block. This suite runs that exact block under a PATH
# of recording stubs on a fake root and asserts what it applies, in what order,
# and that the host's kernel.panic survives an image that sets its own.
set -u
cd "$(dirname "$0")/.."
fail=0
pass() { echo "  PASS $*"; }
bad() { echo "  FAIL $*"; fail=1; }

block() { sed -n '/^# >>> pt-vm-baseline/,/^# <<< pt-vm-baseline/p' "$1"; }
DOCKER=$(block scripts/template-from-docker.sh)
ROOTFS=$(block scripts/build-guest-rootfs.sh)
[ -n "$DOCKER" ] || bad "template-from-docker.sh has no pt-vm-baseline block"
[ -n "$ROOTFS" ] || bad "build-guest-rootfs.sh has no pt-vm-baseline block"
if [ "$DOCKER" = "$ROOTFS" ]; then pass "both pt-init writers embed the same pt-vm-baseline block"
else bad "the pt-vm-baseline blocks differ:"; diff <(echo "$DOCKER") <(echo "$ROOTFS") | head -20; fi

# Order inside template-from-docker.sh's pt-init: the agent starts (it sets up
# the module disk the wait below is for), then the wait, modules-load.d, the
# baseline, and only then the image's entrypoint.
line() { grep -n -m1 -F -- "$1" scripts/template-from-docker.sh | cut -d: -f1; }
a=$(line 'AGENT_PID=$!'); w=$(line '= pt-kmod ] || continue'); m=$(line '/etc/modules-load.d/*.conf')
b=$(line '# >>> pt-vm-baseline'); e=$(line '/sbin/pt-app </dev/null')
if [ -n "$a" ] && [ -n "$w" ] && [ -n "$m" ] && [ -n "$b" ] && [ -n "$e" ] && [ "$a" -lt "$w" ] && [ "$w" -lt "$m" ] && [ "$m" -lt "$b" ] && [ "$b" -lt "$e" ]; then
  pass "agent, module-disk wait, modules-load.d, baseline, then the entrypoint"
else bad "pt-init order: agent=$a wait=$w modules-load=$m baseline=$b entrypoint=$e"; fi
r=$(grep -n -m1 -F '# >>> pt-vm-baseline' scripts/build-guest-rootfs.sh | cut -d: -f1)
x=$(grep -n -m1 -F 'exec /usr/local/bin/invm-agent' scripts/build-guest-rootfs.sh | cut -d: -f1)
[ -n "$r" ] && [ -n "$x" ] && [ "$r" -lt "$x" ] && pass "build-guest-rootfs.sh runs it before the agent takes PID 1" \
  || bad "build-guest-rootfs.sh baseline=$r exec=$x"

WORK=$(mktemp -d); trap 'rm -rf "$WORK"' EXIT
SH=$(command -v sh)
# run <case> <sysctl: procps|busybox|none>: runs the block on $WORK/<case>/root.
run() {
  local name=$1 kind=$2 d="$WORK/$1"
  mkdir -p "$d/bin" "$d/root/proc/sys/kernel" "$d/root/proc/sys/fs/binfmt_misc" "$d/root/dev"
  echo -1 > "$d/root/proc/sys/kernel/panic"
  : > "$d/root/dev/fuse"; chmod 0600 "$d/root/dev/fuse"
  printf '#!/bin/sh\necho "mount $*" >> "%s/calls"\n' "$d" > "$d/bin/mount"
  case $kind in
    procps)  # applies a file that sets kernel.panic, as alpine's would
      printf '#!/bin/sh\ncase "$1" in --help) echo "  --system   read values from all system directories";; *) echo "sysctl $*" >> "%s/calls"; echo 120 > "%s/root/proc/sys/kernel/panic";; esac\n' "$d" "$d" > "$d/bin/sysctl" ;;
    busybox)
      printf '#!/bin/sh\ncase "$1" in --help) echo "BusyBox v1.36 multi-call binary. Usage: sysctl -p [FILE]" >&2; exit 1;; esac\necho "sysctl $*" >> "%s/calls"\n[ "$3" = "%s/root/usr/lib/sysctl.d/05-b.conf" ] && echo 120 > "%s/root/proc/sys/kernel/panic"\nexit 0\n' "$d" "$d" "$d" > "$d/bin/sysctl" ;;
  esac
  chmod +x "$d/bin/"*
  # Only the stubs and the tools the block uses: the runner's own sysctl must
  # never be the one found.
  local t; for t in cat ls awk sort cut grep chmod; do ln -s "$(command -v "$t")" "$d/bin/$t"; done
  : > "$d/calls"
  (export PATH="$d/bin" PT_VM_ROOT="$d/root"; "$SH" -c "$DOCKER") >"$d/out" 2>&1
  echo $? > "$d/rc"
}

conf() { mkdir -p "$(dirname "$1")"; echo "$2" > "$1"; }
for c in procps busybox none; do
  R="$WORK/$c/root"
  conf "$R/etc/sysctl.d/10-a.conf" "vm.max_map_count = 262144"
  conf "$R/usr/lib/sysctl.d/10-a.conf" "vm.max_map_count = 65530"   # hidden by /etc's 10-a
  conf "$R/usr/lib/sysctl.d/05-b.conf" "kernel.panic = 120"
  conf "$R/run/sysctl.d/20-c.conf" "fs.inotify.max_user_watches = 1048576"
  conf "$R/etc/sysctl.conf" "net.ipv4.tcp_syncookies = 1"
  run "$c" "$c"
done

for c in procps busybox none; do
  d="$WORK/$c"
  [ "$(cat "$d/rc")" = 0 ] && pass "$c: the block exits 0" || bad "$c: exit $(cat "$d/rc"): $(cat "$d/out")"
  grep -qx "mount -t binfmt_misc binfmt_misc $d/root/proc/sys/fs/binfmt_misc" "$d/calls" \
    && pass "$c: binfmt_misc mounted" || bad "$c: binfmt_misc: $(cat "$d/calls")"
  [ "$(cat "$d/root/proc/sys/kernel/panic")" = -1 ] && pass "$c: the host's kernel.panic survives" \
    || bad "$c: kernel.panic is $(cat "$d/root/proc/sys/kernel/panic")"
  mode=$(stat -c %a "$d/root/dev/fuse" 2>/dev/null || stat -f %Lp "$d/root/dev/fuse")
  [ "$mode" = 666 ] && pass "$c: /dev/fuse 0666" || bad "$c: /dev/fuse $mode"
done

grep -qx 'sysctl -q --system' "$WORK/procps/calls" && pass "procps: sysctl --system" \
  || bad "procps calls: $(cat "$WORK/procps/calls")"
R="$WORK/busybox/root"
want="sysctl -q -p $R/usr/lib/sysctl.d/05-b.conf
sysctl -q -p $R/etc/sysctl.d/10-a.conf
sysctl -q -p $R/run/sysctl.d/20-c.conf
sysctl -q -p $R/etc/sysctl.conf"
got=$(grep '^sysctl' "$WORK/busybox/calls")
if [ "$got" = "$want" ]; then pass "busybox: every file by name, /etc hides /usr/lib, sysctl.conf last"
else bad "busybox order:"; diff <(echo "$want") <(echo "$got"); fi
grep -q '^sysctl' "$WORK/none/calls" && bad "none: called a sysctl that is not there" || pass "none: no sysctl, nothing applied"

exit $fail
