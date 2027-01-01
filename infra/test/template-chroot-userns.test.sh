#!/bin/bash
# TEMPLATE BUILD CHROOT IN A USER + PID NAMESPACE (PT_BUILD_USERNS=1 / --userns).
#
# template-from-docker.sh runs the image's own /bin/sh and package manager in a
# chroot of the build tree. Off, that chroot is exactly today's (root, host PID
# namespace). On, it is root of a user namespace mapped onto root's subordinate
# range, in its own PID namespace, through an idmapped bind of the tree.
#
#   1. the range the wrapper maps matches the line ensure-build-userns.sh writes,
#      and every installer and the roll run that script;
#   2. ensure-build-userns.sh is idempotent and never touches another line;
#   3. with PATH shims recording argv: off is today's argv, on is the user + PID
#      namespace, concurrent runs get distinct ranges, and an unprovisioned host
#      refuses rather than run the chroot as root;
#   4. live (Linux, root, a provisioned /etc/subuid): the chroot's processes run
#      as the range's host uid in their own PID namespace, files they write land
#      on disk owned by 0, and /sys and /proc/sys are not writable.
#
# PT_TFD_SCRIPT points it at another copy of the wrapper.
set -u
cd "$(dirname "$0")/.." || exit 1
SCRIPT="${PT_TFD_SCRIPT:-scripts/template-from-docker.sh}"
ENSURE=scripts/ensure-build-userns.sh
fail=0
pass() { echo "  PASS $*"; }
bad() { echo "  FAIL $*"; fail=1; }
T=$(mktemp -d)
trap 'rm -rf "$T"' EXIT

# --- 1. one range, provisioned everywhere ------------------------------------
BLOCK=$(sed -n '/^# >>> chroot-kfs/,/^# <<< chroot-kfs/p' "$SCRIPT")
first=$(printf '%s\n' "$BLOCK" | sed -n 's/^_PT_USERNS_FIRST=\([0-9]*\)$/\1/p')
slots=$(printf '%s\n' "$BLOCK" | sed -n 's/^_PT_USERNS_SLOTS=\([0-9]*\)$/\1/p')
line=$(sed -n 's/^line="\(root:[0-9]*:[0-9]*\)"$/\1/p' "$ENSURE")
if [ -n "$first" ] && [ -n "$slots" ] && [ "$line" = "root:$first:$((slots * 65536))" ]; then
  pass "the wrapper maps the range ensure-build-userns.sh provisions ($line)"
else bad "wrapper range root:${first:-?}:${slots:-?}x65536 != provisioned '${line:-none}'"; fi
for f in scripts/host-install.sh 01-bootstrap.sh deploy-hosts.sh; do
  if grep -qE '^[^#]*infra/scripts/ensure-build-userns\.sh|^[^#]*scripts/ensure-build-userns\.sh' "$f"; then pass "$f provisions the range"
  else bad "$f never runs ensure-build-userns.sh"; fi
done

# --- 2. provisioning is idempotent -------------------------------------------
d="$T/etc"; mkdir -p "$d"
PT_SUBID_DIR="$d" sh "$ENSURE" >/dev/null || bad "ensure-build-userns.sh failed on an empty dir"
if [ "$(cat "$d/subuid")" = "$line" ] && [ "$(cat "$d/subgid")" = "$line" ]; then pass "missing subuid/subgid are created with the one line"
else bad "fresh files: subuid='$(cat "$d/subuid" 2>/dev/null)' subgid='$(cat "$d/subgid" 2>/dev/null)'"; fi
printf 'ubuntu:100000:65536\nroot:1000000:1000000000' > "$d/subuid"   # no trailing newline
printf 'ubuntu:100000:65536\n' > "$d/subgid"
PT_SUBID_DIR="$d" sh "$ENSURE" >/dev/null
want_u=$(printf 'ubuntu:100000:65536\nroot:1000000:1000000000\n%s' "$line")
want_g=$(printf 'ubuntu:100000:65536\n%s' "$line")
if [ "$(cat "$d/subuid")" = "$want_u" ] && [ "$(cat "$d/subgid")" = "$want_g" ]; then
  pass "existing entries are kept byte for byte; the range goes on its own line"
else bad "existing files rewritten wrongly: $(tr '\n' '|' < "$d/subuid")"; fi
cp "$d/subuid" "$T/u1"; cp "$d/subgid" "$T/g1"
PT_SUBID_DIR="$d" sh "$ENSURE" >/dev/null; PT_SUBID_DIR="$d" sh "$ENSURE" >/dev/null
if cmp -s "$d/subuid" "$T/u1" && cmp -s "$d/subgid" "$T/g1"; then pass "re-running changes nothing"
else bad "a re-run changed subuid/subgid"; fi

