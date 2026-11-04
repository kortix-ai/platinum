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

# ONE swap at a time, whoever asks for it.
#
# Until 2026-08-14 the only caller was deploy-bundle.sh, so serialization came
# for free. The memory self-heal (infra/cp-handover.sh) is now a SECOND caller
# that fires on its own schedule, and two concurrent swaps would read $STATE
# before either wrote it — both picking the same "inactive" colour, one starting
# it and the other stopping it, with the enable/disable bookkeeping interleaved.
# The lock is held for the whole swap including the drain, so a deploy that
# lands mid-handover waits rather than racing it.
exec 9>/run/platinum-cp-swap.lock
if ! flock -w 300 9; then
  echo "✗ cp-swap: another swap has been running for >300s — refusing to race it"
  exit 1
fi

mkdir -p /etc/platinum
[ -f /etc/platinum/cp-blue.env ]  || echo 'PT_HEALTH_PORT=3001' > /etc/platinum/cp-blue.env
[ -f /etc/platinum/cp-green.env ] || echo 'PT_HEALTH_PORT=3002' > /etc/platinum/cp-green.env

cur=$(cat "$STATE" 2>/dev/null || echo "")
case "$cur" in
  blue) next=green ;;
  *)    next=blue  ;;            # empty (first run) or green -> blue
esac

# READ the colour's health port; do not assume it.
#
# This used to hardcode 3001/3002 to match the two env files seeded above. That
# made PT_HEALTH_PORT a setting the control plane honours and the deploy ignores:
# an operator who moved a colour's health port (to clear a conflict, to run a
# second stack on one box) got a gate that probed the OLD port, saw nothing for
# thirty seconds, declared the new colour unhealthy and rolled back a perfectly
# good deploy — or, worse, probed a port a DIFFERENT process was answering on
# and declared the wrong instance healthy. The same hardcoding reaches the
# memory self-heal, which drives this same script through cp-handover.sh.
health_port_of() {
  local f="/etc/platinum/cp-$1.env" p=""
  [ -f "$f" ] && p=$(grep -oE '^PT_HEALTH_PORT=[0-9]+' "$f" | head -1 | cut -d= -f2 || true)
  if [ -z "$p" ]; then
    case "$1" in blue) p=3001 ;; green) p=3002 ;; esac
  fi
  echo "$p"
}
hp=$(health_port_of "$next")
other_hp=$(health_port_of "$([ "$next" = blue ] && echo green || echo blue)")

# Two colours on one health port is the failure this gate cannot survive: the
# probe below polls until SOMETHING answers status:ok with the wanted version,
# and with a shared port that only has to happen once in thirty tries for the
# WRONG instance to be declared healthy and the right one drained.
if [ -n "$hp" ] && [ "$hp" = "$other_hp" ]; then
  echo "✗ cp-swap: blue and green both use health port :$hp."
  echo "    The gate below cannot tell the two colours apart on a shared port,"
  echo "    so it can declare the wrong instance healthy and drain the good one."
  echo "    Give each colour its own PT_HEALTH_PORT in /etc/platinum/cp-{blue,green}.env."
  exit 1
fi
if [ -z "$hp" ]; then
  echo "✗ cp-swap: no health port resolved for $next — refusing to deploy without a gate"
  exit 1
fi

# `|| true`: with `set -euo pipefail`, a no-match grep makes this pipeline exit
# non-zero and the script would die SILENTLY mid-assignment (no output at all) —
# exactly what happened on the first prod bring-up when PT_SOURCE_VERSION wasn't
# in the env yet (deploy-bundle.sh normally writes it first). An empty version
# just means the health gate below checks status:ok only, which is fine.
want=$(grep -oE '^PT_SOURCE_VERSION=.*' /etc/platinum.env | head -1 | cut -d= -f2- || true)
[ -n "$want" ] || echo "▶ cp-swap: PT_SOURCE_VERSION not set — health gate will check status:ok only"
echo "▶ cp-swap: ${cur:-<none>} -> $next  (want=${want:-<none>}, health=:$hp)"

