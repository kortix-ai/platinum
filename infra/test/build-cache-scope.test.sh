#!/bin/bash
# PER-ORG BUILD CACHES: pt-builder-podman.sh --cache-scope.
#
# buildah keeps RUN --mount=type=cache in $TMPDIR/buildah-cache-<uid>/<id>,
# keyed only by the id, and every rootless build ran with TMPDIR=$home/tmp: one
# org's `id=pip` was every org's. The agent now passes the build's org scope
# (hosts/host-agent/cmd/host-agent/build_cache.go has the agent half and its Go
# tests); the launcher (PATH shims, nothing runs as another user):
#
#   1. refuses (125, nothing run) a scope that is not 16 lowercase hex, before
#      any side effect; a build with no scope at all gets a random one-off scope;
#   2. for a build, makes $home/tmp/s-<scope> as pt-builder (0700, stamped) and
#      runs podman with TMPDIR set to it, and nothing else;
#   3. keeps TMPDIR=$home/tmp for every call that is not a build;
#   4. never writes into pt-builder's directory as root.
set -u
cd "$(dirname "$0")/.." || exit 1
LAUNCH="$PWD/scripts/pt-builder-podman.sh"
AGENT="$PWD/../hosts/host-agent/cmd/host-agent/build_rootless.go"
fail=0
pass() { echo "  PASS $*"; }
bad() { echo "  FAIL $*"; fail=1; }
T=$(mktemp -d)
trap 'rm -rf "$T"' EXIT
SCOPE=0123456789abcdef
HOME_DIR=/var/lib/pt-builder

