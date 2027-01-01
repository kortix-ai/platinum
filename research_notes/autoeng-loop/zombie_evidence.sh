#!/bin/sh
# zombie_evidence.sh — read-only: for every cloud-hypervisor stuck in D state, the
# "UFFD handler: prefault done" line from its own ch.log (read through its open fd,
# since the jail may be gone), the wall time of that line, and the start of the
# CPU-bound async-PF kworker spin (now - its CPU time), to show the spin starts at
# prefault-done. Avoids ps/pgrep (they hang behind these VMs).
KEY=${KEY:-$HOME/.ssh/platinum_prod_ed25519}
HOSTS=${*:-"51.158.248.121 51.158.248.124 51.158.248.125 51.158.248.126"}
for ip in $HOSTS; do
  ssh -o ServerAliveInterval=15 -i "$KEY" -o BatchMode=yes -o ConnectTimeout=8 "ubuntu@$ip" '
    bt=$(awk "/^btime/{print \$2}" /proc/stat); HZ=$(getconf CLK_TCK); now=$(date +%s)
    for f in /proc/[0-9]*/comm; do
      c=$(timeout 0.1 cat "$f" 2>/dev/null) || continue
      p=${f#/proc/}; p=${p%/comm}
      case "$c" in
        cloud-hyperviso*)
          [ "$(timeout 0.2 awk "/^State:/{print \$2; exit}" /proc/$p/status 2>/dev/null)" = D ] || continue
          st=$(awk "{print \$22}" /proc/$p/stat); start=$((bt + st/HZ))
          sb=$(sed -n "s/.*\(sbx_[A-Za-z0-9]*\).*/\1/p" /proc/$p/cgroup | head -1)
          log=$(sudo -n ls -l /proc/$p/fd 2>/dev/null | awk "/ch\.log/{print \$NF; exit}")
          fdn=$(sudo -n ls -l /proc/$p/fd 2>/dev/null | awk "/ch\.log/{print \$9; exit}")
          line=$(sudo -n grep -h "prefault done" /proc/$p/fd/$fdn 2>/dev/null | tail -1)
          rel=$(echo "$line" | sed -n "s/^cloud-hypervisor: *\([0-9.]*\)s:.*/\1/p")
          pd=""; [ -n "$rel" ] && pd=$(date -u -d @$(awk -v s=$start -v r=$rel "BEGIN{printf \"%d\", s+r}") +%F_%T)
          skipped=$(echo "$line" | sed -n "s/.*skipped=\([0-9]*\).*/\1/p")
          echo "$(hostname) zombie=$p $sb ch_start=$(date -u -d @$start +%F_%T) prefault_done=${pd:-?} (+${rel:-?}s, skipped_pages=${skipped:-?})";;
        kworker*)
          cpu=$(awk "{print int((\$14+\$15)/$HZ)}" /proc/$p/stat 2>/dev/null)
          [ "${cpu:-0}" -ge 36000 ] || continue
          echo "$(hostname) spinning $c pid=$p cpu=$((cpu/3600))h spin_start~$(date -u -d @$((now - cpu)) +%F_%T)";;
      esac
    done' 2>&1
done
