#!/usr/bin/env bash
# Self-heal blue-green handover — the CP replacing itself before the OOM killer
# does it for us.
#
# Launched by memoryWatch (apps/api/src/selfHeal.ts) through
# `systemd-run --unit=platinum-cp-handover`, so it runs as a TRANSIENT UNIT and
# not as a child of the control plane. That is deliberate: the last step of a
# handover is `systemctl stop platinum-control-plane@<current>`, and the unit
# carries OOMPolicy=kill, so every process in that cgroup goes down with it. A
# forked child would be killed by the very stop it is running, half-way through
# the enable/disable bookkeeping. A sibling unit survives.
#
# The actual swap is cp-swap.sh — the SAME path every deploy takes, health gate,
# auto-rollback and all. Nothing about this is a special case; the only thing
# self-heal adds is the decision to run it, which is why this file is a wrapper
# and not a second implementation that could drift from the first.
#
# ABORT SAFETY comes from cp-swap.sh and is the property that matters most here:
# the incoming colour is started and health-gated on its private port BEFORE the
# outgoing one is touched. If it fails the gate, cp-swap.sh stops the INCOMING
# colour and returns non-zero, leaving the current instance serving. There is no
# ordering in which this script leaves zero instances up.
set -euo pipefail

REASON="${1:-unspecified}"
SWAP=/opt/platinum/infra/cp-swap.sh

start=$(date +%s)
echo "▶ cp-handover: self-heal handover requested — ${REASON}"

if [ ! -x "$SWAP" ]; then
  echo "✗ cp-handover: ${SWAP} missing or not executable — ABORTING, current instance keeps serving"
  exit 1
fi

if "$SWAP"; then
  echo "✓ cp-handover: handover complete in $(( $(date +%s) - start ))s — ${REASON}"
else
  rc=$?
  # cp-swap.sh has already stopped the colour it could not bring up and left the
  # incumbent serving. Say so explicitly: an operator reading this needs to know
  # the CP is still up and that the memory pressure is therefore UNRELIEVED, with
  # the cgroup kill still ahead of it.
  echo "✗ cp-handover: swap FAILED (exit ${rc}) after $(( $(date +%s) - start ))s."
  echo "  The previous colour is still serving — no outage. Memory pressure is NOT relieved;"
  echo "  the cgroup OOM kill at MemoryMax remains the backstop. Investigate the gate failure above."
  exit "$rc"
fi