S="$T/shims"; mkdir -p "$S"
cat > "$S/id" <<'EOF'
#!/bin/sh
[ "$1" = -u ] && { echo 0; exit 0; }; echo "uid=995($1)"
EOF
printf '#!/bin/sh\nexit 0\n' > "$S/mountpoint"
printf '#!/bin/sh\nexit 0\n' > "$S/install"
printf '#!/bin/sh\nexit 0\n' > "$S/newuidmap"; printf '#!/bin/sh\nexit 0\n' > "$S/newgidmap"
# Records every drop to pt-builder, one argument per line, and runs nothing.
cat > "$S/setpriv" <<'EOF'
#!/bin/sh
{ echo ">>> setpriv"; for a in "$@"; do printf '%s\n' "$a"; done; } >> "$LOG"
EOF
chmod +x "$S"/*
mkdir -p "$T/etc" "$T/subid" "$T/cg"
: > "$T/etc/containers.conf"; : > "$T/etc/storage.conf"
echo "pt-builder:1:2" > "$T/subid/subuid"; echo "pt-builder:1:2" > "$T/subid/subgid"
launch() {
  rm -f "$T/log"
  env PATH="$S:$PATH" LOG="$T/log" PT_ROOTLESS_ETC="$T/etc" PT_SUBID_DIR="$T/subid" \
    PT_ROOTLESS_CGROUP_PARENT="$T/no-slice" PT_ROOTLESS_RUNDIR="$T/run" sh "$LAUNCH" "$@" > "$T/out" 2>&1
}
rec() { awk -v n="$1" '/^>>> setpriv/{k++} k==n' "$T/log" 2>/dev/null; }  # the n-th drop

# --- 1. refusals ---------------------------------------------------------------
nl='
'
for s in "" 0123456789ABCDEF 0123456789abcde 0123456789abcdef0 0123456789abcdeg \
         ../../../../../etc s-0123456789abcdef 0123456789abcde/ "0123456789 bcdef" \
         "0123456789abcde$nl" '$(id)abcdef01234' "/tmp/x/y/z/1234"; do
  launch --cgroup "$T/cg/leaf" --cache-scope "$s" build --network=host -f /ctx/Dockerfile /ctx; rc=$?
  if [ "$rc" = 125 ] && [ ! -e "$T/log" ] && [ ! -e "$T/cg/leaf" ] && grep -q 'cache-scope must be 16 lowercase hex' "$T/out"; then :
  else bad "scope $(printf %q "$s"): rc=$rc ran=$([ -e "$T/log" ] && echo yes || echo no) $(cat "$T/out")"; fi
done
[ "$fail" = 0 ] && pass "a scope that is not 16 lowercase hex is refused (125) before anything runs or moves"
launch --cache-scope; rc=$?
[ "$rc" = 125 ] && [ ! -e "$T/log" ] && pass "--cache-scope without a value is refused" || bad "no value: rc=$rc $(cat "$T/out")"
seen=""
for argv in "build /ctx" "buildx build /ctx" "image build /ctx"; do
  # shellcheck disable=SC2086
  launch --cgroup "$T/cg/leaf" $argv; rc=$?
  t=$(rec 2 | sed -n 's/^TMPDIR=//p')
  one=${t#"$HOME_DIR/tmp/s-"}
  if [ "$rc" = 0 ] && [ "$t" != "$HOME_DIR/tmp" ] && [ "$one" != "$t" ] && [ "${#one}" = 16 ] \
     && ! printf '%s' "$one" | grep -q '[^0123456789abcdef]' && grep -q 'one-off scope' "$T/out" \
     && ! printf '%s\n' $seen | grep -qx "$one"; then
    pass "'$argv' without --cache-scope (an older agent) runs under its own one-off scope, never the shared TMPDIR"
  else bad "'$argv' without a scope: rc=$rc TMPDIR=$t $(cat "$T/out")"; fi
  seen="$seen $one"
done

# --- 2. a scoped build ---------------------------------------------------------
launch --cgroup "$T/cg/leaf" --cache-scope "$SCOPE" build --network=host -t aec-build/x:1 -f /ctx/Dockerfile /ctx; rc=$?
mkrec=$(rec 1); podrec=$(rec 2)
script=$(printf '%s\n' "$mkrec" | sed -n '9p')
want_mk=">>> setpriv
--reuid=pt-builder
--regid=pt-builder
--clear-groups
--reset-env
--
sh
-c
$script
pt-cache-dir
$HOME_DIR/tmp/s-$SCOPE"
if [ "$rc" = 0 ] && [ "$mkrec" = "$want_mk" ] && [ "$(grep -c '^>>> setpriv' "$T/log")" = 2 ]; then
  pass "the build's cache dir $HOME_DIR/tmp/s-<scope> is made as pt-builder, before podman"
else bad "cache dir (rc=$rc): $(tr '\n' '|' < "$T/log" 2>/dev/null) $(cat "$T/out")"; fi
tmps=$(printf '%s\n' "$podrec" | grep '^TMPDIR=')
if [ "$tmps" = "TMPDIR=$HOME_DIR/tmp/s-$SCOPE" ] && printf '%s\n' "$podrec" | grep -qx podman \
   && [ "$(printf '%s\n' "$podrec" | tail -7 | tr '\n' ' ')" = "build --network=host -t aec-build/x:1 -f /ctx/Dockerfile /ctx " ]; then
  pass "podman build runs with TMPDIR=$HOME_DIR/tmp/s-<scope> and the agent's arguments unchanged"
else bad "podman record: $(printf '%s' "$podrec" | tr '\n' '|')"; fi
[ "$(cat "$T/cg/leaf/cgroup.procs" 2>/dev/null)" != "" ] && pass "options in any order: --cgroup still entered with --cache-scope" || bad "cgroup not entered"
launch --cache-scope "$SCOPE" --cgroup "$T/cg/leaf2" build /ctx; rc=$?
[ "$rc" = 0 ] && [ -s "$T/cg/leaf2/cgroup.procs" ] && rec 2 | grep -qx "TMPDIR=$HOME_DIR/tmp/s-$SCOPE" \
  && pass "--cache-scope before --cgroup works the same" || bad "reversed options: rc=$rc $(tr '\n' '|' < "$T/log")"
# What that script does, run as this user on a scratch path: a 0700 dir,
# re-tightened and re-stamped when it already exists.
d="$T/home/tmp/s-$SCOPE"; mkdir -p "$T/home/tmp"
sh -c "$script" pt-cache-dir "$d"
mode() { stat -c %a "$1" 2>/dev/null || stat -f %Lp "$1" 2>/dev/null; }
mtime() { stat -c %Y "$1" 2>/dev/null || stat -f %m "$1" 2>/dev/null; }
m1=$(mode "$d")
chmod 0755 "$d"; touch -t 200001010000 "$d"
sh -c "$script" pt-cache-dir "$d"
m2=$(mode "$d"); age=$(( $(date +%s) - $(mtime "$d") ))
[ "$m1" = 700 ] && [ "$m2" = 700 ] && [ "$age" -lt 60 ] \
  && pass "the dir is 0700 and every build stamps it (the agent prunes scopes unused 14 days)" || bad "dir script: mode $m1/$m2 age ${age}s"

# --- 3. every other call keeps $home/tmp -----------------------------------------
for argv in "image prune -f" "image prune -af" "create aec-build/x:1" "export abc" "inspect aec-build/x:1" "unshare true"; do
  # shellcheck disable=SC2086
  launch $argv; rc=$?
  if [ "$rc" = 0 ] && [ "$(grep -c '^>>> setpriv' "$T/log")" = 1 ] && rec 1 | grep -qx "TMPDIR=$HOME_DIR/tmp"; then :
  else bad "'$argv': rc=$rc $(tr '\n' '|' < "$T/log" 2>/dev/null) $(cat "$T/out")"; fi
done
[ "$fail" = 0 ] && pass "prune and the wrapper's create/export/inspect keep TMPDIR=$HOME_DIR/tmp and make no scope dir"

# --- 4. root never writes in pt-builder's directory, and the agent speaks the flag
# The one line that makes it is the sh -c handed to setpriv on the line above.
w=$(grep -nE '^[^#]*(install|mkdir|chown|chmod|touch|rm)[^#]*"\$tmp"' "$LAUNCH" | grep -v 'pt-cache-dir "\$tmp"')
mk=$(grep -n 'pt-cache-dir "\$tmp"' "$LAUNCH" | cut -d: -f1)
prev=$([ -n "$mk" ] && sed -n "$((mk - 1))p" "$LAUNCH")
if [ -z "$w" ] && [ "$(printf '%s\n' "$mk" | grep -c .)" = 1 ] && printf '%s' "$prev" | grep -qF 'setpriv --reuid="$user" --regid="$user" --clear-groups --reset-env --'; then
  pass "no root mkdir/chown/chmod/touch on the scope dir: only pt-builder's sh -c makes it"
else bad "root writes the scope dir: '$w' (maker line ${mk:-none}, after '$prev')"; fi
grep -qF '"--cache-scope", scope' "$AGENT" && pass "the agent passes --cache-scope (build_rootless.go)" || bad "build_rootless.go does not pass --cache-scope"

# --- 5. --store: a build's own store, its caches with it, and its cgroup leaf ----------
R=r-1700000000000000001-7
mkdir -p "$T/slice"
stored() {
  rm -rf "$T/log" "$T/slice/$R"
  env PATH="$S:$PATH" LOG="$T/log" PT_ROOTLESS_ETC="$T/etc" PT_SUBID_DIR="$T/subid" \
    PT_ROOTLESS_CGROUP_PARENT="${PARENT:-$T/slice}" PT_ROOTLESS_RUNDIR="$T/run" sh "$LAUNCH" "$@" > "$T/out" 2>&1
}
: > "$T/etc/own-store.conf"; ok=1
for s in "" r r- r-1 r--1 r-1- r-1-2-3 r-1-a R-1-2 x-1-2 rootless ../r-1-2 r-1-2/ r-1-2/../x "r-1 -2" "r-1-2$nl"; do
  stored --store "$s" build /ctx; rc=$?
  if [ "$rc" = 125 ] && [ ! -e "$T/log" ] && [ -z "$(ls "$T/slice")" ] && grep -q 'store must be the name' "$T/out"; then :
  else ok=0; bad "store $(printf %q "$s"): rc=$rc $(cat "$T/out")"; fi
done
for args in "--store" "--store $R --cache-scope $SCOPE build /ctx" "--cache-scope $SCOPE --store $R build /ctx"; do
  # shellcheck disable=SC2086
  stored $args; rc=$?
  [ "$rc" = 125 ] && [ ! -e "$T/log" ] || { ok=0; bad "'$args': rc=$rc $(cat "$T/out")"; }
done
[ "$ok" = 1 ] && pass "--store takes only r-<n>-<n>, and no --cache-scope beside it"
rm "$T/etc/own-store.conf"
stored --store "$R" build /ctx; rc=$?
[ "$rc" = 125 ] && [ ! -e "$T/log" ] && grep -q 'own-store.conf' "$T/out" && pass "a host without own-store.conf refuses it" || bad "no own-store.conf: rc=$rc $(cat "$T/out")"
: > "$T/etc/own-store.conf"
printf '#!/bin/sh\n[ "$2" != /run/pt-store/%s ]\n' "$R" > "$S/mountpoint"
stored --store "$R" build /ctx; rc=$?
[ "$rc" = 125 ] && [ ! -e "$T/log" ] && grep -q "$R is not mounted" "$T/out" && pass "a store that is not mounted is refused" || bad "not mounted: rc=$rc $(cat "$T/out")"
printf '#!/bin/sh\nexit 0\n' > "$S/mountpoint"
PARENT="$T/log/none" stored --store "$R" export abc; rc=$?
[ "$rc" = 125 ] && ! grep -qx podman "$T/log" && grep -q 'cannot enter' "$T/out" && pass "a store whose leaf cannot be entered is refused, for the export too" || bad "no leaf: rc=$rc $(cat "$T/out")"
own="/run/pt-store/$R/p"
want_mk="sh|-c|mkdir -p -m 0700 \"\$1/storage\" \"\$1/tmp\" \"\$1/cache\" \"\$1/run\"|pt-store-dir|$own|"
want_pod="env|XDG_RUNTIME_DIR=$own/run|TMPDIR=$own/cache|HOME=$own|CONTAINERS_CONF_OVERRIDE=$T/etc/own-store.conf|CONTAINERS_CONF=$T/etc/containers.conf|CONTAINERS_STORAGE_CONF=$T/etc/storage.conf|podman|--root|$own/storage|--runroot|$own/run|--tmpdir|$own/tmp|"
who="--reuid=pt-builder|--regid=pt-builder|--clear-groups|--reset-env|--|"
line() { rec "$1" | sed 1d | tr '\n' '|'; }
# Nothing else is started, a pause process outside the leaf either.
for argv in "build --network=host /ctx" "create aec-build/x:1" "export abc" "rm abc" "image inspect aec-build/x:1"; do
  # shellcheck disable=SC2086
  stored --store "$R" $argv; rc=$?
  if [ "$rc" = 0 ] && [ "$(grep -c '^>>> setpriv' "$T/log")" = 2 ] && [ "$(line 1)" = "$who$want_mk" ] \
     && [ "$(line 2)" = "$who$want_pod$(printf '%s' "$argv" | tr ' ' '|')|" ] && [ -s "$T/slice/$R/cgroup.procs" ] && [ "$(ls "$T/slice")" = "$R" ]; then
    pass "'$argv' with --store: every path in the store, and in the build's own leaf"
  else bad "'$argv' (rc=$rc): $(line 1) $(line 2) $(ls "$T/slice") $(cat "$T/out")"; fi
done
# A pull with a login: plain HTTP leads nowhere, and for no other call.
stored --store "$R" --https-only pull x; rc=$?
if [ "$rc" = 0 ] && [ "$(line 2)" = "$who$(printf '%s' "$want_pod" | sed 's#cache|HOME#cache|HTTP_PROXY=http://127.0.0.1:0|HOME#')pull|x|" ]; then
  pass "--https-only gives podman no way to an address without TLS"
else bad "--https-only (rc=$rc): $(line 2) $(cat "$T/out")"; fi
# podman starts in a namespace without the stores of other builds, the shared one's too.
mkdir -p "$T/stores/$R/p" "$T/stores/r-1-1" "$T/stores/r-2-2"
printf '#!/bin/sh\necho "unshare $1 $2 $3" >> "$LOG.ns"; shift 4; exec "$@"\n' > "$S/unshare"
for t in mount umount; do printf '#!/bin/sh\necho "%s $*" >> "$LOG.ns"\n' "$t" > "$S/$t"; done
printf '#!/bin/sh\n[ "$2" != "%s" ]\n' "$T/stores/r-2-2" > "$S/mountpoint" # that one is not mounted
printf '#!/bin/sh\necho /at\n' > "$S/stat"
chmod +x "$S"/*
ns="unshare --mount --propagation slave|mount --make-private /at|umount -l $T/stores/r-1-1|"
rm -f "$T/log.ns"; PT_ROOTLESS_STORES="$T/stores" stored --store "$R" build /ctx; rc=$?
[ "$rc" = 0 ] && [ "$(tr '\n' '|' < "$T/log.ns")" = "$ns" ] && line 2 | grep -qF "podman|--root|$T/stores/$R/p/storage|" \
  && pass "a build with --store sees its own store and no other" || bad "namespace (rc=$rc): $(cat "$T/log.ns" "$T/out")"
rm -f "$T/log.ns"; PT_ROOTLESS_STORES="$T/stores" stored --cache-scope "$SCOPE" --cgroup "$T/slice/r-3-3" build /ctx; rc=$?
all="unshare --mount --propagation slave|mount --make-private /at|umount -l $T/stores/$R|umount -l $T/stores/r-1-1|"
all=$(printf '%s' "$all" | tr '|' '\n' | sort); got=$(sort -u "$T/log.ns")
[ "$rc" = 0 ] && [ "$got" = "$all" ] && [ "$(grep -c unshare "$T/log.ns")" = 2 ] \
  && pass "a build of the shared store, and the pause process it starts, see no store" || bad "shared namespace (rc=$rc): $(cat "$T/log.ns" "$T/out")"
printf '#!/bin/sh\nexit 1\n' > "$S/umount"
PT_ROOTLESS_STORES="$T/stores" stored --store "$R" build /ctx; rc=$?
[ "$rc" = 125 ] && ! grep -qx podman "$T/log" && pass "podman does not start when another store stays mounted" || bad "umount fails: rc=$rc"
rm -f "$S/stat" "$S/mount" "$S/umount" "$S/unshare"; printf '#!/bin/sh\nexit 0\n' > "$S/mountpoint"
# podman refuses a longer runroot.
n=/run/pt-store/r-9223372036854775807-999999/p/run
[ "${#n}" -le 50 ] && pass "the runroot fits podman's 50 characters" || bad "$n is ${#n} characters"
grep -q '^  if \[ "$ROOTLESS" = 1 \]; then bash "$_PT_SCRIPTS/pt-builder-podman.sh" ${STORE:+--store "$STORE"} "$@"' "$PWD/scripts/template-from-docker.sh" \
  && grep -qF 'PT_BUILD_TMP="/run/pt-store/$STORE/build-tmp"' "$PWD/scripts/template-from-docker.sh" \
  && pass "template-from-docker.sh: its podman calls and its scratch are in the store" || bad "template-from-docker.sh does not use the store"

[ "$fail" = 0 ] && echo "  build cache scope: all passed"
exit "$fail"
