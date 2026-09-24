#!/usr/bin/env bash
#
# The roll's drain waits for long ops so the restart does not kill them. On
# 2026-08-13 it scored 0 on ams-3 and rolled anyway, into a reflink clone: the
# agent was inside ioctl(FICLONERANGE), which is UNINTERRUPTIBLE, so systemd's
# SIGKILL could not land. It gave up, started a second agent, and that one was
# refused the singleton flock for 10m22s (19:28:27 -> 19:38:49) while the
# control plane carried the host as lost.
#
# The pgrep pattern cannot ever see that op — materialize.go issues the ioctl
# in-process, there is no command line. So the drain also asks whether anything
# in the unit's cgroup is unkillable, and treats that differently from a slow
# tar: a slow tar is retryable and the roll proceeds after 300s; an unkillable
# thread is not survivable and the roll must keep waiting.
#
# This file checks the reconstructed REMOTE script — the text the host's shell
# actually runs — not the local source, because deploy-hosts.sh builds it by
# quote-toggling and a change can survive `bash -n` locally while arriving
# broken on the host.
#
# Mutants killed (each hand-applied to deploy-hosts.sh, then this file re-run):
#   1. drop the unkillable() probe entirely            -> probe_exists fails
#   2. probe the whole machine instead of the cgroup   -> probe_scoped fails
#   3. grep '^R' instead of '^D' (wrong thread state)  -> probe_reads_D fails
#   4. let the 300s escape fire while stuck>0          -> stuck_never_rolls fails
#   5. drop the unreadable-probe gate                  -> probe_cannot_be_blind fails
#   6. drop stuck from the break condition             -> stuck_blocks_break fails
#   7. drop the bounded /proc gate                     -> proc_gate_first fails
#   8. run a drain probe without `timeout`             -> proc_probes_bounded fails

set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
DEPLOY="$ROOT/infra/deploy-hosts.sh"
UNIT="$ROOT/infra/systemd/platinum-host-agent.service"

fixture="$(mktemp -d)"
trap 'rm -rf "$fixture"' EXIT
mkdir -p "$fixture/repo/infra" "$fixture/repo/dist" "$fixture/bin"
cp "$DEPLOY" "$fixture/repo/infra/deploy-hosts.sh"
touch "$fixture/repo/dist/host-agent" "$fixture/repo/dist/invm-agent"
chmod +x "$fixture/repo/dist/host-agent" "$fixture/repo/dist/invm-agent"
printf '%s\n' '#!/usr/bin/env bash' 'printf "%s\n" "ELF 64-bit LSB executable, x86-64"' > "$fixture/bin/file"
printf '%s\n' '#!/usr/bin/env bash' 'exit 0' > "$fixture/bin/rsync"
printf '%s\n' '#!/usr/bin/env bash' 'shift' 'printf "%s" "$*" > "$PT_DUMP"' > "$fixture/bin/ssh"
chmod +x "$fixture/bin/file" "$fixture/bin/rsync" "$fixture/bin/ssh"

PT_DUMP="$fixture/remote.sh" PATH="$fixture/bin:$PATH" \
  "$fixture/repo/infra/deploy-hosts.sh" test-host >/dev/null 2>&1 || true
[ -s "$fixture/remote.sh" ] || { echo "FAIL: no remote script captured" >&2; exit 1; }

# The host runs this text. If it does not parse there, the roll dies mid-fleet.
bash -n "$fixture/remote.sh" || { echo "FAIL: remote script does not parse on the host" >&2; exit 1; }

# Comments are stripped before matching: a guard that a comment can satisfy is
# not a guard. Everything below is asserted against executable text only.
code="$(sed 's/[[:space:]]*#.*$//' "$fixture/remote.sh")"
fail() { echo "FAIL: $*" >&2; exit 1; }
has() { grep -qF "$1" <<<"$code" || fail "$2"; }

