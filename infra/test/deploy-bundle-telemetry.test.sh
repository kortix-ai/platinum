#!/usr/bin/env bash
# The telemetry store is optional, and never worth a deploy. This takes what deploy-bundle.sh really sends to a
# control-plane box (a stub ssh keeps each session's text) and runs its telemetry parts against a scratch /etc:
#
#   1. a box without a store: not a word, not a command;
#   2. a box with one: the schema step runs once, before the swap, and no login is in a command line;
#   3. a step that fails, or cannot start: the session goes on and says so;
#   4. the process: installed and restarted after the swap where a store is written to, with the few settings it needs,
#      removed where it was, and neither can fail the deploy;
#   5. a systemd that never answers: the step is over in its time.
# systemd is a stand-in here: that the unit starts, stays within its limits and is not started again without its program
# is not shown by this test.
set -euo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
fail() { echo "FAIL: $1"; [ -f "$TMP/out" ] && sed 's/^/    /' "$TMP/out"; exit 1; }

mkdir -p "$TMP/repo/infra" "$TMP/repo/dist" "$TMP/bin" "$TMP/etc/platinum" "$TMP/sessions"
cp "$root/infra/deploy-bundle.sh" "$root/infra/cp-tree.sh" "$TMP/repo/infra/"
for b in host-agent invm-agent pt-ka; do printf 'stub\n' > "$TMP/repo/dist/$b"; done
cat > "$TMP/bin/ssh" <<'STUB'
#!/usr/bin/env bash
case "$*" in *"sudo -n bash -s"*) ;; *) exit 0 ;; esac
n=$(ls "$SESSIONS" | wc -l); cat > "$SESSIONS/$(printf %02d "$n")"
STUB
printf '#!/usr/bin/env bash\nexit 0\n' > "$TMP/bin/rsync"
printf '#!/usr/bin/env bash\nexit 0\n' > "$TMP/bin/curl"
cat > "$TMP/bin/systemd-run" <<'STUB'
#!/usr/bin/env bash
printf '%s\n' "$*" >> "$CALLS"
exit "$(cat "$RC" 2>/dev/null || echo 0)"
STUB
# macOS has no timeout(1): there the bound is only asserted in the text, and part 5 is left out.
timeout=yes
command -v timeout >/dev/null || { timeout=; printf '#!/usr/bin/env bash\nwhile [ "${1#-}" != "$1" ]; do shift; done\nshift\nexec "$@"\n' > "$TMP/bin/timeout"; }
chmod +x "$TMP/bin/"*
export PATH="$TMP/bin:$PATH" SESSIONS="$TMP/sessions" CALLS="$TMP/calls" RC="$TMP/rc"

PT_NO_BUILD=1 bash "$TMP/repo/infra/deploy-bundle.sh" cp-1 > "$TMP/deploy.out" 2>&1 || { cat "$TMP/deploy.out"; fail "the stubbed deploy failed"; }
migrate="$(grep -l 'applying DB migrations (expand-only)' "$SESSIONS"/*)"
swap="$(grep -l 'cp-swap.sh; then' "$SESSIONS"/*)"
[ "$(basename "$migrate")" \< "$(basename "$swap")" ] || fail "the schema step must come before the swap"

# The step, as the box gets it, with /etc in the scratch directory.
sed -n '/^# The telemetry store.s schema/,$p' "$migrate" | sed "s#/etc/platinum#$TMP/etc/platinum#g" > "$TMP/step"
grep -q 'timeout 120 systemd-run' "$TMP/step" || fail "the schema step is not there, or not bounded"
step() { : > "$CALLS"; { echo 'set -euo pipefail'; cat "$TMP/step"; echo 'echo went-on'; } | bash > "$TMP/out" 2>&1 || fail "the schema step ended the session"; }

echo "== 1. no store: silent =="
for env in none empty blank; do
  rm -f "$TMP/etc/platinum/migrate.env"
  case "$env" in empty) : > "$TMP/etc/platinum/migrate.env" ;; blank) printf 'PT_MIGRATE_DATABASE_URL=postgres://x\nPT_TELEMETRY_OWNER_URL=""\n' > "$TMP/etc/platinum/migrate.env" ;; esac
  step
  [ "$(cat "$TMP/out")" = went-on ] || fail "a box without a store ($env) printed something"
  [ ! -s "$CALLS" ] || fail "a box without a store ($env) ran a command"
done

echo "== 2. a store: one bounded run, no login on a command line =="
printf 'PT_TELEMETRY_OWNER_URL="https://owner:s3cret@store:8443/telemetry"\n' > "$TMP/etc/platinum/migrate.env"
step
[ "$(wc -l < "$CALLS")" -eq 1 ] || fail "expected one run"
grep -q 'bun scripts/telemetry-migrate.ts' "$CALLS" || fail "it does not run the schema script"
grep -q "EnvironmentFile=$TMP/etc/platinum/migrate.env" "$CALLS" || fail "the owner login does not come from migrate.env"
grep -q 's3cret' "$CALLS" "$TMP/out" && fail "a login is on a command line or in the output"
grep -rq 'PT_TELEMETRY_OWNER_URL' "$root/infra/systemd" && fail "a service is given the owner login"

echo "== 3. a step that fails never fails the deploy =="
echo 1 > "$RC"; step
grep -q 'WARNING: the telemetry store.s schema step failed' "$TMP/out" || fail "a failed step was not said"
grep -q went-on "$TMP/out" || fail "a failed step stopped the session"

