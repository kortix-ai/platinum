#!/usr/bin/env bash
# Create the dedicated unprivileged user Cloud Hypervisor runs as when
# PT_CH_UID names it (hosts/host-agent/cmd/host-agent/ch_uid.go). Idempotent;
# safe to re-run. Called from host-install.sh, infra/01-bootstrap.sh and the
# deploy-hosts.sh roll, so every bring-up and every roll keeps the account
# present — the host.env flag that names it is useless without it, and a host
# whose PT_CH_UID resolves to no account refuses to go ready.
#
# The user is granted exactly two memberships and nothing else:
#   - kvm      → open /dev/kvm (root:kvm 0660);
#   - platinum → TRAVERSE /var/platinum (platinum:platinum 0750) to reach a jail.
# It has no shell, no home, no login. It is NOT added to any group that would
# let it read host.env, the CAS, or another sandbox's data — the whole point is
# that a VMM escape lands on an unprivileged uid walled off by plain DAC.
set -euo pipefail

PT_CH_VMM_USER="${PT_CH_VMM_USER:-platinum-vmm}"

# `platinum` must exist first (the installers create it before calling this); if
# it somehow does not, make it, so --groups never fails.
getent group platinum >/dev/null 2>&1 || groupadd --system platinum

if ! id "$PT_CH_VMM_USER" >/dev/null 2>&1; then
  useradd --system --no-create-home --home-dir /nonexistent \
    --shell /usr/sbin/nologin "$PT_CH_VMM_USER"
fi

# Re-assert group membership every run (idempotent): a user that predates a
# group, or lost it, is corrected. -a keeps any other membership intact.
for g in kvm platinum; do
  getent group "$g" >/dev/null 2>&1 && usermod -a -G "$g" "$PT_CH_VMM_USER"
done

echo "ch-vmm user '$PT_CH_VMM_USER' present: $(id "$PT_CH_VMM_USER")"

# PT_CH_UID_PER_VM=1 runs each CH as its own uid from a reserved range instead
# (ch_pervm_uid.go): reserve it here, on the same three paths. The ids have no
# account, so there is nothing else to create; their kvm + platinum groups are
# passed by the agent at launch. A clash is reported, not fatal to this script:
# the user above is still needed, and the agent's readiness refuses the flag.
sh "$(dirname "$0")/ensure-ch-uid-range.sh" || echo "ch uid range NOT reserved (see above); PT_CH_UID_PER_VM would refuse readiness"
