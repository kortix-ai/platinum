#!/bin/bash
# WHERE AN APP'S TRACES GO IS THE APP'S TO SAY.
#
# The platform gives the VM of an app PT_APP_OTEL: the settings with which its
# OpenTelemetry SDK, if it has one, sends its traces to us (apps/api/src/apps/
# traceVars.ts). pt-init (template-from-docker.sh) exports them only when
# neither the image's ENV nor the app's variables have a setting of an exporter:
# the SDK's variable for traces wins over the general one, so an app that sends
# to a collector of its own would stop doing that without a word.
# This runs the block exactly as the script embeds it, under each shell an image
# may have as /bin/sh.
set -u
cd "$(dirname "$0")/.."
fail=0
pass() { echo "  PASS $*"; }
bad() { echo "  FAIL $*"; fail=1; }
SCRIPT=${PT_INIT_SCRIPT:-scripts/template-from-docker.sh}
WORK=$(mktemp -d); trap 'rm -rf "$WORK"' EXIT
sed -n '/^# >>> pt-app-otel$/,/^# <<< pt-app-otel$/p' "$SCRIPT" > "$WORK/block.sh"
grep -q 'PT_APP_OTEL' "$WORK/block.sh" || { echo "  FAIL $SCRIPT has no pt-app-otel block"; exit 1; }
[ "$(grep -n '_pt_export_env_file /etc/environment$' "$SCRIPT" | head -1 | cut -d: -f1)" -lt "$(grep -n '^# >>> pt-app-otel$' "$SCRIPT" | cut -d: -f1)" ] \
  && pass "it comes after the image's ENV and the app's variables" || bad "it looks before those are set"

URL=https://api.example.test/v1/otlp/v1/traces
OURS="OTEL_EXPORTER_OTLP_TRACES_ENDPOINT=$URL OTEL_EXPORTER_OTLP_TRACES_HEADERS=x-platinum-trace-token=made_up OTEL_EXPORTER_OTLP_TRACES_PROTOCOL=http/protobuf"
shells=()
for s in dash sh 'bash --posix' 'busybox sh'; do command -v "${s%% *}" >/dev/null 2>&1 && shells+=("$s"); done
[ "${#shells[@]}" -gt 0 ] || bad "no POSIX shell found"
# after <shell> KEY=VALUE...: what of OTEL_ and PT_APP_OTEL is set once it ran, and that the shell still runs.
after() { local s=$1; shift; env -i PATH="$PATH" "$@" $s -c 'set -u; . "$0"; env; echo ALIVE' "$WORK/block.sh" 2>&1 | grep -E '^(OTEL_|PT_APP_OTEL|ALIVE|.*(not found|error|parameter))' | LC_ALL=C sort | tr '\n' '|'; }
want() { local name=$1 s=$2 exp=$3; shift 3; local got; got=$(after "$s" "$@"); [ "$got" = "$exp" ] && pass "$s: $name" || bad "$s: $name: $got (want $exp)"; }
ALL="ALIVE|$(printf '%s\n' $OURS | LC_ALL=C sort | tr '\n' '|')"

for s in "${shells[@]}"; do
  want "an app that says nothing sends its traces to us" "$s" "$ALL" PT_APP_OTEL="$OURS"
  want "its name for itself changes nothing" "$s" "${ALL}OTEL_SERVICE_NAME=shop|" PT_APP_OTEL="$OURS" OTEL_SERVICE_NAME=shop
  for own in OTEL_EXPORTER_OTLP_ENDPOINT=http://theirs:4318 OTEL_EXPORTER_OTLP_HEADERS=k=v OTEL_EXPORTER_OTLP_PROTOCOL=grpc OTEL_EXPORTER_OTLP_TRACES_ENDPOINT=http://theirs:4318 \
    OTEL_TRACES_EXPORTER=none OTEL_SDK_DISABLED=true OTEL_CONFIG_FILE=/otel.yaml OTEL_EXPERIMENTAL_CONFIG_FILE=/otel.yaml; do
    want "${own%%=*} of its own: that and nothing of ours" "$s" "ALIVE|$own|" PT_APP_OTEL="$OURS" "$own"
  done
  want "without a place for traces nothing is set" "$s" "ALIVE|"
  # Its owner can set it too. Nothing but settings of the SDK come of it, and pt-init, PID 1, goes on.
  want "words that are no setting of the SDK are left" "$s" "ALIVE|OTEL_A=1|" PT_APP_OTEL='1BAD=x PATH=/nowhere OTEL_B-C=x OTEL_D OTEL_$(touch pwned)=x OTEL_A=1'
done
[ "$fail" = 0 ] && echo "pt-init-app-otel: all passed" || exit 1
