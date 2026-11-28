#!/usr/bin/env bash
#
# Kernel 6.8.0-88 + a host-agent restart = cgroup-writeback soft lockup. On 2026-11-18 node-4 gated
# healthy at 18:12 in Production roll 44365879125 and locked up at 18:15: 119 soft lockups in
# inode_switch_wbs_work_fn / _raw_spin_lock until 18:30, sshd dead at the banner, ~21 sandboxes
# unreachable, Compute degraded on the public status page. Two guards:
#   - before the restart (remote): flush, wait (bounded) for dirty+writeback to drain, reclaim the
#     agent cgroup's page cache; a backlog that will not drain refuses the restart (exit 27);
#   - after the gate (local): PT_ROLL_SOAK_S watches the kernel log and the agent; a lockup, a dead
#     agent or a hung ssh stops the roll at that host.
#
# Checks the reconstructed REMOTE text (what the host runs), like the other deploy-hosts tests.
#
# Mutants killed (each hand-applied to deploy-hosts.sh, then this file re-run):
#   1. drop the writeback guard block                   -> guard_present fails
#   2. move the guard after the restart                 -> guard_before_restart fails
#   3. never refuse (drop exit 27)                       -> refuses_big_backlog fails
#   4. reclaim without the empty-agent_cg short-circuit  -> reclaim_scoped fails
#   5. drop the post-roll soak                           -> soak_runs fails
#   6. soak that ignores a soft lockup                   -> soak_catches_lockup fails
#   7. soak failure that does not abort the roll         -> soak_stops_roll fails
#   8. soak on by default (Dev rolls 5 min/host slower)  -> soak_off_by_default fails
#   9. unbounded sync                                    -> sync_bounded fails
#  10. reclaim a cgroup that still holds VMs              -> reclaim_spares_vms fails
#  11. soak window from the soak start, not the restart   -> soak_from_restart fails
#  12. unbounded memory.reclaim write (Dev roll 44846798137, 2026-11-21: 66 min silent on one host)
#                                                         -> reclaim_bounded fails
#  13. a reclaim timeout that fails the roll              -> reclaim_best_effort fails

set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
DEPLOY="$ROOT/infra/deploy-hosts.sh"

fixture="$(mktemp -d)"
trap 'rm -rf "$fixture"' EXIT
mkdir -p "$fixture/repo/infra" "$fixture/repo/dist" "$fixture/bin" "$fixture/stub"
cp "$DEPLOY" "$fixture/repo/infra/deploy-hosts.sh"
touch "$fixture/repo/dist/host-agent" "$fixture/repo/dist/invm-agent"
chmod +x "$fixture/repo/dist/host-agent" "$fixture/repo/dist/invm-agent"
printf '%s\n' '#!/usr/bin/env bash' 'printf "%s\n" "ELF 64-bit LSB executable, x86-64"' > "$fixture/bin/file"
printf '%s\n' '#!/usr/bin/env bash' 'exit 0' > "$fixture/bin/rsync"
# Each ssh call's program (the last argument) goes to its own numbered file; SOAK_SSH_RC is the exit
# code of the 2nd call (the soak), 0 by default.
cat > "$fixture/bin/ssh" <<'EOF'
#!/usr/bin/env bash
n=$(( $(ls "$PT_DUMP_DIR" 2>/dev/null | wc -l) + 1 ))
printf "%s" "${@: -1}" > "$PT_DUMP_DIR/call.$n"
[ "$n" -ge 2 ] && exit "${SOAK_SSH_RC:-0}"
exit 0
EOF
chmod +x "$fixture/bin/file" "$fixture/bin/rsync" "$fixture/bin/ssh"

fail() { echo "FAIL: $*" >&2; exit 1; }
run_roll() { # $1 = dump dir; env passes through
  mkdir -p "$1"
  PT_DUMP_DIR="$1" PATH="$fixture/bin:$PATH" "$fixture/repo/infra/deploy-hosts.sh" test-host >"$1.out" 2>&1
}

# ── the pre-restart guard, in the remote program ────────────────────────────────────────────────
run_roll "$fixture/d0" || true
remote="$fixture/d0/call.1"
[ -s "$remote" ] || fail "no remote script captured"
bash -n "$remote" || fail "remote script does not parse on the host"
code="$(sed 's/[[:space:]]*#.*$//' "$remote")"

