#!/usr/bin/env bash
# Blue-green control-plane swap on a SINGLE box, zero-downtime via SO_REUSEPORT.
#
# Runs ON the CP as root, AFTER new code is in /opt/platinum and
# PT_SOURCE_VERSION is updated in /etc/platinum.env (deploy-bundle.sh does both,
# then invokes this). Sequence:
#   1. Bring up the INACTIVE color (new code, reusePort → binds :3000 alongside
#      the active color; the shared listener is never unbound).
#   2. Health-gate the new color on its PRIVATE port (the shared :3000 can't
#      probe one specific instance) — must report status:ok AND the new version.
#   3. Drain the OLD color (SIGTERM → 503 + finish in-flight + close WS 1012 +
#      exit). New color already serves all traffic → zero gap.
# Auto-rollback: if the new color fails its gate, it is stopped and the old
# color keeps serving — the old instance is never touched until the new one is
# proven healthy. First run also retires the legacy single-instance unit.
set -euo pipefail

STATE=/etc/platinum/cp-active
UNIT=platinum-control-plane
mkdir -p /etc/platinum
[ -f /etc/platinum/cp-blue.env ]  || echo 'PT_HEALTH_PORT=3001' > /etc/platinum/cp-blue.env
[ -f /etc/platinum/cp-green.env ] || echo 'PT_HEALTH_PORT=3002' > /etc/platinum/cp-green.env

cur=$(cat "$STATE" 2>/dev/null || echo "")
case "$cur" in
  blue) next=green; hp=3002 ;;
  *)    next=blue;  hp=3001 ;;   # empty (first run) or green -> blue
esac

# `|| true`: with `set -euo pipefail`, a no-match grep makes this pipeline exit
# non-zero and the script would die SILENTLY mid-assignment (no output at all) —
# exactly what happened on the first prod bring-up when PT_SOURCE_VERSION wasn't
# in the env yet (deploy-bundle.sh normally writes it first). An empty version
# just means the health gate below checks status:ok only, which is fine.
want=$(grep -oE '^PT_SOURCE_VERSION=.*' /etc/platinum.env | head -1 | cut -d= -f2- || true)
[ -n "$want" ] || echo "▶ cp-swap: PT_SOURCE_VERSION not set — health gate will check status:ok only"
echo "▶ cp-swap: ${cur:-<none>} -> $next  (want=${want:-<none>}, health=:$hp)"

systemctl start "${UNIT}@${next}"

ok=0
for i in $(seq 1 30); do
  r=$(curl -s -m2 "http://127.0.0.1:${hp}/" 2>/dev/null || true)
  if echo "$r" | grep -q '"status":"ok"' && { [ -z "$want" ] || echo "$r" | grep -qF "$want"; }; then
    ok=1; break
  fi
  sleep 1
done

if [ "$ok" != 1 ]; then
  echo "✗ GATE FAIL: $next not healthy on :$hp (last: ${r:-none}) — stopping $next, keeping ${cur:-current}"
  # Surface the failed color's startup error in CI before stopping it. Without
  # this, the deploy log only says `last: none`, while the actionable exception
  # remains stranded in the remote systemd journal behind the deploy SSH key.
  systemctl status "${UNIT}@${next}" --no-pager --full 2>&1 || true
  journalctl -u "${UNIT}@${next}" -n 120 --no-pager 2>&1 || true
  systemctl stop "${UNIT}@${next}" || true
  exit 1
fi
echo "✓ $next healthy on :$hp and serving :3000 (reusePort). Draining ${cur:-legacy}."

# Drain the previous colored instance (if any).
if [ -n "$cur" ]; then
  systemctl stop "${UNIT}@${cur}" || true
fi
# First-cutover: retire the legacy single-instance unit if it's still running.
if systemctl is-active --quiet "${UNIT}.service" 2>/dev/null; then
  echo "  retiring legacy ${UNIT}.service"
  systemctl disable --now "${UNIT}.service" || true
fi

systemctl enable "${UNIT}@${next}" >/dev/null 2>&1 || true
echo "$next" > "$STATE"
echo "✓ SWAP OK — now serving $next ($want)"
