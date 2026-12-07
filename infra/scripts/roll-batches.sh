# shellcheck shell=bash
# Canary, then batches: the opt-in parallel host roll (PT_ROLL_PARALLEL=N > 1).
#
# Sourced, never executed, by infra/deploy-hosts.sh and by the roll step of
# .github/workflows/deploy-hosts.yml. At N=1 (the default) neither sources it:
# both keep their one-host-at-a-time loop exactly as it was.
#
# Why: a Production roll is ~3 min of roll plus the 300 s post-roll soak per
# host, one host after another. Run 47515261113 (2026-12-06, 8 hosts) spent
# 65.6 min in its roll job, ~8.2 min a host.
#
#   roll_canary_then_batches N CMD HOST...
#
# Runs `CMD HOST` for the first host alone: the canary, rolled, gated and
# soaked exactly as a sequential roll does it. Only when it passed do the other
# hosts roll, N at a time, each `CMD HOST` in its own background subshell
# doing its full roll and its own soak. A batch must pass on every host before
# the next batch starts, so at most N hosts are ever rolling at once.
#
# A failure stops the roll before the next batch, as a failure stops the
# sequential roll at its host. The other hosts of a failed batch are left to
# finish their own gate and soak: stopping a host between its agent restart and
# its gate is worse than letting it finish. Then every failed host is named and
# the shell EXITS 1. Returns 0 only when every host passed.
#
# Logs: every line a host prints carries "[HOST] ", so concurrent hosts stay
# attributable, and after each batch a verdict per host is printed in host order.
#
# Interrupts: an INT or TERM to the scheduler (Ctrl-C) starts no further batch
# and exits 1, but the hosts already rolling finish their roll, gate and soak,
# as the rule above wants; a host that did not finish cleanly is named. Each
# host's subshell ignores SIGINT itself (trap '' INT), and what it runs inherits
# that: bash 5.3.9 hands a forked subshell SIGINT ignored, but bash 5.2.21
# hands it the DEFAULT once the parent traps INT, and a Ctrl-C then killed
# every host mid-roll (CI's infra-sh did exactly that; reproduced with 5.2.21).
# TERM stays default, so a runner cancel still ends the hosts as it does a
# sequential roll.
#
# CMD is an executable or a shell function. A function that relies on set -e
# keeps it here only when this is called as a plain command: bash ignores
# errexit under if/while/until, &&, || and !, and in every subshell started from
# there, so a failed step inside a host's roll would not stop that host and its
# subshell would report success. Measured with bash 5.3: `f || x` where f runs
# `( false; echo next ) &` prints "next" and waits 0. So this refuses to roll
# anything unless errexit is live where it is called.

# roll_parallel_valid N: N is a whole number from 1 to 8.
roll_parallel_valid() {
  case "${1:-}" in
    1|2|3|4|5|6|7|8) return 0 ;;
  esac
  return 1
}

# roll_prefix HOST: copy stdin to stdout, every line prefixed "[HOST] ".
roll_prefix() {
  local line
  while IFS= read -r line || [ -n "$line" ]; do
    printf '[%s] %s\n' "$1" "$line"
  done
}

# roll_require_errexit: exit 2 unless errexit is live where this is called (see
# the header). Call it as a plain command: under if/&&/||/! it would be the
# probe's own context that ignores errexit. In such a context the inner
# subshell runs on past `false`.
roll_require_errexit() {
  local probe
  probe=$( (set -e; false; echo ignored); exit 0 )
  case $- in *e*) ;; *) probe=off ;; esac
  if [ -n "$probe" ]; then
    echo "roll-batches: errexit is not live here (set -e is off, or this was called under if/&&/||/!); a failed step would not stop a host's roll, so nothing was rolled" >&2
    exit 2
  fi
}