# --- 3. argv, off and on -----------------------------------------------------
if ! command -v flock >/dev/null; then
  echo "  SKIP argv checks (no flock)"
else
  S="$T/shims"; mkdir -p "$S"
  # Each shim appends one record: name, cwd, whether fd 9 is open, then argv.
  for n in unshare chroot mount mknod; do
    cat > "$S/$n" <<EOF
#!/bin/sh
[ "\$1" = --help ] && { echo ' --map-users=<inneruid>:<outeruid>:<count>'; exit 0; }
# The chroot's own host binary runs under env -i (no SHIMLOG): the log path
# of the current run is also in $S/.log.
log="\${SHIMLOG:-\$(cat '$S/.log')}"
{ printf '>>> $n cwd=%s fd9=%s env=%s\n' "\$PWD" "\$( (true >&9) 2>/dev/null && echo open || echo closed)" "\$(env | grep -c '^PT_SECRET_PROBE=')"
  for a in "\$@"; do printf '%s\n' "\$a"; done; } >> "\$log"
if [ $n = unshare ] && [ "\$1 \$2 \$3 \$4" = "--mount --propagation private --" ]; then shift 4; exec "\$@"; fi
exit 0
EOF
    chmod +x "$S/$n"
  done
  # run_chroot <name> <userns 0|1> <subid dir> [kfs_ns]: the block, mount, one chroot.
  run_chroot() {
    local w="$T/$1"; mkdir -p "$w/rfs"
    cat > "$T/$1.sh" <<EOF
WORK='$w'
USERNS=$2
PT_SUBID_DIR='$3'
PT_USERNS_LOCK_DIR='$T/locks'
$BLOCK
_kfs_ns=${4:-1}
PATH='$S':\$PATH
mount_chroot_kfs "\$WORK/rfs"
echo "range=\$_PT_USERNS"
_chroot_sh 'apt-get install -y kmod'
EOF
    printf '%s' "$T/$1.log" > "$S/.log"
    PT_SECRET_PROBE=leak SHIMLOG="$T/$1.log" bash "$T/$1.sh" > "$T/$1.out" 2>&1
  }
  rec() { awk -v n="$2" '/^>>> /{on=($2==n)} on' "$T/$1.log"; }   # every record of shim $2

  # OFF: today's argv. Nothing is read from subuid, no slot is taken.
  run_chroot off 0 "$T/nowhere"
  off_outer=$(rec off unshare | sed -n '2,10p')
  inner=$(rec off unshare | sed -n '7,/^pt-chroot$/p' | sed '$d')
  if [ "$(rec off unshare | grep -c '^>>> ')" = 1 ] \
     && [ "$(printf '%s\n' "$off_outer" | sed -n '1,5p' | tr '\n' ' ')" = "--mount --propagation private -- /bin/sh " ] \
     && [ "$(rec off unshare | tail -3 | tr '\n' '|')" = "pt-chroot|$T/off/rfs|apt-get install -y kmod|" ]; then
    pass "off: one unshare --mount --propagation private -- /bin/sh -c ... pt-chroot <rfs> <cmd>, nothing more"
  else bad "off: unshare argv is not today's:"; rec off unshare | sed 's/^/        /'; fi
  if printf '%s' "$inner" | grep -qF 'exec env -i $_PT_CHROOT_ENV "$(command -v chroot)" "$rfs" /bin/sh -c "$cmd"' && printf '%s' "$inner" | grep -qF 'mount -t proc  proc  "$rfs/proc"' \
     && ! printf '%s' "$inner" | grep -qE -- '--user|X-mount.idmap'; then
    pass "off: the inner script is the host-PID-namespace chroot (proc mount, exec chroot, no user namespace)"
  else bad "off: inner script changed"; fi
  off_mounts=$(rec off mount | tr '\n' ' ')
  case "$off_mounts" in
    *"-t proc proc $T/off/rfs/proc "*"-t sysfs sysfs $T/off/rfs/sys "*) off_kfs=1 ;;
    *) off_kfs=0 ;;
  esac
  if [ "$(rec off chroot | sed -n '2p')" = "$T/off/rfs" ] && [ "$off_kfs" = 1 ] && [ ! -e "$T/locks" ]; then
    pass "off: chroot runs on the rootfs, /proc and /sys are mounted as today, no slot lock is taken"
  else bad "off: chroot/mount/lock differ from today (mounts: $off_mounts)"; fi

  if [ "$(rec off chroot | head -1 | sed 's/.* env=//')" = 0 ]; then
    pass "off: the image's /bin/sh never sees the build's environment (env -i)"
  else bad "off: the chroot inherited the build's environment: $(rec off chroot | head -1)"; fi

  # ON, unprovisioned: refused before anything runs.
  run_chroot refuse 1 "$T/nowhere"
  if grep -q 'ERROR: --userns needs util-linux' "$T/refuse.out" && [ ! -s "$T/refuse.log" ]; then
    pass "on, no subuid range: the build refuses and the chroot never runs"
  else bad "on without the range: $(cat "$T/refuse.out")"; fi
  run_chroot refuse-nons 1 "$d" 0
  if grep -q 'ERROR: --userns needs util-linux' "$T/refuse-nons.out" && [ ! -s "$T/refuse-nons.log" ]; then
    pass "on, no mount namespace: the build refuses instead of falling back to a host-root chroot"
  else bad "on without unshare: $(cat "$T/refuse-nons.out")"; fi

  # ON: slot 0 is 2147483647; while it is held, the next run gets slot 1.
  run_chroot on 1 "$d"
  base=$first
  if grep -qx "range=$base" "$T/on.out"; then pass "on: the first run takes slot 0 (host ids $base..$((base + 65535)))"
  else bad "on: range $(grep range= "$T/on.out")"; fi
  if [ "$(rec on unshare | sed -n '/^>>> /=' | wc -l | tr -d ' ')" = 2 ] && [ "$(rec on unshare | awk '/^>>> /{n++} n==1' | tail -1)" = "$base" ]; then
    pass "on: the outer unshare carries the range to the private mount namespace"
  else bad "on: outer unshare argv"; rec on unshare | sed 's/^/        /'; fi
  map="0:$base:65536"
  want="--user --map-users=$map --map-groups=$map --setuid 0 --setgid 0 --pid --fork --kill-child --root=. --mount-proc=/proc -- /bin/sh -c apt-get install -y kmod "
  got=$(rec on unshare | awk '/^>>> /{n++} n==2' | sed 1d | tr '\n' ' ')
  if [ "$got" = "$want" ]; then pass "on: the chroot is unshare --user (the range) --setuid/--setgid 0 --pid --mount-proc --root=."
  else bad "on: inner unshare argv\n        got  $got\n        want $want"; fi
  hdr=$(rec on unshare | awk '/^>>> /{n++; if (n==2) print}')
  if [ "$hdr" = ">>> unshare cwd=$T/on/rfs fd9=closed env=0" ]; then pass "on: it starts from inside the rootfs, the slot lock fd is not inherited, and the build's environment is not either"
  else bad "on: inner unshare ran with '$hdr'"; fi
  mounts=$(rec on mount | tr '\n' ' ')
  case "$mounts" in
    *"--bind -o X-mount.idmap=b:$map $T/on/rfs $T/on/rfs "*) pass "on: the rootfs is bind-mounted over itself with the range as its idmap" ;;
    *) bad "on: no idmapped bind of the rootfs: $mounts" ;;
  esac
  case "$mounts" in *"-t sysfs -o ro,nosuid,nodev,noexec sysfs"*) pass "on: /sys is mounted read-only" ;; *) bad "on: /sys not read-only: $mounts" ;; esac
  case "$mounts" in *"-t proc"*) bad "on: the host PID namespace's /proc is mounted" ;; *) pass "on: no host /proc; the namespace mounts its own" ;; esac
  if [ -z "$(rec on chroot)" ]; then pass "on: no host-root chroot runs"; else bad "on: a plain chroot ran"; fi
  ( flock 8; sleep 5 ) 8>>"$T/locks/0.lock" &
  holder=$!; sleep 0.3
  run_chroot on2 1 "$d"
  kill "$holder" 2>/dev/null; wait "$holder" 2>/dev/null
  if grep -qx "range=$((base + 65536))" "$T/on2.out"; then pass "on: a concurrent run gets the next slot, never the same host ids"
  else bad "on: concurrent run got $(grep range= "$T/on2.out")"; fi
