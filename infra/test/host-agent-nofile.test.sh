#!/usr/bin/env bash
# The host agent runs with a high open-file limit, and so does every Cloud
# Hypervisor it launches (they inherit it). Unset, it was systemd's soft 1024:
# prod 2026-11-02, a 16 vCPU VM's CH ran out, stopped accepting on vsock.sock,
# and every host dial into its guest timed out for 20 minutes.
set -eu
HERE="$(cd "$(dirname "$0")" && pwd)"
UNIT="$HERE/../systemd/platinum-host-agent.service"
v="$(sed -n 's/^LimitNOFILE=//p' "$UNIT" | tail -n 1)"
if [ -z "$v" ]; then
  echo "  FAIL platinum-host-agent.service sets no LimitNOFILE: every CH would get systemd's 1024"
  echo "host-agent-nofile: FAIL"; exit 1
fi
case "$v" in
  infinity) ;;
  *[!0-9]*) echo "  FAIL LimitNOFILE=$v is not a number"; echo "host-agent-nofile: FAIL"; exit 1 ;;
  *) if [ "$v" -lt 65536 ]; then
       echo "  FAIL LimitNOFILE=$v: a CH needs far more than that for its queues and vsock streams"
       echo "host-agent-nofile: FAIL"; exit 1
     fi ;;
esac
echo "host-agent-nofile: pass (LimitNOFILE=$v)"