# ── DO NOT SWAP OUT FROM UNDER A RUNNING cas-gc SWEEP ────────────────────────
#
# The swap stops the old colour. Every leader-held job in it dies with it. Most
# of them are loops that simply resume in the new colour on the next tick; the
# CAS sweep is not. It is a single 5-9 hour pass over ~6.2M S3 objects that
# CANNOT resume — killing it discards all of its work and defers the fleet's
# only disk reclaim to the next daily run.
#
# It has been destroyed this way TWICE by its own operator:
#
#   2026-08-17 10:08  deploy at 10:08:11; lease last renewed 10:07:43
#                     6h00m of sweep discarded
#   2026-08-18 09:15  deploy at 09:15:13; sweep was mid-quarantine at 09:08:38
#                     5h05m discarded, peak rss 1.74 GB (nowhere near failing)
#
# Both times the intended safeguard was "remember to check leader_lease first".
# That safeguard has a 0% success rate, so it is now code.
#
# REFUSES rather than waits: a sweep runs 5-9 hours and a deploy is often the
# fix for something urgent (2026-08-18's was a query burning 85% of the database).
# Blocking for hours would be worse than the thing it prevents. Refusing makes
# the cost visible and forces a deliberate choice; PT_ALLOW_SWEEP_INTERRUPT=1
# takes it knowingly.
#
# FAILS OPEN on any DB trouble. If the lease cannot be read we proceed with a
# warning: a deploy may be the fix for the database itself, and a guard that
# blocks recovery is worse than the sweep it protects.
if [ "${PT_ALLOW_SWEEP_INTERRUPT:-0}" != "1" ] && command -v psql >/dev/null 2>&1; then
  db=$(grep -oE '^DATABASE_URL=.*' /etc/platinum.env 2>/dev/null | head -1 | cut -d= -f2- | tr -d '"' || true)
  if [ -n "$db" ]; then
    held=$(psql "$db" -X -t -A -v ON_ERROR_STOP=1 -c \
      "SELECT to_char(acquired_at,'HH24:MI:SS')||' held '||
              round(EXTRACT(EPOCH FROM (now()-acquired_at))/60)||'m, expires '||
              to_char(expires_at,'HH24:MI:SS')
         FROM leader_lease WHERE scope='cas-sweep' AND expires_at > now()" 2>/dev/null || true)
    holder=$(psql "$db" -X -t -A -c \
      "SELECT holder FROM leader_lease WHERE scope='cas-sweep' AND expires_at > now()" 2>/dev/null || true)
    # Only a sweep running INSIDE a control-plane colour on THIS box dies with
    # the swap. Since 2026-09-29 the nightly sweep runs as its own unit
    # (platinum-cas-gc.service) and survives a swap; refusing for it would
    # block every deploy for the ~12 h the sweep runs. The holder is
    # cas-sweep-<hostname>-<pid>-<hex>; look the pid up in its cgroup.
    if [ -n "$held" ] && [ -n "$holder" ]; then
      hpid=$(printf '%s' "$holder" | sed -nE "s/^cas-sweep-$(hostname)-([0-9]+)-[0-9a-f]+$/\1/p")
      if [ -z "$hpid" ] || ! grep -q 'platinum-control-plane@' "/proc/$hpid/cgroup" 2>/dev/null; then
        echo "▶ cp-swap: a cas-gc sweep holds the lease ($holder) but not in a CP colour on this box — the swap does not touch it, proceeding"
        held=""
      fi
    fi
    if [ -n "$held" ]; then
      echo "✗ cp-swap: a cas-gc sweep is RUNNING and this swap would kill it."
      echo "    lease: acquired $held"
      echo "    The sweep cannot resume. Killing it discards the whole pass and"
      echo "    defers the fleet's disk reclaim to the next daily run."
      echo "    Deploy anyway (knowingly): PT_ALLOW_SWEEP_INTERRUPT=1 $0"
      exit 1
    fi
  else
    echo "▶ cp-swap: DATABASE_URL unreadable — cannot check for a live sweep, proceeding"
  fi
fi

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

# Warm the incoming colour's public status page before the old one drains: its
# performance section comes from a 10-minute cache that a fresh process loads
# on boot, and a deploy's smoke (and the public page) read it right after the
# swap. Prod 2026-11-04: two deploys failed smoke on `performance: null` until
# the first load landed. Bounded and never fatal: the page still answers.
for i in $(seq 1 30); do
  if curl -s -m2 "http://127.0.0.1:${hp}/" 2>/dev/null | grep -q '"status_warm":true'; then
    echo "✓ $next status page warm (${i}s)"; break
  fi
  [ "$i" = 30 ] && echo "▶ cp-swap: $next status performance not loaded after 30s (the page serves it once it lands)"
  sleep 1
done

# Drain the previous colored instance (if any).
#
# DISABLE as well as stop. `stop` ends the process now; `enable` is what decides
# what comes back at BOOT, and every swap here enables the incoming color
# without ever disabling the outgoing one. On a box that never reboots that is
# invisible — and this one had not rebooted since 2026-06-18. When it finally
# did (2026-08-08, a power-cycle to recover from an OOM-wedged node), BOTH
# colors started: two CPs racing on the same :3000 via SO_REUSEPORT, holding two
# full DB pools (2x16 client connections) against a database that had just been
# raised off a 25-connection ceiling for exactly that reason, and two memory
# footprints on a node that had just been killed for using too much.
if [ -n "$cur" ]; then
  systemctl stop "${UNIT}@${cur}" || true
  systemctl disable "${UNIT}@${cur}" >/dev/null 2>&1 || true
fi
# First-cutover: retire the legacy single-instance unit if it's still running.
if systemctl is-active --quiet "${UNIT}.service" 2>/dev/null; then
  echo "  retiring legacy ${UNIT}.service"
  systemctl disable --now "${UNIT}.service" || true
fi

systemctl enable "${UNIT}@${next}" >/dev/null 2>&1 || true
echo "$next" > "$STATE"
echo "✓ SWAP OK — now serving $next ($want)"
