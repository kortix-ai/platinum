#!/bin/bash
# Lane host, as root: prove the unit wiring. The ExecStartPre=- line exactly as merged in
# infra/systemd/platinum-host-agent.service, added as a temporary drop-in; removed at the end.
set -u
S=/opt/platinum/infra/scripts/egress-shape.sh
DD=/etc/systemd/system/platinum-host-agent.service.d; DROP=$DD/zz-egress-shape-proof.conf
install -D -m 0755 /tmp/es/tree/infra/scripts/egress-shape.sh $S
mkdir -p $DD
step() {  # label, extra [Service] lines
  printf "[Service]\nExecStartPre=-%s\n%b" "$S" "$2" > $DROP
  systemctl daemon-reload; t0=$(date +%s); sleep 1; systemctl restart platinum-host-agent; sleep 5
  echo "== $1: agent=$(systemctl is-active platinum-host-agent) root=[$(tc qdisc show dev eno12399np0 root | head -1 | cut -c1-40)]"
  journalctl -u platinum-host-agent --since "@$t0" --no-pager -o cat | grep -E "egress-shape" | head -3 | sed "s/^/   journal: /"
}
step "PT_PUBLIC_EGRESS_MBIT=950" "Environment=PT_PUBLIC_EGRESS_MBIT=950\n"
step "PT_PUBLIC_EGRESS_MBIT=50 (refused)" "Environment=PT_PUBLIC_EGRESS_MBIT=50\n"
step "unset" ""
step "tc broken (PT_TC_BIN=/bin/false)" "Environment=PT_PUBLIC_EGRESS_MBIT=950\nEnvironment=PT_TC_BIN=/bin/false\n"
rm -f $DROP; rmdir $DD; systemctl daemon-reload; systemctl restart platinum-host-agent; sleep 5; rm -f $S
echo "== restored: agent=$(systemctl is-active platinum-host-agent) root=[$(tc qdisc show dev eno12399np0 root | head -1)] dropin=[$(ls $DD 2>&1 | head -1)] script=[$(ls $S 2>&1)] unit=$(sha256sum /etc/systemd/system/platinum-host-agent.service | cut -c1-16)"
systemctl show platinum-host-agent -p ExecStartPre --value | head -c 200; echo