# guard_present
grep -qF 'wbg_max_kb=1048576' <<<"$code" || fail 'no writeback guard before the restart (default limit 1 GiB)'
grep -qF 'exit 27' <<<"$code" || fail 'the writeback guard never refuses a restart'
# guard_before_restart
g=$(grep -nF 'wbg_max_kb=' <<<"$code" | head -1 | cut -d: -f1)
r=$(grep -nF 'sudo systemctl restart platinum-host-agent' <<<"$code" | head -1 | cut -d: -f1)
[ -n "$g" ] && [ -n "$r" ] && [ "$g" -lt "$r" ] || fail 'the writeback guard does not run before the agent restart'
# reclaim_scoped: an empty agent_cg would make the path the ROOT cgroup's memory.reclaim
grep -qF '[ -n "$agent_cg" ] && [ -e "/sys/fs/cgroup$agent_cg/memory.reclaim" ]' <<<"$code" ||
  fail 'memory.reclaim is not scoped to a non-empty agent cgroup'
# sync_bounded: sync can hang on a host already in this state
grep -qF 'sudo timeout 120 sync' <<<"$code" || fail 'sync is not bounded'
# reclaim_bounded: a memory.reclaim write that cannot free its 1G retries for as long as it takes
grep -qF 'sudo timeout -k 5 30 tee "/sys/fs/cgroup$agent_cg/memory.reclaim"' <<<"$code" ||
  fail 'the memory.reclaim write is not bounded'
# soak_from_restart: the restart epoch is recorded for the soak's kernel-log window
e=$(grep -nF '/run/pt-roll-restart-epoch' <<<"$code" | head -1 | cut -d: -f1)
[ -n "$e" ] && [ "$e" -lt "$r" ] || fail 'the restart epoch is not recorded (before the restart) for the soak'

# Behaviour: the guard block from the captured text, against a fixture meminfo and stubs.
block="$fixture/guard.sh"
{ echo 'ch_pids() { printf "%s\\n" ${FAKE_CH:-}; }'
  awk '/wbg_max_kb=/{f=1} f{print} /agent cgroup reclaim/{exit}' "$remote" \
    | sed -e "s#/proc/meminfo#$fixture/meminfo#g" -e "s#/sys/fs/cgroup#$fixture/cg#g" -e 's/sleep 10/sleep 0/'; } > "$block"
mkdir -p "$fixture/cg/agent"; : > "$fixture/cg/agent/memory.reclaim"; : > "$fixture/cg/agent/cgroup.procs"
printf '%s\n' '#!/usr/bin/env bash' 'exec "$@"' > "$fixture/stub/sudo"
printf '%s\n' '#!/usr/bin/env bash' 'exit 0' > "$fixture/stub/sync"
printf '%s\n' '#!/usr/bin/env bash' "echo \"\$*\" >> $fixture/tee.calls; cat >/dev/null" > "$fixture/stub/tee"
chmod +x "$fixture/stub/"*
printf 'Dirty:             10240 kB\nWriteback:             0 kB\n' > "$fixture/meminfo"
PATH="$fixture/stub:$PATH" agent_cg='' bash "$block" >/dev/null || fail 'the guard refuses a host with a 10 MiB backlog'
# reclaim_spares_vms: no VM in the agent cgroup -> reclaimed; a VM in it -> left alone
rm -f "$fixture/tee.calls"
out=$(PATH="$fixture/stub:$PATH" agent_cg=/agent bash "$block") || fail 'the guard failed with an empty agent cgroup'
grep -qF 'memory.reclaim' "$fixture/tee.calls" 2>/dev/null || fail 'the agent cgroup was not reclaimed with no VM in it'
rm -f "$fixture/tee.calls"; echo 4242 > "$fixture/cg/agent/cgroup.procs"
out=$(FAKE_CH=4242 PATH="$fixture/stub:$PATH" agent_cg=/agent bash "$block") || fail 'the guard failed with a VM in the agent cgroup'
! grep -qF 'memory.reclaim' "$fixture/tee.calls" 2>/dev/null || fail 'the agent cgroup was reclaimed while a VM process is in it'
grep -qF 'skipped (VMs in the agent cgroup)' <<<"$out" || fail 'the skip is not logged'
: > "$fixture/cg/agent/cgroup.procs"
# The reclaim that finished logs its time.
out=$(PATH="$fixture/stub:$PATH" agent_cg=/agent bash "$block") || fail 'the guard failed on a reclaim that finished'
grep -qE 'agent cgroup reclaim done in [0-9]+ s' <<<"$out" || fail "a finished reclaim does not log its time: $out"
# reclaim_best_effort: a write that hangs past the bound (shortened here from 30 s to 2 s) is stopped,
# logged, and the guard still lets the restart go ahead; so is one that fails partway (EAGAIN).
fast="$fixture/guard-fast.sh"
sed 's/timeout -k 5 30 tee/timeout -k 1 2 tee/' "$block" > "$fast"
grep -qF 'timeout -k 1 2 tee' "$fast" || fail 'could not shorten the reclaim bound for the test'
mkdir -p "$fixture/hang"
printf '%s\n' '#!/usr/bin/env bash' 'sleep 60' > "$fixture/hang/tee"
chmod +x "$fixture/hang/tee"
t0=$(date +%s)
set +e; out=$(PATH="$fixture/hang:$fixture/stub:$PATH" agent_cg=/agent bash "$fast" 2>&1); rc=$?; set -e
took=$(( $(date +%s) - t0 ))
[ "$rc" = 0 ] || fail "a reclaim that timed out failed the guard (exit $rc): $out"
[ "$took" -le 10 ] || fail "a hung reclaim held the guard for ${took} s (bound 2 s)"
grep -qE 'agent cgroup reclaim timed out after [0-9]+ s \(best effort, rolling on\)' <<<"$out" ||
  fail "a reclaim timeout is not logged: $out"
