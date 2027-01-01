#!/bin/bash
# ROOTLESS TEMPLATE BUILDS (PT_BUILD_ROOTLESS=1).
#
# With the flag the host agent runs `podman build` through pt-builder-podman.sh
# as the unprivileged pt-builder, and template-from-docker.sh --rootless exports
# the image from pt-builder's store (hosts/host-agent/cmd/host-agent/
# build_rootless.go has the agent half and its Go tests).
#
#   1. every installer and the roll provision it, each in its own block, and a
#      reinstall carries the flag;
#   2. ensure-build-rootless.sh writes the user's range, config, runtime dir and
#      store mount, is idempotent, keeps other lines, and refuses a second
#      pt-builder range; the range overlaps no other one;
#   3. pt-builder-podman.sh (PATH shims): enters the guard cgroup BEFORE it drops
#      to pt-builder through setpriv with the store's config, and refuses with
#      exit 125, never running podman, when anything is missing;
#   4. template-from-docker.sh: every podman call goes through _podman, which is
#      plain podman off and the launcher with --rootless.
set -u
cd "$(dirname "$0")/.." || exit 1
ENSURE="$PWD/scripts/ensure-build-rootless.sh"
LAUNCH="$PWD/scripts/pt-builder-podman.sh"
TFD="$PWD/scripts/template-from-docker.sh"
fail=0
pass() { echo "  PASS $*"; }
bad() { echo "  FAIL $*"; fail=1; }
T=$(mktemp -d)
trap 'rm -rf "$T"' EXIT

# --- 1. provisioned everywhere, carried on reinstall --------------------------
for f in scripts/host-install.sh 01-bootstrap.sh deploy-hosts.sh; do
  blk=$(sed -n '/BEGIN build-rootless/,/END build-rootless/p' "$f")
  if printf '%s\n' "$blk" | grep -qE '^[^#]*scripts/ensure-build-rootless\.sh'; then pass "$f runs ensure-build-rootless.sh in its own block"
  else bad "$f has no build-rootless block running ensure-build-rootless.sh"; fi
done
# 01-bootstrap chowns /var/platinum to platinum; the store must come after, and
# the chown must leave the store alone (a re-run used to hand it to platinum).
# The prune also skips data/os (/tmp, /var/tmp and the journal of an encrypted host, setup-data-crypt.sh).
chown_ln=$(grep -n '^find /var/platinum \\( -path /var/platinum/data/pt-builder -o -path /var/platinum/data/os \\) -prune -o .*-exec chown -h platinum:platinum {} +$' 01-bootstrap.sh | cut -d: -f1)
if grep -qE '^[^#]*chown -R[^|]*/var/platinum([[:space:]]|$)' 01-bootstrap.sh; then bad "01-bootstrap chowns /var/platinum recursively, pt-builder's store included"
else pass "01-bootstrap's chown of /var/platinum skips pt-builder's store"; fi
ens_ln=$(grep -n '^[^#]*scripts/ensure-build-rootless\.sh' 01-bootstrap.sh | cut -d: -f1)
if [ -n "$chown_ln" ] && [ -n "$ens_ln" ] && [ "$ens_ln" -gt "$chown_ln" ]; then pass "01-bootstrap provisions the store after its chown of /var/platinum"
else bad "01-bootstrap: ensure-build-rootless.sh (line ${ens_ln:-?}) must follow the chown of /var/platinum (line ${chown_ln:-?})"; fi
# The same chown, listing instead of chowning: a Drive mounted below the data dir
# keeps its owners, its root included (a re-install used to change users' files).
vp="$T/vp"; mkdir -p "$vp/data/vms" "$vp/data/pt-builder/x" "$vp/data/sharedfs/vol_1/mnt" "$vp/data/sharedfs/vol_1/cache"; : > "$vp/data/sharedfs/vol_1/mnt/users-file"
owned=$( { echo "findmnt() { printf '%s\\n' / $vp/data $vp/data/sharedfs/vol_1/mnt; }"; echo 'set -u'
  sed -n '/^mounts=()/,/^find /p' 01-bootstrap.sh | sed -e "s#/var/platinum#$vp#g" -e "s#chown -h platinum:platinum#printf '%s\\\\n'#"; } | bash 2>&1)
if printf '%s\n' "$owned" | grep -qx "$vp/data/vms" && printf '%s\n' "$owned" | grep -qx "$vp/data/sharedfs/vol_1/cache" \
   && ! printf '%s\n' "$owned" | grep -qE '/mnt|pt-builder'; then pass "01-bootstrap's chown stops at a mounted Drive"
