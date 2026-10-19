#!/usr/bin/env bash
#
# The host roll's /proc gate (deploy-hosts.sh, exit 32) names the task that
# made /proc unreadable, through infra/scripts/proc-stuck-tasks.sh. This drives
# that script over a fake /proc shaped like prod 2026-10-19 (a cloud-hypervisor
# wedged in its own exit, a kworker in handle_userfault) and checks the gate
# wiring in the reconstructed remote script.
#
# Mutants killed:
#   1. read cmdline (or run ps/pgrep) in the script   -> never_reads_cmdline fails
#   2. drop the D-state filter                         -> running_task_listed fails
#   3. drop the per-wchan grouping                     -> ch_line fails
#   4. gate stops calling the script                   -> gate_names_tasks fails
#   5. gate calls it without a timeout                 -> gate_bounded fails

set -euo pipefail
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
SCRIPT="$ROOT/infra/scripts/proc-stuck-tasks.sh"
fail() { echo "FAIL: $*" >&2; exit 1; }

fx="$(mktemp -d)"
trap 'rm -rf "$fx"' EXIT
mktask() { # pid tid comm state wchan [process-comm]
  local d="$fx/proc/$1/task/$2"
  mkdir -p "$d"
  printf '%s (%s) %s 1 %s %s 0 -1 4194564 0 0 0 0 1 1 0 0 20 0 1 0 100 0 0\n' "$2" "$3" "$4" "$1" "$1" >"$d/stat"
  printf '%s\n' "$3" >"$d/comm"
  printf '%s' "$5" >"$d/wchan"
  [ -n "${6:-}" ] && printf '%s\n' "$6" >"$fx/proc/$1/comm"
  return 0
}
# cloud-hypervisor 812345: main + 2 vcpus in exit_mm, uffd-handler in userfaultfd_release
mktask 812345 812345 cloud-hyperviso D exit_mm cloud-hyperviso
mktask 812345 812350 vcpu0 D exit_mm
mktask 812345 812351 vcpu1 D exit_mm
mktask 812345 812360 uffd-handler D userfaultfd_release
# a kworker parked on the userfault, comm with a slash and a colon
mktask 211 211 'kworker/u64:3' D handle_userfault 'kworker/u64:3'
# an idle io_uring worker of a healthy CH: D by design, must not appear
mktask 3000 3000 cloud-hyperviso S do_epoll_wait cloud-hyperviso
mktask 3000 3011 iou-wrk-3011 D io_wq_worker
# a healthy running process with a nasty comm: must not appear
mktask 900 900 'a) D (b' S do_wait 'a) D (b'
# a cmdline that would block if read: a FIFO nobody writes
mkfifo "$fx/proc/812345/cmdline"

out="$(PT_PROC_ROOT="$fx/proc" timeout 10 bash "$SCRIPT")" \
  || fail "never_reads_cmdline: the script blocked or failed (did it read the FIFO cmdline?)"

grep -qxF 'cloud-hypervisor pid 812345 stuck: 3 threads in exit_mm; uffd-handler in userfaultfd_release' <<<"$out" \
  || fail "ch_line: got:
$out"
grep -qxF 'kworker/u64:3 pid 211 stuck: kworker/u64:3 in handle_userfault' <<<"$out" \
  || fail "kworker_line: got:
$out"
! grep -q 'pid 900' <<<"$out" || fail "running_task_listed: a task in S state was reported"
! grep -q 'pid 3000' <<<"$out" || fail "idle io_uring worker reported as stuck"
code="$(sed 's/[[:space:]]*#.*$//' "$SCRIPT")"
! grep -qE '(cmdline|environ|/mem\b|\bps\b|pgrep)' <<<"$code" || fail "never_reads_cmdline: the script touches cmdline/environ/mem or runs ps/pgrep"

# Empty when nothing is stuck.
empty="$fx/empty"; mkdir -p "$empty/proc"
[ -z "$(PT_PROC_ROOT="$empty/proc" bash "$SCRIPT")" ] || fail "output on a host with no D tasks"

# Gate wiring, in the remote script the host actually runs.
mkdir -p "$fx/repo/infra" "$fx/repo/dist" "$fx/bin"
cp "$ROOT/infra/deploy-hosts.sh" "$fx/repo/infra/deploy-hosts.sh"
touch "$fx/repo/dist/host-agent" "$fx/repo/dist/invm-agent"
chmod +x "$fx/repo/dist/host-agent" "$fx/repo/dist/invm-agent"
printf '%s\n' '#!/usr/bin/env bash' 'printf "%s\n" "ELF 64-bit LSB executable, x86-64"' >"$fx/bin/file"
printf '%s\n' '#!/usr/bin/env bash' 'exit 0' >"$fx/bin/rsync"
printf '%s\n' '#!/usr/bin/env bash' 'shift' 'printf "%s" "$*" > "$PT_DUMP"' >"$fx/bin/ssh"
chmod +x "$fx/bin/file" "$fx/bin/rsync" "$fx/bin/ssh"
PT_DUMP="$fx/remote.sh" PATH="$fx/bin:$PATH" "$fx/repo/infra/deploy-hosts.sh" test-host >/dev/null 2>&1 || true
[ -s "$fx/remote.sh" ] || fail "no remote script captured"
bash -n "$fx/remote.sh" || fail "remote script does not parse"
rcode="$(sed 's/[[:space:]]*#.*$//' "$fx/remote.sh")"
grep -qF 'sudo timeout 20 bash /opt/platinum/infra/scripts/proc-stuck-tasks.sh' <<<"$rcode" \
  || fail "gate_names_tasks/gate_bounded: the /proc gate does not run proc-stuck-tasks.sh under a timeout"
gate_line="$(grep -nF 'GATE FAIL: reading /proc did not finish' <<<"$rcode" | head -1 | cut -d: -f1)"
probe_line="$(grep -nF 'proc-stuck-tasks.sh' <<<"$rcode" | head -1 | cut -d: -f1)"
[ -n "$gate_line" ] && [ -n "$probe_line" ] && [ "$probe_line" -lt "$gate_line" ] \
  || fail "gate_names_tasks: the stuck-task names are not gathered before the GATE FAIL line"
grep -qF '${proc_first:-' <<<"$rcode" || fail "gate_names_tasks: the GATE FAIL line does not carry the first stuck task"

# Run the gate's own echo/printf lines against the fake output, so a quoting
# slip that only shows on the host fails here.
gate_snip="$(awk '/proc_first=\$\(printf/,/exit 32/' "$fx/remote.sh" | grep -v 'exit 32')"
msg="$(proc_stuck="$out" bash -c "$gate_snip")"
grep -qF 'GATE FAIL: reading /proc did not finish in 20s - cloud-hypervisor pid 812345 stuck: 3 threads in exit_mm; uffd-handler in userfaultfd_release' <<<"$msg" \
  || fail "gate message did not name the CH; got:
$msg"
grep -qF '      stuck: kworker/u64:3 pid 211' <<<"$msg" || fail "gate message did not list every stuck task; got:
$msg"
echo "PASS proc-stuck-tasks"
