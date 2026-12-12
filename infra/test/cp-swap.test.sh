#!/usr/bin/env bash
# cp-swap.sh decides which control-plane colour to start and which to drain on
# a production node. This runs the real script against a stub systemd (unit
# state in files) and a stub health port, and checks the decisions that can
# take a node down:
#
#   1. cp-active missing while blue serves: green starts and blue drains
#      (it used to start "blue" — a no-op — fail the gate on the old process
#      and stop blue, the only colour serving);
#   2. the same with a broken incoming colour: blue keeps serving;
#   3. cp-active naming the colour that is NOT running: the running one wins;
#   4. both colours running: refuse, touch nothing;
#   5. an unproven tree (cp-tree-pending): a self-heal refuses, the deploy that
#      staged it (PT_SWAP_STAGED_TREE=1) swaps and clears the mark; a failed
#      gate keeps the mark;
#   6. the incoming colour is enabled and recorded before the outgoing one is
#      stopped and disabled, so a swap killed mid-drain still boots something;
#   7. nothing coloured running: blue starts.
set -euo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
T="$(mktemp -d)"
trap 'rm -rf "$T"' EXIT
fail() { echo "FAIL: $1"; [ -f "$T/out" ] && sed 's/^/    /' "$T/out"; [ -f "$T/events" ] && sed 's/^/    ev: /' "$T/events"; exit 1; }

mkdir -p "$T/bin"
# Unit state: $S/up.<colour>, $S/enabled.<colour>, $S/ver.<colour> (what its
# health port reports), $S/broken.<colour> (starts but never reports ok).
cat > "$T/bin/systemctl" <<'STUB'
#!/usr/bin/env bash
quiet=0; args=()
for a in "$@"; do case "$a" in --quiet) quiet=1 ;; --no-pager|--full|--now) [ "$a" = --now ] && now=1 ;; *) args+=("$a") ;; esac; done
verb="${args[0]}"; unit="${args[1]:-}"
case "$unit" in
  platinum-control-plane@*) c="${unit#platinum-control-plane@}"; c="${c%.service}" ;;
  platinum-control-plane.service) c=legacy ;;
  *) c="" ;;
esac
case "$verb" in
  is-active) [ -e "$S/up.$c" ] ;;
  # A start of a running unit is a no-op, as in systemd: it keeps its version.
  start) echo "start $c" >> "$EVENTS"; [ -e "$S/up.$c" ] && exit 0; : > "$S/up.$c"; grep -oE '^PT_SOURCE_VERSION=.*' "$PT_CP_SWAP_ENV" | cut -d= -f2- > "$S/ver.$c" ;;
  stop) echo "stop $c" >> "$EVENTS"; rm -f "$S/up.$c" ;;
  enable) echo "enable $c" >> "$EVENTS"; : > "$S/enabled.$c" ;;
  disable) echo "disable $c" >> "$EVENTS"; rm -f "$S/enabled.$c"; [ "${now:-0}" = 1 ] && rm -f "$S/up.$c"; true ;;
  status) echo "status $c" ;;
  *) exit 0 ;;