else bad "01-bootstrap's chown reaches into a mounted Drive or misses the rest: $owned"; fi
if grep -E '^HOST_CARRY=\$\(carry_keys ' scripts/host-install.sh | grep -qw PT_BUILD_ROOTLESS; then pass "a reinstall carries PT_BUILD_ROOTLESS"
else bad "PT_BUILD_ROOTLESS missing from host-install.sh HOST_CARRY"; fi

# --- 2. provisioning ----------------------------------------------------------
ensure() { PT_ROOTLESS_DRY=1 PT_SUBID_DIR="$T/etc" PT_ROOTLESS_DATA="$T/data" PT_ROOTLESS_ETC="$T/etc/pt-builder" \
  PT_ROOTLESS_SYSTEMD="$T/systemd" PT_ROOTLESS_TMPFILES="$T/tmpfiles" sh "$ENSURE"; }
mkdir -p "$T/etc"
printf 'ubuntu:100000:65536\nroot:2147483647:4194304' > "$T/etc/subuid"   # no trailing newline
printf 'ubuntu:100000:65536\n' > "$T/etc/subgid"
ensure > "$T/out1" 2>&1 || bad "ensure-build-rootless.sh failed: $(cat "$T/out1")"
line=$(sed -n 's/^ids="\([0-9]*:[0-9]*\)"$/pt-builder:\1/p' "$ENSURE")
if [ "$(cat "$T/etc/subuid")" = "$(printf 'ubuntu:100000:65536\nroot:2147483647:4194304\n%s' "$line")" ] \
   && [ "$(cat "$T/etc/subgid")" = "$(printf 'ubuntu:100000:65536\n%s' "$line")" ]; then
  pass "the range ($line) goes on its own line; existing entries are kept byte for byte"
