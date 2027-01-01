#!/usr/bin/env bash
# run.sh [out_dir] — snapshot what prod and the load lane actually run, then compare (env_parity.py).
#
# Prod: both control planes and every host in the Production HOSTS variable, as ubuntu with the prod key.
# Lane: its control plane and hosts, reached through the bench (78.232.61.137) with the lane keys there.
# Names and salted hashes only; values only for the non-secret switches listed in allow.json "knobs".
# Exit 0 = no unexplained drift, 1 = drift (printed), 2 = a machine could not be read.
set -u
here=$(cd "$(dirname "$0")" && pwd)
out=${1:-$(mktemp -d)}; mkdir -p "$out"
PROD_KEY=${PROD_KEY:-$HOME/.ssh/platinum_prod_ed25519}
BENCH_KEY=${BENCH_KEY:-$HOME/.ssh/pt_bench_ed25519}
BENCH=${BENCH:-root@78.232.61.137}
PROD_CPS=${PROD_CPS:-"pt-cp us-cp"}
LANE_CP=${LANE_CP:-root@78.232.61.154}
LANE_HOSTS=${LANE_HOSTS:-"ubuntu@62.210.216.178 ubuntu@62.210.216.164"}
SALT=$(openssl rand -hex 16)
KNOBS=$(python3 -c 'import json,sys; print(" ".join(json.load(open(sys.argv[1])).get("knobs", [])))' "$here/allow.json")
script() { printf "SALT=%s KNOBS='%s'\n" "$SALT" "$KNOBS"; cat "$here/collect.sh"; }
fail=0
grab() { # label command...
  local label=$1; shift
  if script | perl -e 'alarm 60; exec @ARGV' "$@" > "$out/$label.snap" 2>/dev/null && [ -s "$out/$label.snap" ]; then :; else
    echo "env-parity: could not read $label" >&2; fail=1; fi
}
for cp in $PROD_CPS; do grab "prod-cp-$cp" ssh -o ConnectTimeout=10 -o BatchMode=yes "$cp" 'sudo bash -s'; done
hosts=$(gh variable get HOSTS --repo kortix-ai/platinum --env Production | tr ',' ' ' | sed 's/[^ ]*@//g')
for ip in $hosts; do grab "prod-host-$ip" ssh -o ConnectTimeout=10 -o BatchMode=yes -i "$PROD_KEY" "ubuntu@$ip" 'sudo bash -s'; done
grab lane-cp ssh -i "$BENCH_KEY" -o BatchMode=yes -o IdentitiesOnly=yes "$BENCH" \
  "ssh -i /root/.ssh/lane_cp_ed25519 -o BatchMode=yes -o ConnectTimeout=10 $LANE_CP 'bash -s'"
for h in $LANE_HOSTS; do grab "lane-host-${h#*@}" ssh -i "$BENCH_KEY" -o BatchMode=yes -o IdentitiesOnly=yes "$BENCH" \
  "ssh -i /root/.ssh/lane_hosts_ed25519 -o BatchMode=yes -o ConnectTimeout=10 $h 'sudo bash -s'"; done
args=()
for f in "$out"/prod-*.snap; do args+=(--prod "$(basename "$f" .snap)=$f"); done
for f in "$out"/lane-*.snap; do args+=(--lane "$(basename "$f" .snap)=$f"); done
python3 "$here/env_parity.py" --allow "$here/allow.json" "${args[@]}"; rc=$?
[ $fail = 1 ] && exit 2
exit $rc
