#!/bin/bash
# WHAT pt-init HANDS THE IMAGE: HOME, AND INTERRUPTIBLE PROCESSES (giga, dev 2026-10-16).
#
# pt-init passed on the kernel's HOME=/, so `~` was / (exec.deep.home_is_users_home).
# And it started the image's entrypoint with `&` in a shell without job control,
# which leaves SIGINT and SIGQUIT ignored in everything the image runs. This
# suite runs the two pt-init blocks that fix that, on a fake root.
set -u
cd "$(dirname "$0")/.."
fail=0
pass() { echo "  PASS $*"; }
bad() { echo "  FAIL $*"; fail=1; }

block() { sed -n "/^# >>> $1\$/,/^# <<< $1\$/p" scripts/template-from-docker.sh; }
HOMEB=$(block pt-home)
APPB=$(block pt-app-launch)
[ -n "$HOMEB" ] || bad "template-from-docker.sh has no pt-home block"
[ -n "$APPB" ] || bad "template-from-docker.sh has no pt-app-launch block"

WORK=$(mktemp -d); trap 'rm -rf "$WORK"' EXIT
SH=$(command -v sh)

# home <case> <HOME before> [image-env line]: prints HOME after the block.
home() {
  local d="$WORK/home-$1"
  mkdir -p "$d/etc"
  printf 'root:x:0:0:root:/root:/bin/bash\nsvc:x:999:999::/srv/svc:/bin/sh\n' > "$d/etc/passwd"
  : > "$d/etc/environment"
  [ -n "${3:-}" ] && echo "$3" > "$d/etc/pt-image-env"
  (export PT_VM_ROOT="$d" HOME="$2"; "$SH" -c "$HOMEB"'
printf %s "$HOME"')
}
[ "$(home unset /)" = /root ] && pass "HOME=/ from the kernel becomes root's home" || bad "HOME=/ stayed: $(home unset /)"
[ "$(home empty '')" = /root ] && pass "an empty HOME becomes root's home" || bad "empty HOME: $(home empty '')"
[ "$(home set /work)" = /work ] && pass "a HOME the image's env set is kept" || bad "HOME=/work replaced: $(home set /work)"
[ "$(home explicit / 'HOME=/')" = / ] && pass "an image that declares HOME=/ keeps it" || bad "declared HOME=/ replaced: $(home explicit / 'HOME=/')"
# The image's own /etc/environment is not exported (pt-init exports it only when it seeded the create-time env).
d="$WORK/home-imgenv"; mkdir -p "$d/etc"; printf 'root:x:0:0:root:/root:/bin/bash\n' > "$d/etc/passwd"; echo 'HOME="/"' > "$d/etc/environment"
got=$(export PT_VM_ROOT="$d" HOME=/; unset _pt_env_seeded; "$SH" -c "$HOMEB"'
printf %s "$HOME"')
[ "$got" = /root ] && pass "a HOME line in the image's own /etc/environment does not stop the fix" || bad "image /etc/environment HOME kept HOME=$got"
got=$(export PT_VM_ROOT="$d" HOME=/ _pt_env_seeded=1; "$SH" -c "$HOMEB"'
printf %s "$HOME"')
[ "$got" = / ] && pass "a create-time HOME (seeded /etc/environment) is kept" || bad "seeded HOME replaced: $got"
d="$WORK/home-nopasswd"; mkdir -p "$d/etc"
got=$(export PT_VM_ROOT="$d" HOME=/; "$SH" -c "$HOMEB"'
printf %s "$HOME"' 2>&1)
[ "$got" = / ] && pass "no /etc/passwd: HOME is left alone, nothing printed" || bad "no passwd: got '$got'"

# The entrypoint's signal dispositions. Needs /proc (Linux).
if [ ! -r /proc/self/status ]; then
  echo "  skip signal cases: no /proc on this runner"
else
  # launch <case> <block>: runs the block with /sbin/pt-app pointing at a probe
  # that records its SigIgn mask, in a non-interactive shell like PID 1's.
  launch() {
    local d="$WORK/app-$1" b
    mkdir -p "$d"
    printf '#!/bin/sh\ngrep SigIgn /proc/self/status > "%s/sig"\n' "$d" > "$d/pt-app"
    chmod +x "$d/pt-app"
    b=$(printf '%s\n' "$2" | sed "s#/sbin/pt-app#$d/pt-app#g; s#/var/log/pt-app.log#$d/log#g")
    "$SH" -c "$b"
    local i=0; while [ ! -s "$d/sig" ] && [ $i -lt 100 ]; do sleep 0.05; i=$((i + 1)); done
    awk '{print $2}' "$d/sig" 2>/dev/null
  }
  ignored() { [ $(( 0x$1 & (1 << ($2 - 1)) )) -ne 0 ]; }   # mask, signal number
  old=$(launch old 'if [ -x /sbin/pt-app ]; then
  /sbin/pt-app </dev/null >/var/log/pt-app.log 2>&1 &
fi')
  if [ -z "$old" ] || ! ignored "$old" 2; then
    bad "control: the old start no longer leaves SIGINT ignored here (SigIgn '$old'), so this suite proves nothing"
  else
    pass "control: the old start leaves SIGINT ignored (SigIgn $old)"
  fi
  new=$(launch new "$APPB")
  if [ -z "$new" ]; then
    bad "the entrypoint never ran"
  elif env --default-signal=INT true 2>/dev/null; then
    ! ignored "$new" 2 && ! ignored "$new" 3 && pass "the entrypoint starts with SIGINT and SIGQUIT at their defaults" \
      || bad "the entrypoint still ignores SIGINT or SIGQUIT (SigIgn $new)"
  else
    pass "env has no --default-signal here: the entrypoint still starts, as before (SigIgn $new)"
  fi
fi

[ $fail -eq 0 ] && echo "guest-init-signals-home: all pass" || echo "guest-init-signals-home: FAILED"
exit $fail
