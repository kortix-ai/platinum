#!/bin/bash
# cpu.sh SECONDS — guest CPU over the window: total busy % of all vCPUs, and per process group (% of one vCPU).
D=${1:-10}
# /proc/<pid>/stat: the name is between the first "(" and the last ")" and may hold spaces.
snap() { for p in /proc/[0-9]*; do st=$(cat $p/stat 2>/dev/null) || continue; n=${st#*(}; n=${n%)*}; read -r -a f <<< "${st##*) }"
  c=$(tr '\0\n' '  ' < $p/cmdline 2>/dev/null | cut -c1-60); echo "${p#/proc/} $((f[11]+f[12])) (${n// /_}) $c"; done; }
read -r _ a b c d e f g h _ < /proc/stat; T0=$((a+b+c+d+e+f+g+h)); I0=$((d+e))
snap > /tmp/cpu0
sleep "$D"
read -r _ a b c d e f g h _ < /proc/stat; T1=$((a+b+c+d+e+f+g+h)); I1=$((d+e))
snap > /tmp/cpu1
HZ=$(getconf CLK_TCK); N=$(nproc)
awk -v hz=$HZ -v d=$D -v n=$N -v busy=$(( (T1-T0) - (I1-I0) )) -v tot=$((T1-T0)) '
NR==FNR { t0[$1]=$2; next }
{ dt = $2 - ($1 in t0 ? t0[$1] : 0); comm=$3; gsub(/[()]/,"",comm); args=$0;
  g=comm; if (comm ~ /chrom/) g="chromium"; else if (comm ~ /^(Xvfb|Xvnc|Xkasmvnc|Xtigervnc)/) g="xserver:" comm; else if (args ~ /websockify/) g="websockify"; else if (args ~ /cpu.sh|sleep|awk|cat|tr|cut/) g="(sampler)";
  sum[g]+=dt }
END { printf "{\"guest_busy_pct_of_all\":%.1f,\"vcpus\":%d,\"groups\":{", 100*busy/tot, n; s=""; for (g in sum) if (sum[g]>0) { printf "%s\"%s\":%.1f", s, g, 100*sum[g]/hz/d; s="," } print "}}" }' /tmp/cpu0 /tmp/cpu1