esac
STUB
cat > "$T/bin/curl" <<'STUB'
#!/usr/bin/env bash
url="${*: -1}"
case "$url" in *:3001/*) c=blue ;; *:3002/*) c=green ;; *) exit 7 ;; esac
[ -e "$S/up.$c" ] || exit 7
[ -e "$S/broken.$c" ] && { echo '{"status":"starting"}'; exit 0; }
printf '{"status":"ok","version":"%s","status_warm":true}\n' "$(cat "$S/ver.$c")"
STUB
printf '#!/usr/bin/env bash\nexit 0\n' > "$T/bin/sleep"
printf '#!/usr/bin/env bash\nexit 0\n' > "$T/bin/flock"
printf '#!/usr/bin/env bash\nexit 0\n' > "$T/bin/journalctl"
chmod +x "$T/bin/"*

# fresh <running colours...>: a node whose listed colours run git:old.
fresh() {
  rm -rf "${T:?}/s" "${T:?}/etc"; mkdir -p "$T/s" "$T/etc"; : > "$T/events"
  printf 'PT_SOURCE_VERSION=git:new\n' > "$T/platinum.env"
  local c; for c in "$@"; do : > "$T/s/up.$c"; : > "$T/s/enabled.$c"; echo git:old > "$T/s/ver.$c"; done
}
swap() {   # swap [ENV=VAL...]: runs cp-swap.sh, leaves $T/out, returns its code
  set +e
  env PATH="$T/bin:$PATH" S="$T/s" EVENTS="$T/events" PT_CP_SWAP_ETC="$T/etc" PT_CP_SWAP_ENV="$T/platinum.env" \
    PT_CP_SWAP_LOCK="$T/lock" PT_CP_TREE_PREV="$T/prev" PT_ALLOW_SWEEP_INTERRUPT=1 "$@" bash "$root/infra/cp-swap.sh" > "$T/out" 2>&1
  local rc=$?; set -e; return "$rc"
}
up() { [ -e "$T/s/up.$1" ]; }
enabled() { [ -e "$T/s/enabled.$1" ]; }
line() { grep -n -x "$1" "$T/events" | head -1 | cut -d: -f1; }

echo "== 1. cp-active missing while blue serves: green starts, blue drains =="
fresh blue
swap || fail "the swap failed"
up green && ! up blue || fail "expected green up and blue drained"
enabled green && ! enabled blue || fail "expected only green enabled"
[ "$(cat "$T/etc/cp-active")" = green ] || fail "cp-active should read green"
grep -q "reads '<none>' but blue is the colour running" "$T/out" || fail "the mismatch was not reported"

echo "== 2. the same with a broken incoming colour: blue keeps serving =="
fresh blue
: > "$T/s/broken.green"
if swap; then fail "a broken colour must fail the swap"; fi
up blue || fail "blue — the only colour serving — was stopped"
enabled blue || fail "blue was disabled"
! up green || fail "the failed green was left running"
grep -q '^stop blue$' "$T/events" && fail "the gate-fail path stopped blue"

echo "== 3. cp-active names the colour that is not running: the running one wins =="
fresh green
echo green > "$T/etc/cp-active"; rm -f "$T/s/up.green" "$T/s/enabled.green"; : > "$T/s/up.blue"; : > "$T/s/enabled.blue"; echo git:old > "$T/s/ver.blue"
swap || fail "the swap failed"
up green && ! up blue || fail "expected the swap blue -> green"
fresh blue
echo garbage > "$T/etc/cp-active"
swap || fail "a garbled cp-active must not fail the swap"
up green && ! up blue || fail "expected the swap blue -> green from a garbled cp-active"

echo "== 4. both colours running: refuse, touch nothing =="
fresh blue green
echo blue > "$T/etc/cp-active"
if swap; then fail "two running colours must refuse"; fi
[ ! -s "$T/events" ] || fail "a refused swap touched a unit"
grep -q 'blue AND green are both running' "$T/out" || fail "the refusal did not say why"

echo "== 5. an unproven tree: only the deploy that staged it swaps onto it =="
fresh blue
echo git:new > "$T/etc/cp-tree-pending"
if swap; then fail "a self-heal must refuse an unproven tree"; fi
[ ! -s "$T/events" ] || fail "the refusal touched a unit"
up blue || fail "blue stopped"
grep -q 'no colour has passed the gate on' "$T/out" || fail "the refusal did not say why"
mkdir -p "$T/prev/apps/api"
swap PT_SWAP_STAGED_TREE=1 || fail "the deploy that staged the tree must swap"
[ ! -e "$T/etc/cp-tree-pending" ] || fail "a passed gate must clear the mark"
[ ! -e "$T/prev" ] || fail "a swap that proved the new tree must drop the old snapshot"
fresh blue
echo git:new > "$T/etc/cp-tree-pending"
mkdir -p "$T/prev/apps/api"
: > "$T/s/broken.green"
if swap PT_SWAP_STAGED_TREE=1; then fail "a broken colour must fail the swap"; fi
[ -e "$T/etc/cp-tree-pending" ] || fail "a failed gate must keep the mark (the tree is still unproven)"
[ -e "$T/prev" ] || fail "a failed gate must keep the snapshot cp-tree.sh restores from"
up blue || fail "blue stopped"

echo "== 6. the incoming colour is enabled and recorded before the outgoing one drains =="
fresh blue
echo blue > "$T/etc/cp-active"
swap || fail "the swap failed"
[ "$(line 'enable green')" -lt "$(line 'stop blue')" ] || fail "green must be enabled before blue is stopped"
[ "$(line 'enable green')" -lt "$(line 'disable blue')" ] || fail "green must be enabled before blue is disabled"

echo "== 7. nothing coloured running: blue starts =="
fresh
swap || fail "the first cut-over failed"
up blue && enabled blue || fail "expected blue up and enabled"
[ "$(cat "$T/etc/cp-active")" = blue ] || fail "cp-active should read blue"

echo "cp-swap: the running colour is derived from systemd, never stopped by a failed gate, and something stays enabled for boot"
