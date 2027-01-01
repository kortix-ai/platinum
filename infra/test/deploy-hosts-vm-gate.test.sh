#!/usr/bin/env bash
# The roll's two restart gates count lost VMs BY SANDBOX ID: a VM gone after a
# restart is excused when the journal shows a stop/delete/archive/transfer
# command for that very sandbox. The secret-carrier restart's gate used to
# count hypervisors only, and failed a healthy dev roll on 2026-11-03
# (51.159.110.159: 10 -> 7 while dev deleted a sandbox every ~2 s).
#
# This runs the real vm_lost from the remote script deploy-hosts.sh sends, as
# the host would receive it (expanded by the local shell).
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
fixture="$(mktemp -d)"
trap 'rm -rf "$fixture"' EXIT
mkdir -p "$fixture/repo/infra" "$fixture/repo/dist" "$fixture/bin" "$fixture/repo/hosts/host-agent/cmd/host-agent"
cp "$ROOT/infra/deploy-hosts.sh" "$fixture/repo/infra/deploy-hosts.sh"
# With PT_PROMOTE_SECRET_CARRIER=1 deploy-hosts reads the expected secretsV
# from the agent source it rolls.
cp "$ROOT/hosts/host-agent/cmd/host-agent/secretlease.go" "$fixture/repo/hosts/host-agent/cmd/host-agent/secretlease.go"
touch "$fixture/repo/dist/host-agent" "$fixture/repo/dist/invm-agent"
chmod +x "$fixture/repo/dist/host-agent" "$fixture/repo/dist/invm-agent"
printf '%s\n' '#!/usr/bin/env bash' 'printf "%s\n" "ELF 64-bit LSB executable, x86-64"' > "$fixture/bin/file"
printf '%s\n' '#!/usr/bin/env bash' 'exit 0' > "$fixture/bin/rsync"
# The remote script is the last argument; keep the one that defines vm_lost.
printf '%s\n' '#!/usr/bin/env bash' "for a in \"\$@\"; do :; done; case \"\$a\" in *'vm_lost()'*) printf '%s' \"\$a\" > '$fixture/remote.sh';; esac; exit 0" > "$fixture/bin/ssh"
chmod +x "$fixture/bin/file" "$fixture/bin/rsync" "$fixture/bin/ssh"
PT_PROMOTE_SECRET_CARRIER=1 PATH="$fixture/bin:$PATH" "$fixture/repo/infra/deploy-hosts.sh" test-host >/dev/null 2>&1 || true
[ -s "$fixture/remote.sh" ] || { echo 'no remote script defining vm_lost was sent' >&2; exit 1; }

remote="$fixture/remote.sh"
grep -E '^ *vm_lost\(\) \{' "$remote" > "$fixture/vm_lost.sh"
[ "$(grep -c . "$fixture/vm_lost.sh")" -eq 1 ] || { echo 'expected exactly one vm_lost definition' >&2; exit 1; }
# Both gates call it, and the carrier gate no longer compares counts alone.
[ "$(grep -c 'vm_lost "' "$remote")" -eq 2 ] || { echo 'both restart gates must call vm_lost' >&2; exit 1; }
grep -q 'vm_lost "$carrier_pre_vms" "$carrier_post_vms" "$carrier_journal"' "$remote"
grep -q 'carrier_pre_vms=$post_vms' "$remote"
if grep -q 'carrier_min_ch' "$remote"; then echo 'the count-only carrier check is back' >&2; exit 1; fi

# shellcheck disable=SC1090
. "$fixture/vm_lost.sh"
# As the host runs it: the remote script does not set pipefail. Under this file's
# pipefail, vm_lost's printf | grep -q fails when grep exits at its first match
# and printf is still writing, so a VM that is there counts as lost (test-guards
# on fcd3546b4, 2026-11-05: "printf: write error: Broken pipe", lost=1).
set +o pipefail
A=sbx_01M6GHK1FARQP5S6P4ERJ292K4 B=sbx_01M6GHK5GCFX89Q8E6MJJZPENZ C=sbx_01M6GHNACRWKE0MTNKHWQANHVG D=sbx_01M6GHNC04BHY3YVTBD6SR3TNY
pre="$(printf '%s\n' $A $B $C $D)"

# The dev roll: three gone, each deleted or stopped by a command in the window.
journal="$(printf '%s\n' \
  "host-agent: cmd cmd_1 op=sandbox.delete sbx=$B" \
  "host-agent: cmd cmd_2 op=sandbox.stop sbx=$C" \
  "host-agent: cmd cmd_3 op=sandbox.archive sbx=$D")"
vm_lost "$pre" "$A" "$journal"
[ "$lost" -eq 0 ] && [ "$excused" -eq 3 ] || { echo "dev roll: lost=$lost excused=$excused, wanted 0/3" >&2; exit 1; }

# A restart that kills two VMs nobody stopped still fails the gate (> 1 lost).
vm_lost "$pre" "$A" "host-agent: cmd cmd_1 op=sandbox.delete sbx=$B"
[ "$lost" -eq 2 ] && [ "$excused" -eq 1 ] || { echo "kill: lost=$lost excused=$excused, wanted 2/1" >&2; exit 1; }
case "$lost_ids" in *"$C"*"$D"*) ;; *) echo "kill: lost_ids=$lost_ids" >&2; exit 1;; esac