else bad "subuid/subgid: $(tr '\n' '|' < "$T/etc/subuid") / $(tr '\n' '|' < "$T/etc/subgid")"; fi
# No overlap with root's build range (ensure-build-userns.sh) or ubuntu's.
first=${line#pt-builder:}; first=${first%%:*}; count=${line##*:}
root_line=$(sed -n 's/^line="root:\([0-9]*\):\([0-9]*\)"$/\1 \2/p' scripts/ensure-build-userns.sh)
set -- $root_line
if [ -n "${1:-}" ] && [ $((first + count)) -le "$1" ] && [ "$first" -ge $((100000 + 65536)) ] && [ "$count" -ge 65536 ]; then
  pass "pt-builder's ids [$first, $((first + count))) overlap neither ubuntu's nor root's build range"
else bad "range $line overlaps another (root starts at ${1:-?})"; fi
sc="$T/etc/pt-builder/storage.conf"; cc="$T/etc/pt-builder/containers.conf"
grep -qx 'lock_type = "file"' "$T/etc/pt-builder/own-store.conf" \
  && pass "own-store.conf: a build's own store keeps its locks in it" || bad "own-store.conf: $(cat "$T/etc/pt-builder/own-store.conf" 2>/dev/null)"
unit="$T/systemd/var-lib-pt\\x2dbuilder.mount"
grep -qx 'rootless_storage_path = "/var/lib/pt-builder/storage"' "$sc" && grep -qx 'driver = "overlay"' "$sc" \
  && pass "storage.conf: overlay, rootless_storage_path on the bind-mounted store" || bad "storage.conf: $(cat "$sc" 2>/dev/null)"
grep -qx 'cgroup_manager = "cgroupfs"' "$cc" && grep -qx 'events_logger = "file"' "$cc" && grep -qx 'image_copy_tmp_dir = "storage"' "$cc" \
  && pass "containers.conf: cgroupfs (no user session), file events, layers staged in the store" || bad "containers.conf: $(cat "$cc" 2>/dev/null)"
if [ -f "$unit" ] && grep -qx "What=$T/data/pt-builder" "$unit" && grep -qx 'Where=/var/lib/pt-builder' "$unit" \
   && grep -qx 'Options=bind' "$unit" && grep -qx "RequiresMountsFor=$T/data" "$unit"; then
  pass "the store on the data volume is bind-mounted at /var/lib/pt-builder, after the data mount"
else bad "mount unit: $(cat "$unit" 2>/dev/null || echo missing)"; fi
grep -qx 'd /run/pt-builder 0700 pt-builder pt-builder -' "$T/tmpfiles/pt-builder.conf" \
  && pass "tmpfiles.d recreates /run/pt-builder (0700) at boot" || bad "tmpfiles: $(cat "$T/tmpfiles/pt-builder.conf" 2>/dev/null)"
[ "$(stat -c %a "$T/data/pt-builder" 2>/dev/null || stat -f %Lp "$T/data/pt-builder")" = 700 ] \
  && pass "the store dir is 0700" || bad "store dir mode"
snap() { ( cd "$T" && find etc systemd tmpfiles -type f -print -exec cat {} \; ); }
snap > "$T/snap1"
ensure >/dev/null 2>&1; ensure >/dev/null 2>&1
snap > "$T/snap2"
cmp -s "$T/snap1" "$T/snap2" && pass "re-running changes nothing" || bad "a re-run changed the provisioned files"
grep -qxF "dry: find $T/data/pt-builder -user platinum -exec chown -h pt-builder:pt-builder {} +" "$T/out1" \
  && pass "it hands back to pt-builder whatever in its store platinum owns, and nothing else" || bad "no store repair: $(cat "$T/out1")"
printf 'pt-builder:5000000:65536\n' > "$T/etc/subgid"
cp "$T/etc/subgid" "$T/g.before"
if ensure >/dev/null 2>&1; then bad "a different pt-builder range was accepted"
elif cmp -s "$T/etc/subgid" "$T/g.before"; then pass "a different pt-builder range is refused and left alone"
else bad "a refused run still edited subgid"; fi

# A non-dry run on shimmed tools: a bind mount that no longer is the store gets
# remounted, a healthy one is left alone, and a failure exits non-zero.
A="$T/a"; mkdir -p "$A/bin" "$A/data/pt-builder" "$A/old" "$A/s" "$A/etc" "$A/sd" "$A/tf"
cat > "$A/bin/id" <<'EOF'
#!/bin/sh
[ "$1" = -u ] && { echo 0; exit 0; }; exit 0
EOF
printf '#!/bin/sh
exit 0
' > "$A/bin/chown"; cp "$A/bin/chown" "$A/bin/find"; cp "$A/bin/chown" "$A/bin/systemd-tmpfiles"; cp "$A/bin/chown" "$A/bin/useradd"
printf '#!/bin/sh
exit 0
' > "$A/bin/mountpoint"
cat > "$A/bin/install" <<'EOF'
#!/bin/sh
while [ $# -gt 0 ]; do case "$1" in -d) shift;; -m|-o|-g) shift 2;; *) mkdir "$1" 2>/dev/null || [ -d "$1" ] || { echo "install: cannot create directory '$1'" >&2; exit 1; }; shift;; esac; done
EOF
cat > "$A/bin/systemctl" <<EOF
#!/bin/sh
echo "\$*" >> "$A/log"
case "\$*" in restart*) [ "\${FAKE_STUCK:-0}" = 1 ] || { rm -f "$A/home"; ln -s "$A/data/pt-builder" "$A/home"; } ;; esac
exit 0
EOF
chmod +x "$A"/bin/*
provision() { env PATH="$A/bin:$PATH" PT_SUBID_DIR="$A/etc" PT_ROOTLESS_DATA="$A/data" PT_ROOTLESS_ETC="$A/etc/pt-builder" \
  PT_ROOTLESS_SYSTEMD="$A/sd" PT_ROOTLESS_TMPFILES="$A/tf" PT_ROOTLESS_HOME="$A/home" "$@" sh "$ENSURE"; }
ln -s "$A/old" "$A/home"          # a stale bind mount: $home is some other directory
provision > "$A/out" 2>&1; rc=$?
if [ "$rc" = 0 ] && grep -q '^restart ' "$A/log" && [ -d "$A/data/pt-builder/storage" ] && [ -d "$A/data/pt-builder/tmp" ]; then
  pass "a stale store bind mount is remounted, then storage/ and tmp/ are created in the real store"
else bad "stale bind (rc=$rc): $(cat "$A/out") $(cat "$A/log" 2>/dev/null)"; fi
rm -f "$A/log"
provision > "$A/out" 2>&1; rc=$?
if [ "$rc" = 0 ] && ! grep -q '^restart ' "$A/log"; then pass "a healthy bind mount is never restarted (a normal roll changes nothing)"
else bad "healthy bind (rc=$rc): $(cat "$A/log" 2>/dev/null)"; fi
rm -f "$A/home"; ln -s "$A/old" "$A/home"; rm -f "$A/log"
provision FAKE_STUCK=1 > "$A/out" 2>&1; rc=$?
[ "$rc" != 0 ] && grep -q 'is mounted but is not' "$A/out" && pass "a bind mount that cannot be fixed fails loudly instead of creating dirs elsewhere" \
  || bad "stuck bind (rc=$rc): $(cat "$A/out")"
for f in 01-bootstrap.sh scripts/host-install.sh; do
  blk=$(sed -n '/BEGIN build-rootless/,/END build-rootless/p' "$f")
  printf '%s\n' "$blk" | grep -qE '^[[:space:]]+exit 1$' && pass "$f stops the install when provisioning fails" || bad "$f does not exit on a provisioning failure"
done
grep -qF 'install -d -m 0700 /var/platinum/data/podman-storage /var/platinum/data/podman-tmp' 01-bootstrap.sh \
  && pass "01-bootstrap creates the podman dirs on the mounted data volume" || bad "01-bootstrap does not create podman-tmp"

# --- 3. the launcher ----------------------------------------------------------
S="$T/shims"; mkdir -p "$S"
cat > "$S/id" <<'EOF'
#!/bin/sh
[ "$1" = -u ] && { echo "${FAKE_UID:-0}"; exit 0; }
[ "${FAKE_NOUSER:-0}" = 1 ] && exit 1; echo "uid=995($1)"
EOF
cat > "$S/mountpoint" <<'EOF'
#!/bin/sh
[ "${FAKE_NOMOUNT:-0}" = 1 ] && exit 1; exit 0
EOF
printf '#!/bin/sh\nexit 0\n' > "$S/install"
printf '#!/bin/sh\nexit 0\n' > "$S/newuidmap"; printf '#!/bin/sh\nexit 0\n' > "$S/newgidmap"
cat > "$S/setpriv" <<'EOF'
#!/bin/sh
{ echo ">>> setpriv cwd=$PWD procs=$(cat "$CG/cgroup.procs" 2>/dev/null)"; for a in "$@"; do printf '%s\n' "$a"; done; } >> "$LOG"
EOF
chmod +x "$S"/*
mkdir -p "$T/l/etc/pt-builder" "$T/l/subid"
: > "$T/l/etc/pt-builder/containers.conf"; : > "$T/l/etc/pt-builder/storage.conf"
echo "pt-builder:1:2" > "$T/l/subid/subuid"; echo "pt-builder:1:2" > "$T/l/subid/subgid"
launch() {  # [VAR=value ...] -- <launcher args...>
  local envs=()
  while [ $# -gt 0 ] && [ "$1" != -- ]; do envs+=("$1"); shift; done
  shift
  env PATH="$S:$PATH" LOG="$T/l/log" CG="$T/l/cg" PT_ROOTLESS_ETC="$T/l/etc/pt-builder" PT_SUBID_DIR="$T/l/subid" \
    PT_ROOTLESS_CGROUP_PARENT="$T/l/no-slice" "${envs[@]}" sh "$LAUNCH" "$@"
}
rm -f "$T/l/log"
( cd "$T" && launch -- --cgroup "$T/l/cg" --cache-scope 0123456789abcdef build --network=host -t aec-build/x:1 -f /ctx/Dockerfile /ctx ) > "$T/l/out" 2>&1
rc=$?
# The build's own cache dir first (infra/test/build-cache-scope.test.sh), then podman.
got=$(awk '/^>>> setpriv/{n++} n==2' "$T/l/log" 2>/dev/null | sed '1s/procs=[0-9][0-9]*$/procs=PID/')
want=">>> setpriv cwd=/ procs=PID
--reuid=pt-builder
--regid=pt-builder
--clear-groups
--reset-env
--
env
XDG_RUNTIME_DIR=/run/pt-builder
TMPDIR=/var/lib/pt-builder/tmp/s-0123456789abcdef
CONTAINERS_CONF=$T/l/etc/pt-builder/containers.conf
CONTAINERS_STORAGE_CONF=$T/l/etc/pt-builder/storage.conf
podman
build
--network=host
-t
aec-build/x:1
-f
/ctx/Dockerfile
/ctx"
if [ "$rc" = 0 ] && [ "$got" = "$want" ]; then pass "the launcher enters the cgroup, then setpriv's to pt-builder (no PAM, no no-new-privs) with the store's config"
else bad "launcher argv (rc=$rc): $(tr '\n' ' ' < "$T/l/log" 2>/dev/null) $(cat "$T/l/out")"; fi
grep -q -- '--no-new-privs' "$T/l/log" 2>/dev/null && bad "no-new-privs would block newuidmap"
rm -rf "$T/l/log" "$T/l/cg"; launch -- image prune -f > /dev/null 2>&1
[ "$(sed -n '1p' "$T/l/log" 2>/dev/null)" = ">>> setpriv cwd=/ procs=" ] && [ "$(tail -3 "$T/l/log" | tr '\n' ' ')" = "image prune -f " ] \
  && pass "without --cgroup, on a host with no build slice, it moves nowhere" || bad "no --cgroup: $(tr '\n' ' ' < "$T/l/log" 2>/dev/null)"
# With the slice, every call (the wrapper's export, the prune) joins its rootless
# leaf, so podman's pause process is never born in a systemd unit.
mkdir -p "$T/l/slice"; rm -f "$T/l/log"
launch PT_ROOTLESS_CGROUP_PARENT="$T/l/slice" CG="$T/l/slice/rootless" -- create img:1 > /dev/null 2>&1
grep -qE '^>>> setpriv cwd=/ procs=[0-9]+$' "$T/l/log" 2>/dev/null \
  && pass "without --cgroup it still joins <slice>/rootless when the build slice exists" || bad "default cgroup: $(tr '\n' ' ' < "$T/l/log" 2>/dev/null)"
if [ "$(id -u)" != 0 ]; then
  mkdir -p "$T/l/roslice"; chmod 0555 "$T/l/roslice"; rm -f "$T/l/log"
  launch PT_ROOTLESS_CGROUP_PARENT="$T/l/roslice" -- create img:1 > /dev/null 2>&1; rc=$?
  chmod 0755 "$T/l/roslice"
  [ "$rc" = 0 ] && [ -e "$T/l/log" ] && pass "a slice it cannot join is best effort without --cgroup (wrapper, prune)" || bad "best-effort default: rc=$rc"
fi
# A build with no live pause process starts it first, in the shared leaf, so the
# build's own leaf empties when the build ends; with one alive it goes straight in.
mkdir -p "$T/l/slice2" "$T/l/run/libpod/tmp"; rm -f "$T/l/log"
launch PT_ROOTLESS_CGROUP_PARENT="$T/l/slice2" PT_ROOTLESS_RUNDIR="$T/l/run" CG="$T/l/slice2/r-1-1" -- \
  --cgroup "$T/l/slice2/r-1-1" --cache-scope 0123456789abcdef build /ctx > /dev/null 2>&1
# Records: the build's cache dir, the pause pre-start, the build.
recs=$(grep -c '^>>> setpriv' "$T/l/log" 2>/dev/null)
first=$(awk '/^>>> setpriv/{n++} n==2' "$T/l/log" | tail -2 | tr '\n' ' ')
second=$(awk '/^>>> setpriv/{n++} n==3' "$T/l/log" | head -1)
if [ "$recs" = 3 ] && [ "$first" = "unshare true " ] && [ "$(cat "$T/l/slice2/rootless/cgroup.procs" 2>/dev/null)" = 0 ] \
   && echo "$second" | grep -qE 'procs=[0-9]+$'; then
  pass "no pause process: 'podman unshare true' starts one in <slice>/rootless, then the build enters its own leaf"
else bad "pause pre-start: recs=$recs first='$first' second='$second' shared=$(cat "$T/l/slice2/rootless/cgroup.procs" 2>/dev/null)"; fi
echo $$ > "$T/l/run/libpod/tmp/pause.pid"; rm -f "$T/l/log"
launch PT_ROOTLESS_CGROUP_PARENT="$T/l/slice2" PT_ROOTLESS_RUNDIR="$T/l/run" CG="$T/l/slice2/r-1-2" -- \
  --cgroup "$T/l/slice2/r-1-2" --cache-scope 0123456789abcdef build /ctx > /dev/null 2>&1
[ "$(grep -c '^>>> setpriv' "$T/l/log" 2>/dev/null)" = 2 ] && pass "a live pause process is reused: the cache dir, one podman, no pre-start" \
  || bad "live pause: $(tr '\n' ' ' < "$T/l/log" 2>/dev/null)"
refuse() {  # <label> <env...>
  local label=$1; shift
  rm -f "$T/l/log"
  launch "$@" -- --cache-scope 0123456789abcdef build /ctx > "$T/l/out" 2>&1
  local rc=$?
  if [ "$rc" = 125 ] && [ ! -e "$T/l/log" ] && grep -q 'Refusing to build as root' "$T/l/out"; then pass "refuses (125, podman never runs): $label"
  else bad "$label: rc=$rc ran=$([ -e "$T/l/log" ] && echo yes || echo no) $(cat "$T/l/out")"; fi
}
refuse "not started as root" FAKE_UID=1000
refuse "no pt-builder user" FAKE_NOUSER=1
refuse "store not mounted (it would fill the OS root disk)" FAKE_NOMOUNT=1
refuse "no subordinate range" PT_SUBID_DIR="$T/nowhere"
refuse "no config" PT_ROOTLESS_ETC="$T/nowhere"
cat > "$S/install" <<'EOF'
#!/bin/sh
[ "${FAKE_NOINSTALL:-0}" = 1 ] && exit 1; exit 0
EOF
chmod +x "$S/install"
refuse "storage/ and tmp/ cannot be created (a stale bind mount)" FAKE_NOINSTALL=1 PT_ROOTLESS_RUNDIR="$T/l/run"
chk=$(grep -n 'command -v newuidmap >/dev/null && command -v newgidmap >/dev/null || die' "$LAUNCH" | cut -d: -f1)
call=$(grep -n 'as_builder' "$LAUNCH" | grep -v 'as_builder() {' | head -1 | cut -d: -f1)
[ -n "$chk" ] && [ -n "$call" ] && [ "$chk" -lt "$call" ] && pass "refuses before the drop when newuidmap/newgidmap are missing (uidmap is a podman Recommends)" || bad "no newuidmap check before the first as_builder call (check=$chk call=$call)"
grep -q 'aardvark-dns uidmap' scripts/host-install.sh && pass "host-install.sh installs uidmap explicitly (podman goes in --no-install-recommends)" || bad "host-install.sh does not install uidmap"
: > "$T/l/cgfile"
rm -f "$T/l/log"; launch -- --cgroup "$T/l/cgfile/x" --cache-scope 0123456789abcdef build /ctx > "$T/l/out" 2>&1; rc=$?
[ "$rc" = 125 ] && ! grep -q '^podman$' "$T/l/log" 2>/dev/null && pass "refuses (125) when it cannot enter the guard cgroup" || bad "cgroup failure: rc=$rc $(cat "$T/l/out")"

# --- 4. the wrapper ------------------------------------------------------------
# Every podman command line goes through _podman (comments and log text aside).
stray=$(grep -nE '(^|[;&|(]|\$\()[[:space:]]*podman[[:space:]]' "$TFD" | grep -vE '^[0-9]+:[[:space:]]*#' | grep -v '_podman()' | grep -v 'else podman "\$@"')
[ -z "$stray" ] && pass "template-from-docker.sh runs podman only through _podman" || bad "bare podman calls: $stray"
grep -qE '^[[:space:]]*--rootless\)[[:space:]]+ROOTLESS=1;' "$TFD" && pass "template-from-docker.sh takes --rootless" || bad "no --rootless flag"
fn=$(sed -n '/^_podman() {$/,/^}$/p' "$TFD")
mkdir -p "$T/w"
printf '#!/bin/sh\necho "launcher $*"\n' > "$T/w/pt-builder-podman.sh"
printf '#!/bin/sh\necho "podman $*"\n' > "$S/podman"; chmod +x "$S/podman"
off=$(PATH="$S:$PATH" bash -c "$fn"'
_PT_SCRIPTS='"$T/w"' ROOTLESS=0 _podman create img:1')
on=$(PATH="$S:$PATH" bash -c "$fn"'
_PT_SCRIPTS='"$T/w"' ROOTLESS=1 _podman create img:1')
[ "$off" = "podman create img:1" ] && [ "$on" = "launcher create img:1" ] \
  && pass "_podman is plain podman off and pt-builder-podman.sh with --rootless" || bad "_podman: off='$off' on='$on'"
own=$(PATH="$S:$PATH" bash -c "$fn"'
_PT_SCRIPTS='"$T/w"' ROOTLESS=1 STORE=r-1-2 _podman create img:1')
[ "$own" = "launcher --store r-1-2 create img:1" ] && pass "_podman takes the build's own store with it" || bad "_podman --store: '$own'"

[ "$fail" = 0 ] && echo "  build rootless: all passed"
exit "$fail"
