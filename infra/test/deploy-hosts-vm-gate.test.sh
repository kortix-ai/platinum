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
mkdir -p "$fixture/repo/infra" "$fixture/repo/dist" "$fixture/bin"
cp "$ROOT/infra/deploy-hosts.sh" "$fixture/repo/infra/deploy-hosts.sh"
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

printf 'deploy-hosts-vm-gate: pass\n'