printf '%s\n' '#!/usr/bin/env bash' 'cat >/dev/null; echo "tee: write error: Resource temporarily unavailable" >&2; exit 1' > "$fixture/hang/tee"
set +e; out=$(PATH="$fixture/hang:$fixture/stub:$PATH" agent_cg=/agent bash "$fast" 2>&1); rc=$?; set -e
[ "$rc" = 0 ] || fail "a partial reclaim failed the guard (exit $rc): $out"
grep -qE 'agent cgroup reclaim partial in [0-9]+ s' <<<"$out" || fail "a partial reclaim is not logged: $out"
# refuses_big_backlog: 5 GiB of dirty pages that never drain
printf 'Dirty:           5242880 kB\nWriteback:             0 kB\n' > "$fixture/meminfo"
set +e; out=$(PATH="$fixture/stub:$PATH" agent_cg='' bash "$block" 2>&1); rc=$?; set -e
[ "$rc" = 27 ] || fail "the guard did not refuse a 5 GiB backlog that never drains (exit $rc)"
grep -qF 'GATE FAIL: dirty+writeback' <<<"$out" || fail 'the refusal does not say why'

# ── the post-roll soak ──────────────────────────────────────────────────────────────────────────
# soak_off_by_default: no PT_ROLL_SOAK_S, no second ssh (Dev rolls stay fast)
[ ! -e "$fixture/d0/call.2" ] || fail 'the soak runs without PT_ROLL_SOAK_S (it must be off by default)'

# soak_runs
PT_ROLL_SOAK_S=3 run_roll "$fixture/d1" || fail "a clean soak failed the roll: $(tail -3 "$fixture/d1.out")"
soak="$fixture/d1/call.2"
[ -s "$soak" ] || fail 'PT_ROLL_SOAK_S=3 ran no soak'
bash -n "$soak" || fail 'the soak program does not parse on the host'
grep -qF 'soft lockup' "$soak" || fail 'the soak does not look for a soft lockup'
grep -qF '/run/pt-roll-restart-epoch' "$soak" || fail 'the soak reads the kernel log from the soak start, not the restart'

# Behaviour: the captured soak program against stub journalctl/systemctl.
sed -i 's/sleep 15/sleep 1/' "$soak"
printf '%s\n' '#!/usr/bin/env bash' '[ -n "${FAKE_LOCKUP:-}" ] && echo "watchdog: BUG: soft lockup - CPU#5 stuck for 23s! [kworker/u199:0:1]"; exit 0' > "$fixture/stub/journalctl"
printf '%s\n' '#!/usr/bin/env bash' '[ "$1" = is-active ] && exit "${AGENT_RC:-0}"; exit 0' > "$fixture/stub/systemctl"
chmod +x "$fixture/stub/"*
PATH="$fixture/stub:$PATH" bash "$soak" >/dev/null || fail 'a clean soak program failed'
# soak_catches_lockup
set +e; FAKE_LOCKUP=1 PATH="$fixture/stub:$PATH" bash "$soak" >/dev/null 2>&1; rc=$?; set -e
[ "$rc" = 31 ] || fail "the soak did not catch a soft lockup (exit $rc)"
set +e; AGENT_RC=3 PATH="$fixture/stub:$PATH" bash "$soak" >/dev/null 2>&1; rc=$?; set -e
[ "$rc" = 32 ] || fail "the soak did not catch a dead agent (exit $rc)"

# soak_stops_roll: the soak's ssh failing (lockup found, or it hung and timed out) aborts the roll
set +e; SOAK_SSH_RC=31 PT_ROLL_SOAK_S=3 run_roll "$fixture/d2"; rc=$?; set -e
[ "$rc" != 0 ] || fail 'a failed soak did not abort the roll'
grep -qF 'roll stopped at this host' "$fixture/d2.out" || fail 'the abort does not name the soak'

echo "PASS deploy-hosts writeback guard and post-roll soak"