# The Shared Volume capability line contains spaces. Its non-empty poll must
# keep the expansion quoted in the reconstructed remote script; otherwise `[`
# receives every log word as a separate argument, emits "too many arguments"
# on every iteration, and delays a healthy rollout until the poll expires.
has '[ -n "$shared_cap_line" ] && break' \
  'the Shared Volume capability poll loses quoting in the remote script'

# ssh runs the whole reconstructed program as bash -c text. A pgrep -f scan
# therefore sees both that shell and the command-substitution shell as matches
# for words that occur anywhere in the program, yielding the observed phantom
# busy=2 on an idle Allen Metal host. Both shell pids must be excluded.
has 'drain_subshell=$BASHPID' \
  'the drain captures BASHPID before entering the command-substitution shell'
has 'awk -v main="$$" -v child="$drain_subshell"' \
  'the long-op drain counts its own remote shell processes'

# GNU awk rejects builtin function names (notably `sub`) as -v variable names.
# Execute the same filter shape so macOS/one-true-awk cannot hide that Linux
# portability failure until a live host roll.
printf '%s\n' "$$ bash bash -c tar marker" \
  | awk -v main="$$" -v child="$$" '$1 != main && $1 != child { n++ } END { print n + 0 }' \
  | grep -qx 0 || fail 'the long-op pid filter is not executable and self-excluding'

# The probe is ONE line, and every property below is a property of THAT line.
# Asserting them against the whole file is how a guard passes while the thing it
# guards is gone: the cgroup path also appears in the readability gate below, so
# a file-wide match would have accepted a probe rewritten to scan every process
# on the machine. (It did — that mutant survived until this was narrowed.)
# `|| true` so a MISSING probe reports the sentence below instead of dying
# silently on `set -e` when grep finds nothing. A guard whose failure prints
# nothing teaches the next person that the suite is flaky.
fn="$(grep -F 'unkillable() {' <<<"$code" | head -1 || true)"
[ -n "$fn" ] || fail 'the drain has no unkillable-thread probe — pgrep cannot see an in-process FICLONERANGE'
grep -qF '/sys/fs/cgroup$agent_cg/cgroup.procs' <<<"$fn" ||
  fail 'the probe is not scoped to the host-agent cgroup — a D thread anywhere on the box would block every roll'
grep -qF "grep -c '^D'" <<<"$fn" ||
  fail 'the probe no longer counts threads in state D — D is the state SIGKILL cannot interrupt'

# probe_cannot_be_blind: an unreadable probe scores 0, which is indistinguishable
# from a healthy host. That silence is the whole bug class.
has 'exit 26' 'no gate on an unreadable probe — a broken probe would score 0 and look healthy'

# probe_inert_when_agent_down. `systemctl show -p ControlGroup --value` returns
# EMPTY for an inactive or not-yet-installed unit, which makes the path
# /sys/fs/cgroup/cgroup.procs — the ROOT cgroup, 885 pids on live pt-host-ams-1.
# Unguarded, the probe widens from one service to the whole machine and any
# unrelated D anywhere holds the roll 30 min then aborts it, on precisely the
# host you are rolling to repair a dead agent.
#
# Asserted twice on purpose. The behavioural half cannot see this alone: this
# test runs on macOS, where /sys/fs/cgroup does not exist, so an UNGUARDED probe
# also returns 0 and looks correct. The textual half is what actually kills that
# mutant; the behavioural half kills a guard that is present but wrong.
grep -qF '[ -n "$agent_cg" ] ||' <<<"$fn" ||
  fail 'the probe does not short-circuit on an empty agent cgroup — it would scan the ROOT cgroup instead'
got="$(agent_cg='' bash -c "$fn"$'\n''unkillable' 2>/dev/null)"
[ "$got" = "0" ] ||
  fail "unkillable() returned '$got' with no agent cgroup — it must score 0, not scan the root cgroup"
grep -qE 'if \[ -n "?\$agent_cg"? \] && \[ .*wc -l' <<<"$code" ||
  fail 'the unreadable-probe gate fires when the agent is simply not running'