echo "== 4. the telemetry process follows the write URL =="
mkdir -p "$TMP/etc/systemd/system"
unit="$TMP/etc/systemd/system/platinum-telemetry.service"
sed -n '/^# The telemetry process, only where/,$p' "$swap" | sed "s#/etc/platinum#$TMP/etc/platinum#g; s#/etc/systemd#$TMP/etc/systemd#g; s#/opt/platinum#$root#g" > "$TMP/step"
[ "$(grep -c 'timeout --kill-after=5 60 bash -c' "$TMP/step")" -eq 2 ] && ! grep -v 'timeout\|^#' "$TMP/step" | grep -q systemctl || fail "a systemctl of the step is not bounded"
grep -q 'systemctl restart platinum-telemetry.service' "$TMP/step" || fail "the process is not restarted after the swap"
cat > "$TMP/bin/systemctl" <<'STUB'
#!/usr/bin/env bash
printf '%s\n' "$*" >> "$CALLS"
exit "$(cat "$RC" 2>/dev/null || echo 0)"
STUB
chmod +x "$TMP/bin/systemctl"
echo 0 > "$RC"
printf 'A=1\nPT_TELEMETRY_WRITE_URL=""\n' > "$TMP/etc/platinum.env"; step
[ "$(cat "$TMP/out")" = went-on ] && [ ! -s "$CALLS" ] || fail "a box without a store touched the process"
mine="$TMP/etc/platinum/telemetry.env"
printf 'DATABASE_URL="postgres://x"\nADMIN_TOKEN=x\nPT_TELEMETRY_READ_URL="https://r"\nPT_TELEMETRY_WRITE_URL=""\nPT_SENTRY_DSN="https://dsn"\nPT_SOURCE_VERSION=git:1\nXPT_ENV=x\nPT_VSOCK_PROXY_TOKEN=t\nPT_VSOCK_PROXY_CA=/ca\nPT_VSOCK_PROXY_PORT=1\n' > "$TMP/etc/platinum.env"
printf 'PT_REGION=eu\nPT_TELEMETRY_WRITE_URL="https://writer:s3cret@store:8443/telemetry"\n' > "$TMP/etc/platinum/node.env"; step
[ "$(cut -d= -f1 "$mine" | tr '\n' ' ')" = 'PT_TELEMETRY_WRITE_URL PT_SENTRY_DSN PT_SOURCE_VERSION PT_VSOCK_PROXY_TOKEN PT_VSOCK_PROXY_CA PT_REGION PT_TELEMETRY_WRITE_URL ' ] || fail "the process got other settings than it needs: $(cut -d= -f1 "$mine" | tr '\n' ' ')"
[ "$(tail -1 "$mine")" = 'PT_TELEMETRY_WRITE_URL="https://writer:s3cret@store:8443/telemetry"' ] || fail "node.env must win, as it is written there"
[ "$(ls -l "$mine" | cut -c1-10)" = -rw------- ] || fail "others can read its settings"
[ "$(grep '^EnvironmentFile=' "$unit")" = 'EnvironmentFile=-/etc/platinum/telemetry.env' ] || fail "the unit reads other files than its own"
[ -f "$unit" ] && grep -q 'restart platinum-telemetry.service' "$CALLS" || fail "a box with a store did not get the process"
grep -q 's3cret' "$CALLS" "$TMP/out" && fail "a login is on a command line or in the output"
echo 1 > "$RC"; step
grep -q 'WARNING: the telemetry process did not restart' "$TMP/out" || fail "a failed restart was not said"
echo 0 > "$RC"; printf 'PT_TELEMETRY_WRITE_URL=\n' > "$TMP/etc/platinum/node.env"
printf 'PT_TELEMETRY_WRITE_URL="https://writer:s3cret@store:8443/telemetry"\n' > "$TMP/etc/platinum.env"; step
[ ! -e "$unit" ] && [ ! -e "$mine" ] && grep -q 'disable --now platinum-telemetry.service' "$CALLS" || fail "an empty line in node.env must win and remove the process"
step; [ ! -s "$CALLS" ] || fail "a box without a store touched the process"

if [ -n "$timeout" ]; then
  echo "== 5. a systemd that never answers =="
  printf '#!/usr/bin/env bash\nexec sleep 100\n' > "$TMP/bin/systemctl"
  sed 's/--kill-after=5 60 /--kill-after=1 1 /' "$TMP/step" > "$TMP/step.short"; mv "$TMP/step.short" "$TMP/step"
  printf 'PT_TELEMETRY_WRITE_URL="https://writer:s3cret@store:8443/telemetry"\n' > "$TMP/etc/platinum/node.env"
  t=$SECONDS; step
  grep -q 'WARNING: the telemetry process did not restart' "$TMP/out" && [ $((SECONDS - t)) -lt 10 ] || fail "a restart that hangs held the deploy"
  : > "$TMP/etc/platinum/node.env"; : > "$TMP/etc/platinum.env"; t=$SECONDS; step
  grep -q 'WARNING: the telemetry process could not be removed' "$TMP/out" && [ $((SECONDS - t)) -lt 10 ] || fail "a removal that hangs held the deploy"
fi

echo "deploy-bundle-telemetry: pass"