# A command for another sandbox excuses nothing; nothing gone is nothing lost.
vm_lost "$pre" "$(printf '%s\n' $A $B $C)" "host-agent: cmd cmd_9 op=sandbox.delete sbx=$A"
[ "$lost" -eq 1 ] && [ "$excused" -eq 0 ] || { echo "other: lost=$lost excused=$excused, wanted 1/0" >&2; exit 1; }
vm_lost "$pre" "$pre" ""
[ "$lost" -eq 0 ] && [ "$excused" -eq 0 ] || { echo "none gone: lost=$lost excused=$excused" >&2; exit 1; }

# A VMM on its way out is not a session VM (pt-host-ams-5 2026-11-04: an
# archived box's VMM, exiting since 17:37, counted as live and its reaping as a
# kill). live_vms skips what exiting_pid names: zombies and PF_EXITING tasks.
grep -E '^ *exiting_pid\(\) \{' "$remote" > "$fixture/exiting_pid.sh"
[ "$(grep -c . "$fixture/exiting_pid.sh")" -eq 1 ] || { echo 'expected exactly one exiting_pid definition' >&2; exit 1; }
grep -qE '^ *live_vms\(\) \{ for p in \$\(ch_pids\); do exiting_pid \$p && continue; young_pid \$p && continue;' "$remote" || { echo 'live_vms does not skip exiting and booting VMMs' >&2; exit 1; }
# A VMM younger than 120 s is a boot in progress (node-4's stuck failed starts aborted the
# 2026-11-08 17:35 prod roll at 17 -> 12): young_pid names it; an old process is not young.
grep -E '^ *young_pid\(\) \{' "$remote" > "$fixture/young_pid.sh"
[ "$(grep -c . "$fixture/young_pid.sh")" -eq 1 ] || { echo 'expected exactly one young_pid definition' >&2; exit 1; }
if [ -r /proc/self/stat ]; then
  # shellcheck disable=SC1090
  . "$fixture/exiting_pid.sh"
  if exiting_pid $$; then echo 'a live process counted as exiting' >&2; exit 1; fi
  # A real zombie: the child exits, the parent does not reap it for a while.
  python3 -c 'import os, sys, time
pid = os.fork()
if pid == 0:
    os._exit(0)
open(sys.argv[1], "w").write(str(pid)); time.sleep(5)' "$fixture/zpid" &
  zparent=$!
  for _ in $(seq 50); do [ -s "$fixture/zpid" ] && break; sleep 0.1; done
  zpid=$(cat "$fixture/zpid")
  for _ in $(seq 50); do [ "$(awk '{print $3}' /proc/$zpid/stat 2>/dev/null)" = Z ] && break; sleep 0.1; done
  exiting_pid "$zpid" || { echo "zombie $zpid not counted as exiting ($(cat /proc/$zpid/stat 2>/dev/null | cut -c1-60))" >&2; exit 1; }
  # shellcheck disable=SC1090
  . "$fixture/young_pid.sh"
  sleep 30 & young=$!
  young_pid "$young" || { echo "a process started now is not young ($(cut -d' ' -f22 /proc/$young/stat 2>/dev/null))" >&2; exit 1; }
  kill "$young" 2>/dev/null || true
  # The oldest process on the machine (systemd on a runner; in a fresh container nothing may be
  # 120 s old yet, and then there is nothing old to check).
  oldest=$(ps -eo pid=,etimes= --sort=-etimes | awk 'NR == 1 && $2 >= 120 { print $1 }')
  if [ -n "$oldest" ] && young_pid "$oldest"; then echo "pid $oldest ($(ps -o etimes= -p "$oldest") s old) counted as young" >&2; exit 1; fi
  if young_pid 999999999; then echo 'a missing pid counted as young' >&2; exit 1; fi
  # A process that is gone is not exiting either (live_vms then finds no cgroup).
  if exiting_pid 999999999; then echo 'a missing pid counted as exiting' >&2; exit 1; fi
  kill "$zparent" 2>/dev/null || true
fi

# Both journal windows reach two minutes back: a 12 GiB stop sent 17 s before
# the restart finished 6 s after it (pt-host-ams-5 2026-11-04).
grep -qF 'restart_epoch - 120' "$remote" || { echo 'restart window is not 120 s' >&2; exit 1; }
grep -qF 'carrier_restart_epoch - 120' "$remote" || { echo 'carrier restart window is not 120 s' >&2; exit 1; }
if grep -qE '(restart_epoch|carrier_restart_epoch) - 10\)' "$remote"; then echo 'a 10 s window is back' >&2; exit 1; fi

printf 'deploy-hosts-vm-gate: pass\n'