# stuck_blocks_break: stuck must be part of the condition that ends the wait.
grep -qF '[ "$busy" -eq 0 ] && [ "$stuck" -eq 0 ]' <<<"$code" ||
  fail 'the drain stops waiting without consulting $stuck'

# stuck_never_rolls: the "roll anyway, it retries" escape is only true for ops
# that DO retry. An orphaned agent does not retry; it strands the host.
grep -qF '[ "$drain_i" -ge 30 ] && [ "$stuck" -eq 0 ]' <<<"$code" ||
  fail 'the 300s escape can fire while a thread is unkillable — that is exactly the ams-3 roll'
grep -qF 'if [ "$drain_i" -eq 180 ]' <<<"$code" ||
  fail 'no upper bound on the unkillable wait — a genuinely wedged filesystem must reach a human'

# The drain still has to happen BEFORE the restart, or none of it means anything.
drain_at="$(grep -n 'unkillable()' <<<"$code" | head -1 | cut -d: -f1)"
restart_at="$(grep -n 'systemctl restart platinum-host-agent' <<<"$code" | head -1 | cut -d: -f1)"
[ "$drain_at" -lt "$restart_at" ] || fail 'the drain runs after the restart it is supposed to precede'

# proc_gate_first: ps and pgrep block for good behind a task in uninterruptible
# I/O. On 2026-09-24 that held the Production roll on 51.158.248.122 for
# 2h20m, and the next host was never reached. One bounded /proc read must come
# before every other probe, and its timeout must fail the host.
gate_at="$(grep -nF 'timeout 20 pgrep -f pt-roll-proc-probe' <<<"$code" | head -1 | cut -d: -f1 || true)"
[ -n "$gate_at" ] || fail 'no bounded /proc read before the drain - a wedged host holds the roll until the job times out'
probe_at="$(grep -nE 'ps -L|pgrep -f .\[t\]ar' <<<"$code" | head -1 | cut -d: -f1)"
[ "$gate_at" -lt "$probe_at" ] || fail 'a /proc probe runs before the bounded gate'
gate="$(sed -n '/^ *proc_rc=0$/,/^ *fi$/p' <<<"$code")"
mkdir -p "$fixture/hung" "$fixture/idle"
printf '#!/bin/sh\nexit 124\n' > "$fixture/hung/timeout"
printf '#!/bin/sh\nexit 1\n' > "$fixture/idle/timeout"
chmod +x "$fixture/hung/timeout" "$fixture/idle/timeout"
rc=0; out="$(PATH="$fixture/hung:$PATH" bash -c "set -e; $gate; echo rolled-on" 2>&1)" || rc=$?
[ "$rc" = 32 ] && grep -qF 'GATE FAIL: reading /proc' <<<"$out" ||
  fail "a hung /proc read did not fail the host (rc=$rc): $out"
rc=0; out="$(PATH="$fixture/idle:$PATH" bash -c "set -e; $gate; echo rolled-on" 2>&1)" || rc=$?
[ "$rc" = 0 ] && grep -qx rolled-on <<<"$out" ||
  fail "a readable /proc with no probe match stopped the roll (rc=$rc): $out"

# proc_probes_bounded: every later /proc read in the drain has its own timeout.
if grep -E 'ps -L|pgrep -f .\[t\]ar' <<<"$code" | grep -vqF 'timeout 10'; then
  fail 'a /proc probe in the drain has no timeout'
fi

# The unit must stay KillMode=process. control-group would not have helped (the
# survivor was the MAIN pid, already SIGKILLed and already ignoring it) and on a
# host where pt-vms.slice is not loaded launchCH's fallback puts cloud-hypervisor
# in THIS cgroup, where control-group would kill customer VMs.
grep -q '^KillMode=process$' "$UNIT" ||
  fail 'host-agent KillMode changed — see the measurement in the unit file before touching this'

printf 'deploy-hosts-drain-unkillable: pass\n'
