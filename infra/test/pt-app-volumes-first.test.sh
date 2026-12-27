#!/bin/bash
# AN APP'S PROGRAM STARTS ONCE ITS VOLUMES ARE MOUNTED (2026-12-27).
#
# The host mounts a VM's volumes as its agent comes up, and pt-init starts the
# image's program at about the same moment, so a quick program found the bare
# folder underneath and wrote to the VM's own disk. An app's VM names its
# volumes in PT_APP_AFTER, and /sbin/pt-app waits for them (pt-vol await,
# hosts/invm-agent volwait.go) before it does anything else. This suite runs
# /sbin/pt-app exactly as the build writes it, under each shell an image may
# have as /bin/sh, and checks that:
#   1. a VM without PT_APP_AFTER starts its program as if the wait were not
#      there: the same process, arguments, folder, environment, open files and
#      ignored signals, and the helper is not even asked;
#   2. with it, the helper gets the list as one argument, and the program's own
#      folder may be on the volume;
#   3. where nothing can wait (an agent from before this, or none), the program
#      is not started, and its log says why.
set -u
cd "$(dirname "$0")/.."
fail=0
pass() { echo "  PASS $*"; }
bad() { echo "  FAIL $*"; fail=1; }

BUILD=scripts/template-from-docker.sh
HEREDOC=$(awk '/cat > "\$_pt_app" << EOF$/ { if (on++) exit; next } on && /^EOF$/ { exit } on' $BUILD)
case "$HEREDOC" in '#!/bin/sh'*'exec setpriv'*) ;; *) echo "  FAIL $BUILD does not write /sbin/pt-app as this suite expects"; exit 1 ;; esac
grep -q '^ln -sfn /usr/local/bin/invm-agent "$_pt_bin/pt-vol"$' $BUILD \
  && pass "the build links the helper, which a first boot needs before the agent is up" || bad "$BUILD does not link pt-vol"

WORK=$(mktemp -d); trap 'rm -rf "$WORK"' EXIT
# The program: what it was started with. Its open files and signals it reads first and at once: a shell that starts a
# command, let alone a pipeline, has files open and signals blocked that nobody gave it, and the kernel writes status
# anew for a shell that reads it line by line.
cat > "$WORK/program" <<'EOF'
#!/bin/bash
{ files=(/proc/$$/fd/*); mapfile -t status < /proc/$$/status
  echo "files ${files[*]##*/}"; printf '%s\n' "${status[@]}" | grep -E '^Sig(Ign|Blk)'
  [ $$ = "$LAUNCHED" ] && echo "pid is the launcher's: yes" || echo "pid is the launcher's: no"
  printf 'arg [%s]\n' "$@"; pwd; env -0 | sort -z | tr '\0' '\n' | grep -v '^\(_\|SHLVL\|LAUNCHED\)='; } > "$OUT"
EOF
chmod +x "$WORK/program"

# launch <shell...>: /sbin/pt-app of an image whose command is the program, as its VM runs it. Its log is $d/log.
launch() {
  printf '%s\n' "$APP" > "$d/pt-app"
  ( export OUT="$d/out" ODD='a "b" $c'; LAUNCHED=$(exec sh -c 'echo $PPID'); export LAUNCHED
    cd / && exec "$@" "$d/pt-app" </dev/null >"$d/log" 2>&1 )
}
write() { WORKDIR="$d/app dir" EP="$WORK/program 'x y' '' '\$HOME'" bash -c "cat << EOF
$HEREDOC
EOF"; }
helper() { printf '#!/bin/sh\n%s\n' "$1" > "$d/pt-vol"; chmod +x "$d/pt-vol"; }

shells=()
for s in dash "busybox sh" "bash --posix"; do command -v "${s%% *}" >/dev/null && shells+=("$s"); done
[ ${#shells[@]} -gt 0 ] || shells=(sh)
LIST='["/data","/with space: \"q\""]'
for s in "${shells[@]}"; do
  d="$WORK/$(echo "$s" | tr -c 'a-z\n' _)"; mkdir -p "$d/app dir"
  NEW=$(write | sed "s#/usr/local/bin/pt-vol#$d/pt-vol#g; s#/etc/pt-app-user#$d/user#g")
  # As it was: the launcher without the wait.
  OLD=$(printf '%s\n' "$NEW" | sed '/PT_APP_AFTER:-/,/PT_APP_AFTER\."; exit 1; }$/d')
  [ "$(printf '%s\n' "$NEW" | wc -l)" = "$(( $(printf '%s\n' "$OLD" | wc -l) + 2 ))" ] || bad "$s: the wait is not two lines"

  helper 'echo asked >> "${0%/*}/asked"'
  APP=$OLD; launch $s; mv "$d/out" "$d/out.old"
  APP=$NEW; launch $s
  if [ -s "$d/out" ] && cmp -s "$d/out" "$d/out.old" && [ ! -e "$d/asked" ] && [ ! -s "$d/log" ]; then
    pass "$s: without volumes the program starts just as it did"
  else bad "$s: without volumes: $(diff "$d/out.old" "$d/out"; cat "$d/log" "$d/asked" 2>&1)"; fi
  grep -qx "pid is the launcher's: yes" "$d/out" || bad "$s: the program is not the launcher's process"

  # The program's folder comes with the volume, half a second later.
  rm -rf "$d/out" "$d/app dir"
  helper 'printf "%s\n" "$#" "$@" > "${0%/*}/asked"; sleep 0.5; mkdir -p "${0%/*}/app dir"'
  PT_APP_AFTER=$LIST launch $s
  if [ "$(cat "$d/asked")" = "2
await
$LIST" ] && grep -qx "$d/app dir" "$d/out" && [ "$(grep -v '^PT_APP_AFTER=' "$d/out")" = "$(cat "$d/out.old")" ] && [ ! -s "$d/log" ]; then
    pass "$s: with volumes it starts once they are there, in a folder of theirs, and otherwise the same"
  else bad "$s: with volumes: $(cat "$d/asked" "$d/out" "$d/log" 2>&1)"; fi

  for how in 'echo "usage: pt vol commit|pull [--json] [path]" >&2; exit 1' 'kill -9 $$' ''; do
    rm -f "$d/out" "$d/pt-vol"; [ -z "$how" ] || helper "$how"
    PT_APP_AFTER=$LIST launch $s; rc=$?
    if [ $rc -ne 0 ] && [ ! -e "$d/out" ] && grep -qxF "[platinum] The program was not started: this VM cannot wait for its volumes, $LIST." "$d/log"; then
      pass "$s: not started, and its log says so, when the helper ${how:-is not there}"
    else bad "$s: helper '$how': exit $rc, started: $([ -e "$d/out" ] && echo yes || echo no), log: $(cat "$d/log")"; fi
  done
done

[ $fail -eq 0 ] && echo "pt-app-volumes-first: all pass" || echo "pt-app-volumes-first: FAILED"
exit $fail
