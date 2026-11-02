#!/bin/sh
# Reserve the uid/gid range PT_CH_UID_PER_VM=1 runs each Cloud Hypervisor in
# (hosts/host-agent/cmd/host-agent/ch_pervm_uid.go). Idempotent.
#
# One line, root:1610612736:65536, in /etc/subuid and in /etc/subgid: the ids
# 0x60000000 up, one per VM (the last is the agent's readiness probe). They have
# no /etc/passwd entry; the line only claims the range, so useradd never hands
# any of it to a new user's subordinate ids. It is clear of every uid, of the
# ubuntu user's 100000:65536, pt-builder's 1073741824:268435456 and the build
# user namespaces' 2147483647:4194304. Any OTHER line that overlaps it is an
# error (exit 1): the agent's readiness check refuses that host too.
#
# An existing line is never edited or removed; ours is appended only when that
# exact line is missing. Inert until the flag is set. Called by
# ensure-ch-vmm-user.sh (host-install.sh, 01-bootstrap.sh, every deploy-hosts.sh
# roll). The numbers must match chPerVMUIDBase/chPerVMUIDCount
# (infra/test/ch-uid-range.test.sh).
set -eu
dir=${PT_SUBID_DIR:-/etc}
first=1610612736
count=65536
line="root:$first:$count"
for f in "$dir/subuid" "$dir/subgid"; do
  [ -e "$f" ] || { : > "$f"; chmod 0644 "$f"; }
  clash=$(awk -F: -v f="$first" -v c="$count" -v l="$line" '
    $0 == l || NF != 3 { next }
    ($2 + 0) < f + c && f < ($2 + 0) + ($3 + 0) { print; exit }' "$f")
  if [ -n "$clash" ]; then
    echo "ch uid range: '$clash' in $f overlaps $line; PT_CH_UID_PER_VM cannot run here" >&2
    exit 1
  fi
  if ! grep -qxF "$line" "$f"; then
    # A last line without its newline would join ours onto it.
    if [ -s "$f" ] && [ -n "$(tail -c 1 "$f")" ]; then echo >> "$f"; fi
    echo "$line" >> "$f"
  fi
  echo "ch uid range: $line in $f"
done
