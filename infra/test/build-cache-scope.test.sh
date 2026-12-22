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
HOME_DIR="$T/home"
mkdir -p "$HOME_DIR/storage" "$HOME_DIR/tmp"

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
  env PATH="$S:$PATH" LOG="$T/log" PT_ROOTLESS_HOME="$HOME_DIR" PT_ROOTLESS_ETC="$T/etc" PT_SUBID_DIR="$T/subid" \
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

[ "$fail" = 0 ] && echo "  build cache scope: all passed"
exit "$fail"
