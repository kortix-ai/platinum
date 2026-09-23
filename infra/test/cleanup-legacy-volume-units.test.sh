#!/usr/bin/env bash
# The legacy volume cleanup stops live host units, so it must be opt-in, and
# when it runs it must be idempotent and never fail a roll.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
SCRIPT="$ROOT/infra/scripts/cleanup-legacy-volume-units.sh"
DEPLOY="$ROOT/infra/deploy-hosts.sh"

bash -n "$SCRIPT"
bash -n "$DEPLOY"

TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
LOG="$TMP/calls"

# Fake systemctl: lists whatever $TMP/units holds, logs every mutation, and
# refuses to stop anything named in $TMP/stuck.
cat > "$TMP/systemctl" <<FAKE
#!/usr/bin/env bash
case "\$1" in
  list-units) [ -f "$TMP/units" ] && sed 's/\$/ loaded active running x/' "$TMP/units"; exit 0 ;;
  list-unit-files) [ -f "$TMP/unit-files" ] && sed 's/\$/ enabled enabled/' "$TMP/unit-files"; exit 0 ;;
  stop) echo "stop \$2" >> "$LOG"; if grep -qx "\$2" "$TMP/stuck" 2>/dev/null; then exit 1; fi; exit 0 ;;
  *) echo "\$1 \$2" >> "$LOG"; exit 0 ;;
esac
FAKE
chmod +x "$TMP/systemctl"
export SYSTEMCTL="$TMP/systemctl"

# --- a host that never ran a retired stack: no-op, exit 0 -------------------
: > "$LOG"
bash "$SCRIPT" >/dev/null
[ ! -s "$LOG" ] || { echo "cleanup mutated a host with no legacy units:"; cat "$LOG"; exit 1; } >&2

# --- a host with legacy units: timers first, scopes never disabled ----------
printf '%s\n' platinum-juicefs-mount.service platinum-juicefs-health.timer pt-svrclone-abc-1.scope platinum-storage-agent.service > "$TMP/units"
printf '%s\n' platinum-juicefs-health.timer platinum-juicefs-mount.service platinum-storage-enroll.service > "$TMP/unit-files"
echo platinum-juicefs-mount.service > "$TMP/stuck"
: > "$LOG"
bash "$SCRIPT" >/dev/null 2>&1 || { echo "a unit that would not stop failed the cleanup" >&2; exit 1; }
first_stop="$(grep -m1 '^stop ' "$LOG")"
[ "$first_stop" = "stop platinum-juicefs-health.timer" ] || { echo "timer was not stopped first: $first_stop" >&2; exit 1; }
for u in platinum-juicefs-mount.service pt-svrclone-abc-1.scope platinum-storage-agent.service platinum-storage-enroll.service; do
  grep -qx "stop $u" "$LOG" || { echo "$u was not stopped" >&2; exit 1; }
done
grep -qx 'disable platinum-juicefs-health.timer' "$LOG" || { echo 'timer was not disabled' >&2; exit 1; }
grep -qx 'disable platinum-storage-agent.service' "$LOG" || { echo 'service was not disabled' >&2; exit 1; }
if grep -q '^disable pt-sv' "$LOG"; then echo 'a transient scope was disabled' >&2; exit 1; fi
[ "$(grep -c '^stop platinum-juicefs-health.timer$' "$LOG")" -eq 1 ] || { echo 'a unit listed twice was stopped twice' >&2; exit 1; }

# --- only these families are ever touched -----------------------------------
if grep -Eq '^(stop|disable) platinum-(host-agent|cache-agent|edge-proxy)' "$LOG"; then
  echo 'cleanup touched a live platform unit' >&2; exit 1
fi

# --- deploy-hosts runs it only behind the explicit gate ---------------------
grep -Fq 'LEGACY_VOLUME_CLEANUP="${PT_LEGACY_VOLUME_CLEANUP:-0}"' "$DEPLOY" || {
  echo 'deploy-hosts no longer defaults the legacy cleanup to off' >&2; exit 1; }
gate_line="$(grep -n 'legacy_volume_cleanup\\" = 1 ]; then' "$DEPLOY" | head -1 | cut -d: -f1)"
call_line="$(grep -n 'cleanup-legacy-volume-units.sh' "$DEPLOY" | head -1 | cut -d: -f1)"
[ -n "$gate_line" ] && [ -n "$call_line" ] && [ "$call_line" -gt "$gate_line" ] && [ "$((call_line - gate_line))" -le 4 ] || {
  echo 'deploy-hosts runs the legacy cleanup outside its PT_LEGACY_VOLUME_CLEANUP=1 gate' >&2; exit 1; }
out="$(PT_LEGACY_VOLUME_CLEANUP=yes bash "$DEPLOY" nohost 2>&1 || true)"
printf '%s\n' "$out" | grep -Fq 'PT_LEGACY_VOLUME_CLEANUP must be 0 or 1' || {
  echo 'deploy-hosts accepted a non-boolean PT_LEGACY_VOLUME_CLEANUP' >&2; exit 1; }

echo "ok   legacy volume unit cleanup is opt-in, idempotent and non-fatal"