fi

# --- 4. live -----------------------------------------------------------------
if [ "$(uname -s)" != Linux ] || [ "$(id -u)" != 0 ] || ! unshare --help 2>/dev/null | grep -qF -- '--map-users=<inneruid>:' \
   || ! grep -qxF "$line" /etc/subuid 2>/dev/null || ! grep -qxF "$line" /etc/subgid 2>/dev/null; then
  echo "  SKIP live check (needs Linux, root, util-linux unshare --map-users, and $line in /etc/subuid + /etc/subgid)"
else
  WORK="$T/live"; rfs="$WORK/rfs"; mkdir -p "$rfs/bin" "$rfs/proc" "$rfs/sys" "$rfs/dev"
  for b in /bin/sh "$(command -v sleep)" "$(command -v cat)" "$(command -v ls)"; do
    cp -L "$b" "$rfs/bin/$(basename "$b")"
    for lib in $(ldd "$b" | grep -oE '/[^ ]+'); do mkdir -p "$rfs$(dirname "$lib")" && cp -L "$lib" "$rfs$lib"; done
  done
  cat > "$T/live.sh" <<EOF
WORK='$WORK'
USERNS=1
PT_USERNS_LOCK_DIR='$T/live-locks'
$BLOCK
mount_chroot_kfs "\$WORK/rfs"
_chroot_sh '
  cat /proc/self/uid_map > /uidmap
  echo \$\$ > /pid1
  ls /proc > /procs
  : > /written
  (echo 1 > /sys/kernel/mm/ksm/run) 2>/dev/null && echo writable > /sys-w || echo ro > /sys-w
  (echo pt > /proc/sys/kernel/hostname) 2>/dev/null && echo writable > /procsys-w || echo ro > /procsys-w
  echo ready > /ready
  exec /bin/sleep 300'
