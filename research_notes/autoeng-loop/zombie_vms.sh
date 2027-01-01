#!/bin/sh
# zombie_vms.sh — read-only: cloud-hypervisor processes stuck in D state (an exiting
# VM that never finishes exit_mm), per prod host, without ps/pgrep: both read
# /proc/<pid>/cmdline, which blocks forever behind such a VM's mmap lock.
#   sh zombie_vms.sh [host ...]
KEY=${KEY:-$HOME/.ssh/platinum_prod_ed25519}
HOSTS=${*:-"51.158.248.121 51.158.248.122 51.158.248.124 51.158.248.125 51.158.248.126"}
for ip in $HOSTS; do
  (out=$(ssh -o ServerAliveInterval=15 -o ServerAliveCountMax=8 -i "$KEY" -o BatchMode=yes -o ConnectTimeout=8 "ubuntu@$ip" '
    HZ=$(getconf CLK_TCK); up=$(cut -d" " -f1 /proc/uptime); n=0; d=0; out=""
    for f in /proc/[0-9]*/comm; do
      c=$(timeout 0.1 cat "$f" 2>/dev/null) || continue
      case "$c" in cloud-hyperviso*) ;; *) continue;; esac
      p=${f#/proc/}; p=${p%/comm}; n=$((n+1))
      s=$(timeout 0.2 awk "/^State:/{print \$2; exit}" /proc/$p/status 2>/dev/null)
      [ "$s" = D ] || continue
      d=$((d+1))
      w=$(sudo -n timeout 0.3 cat /proc/$p/wchan 2>/dev/null)
      st=$(timeout 0.2 awk "{print \$22}" /proc/$p/stat 2>/dev/null)
      age=$(awk -v u="$up" -v s="$st" -v h="$HZ" "BEGIN{printf \"%.0f\", (u - s/h)/3600}")
      rss=$(timeout 0.2 awk "/^VmRSS/{printf \"%.1f\", \$2/1048576}" /proc/$p/status 2>/dev/null)
      sb=$(timeout 0.2 sed -n "s/.*\(sbx_[A-Za-z0-9]*\).*/\1/p" /proc/$p/cgroup 2>/dev/null | head -1)
      out="$out
    pid=$p $sb wchan=$w started=${age}h_ago rss=${rss}G"
    done
    echo "CH processes $n, stuck in D: $d$out"' 2>&1)
   echo "== $ip  $out") &
done
wait
