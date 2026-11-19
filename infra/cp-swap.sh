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

# The paths are overridable ONLY so infra/test/cp-swap.test.sh can run this
# script against stub systemctl/curl; nothing on a box sets them.
ETC="${PT_CP_SWAP_ETC:-/etc/platinum}"
ENV_FILE="${PT_CP_SWAP_ENV:-/etc/platinum.env}"
LOCK="${PT_CP_SWAP_LOCK:-/run/platinum-cp-swap.lock}"
STATE="$ETC/cp-active"
# Written by infra/cp-tree.sh while /opt/platinum holds a deploy's tree that no
# colour has passed the gate on yet (see "UNPROVEN TREE" below).
PENDING="$ETC/cp-tree-pending"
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
exec 9>"$LOCK"
if ! flock -w 300 9; then
  echo "✗ cp-swap: another swap has been running for >300s — refusing to race it"
  exit 1
fi

mkdir -p "$ETC"
[ -f "$ETC/cp-blue.env" ]  || echo 'PT_HEALTH_PORT=3001' > "$ETC/cp-blue.env"
[ -f "$ETC/cp-green.env" ] || echo 'PT_HEALTH_PORT=3002' > "$ETC/cp-green.env"

# UNPROVEN TREE. deploy-bundle.sh rsyncs a new tree into /opt/platinum BEFORE
# its swap, and both colours run from that one tree. Until a colour passes the
# gate on it, starting a colour here boots code nobody has proven, under
# whatever PT_SOURCE_VERSION the env file holds — after a failed deploy that is
# the OLD version, so the gate below would pass the new code as the old one.
# Only the deploy that staged the tree swaps onto it, and says so with
# PT_SWAP_STAGED_TREE=1. A memory self-heal or an operator restart refuses, and
# the colour that is serving keeps serving.
if [ -e "$PENDING" ] && [ "${PT_SWAP_STAGED_TREE:-0}" != 1 ]; then
  echo "✗ cp-swap: /opt/platinum holds a deploy's tree ($(cat "$PENDING" 2>/dev/null || echo '?')) that no colour has passed the gate on."
  echo "    Starting a colour now would boot that code under the running label. Refusing; nothing was touched."
  echo "    Re-run the deploy, or put the proven tree back: sudo bash /opt/platinum/infra/cp-tree.sh restore"
  exit 1
fi

# WHICH COLOUR IS SERVING: what systemd runs, not only what the file says.
#
# This used to trust $STATE alone, anything but "blue" meaning "start blue".
# With the file missing or garbled while blue served, next=blue: `systemctl
# start` on a running unit is a no-op, the gate then probed the OLD blue for the
# NEW version, failed, and the gate-fail path stopped blue — the only colour
# serving — while the log said "keeping current". The units are the truth; the
# file only breaks the tie when neither colour runs.
is_up() { systemctl is-active --quiet "${UNIT}@$1" 2>/dev/null; }
recorded=$(cat "$STATE" 2>/dev/null || echo "")
up=""
for c in blue green; do if is_up "$c"; then up="${up:+$up }$c"; fi; done
case "$up" in
  blue|green)
    cur="$up"
    if [ "$recorded" != "$cur" ]; then
      echo "▶ cp-swap: $STATE reads '${recorded:-<none>}' but $cur is the colour running — draining $cur"
    fi ;;
  "")
    # Nothing coloured runs: the first cut-over from the legacy unit, or a box
    # whose control plane is down. Nothing coloured to drain either way.
    cur="" ;;
  *)
    # Both up: a swap that died between its start and its drain, or a boot with
    # both enabled. Either may be the one serving what the lane expects, and a
    # gate cannot start new code into a unit that is already running.
    echo "✗ cp-swap: blue AND green are both running; cannot tell which one to keep."
    echo "    $STATE reads '${recorded:-<none>}'. Stop and disable the stray colour first"
    echo "    (systemctl disable --now ${UNIT}@<colour>), then re-run. Nothing was touched."
    exit 1 ;;
esac
case "$cur" in
  blue) next=green ;;
  *)    next=blue  ;;            # nothing coloured running (first run), or green -> blue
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
  local f="$ETC/cp-$1.env" p=""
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
want=$(grep -oE '^PT_SOURCE_VERSION=.*' "$ENV_FILE" | head -1 | cut -d= -f2- || true)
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
  db=$(grep -oE '^DATABASE_URL=.*' "$ENV_FILE" 2>/dev/null | head -1 | cut -d= -f2- | tr -d '"' || true)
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

# Never start into — and so never stop on a gate failure — a colour that was
# running before this swap began. The derivation above makes that impossible;
# this keeps it so if that block is ever edited.
if is_up "$next"; then
  echo "✗ cp-swap: $next is already running and may be the colour serving. Refusing; nothing was touched."
  exit 1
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
# The tree on disk is the proven one from here: any later failure in this
# script leaves $next serving from it, so there is nothing to put back.
rm -f "$PENDING"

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
#
# ENABLE AND RECORD THE INCOMING COLOUR FIRST. This used to disable the old
# colour and only then enable the new one, so a swap killed in between (an SSH
# drop, a kill) left NO colour enabled: the running one served until the next
# reboot, and then nothing started. Now a crash at any line below leaves $next,
# which is serving, enabled for boot and named in $STATE (at worst the old
# colour stays enabled too, which the "both running" refusal above reports).
enabled=1
if ! systemctl enable "${UNIT}@${next}" >/dev/null 2>&1; then
  # Then the outgoing colour stays enabled, so something still starts at boot.
  echo "WARNING: cp-swap: could not enable ${UNIT}@${next}; ${cur:-the legacy unit} stays enabled for boot"
  enabled=0
fi
echo "$next" > "$STATE"
if [ -n "$cur" ]; then
  systemctl stop "${UNIT}@${cur}" || true
  if [ "$enabled" = 1 ]; then systemctl disable "${UNIT}@${cur}" >/dev/null 2>&1 || true; fi
fi
# First-cutover: retire the legacy single-instance unit if it's still running.
if systemctl is-active --quiet "${UNIT}.service" 2>/dev/null; then
  echo "  retiring legacy ${UNIT}.service"
  if [ "$enabled" = 1 ]; then systemctl disable --now "${UNIT}.service" || true; else systemctl stop "${UNIT}.service" || true; fi
fi

echo "✓ SWAP OK — now serving $next ($want)"
# The pre-deploy snapshot (infra/cp-tree.sh) is not needed once a colour is
# proven on the new tree; dropped so its old binaries do not hold disk.
[ -e "$PENDING" ] || rm -rf "${PT_CP_TREE_PREV:-/opt/platinum.prev}" || true