# roll_batch LABEL CMD HOST...: run `CMD HOST` for every HOST at once and wait
# for all of them. The failed hosts land in ROLL_BATCH_FAILED (empty when every
# host passed). It always returns 0 and must be called as a plain command: its
# status is not the verdict, because testing it (if/||) would switch errexit off
# in the very subshells that roll the hosts.
roll_batch() {
  local label=$1 cmd=$2 h i rc t0 pids signals
  shift 2
  ROLL_BATCH_FAILED=""
  roll_require_errexit
  t0=$SECONDS
  pids=()
  printf '▶▶ %s: %s\n' "$label" "$*"
  for h in "$@"; do
    # pipefail in the subshell, so its status is CMD's, not roll_prefix's.
    # PT_ROLL_PARALLEL=1 inside it: a host's own roll is one host, one at a
    # time, and can never start a scheduler of its own (deploy-hosts.sh runs
    # itself per host here; a child that re-entered would fork without end).
    # trap '' INT: see Interrupts in the header.
    ( trap '' INT; export PT_ROLL_PARALLEL=1; set -o pipefail; "$cmd" "$h" 2>&1 | roll_prefix "$h" ) &
    pids+=("$!")
  done
  # Every pid is waited for, and each status read on its own: a bare `wait`
  # returns 0 whatever the hosts did.
  i=0
  for h in "$@"; do
    # A trapped INT/TERM makes wait return early (>128) with the host still
    # rolling: wait again. A status >128 with no signal meanwhile is the host's.
    while :; do
      signals=${ROLL_SIGNALS:-0}
      rc=0
      wait "${pids[$i]}" || rc=$?
      if [ "$rc" -le 128 ] || [ "${ROLL_SIGNALS:-0}" = "$signals" ]; then break; fi
    done
    if [ "$rc" -eq 0 ]; then
      printf '✓ %s: %s passed\n' "$label" "$h"
    else
      printf '✗ %s: %s FAILED (exit %s)\n' "$label" "$h" "$rc"
      ROLL_BATCH_FAILED="$ROLL_BATCH_FAILED $h"
    fi
    i=$((i + 1))
  done
  printf '▶▶ %s: finished in %ss\n' "$label" "$((SECONDS - t0))"
  return 0
}

# roll_interrupted: "interrupted; " once an INT/TERM reached the scheduler.
roll_interrupted() {
  if [ "${ROLL_SIGNALS:-0}" -gt 0 ]; then printf 'interrupted; '; fi
}

# roll_abort WHY NOT_ROLLED...: name what failed and what was left, then exit 1.
roll_abort() {
  local why=$1
  shift
  echo
  echo "✗ ABORTING roll — $why"
  if [ "$#" -gt 0 ]; then echo "  not rolled: $*"; fi
  echo "  fleet left partially rolled; investigate before continuing."
  if [ -n "${GITHUB_ACTIONS:-}" ]; then
    echo "::error title=Host roll stopped::$why"
  fi
  exit 1
}

roll_canary_then_batches() {
  local n=${1:-} cmd=${2:-} canary k total j h batch seen
  if ! roll_parallel_valid "$n"; then
    echo "PT_ROLL_PARALLEL must be a whole number from 1 to 8 (got '$n'); nothing was rolled" >&2
    exit 2
  fi
  if [ -z "$cmd" ]; then
    echo "roll_canary_then_batches: no per-host command; nothing was rolled" >&2
    exit 2
  fi
  shift 2
  if [ "$#" -eq 0 ]; then
    echo "roll_canary_then_batches: no hosts to roll" >&2
    exit 1
  fi
  roll_require_errexit
  # One host listed twice would be two concurrent rolls of one machine (one
  # staging dir, two agent restarts racing). The sequential loop rolled it
  # twice in a row; here it is refused.
  seen=" "
  for h in "$@"; do
    case "$seen" in
      *" $h "*) echo "roll_canary_then_batches: $h is listed twice; nothing was rolled" >&2; exit 2 ;;
    esac
    seen="$seen$h "
  done

  ROLL_SIGNALS=0
  trap 'ROLL_SIGNALS=$((ROLL_SIGNALS + 1))' INT TERM

  canary=$1
  shift
  total=$(( ($# + n - 1) / n ))
  printf '▶▶ roll plan (PT_ROLL_PARALLEL=%s): canary %s alone, then %s batch(es) of up to %s:' "$n" "$canary" "$total" "$n"
  j=0
  for h in "$@"; do
    if [ $((j % n)) -eq 0 ]; then printf ' |'; fi
    printf ' %s' "$h"
    j=$((j + 1))
  done
  printf '\n'

  roll_batch "canary" "$cmd" "$canary"
  if [ -n "$ROLL_BATCH_FAILED" ]; then
    roll_abort "$(roll_interrupted)the canary$ROLL_BATCH_FAILED failed; no other host was touched" "$@"
  fi
  if [ "$ROLL_SIGNALS" -gt 0 ]; then
    roll_abort "interrupted: the canary finished; no other host was touched" "$@"
  fi
  k=0
  while [ "$#" -gt 0 ]; do
    k=$((k + 1))
    batch=()
    while [ "$#" -gt 0 ] && [ "${#batch[@]}" -lt "$n" ]; do
      batch+=("$1")
      shift
    done
    roll_batch "batch $k/$total" "$cmd" "${batch[@]}"
    if [ -n "$ROLL_BATCH_FAILED" ]; then
      roll_abort "$(roll_interrupted)batch $k/$total failed on:$ROLL_BATCH_FAILED" "$@"
    fi
    if [ "$ROLL_SIGNALS" -gt 0 ] && [ "$#" -gt 0 ]; then
      roll_abort "interrupted: batch $k/$total finished; no further batch started" "$@"
    fi
  done
  trap - INT TERM
  if [ "$ROLL_SIGNALS" -gt 0 ]; then
    echo "▶▶ interrupted during the last batch: it finished and every host passed"
  fi
  return 0
}
