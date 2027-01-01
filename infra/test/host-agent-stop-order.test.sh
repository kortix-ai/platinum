#!/usr/bin/env bash
# When a host goes down, the host agent must stop before the VMs it runs, so it
# can spill each hot-paused VM's memory (host-agent hot_pause.go) while the VM
# is still there. systemd stops units in the reverse of their start order: the
# agent is After= the VM slice, and every VM scope is Before= the agent
# (host-agent cgroup.go vmScopeArgsCap). A plain restart of the agent stops no
# VM either way.
set -eu
HERE="$(cd "$(dirname "$0")" && pwd)"
UNIT="$HERE/../systemd/platinum-host-agent.service"
CGROUP="$HERE/../../hosts/host-agent/cmd/host-agent/cgroup.go"
fail() { echo "  FAIL $1"; echo "host-agent-stop-order: FAIL"; exit 1; }
grep -Eq '^After=([^#]* )?pt-vms\.slice( |$)' "$UNIT" \
  || fail "platinum-host-agent.service is not After=pt-vms.slice: on a reboot the agent may outlive nothing it must spill"
grep -q '"--property=Before=" + hostAgentUnit' "$CGROUP" \
  || fail "VM scopes are not Before= the agent: systemd may stop them while the agent spills"
grep -q 'hostAgentUnit = "platinum-host-agent.service"' "$CGROUP" \
  || fail "hostAgentUnit does not name platinum-host-agent.service"
grep -q '^KillMode=process' "$UNIT" \
  || fail "KillMode=process is gone: an agent restart would take its VMs with it"
echo "host-agent-stop-order: pass"
