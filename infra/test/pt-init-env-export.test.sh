#!/bin/bash
# A BIG CREATE-TIME ENV NO LONGER HOLDS UP THE GUEST'S BOOT (2026-11-10).
#
# pt-init (template-from-docker.sh) exports /etc/pt-image-env and the
# create-time env (/etc/environment) before it starts invm-agent. Its old
# `while IFS= read -r` loop cost dash one read(2) per byte, and Kortix's 6 vCPU
# sandboxes carry ~196 KB of env: prod guests answered at 600 ms against 386 ms
# for the same org's small-env boxes (+0.75 ms per KB). The function now reads
# the file once. This suite runs the function exactly as the script embeds it,
# under each shell an image may have as /bin/sh, and checks that:
#   1. it exports exactly what the old line loop exported, tricky values included;
#   2. it leaves IFS (set or unset) and noglob as it found them, so the rest of
#      pt-init splits and globs as before;
#   3. it does not read byte by byte: under dash, a 4 MiB env takes under
#      half the old loop's time, best of 3 (a byte-at-a-time read is ~1:1).
set -u
cd "$(dirname "$0")/.."
fail=0
pass() { echo "  PASS $*"; }
bad() { echo "  FAIL $*"; fail=1; }

NEW=$(sed -n '/^_pt_export_env_file() {/,/^}/p' scripts/template-from-docker.sh)
[ -n "$NEW" ] || { echo "  FAIL template-from-docker.sh has no _pt_export_env_file"; exit 1; }
[ "$(grep -cE '^(\[ -z "\$_pt_env_seeded" \] \|\| )?_pt_export_env_file /etc/' scripts/template-from-docker.sh)" = 2 ] \
  && pass "pt-init exports /etc/pt-image-env and /etc/environment with it" \
  || bad "pt-init no longer calls _pt_export_env_file on both env files"

# The loop pt-init ran until 2026-11-10, verbatim: the reference semantics.
OLD=$(cat <<'EOF'
_pt_export_env_file() {   # $1 = KEY=VALUE file; export each, no shell eval
  [ -f "$1" ] || return 0
  while IFS= read -r _line || [ -n "$_line" ]; do
    case "$_line" in
      ''|'#'*) continue ;;   # skip blanks / comments
      *=*)
        _k=${_line%%=*}
        _v=${_line#*=}
        case "$_k" in
          *[!A-Za-z0-9_]*|[0-9]*|'') continue ;;
        esac
        case "$_v" in
          '!b64!'*) _v=$(printf '%s' "${_v#!b64!}" | base64 -d 2>/dev/null) ;;
        esac
        export "$_k=$_v"
        ;;
    esac
  done < "$1"
}
EOF
)

WORK=$(mktemp -d); trap 'rm -rf "$WORK"' EXIT
printf '%s\n' "$NEW" > "$WORK/new.sh"
printf '%s\n' "$OLD" > "$WORK/old.sh"

# Every way a value has hurt pt-init, and the file shapes the host writes.
big() { head -c "$1" /dev/zero | tr '\0' "$2"; }
{
  printf 'KORTIX_COMPILED_AGENT_CONFIG_GZ_0=%s\n' "$(big 98000 A)"
  printf 'KORTIX_COMPILED_AGENT_CONFIG_GZ_1=%s\n' "$(big 81000 b)"
  printf '# a comment\n\n   \nEMPTY=\nEQ=a=b==c\nSPACES=  lead and trail  \n'
  printf 'TAB=\tx\ty\t\n'
  printf 'SUBST=$(touch %s/pwned) `touch %s/pwned` ${HOME} ; & | > <\n' "$WORK" "$WORK"
  printf '%s\n' "QUOTES=it's \"quoted\" \\back\\slash\\n" 'GLOB=* /* ? [a-z]*' 'GLOBBED=*'
  printf '1BAD=x\nBAD-KEY=x\n LEADKEY=x\nCRLF=value\r\nUNI=ünï©ødé ✓\n'
  printf 'MULTI=!b64!%s\n' "$(printf 'line one\nline two\n\n  indented $(x)\n' | base64 | tr -d '\n')"
  printf 'DUP=first\nDUP=second\nEMPTY=later\n'
  printf 'LAST=no trailing newline'
} > "$WORK/env"
# A file a missing `set -f` would glob GLOBBED=* into.
: > "$WORK/GLOBBED=globbed"

shells=()
for s in dash "bash --posix" "busybox sh" sh; do
  command -v "${s%% *}" >/dev/null 2>&1 || continue
  [ "${s%% *}" = busybox ] && ! busybox sh -c : 2>/dev/null && continue
  shells+=("$s")
