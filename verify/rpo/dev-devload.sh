#!/bin/sh
# The main2 2026-11-05 drill on Development, in one command: a throwaway box
# with a 4.7M-file /work, a steady 40 MB/s dev load (.next churn, a fsync'd
# Convex WAL, agent logs) for 40 min, and a Development host roll (host-agent
# restart) 10 min into it. Asserts exec p99 < 1 s, guest io PSI full under 50%
# (pt-guard's ceiling), and the RPO bounded or alerted. Deletes the box after.
#
# Needs: a write-scoped Development key as `dev=...` in
# ~/.config/platinum/credentials (read in-process, never printed), and gh
# authenticated for the host roll. Evidence: $OUT (default ./devload-dev.json).
set -eu
cd "$(dirname "$0")/../.."
exec python3 -I verify/rpo/drill.py --api https://api-dev.platinum.dev --profile dev \
  --mode storm --workload devload --files 4700000 --prefill-secs 2400 \
  --storm-secs 2400 --dev-rate-mb 40 --cpu 16 --ram-mb 65536 \
  --roll-dev-hosts-after 600 --psi-ceiling 50 \
  --out "${OUT:-devload-dev.json}" "$@"
