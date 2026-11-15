#!/bin/sh
# pt-celld stop — the host runs this in the guest before it takes the VM down.
#
# Without it every Platinum stop is a crash from celld's side: the VM dies with
# no sealed node log and no final snapshot, and the next owner replays the
# cell's history from the bucket. celld has two clean ways out, and the host
# picks one because only the host knows whether this node has peers:
#
#   handoff   SIGTERM (= POST /shutdown): prove writes durable, publish a final
#             snapshot, release every ownership record to a live peer. Right
#             when peers will keep serving. With NO peer it has nobody to hand
#             to and sits out its no-progress window: 15 s measured, every stop.
#   preserve  POST /shutdown?handoff=preserve: upload each database and KEEP
#             the ownership records for the same node's restart — which is the
#             next thing that happens to a stopped Platinum cell (same sandbox,
#             same CELLD_NODE). 0.24 s measured, and the restart was serving in
#             1.7 s with every acknowledged write present.
#
# usage: celld-stop [GRACE_SECONDS] [handoff|preserve]
# exit 0 = every node exited, 1 = some did not within the grace
GRACE="${1:-45}"
MODE="${2:-handoff}"
STOP_MARKER="${CELLD_STOP_MARKER:-/run/celld-stopping}"
LOG="${CELLD_LOG_DIR:-/var/log}/celld-boot.log"

# The marker first: the boot supervisor must not restart a node this stop ends.
: >"$STOP_MARKER"
PIDS=$(pgrep -x celld || true)
if [ -z "$PIDS" ]; then
  echo "[stop] $(date -Is) no celld running" | tee -a "$LOG"
  exit 0
fi
echo "[stop] $(date -Is) $MODE stop of celld pid(s)$(echo " $PIDS" | tr '\n' ' ')— grace ${GRACE}s" | tee -a "$LOG"
for p in $PIDS; do
  if [ "$MODE" = "preserve" ]; then
    # Each node's own operator port, read from the argv celld-boot gave it —
    # CELLD_NODES=2 runs two nodes on two ports.
    PORT=$(tr '\0' '\n' <"/proc/$p/cmdline" 2>/dev/null | sed -n '/^--internal-listen$/{n;p;}' | sed 's/.*://')
    # A patched celld answers /shutdown only with the node's operator token
    # (CELLD_OPERATOR_TOKEN, host-agent cell_operator.go), read from the node's
    # own environment. The header goes in on stdin, never in argv where any
    # process in the guest could read it; a stock celld ignores it.
    TOKEN=$(tr '\0' '\n' <"/proc/$p/environ" 2>/dev/null | sed -n 's/^CELLD_OPERATOR_TOKEN=//p')
    if [ -n "$PORT" ] && printf 'Authorization: Bearer %s\n' "$TOKEN" \
        | curl -fsS -m 10 -H @- -X POST "http://127.0.0.1:$PORT/shutdown?handoff=preserve" >/dev/null 2>&1; then
      continue
    fi
    echo "[stop] $(date -Is) pid $p: preserve shutdown unavailable on port '${PORT:-?}' — SIGTERM instead" | tee -a "$LOG"
  fi
  kill -TERM "$p" 2>/dev/null || true
done

START=$(date +%s)
while [ $(( $(date +%s) - START )) -lt "$GRACE" ]; do
  LEFT=""
  for p in $PIDS; do kill -0 "$p" 2>/dev/null && LEFT="$LEFT $p"; done
  if [ -z "$LEFT" ]; then
    echo "[stop] $(date -Is) every node exited cleanly ($MODE) in $(( $(date +%s) - START ))s" | tee -a "$LOG"
    exit 0
  fi
  sleep 0.2
done
echo "[stop] $(date -Is) still running after ${GRACE}s:$LEFT — the host stops the VM anyway" | tee -a "$LOG"
exit 1