done
[ "${#shells[@]}" -gt 0 ] || bad "no POSIX shell found"

# export_env <impl> <shell>: the environment after the function ran, sorted.
export_env() {
  (cd "$WORK" && env -i PATH="$PATH" HOME="$WORK" $2 -c '. "$1"; _pt_export_env_file "$2"; env' sh "$WORK/$1.sh" "$WORK/env") | LC_ALL=C sort
}
for s in "${shells[@]}"; do
  o=$(export_env old "$s"); n=$(export_env new "$s")
  if [ "$o" = "$n" ] && [ -n "$n" ]; then pass "$s: exports exactly what the old loop exported ($(printf '%s\n' "$n" | grep -c '=') vars)"
  else bad "$s: exported env differs from the old loop:"; diff <(printf '%s\n' "$o") <(printf '%s\n' "$n") | cut -c1-120 | head -12; fi
  printf '%s\n' "$n" | grep -qx 'GLOBBED=\*' && pass "$s: a value is never globbed" || bad "$s: GLOBBED was globbed"
  printf '%s\n' "$n" | grep -qx 'LAST=no trailing newline' && pass "$s: a last line without a newline still counts" || bad "$s: LAST lost"
  [ "$(printf '%s\n' "$n" | grep '^KORTIX_COMPILED_AGENT_CONFIG_GZ_0=')" = "KORTIX_COMPILED_AGENT_CONFIG_GZ_0=$(big 98000 A)" ] \
    && pass "$s: a 98 KB value arrives whole" || bad "$s: big value mangled"
  # IFS and noglob as found: default, unset, and noglob already on.
  st=$(cd "$WORK" && env -i PATH="$PATH" HOME="$WORK" $s -c '
    . ./new.sh
    a=$(printf %s "$IFS" | od -An -c); _pt_export_env_file ./env; b=$(printf %s "$IFS" | od -An -c)
    [ "$a" = "$b" ] || echo "default-IFS-changed"
    case $- in *f*) echo "noglob-left-on";; esac
    unset IFS; _pt_export_env_file ./env; [ -z "${IFS+x}" ] || echo "unset-IFS-now-set"
    set -f; _pt_export_env_file ./env; case $- in *f*) ;; *) echo "noglob-turned-off";; esac
    echo done' 2>&1)
  [ "$st" = done ] && pass "$s: IFS (set or unset) and noglob are left as found" || bad "$s: shell state changed: $st"
done
[ -e "$WORK/pwned" ] && bad "a value was executed" || pass "no value was executed"

# 3. Not byte at a time, under dash (Debian/Ubuntu images' /bin/sh).
if command -v dash >/dev/null 2>&1; then
  # 4 MiB, best of 3 each: at 1 MiB and one sample the new read's fixed cost (dash start, sourcing) was a
  # large part of its ~0.07 s, and a busy CI runner read 0.071 s vs 0.194 s (2.7x, refused) on 2026-11-10
  # (#3224's infra-sh). A byte-at-a-time read scales with the bytes; the fixed cost does not.
  # Under half, not a quarter: a byte-at-a-time regression reads ~1:1, so half still catches it with room,
  # while a busy VULCAN runner read 0.170 s vs 0.579 s (0.29, refused at a quarter) on 2026-11-13 and failed
  # main's Dev deploy of a15b158f9, a change that never touched pt-init.
  for i in 1 2 3 4 5 6 7 8; do printf 'K%s=%s\n' "$i" "$(big 524288 x)"; done > "$WORK/big"
  secs() { local TIMEFORMAT=%R; { time dash -c '. "$1"; _pt_export_env_file "$2"' sh "$WORK/$1.sh" "$WORK/big" >/dev/null 2>&1; } 2>&1; }
  best() { local m="" t; for _ in 1 2 3; do t=$(secs "$1"); m=$(awk -v a="$m" -v b="$t" 'BEGIN { print (a == "" || b < a) ? b : a }'); done; echo "$m"; }
  to=$(best old); tn=$(best new)
  if awk -v o="$to" -v n="$tn" 'BEGIN { exit !(n * 2 < o) }'; then pass "dash, 4 MiB env: one read ${tn}s vs the old loop ${to}s (best of 3)"
  else bad "dash, 4 MiB env: ${tn}s is not under half the old loop's ${to}s, best of 3 (byte-at-a-time read?)"; fi
else
  bad "dash not installed: the speed check needs the shell that was slow"
fi

[ "$fail" = 0 ] && echo "pt-init-env-export: all passed" || echo "pt-init-env-export: FAILED"
exit "$fail"
