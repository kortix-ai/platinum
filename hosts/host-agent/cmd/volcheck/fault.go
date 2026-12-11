package main

import (
	"bytes"
	"context"
	"fmt"
	"os/exec"
	"strings"
	"time"
)

// faultScript runs on a host over ssh, fed on stdin, so no pattern it
// matches ever appears in a command line (pgrep -f would find itself).
const faultScript = `
set -u
kind=$1; secs=${2:-30}; cp=${3:-}
pids_of() {
  for p in $(pgrep -x host-agent); do
    a=$(tr '\0' ' ' < /proc/$p/cmdline 2>/dev/null)
    case "$a" in
      *__vold*) [ "$1" = vold ] && echo $p ;;
      *) [ "$1" = agent ] && echo $p ;;
    esac
  done
}
undo_later() { sudo systemd-run --quiet --on-active=$((secs+60)) --unit=e7fault-undo-$(date +%s%N) /usr/sbin/nft delete table inet e7fault >/dev/null 2>&1 || true; }
case $kind in
  kill-vold) p=$(pids_of vold); echo "vold pids: $p"; [ -n "$p" ] && sudo kill -9 $p ;;
  kill-agent) p=$(pids_of agent); echo "agent pids: $p"; [ -n "$p" ] && sudo kill -9 $p ;;
  kill-both) a=$(pids_of agent); v=$(pids_of vold); echo "agent $a vold $v"; sudo kill -9 $a $v ;;
  stop-vold) p=$(pids_of vold); echo "SIGSTOP vold $p for ${secs}s"; sudo kill -STOP $p; sleep $secs; sudo kill -CONT $p ;;
  l2-restart) sudo systemctl restart platinum-cache-agent; systemctl is-active platinum-cache-agent ;;
  l2-kill) p=$(systemctl show -p MainPID --value platinum-cache-agent); echo "cache-agent $p"; sudo kill -9 $p ;;
  s3-block)
    ep=$(sudo grep '^PT_S3_ENDPOINT=' /etc/platinum/host.env | cut -d= -f2 | tr -d '"')
    ips=$(getent ahostsv4 "$ep" | awk '{print $1}' | sort -u | paste -sd, -)
    [ -z "$ips" ] && { echo "no ips for $ep"; exit 1; }
    sudo nft delete table inet e7fault 2>/dev/null
    sudo nft add table inet e7fault
    sudo nft add chain inet e7fault out '{ type filter hook output priority -10; }'
    sudo nft add rule inet e7fault out ip daddr "{ $ips }" tcp dport 443 drop
    undo_later
    echo "S3 ($ep: $ips) blocked for ${secs}s"; sleep $secs
    sudo nft delete table inet e7fault ;;
  cp-block)
    sudo nft delete table inet e7fault 2>/dev/null
    sudo nft add table inet e7fault
    sudo nft add chain inet e7fault out '{ type filter hook output priority -10; }'
    sudo nft add chain inet e7fault in '{ type filter hook input priority -10; }'
    sudo nft add rule inet e7fault out ip daddr $cp drop
    sudo nft add rule inet e7fault in ip saddr $cp drop
    undo_later
    echo "CP $cp cut off for ${secs}s"; sleep $secs
    sudo nft delete table inet e7fault ;;
  status)
    for p in $(pgrep -x host-agent) $(pgrep -x platinum-cache-); do echo "$p $(ps -o etimes= -p $p) $(tr '\0' ' ' < /proc/$p/cmdline)"; done
    sudo nft list table inet e7fault 2>/dev/null | head -3 ;;
  *) echo "unknown fault $kind"; exit 2 ;;
esac
`

var sshAddr = map[string]string{
	"allen-metal": "100.85.91.114",
	"jang":        "100.84.113.65",
}

// hostName maps the rig's host ids to names.
var hostName = map[string]string{
	"host_E13D0YN8AZJ89DMYN1WXDAM9RX": "allen-metal",
	"host_01M61C2N1Y03EP3MQ2YA4NV13H": "jang",
}

func runFault(ctx context.Context, host, kind string, secs int, cpAddr string) (string, error) {
	addr := sshAddr[host]
	if addr == "" {
		return "", fmt.Errorf("unknown host %q", host)
	}
	ctx, cancel := context.WithTimeout(ctx, time.Duration(secs+120)*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, "ssh", "-o", "ConnectTimeout=10", "-o", "BatchMode=yes", "-i", sshKey, "ubuntu@"+addr,
		fmt.Sprintf("bash -s -- %s %d %s", kind, secs, cpAddr))
	cmd.Stdin = strings.NewReader(faultScript)
	var out bytes.Buffer
	cmd.Stdout, cmd.Stderr = &out, &out
	err := cmd.Run()
	return strings.TrimSpace(out.String()), err
}