EOF
  setsid bash "$T/live.sh" </dev/null >"$T/live.log" 2>&1 &
  pg=$!
  for _ in $(seq 1 100); do [ -s "$rfs/ready" ] && break; sleep 0.1; done
  # The chroot's sleep: PID 1 of its namespace, whose root holds this run's probes.
  hpid=$(pgrep -x sleep | while read -r p; do
    [ -e "/proc/$p/root/uidmap" ] && grep -qE '^NSpid:.*[[:space:]]1$' "/proc/$p/status" && echo "$p"
  done | head -1)
  if [ -n "$hpid" ]; then
    huid=$(awk '/^Uid:/{print $2}' "/proc/$hpid/status")
    if [ "$huid" -ge "$first" ] && [ "$huid" -lt "$((first + slots * 65536))" ]; then pass "live: the chroot's process runs as host uid $huid (unprivileged, in the range)"
    else bad "live: chroot process host uid $huid"; fi
    if [ "$(readlink "/proc/$hpid/ns/pid")" != "$(readlink /proc/self/ns/pid)" ] && [ "$(cat "$rfs/pid1")" = 1 ]; then
      pass "live: it is PID 1 of its own PID namespace"
    else bad "live: chroot shares the host PID namespace"; fi
    if [ "$(grep -c '^[0-9]' "$rfs/procs")" -le 3 ]; then pass "live: its /proc lists only its own namespace ($(grep -c '^[0-9]' "$rfs/procs") pids)"
    else bad "live: its /proc lists $(grep -c '^[0-9]' "$rfs/procs") pids"; fi
  else bad "live: the chroot never reached its sleep ($(cat "$T/live.log"))"; fi
  if [ "$(stat -c '%u:%g' "$rfs/written" 2>/dev/null)" = 0:0 ]; then pass "live: a file it writes lands on disk owned by 0:0 (what mkfs.ext4 -d copies)"
  else bad "live: written file is $(stat -c '%u:%g' "$rfs/written" 2>/dev/null)"; fi
  if [ "$(cat "$rfs/sys-w")" = ro ] && [ "$(cat "$rfs/procsys-w")" = ro ]; then pass "live: /sys and /proc/sys are not writable from the chroot"
  else bad "live: /sys=$(cat "$rfs/sys-w") /proc/sys=$(cat "$rfs/procsys-w")"; fi
  kill -KILL -- "-$pg" 2>/dev/null; wait "$pg" 2>/dev/null
  for _ in $(seq 1 50); do [ -n "$hpid" ] && kill -0 "$hpid" 2>/dev/null || break; sleep 0.1; done
  if [ -z "$hpid" ] || ! kill -0 "$hpid" 2>/dev/null; then pass "live: a SIGKILLed build takes the namespaced chroot with it"
  else bad "live: the chroot outlived its SIGKILLed build"; kill -KILL "$hpid" 2>/dev/null; fi
  if [ -z "$(awk -v d="$WORK" 'index($5, d) == 1' /proc/self/mountinfo)" ]; then pass "live: no mount under the build tree in the host's namespace"
  else bad "live: mounts leaked under $WORK"; fi
  rm -rf "$T/live-locks"
fi

[ "$fail" -eq 0 ] && echo "template-chroot-userns: OK"
exit "$fail"
