#!/usr/bin/env bash
# Verify that the active control-plane listener is serving the exact candidate
# before any host is mutated.  Branch state and /etc/platinum.env are not
# deployment evidence; the active colour's root manifest is.
set -euo pipefail

CP_TARGET="${1:?usage: verify-control-plane-manifest.sh <cp-target> <git:sha>}"
EXPECTED_VERSION="${2:?usage: verify-control-plane-manifest.sh <cp-target> <git:sha>}"
SSH_BIN="${SSH_BIN:-ssh}"
ATTEMPTS="${PT_MANIFEST_VERIFY_ATTEMPTS:-20}"
SLEEP_SECONDS="${PT_MANIFEST_VERIFY_SLEEP_SECONDS:-2}"

[[ "$EXPECTED_VERSION" =~ ^git:[0-9a-f]{12}$ ]] || {
  echo "control-plane-manifest: unavailable:invalid-candidate-version" >&2
  exit 64
}
[[ "$ATTEMPTS" =~ ^[1-9][0-9]*$ && "$SLEEP_SECONDS" =~ ^[0-9]+$ ]] || {
  echo "control-plane-manifest: unavailable:invalid-retry-policy" >&2
  exit 64
}

# The command reads the active local listener.  It never prints the CP target,
# database URL, or a storage coordinate; only the candidate version is compared.
remote='c=$(cat /etc/platinum/cp-active 2>/dev/null || true); [ "$c" = blue ] && hp=3001 || hp=3002; curl -fsS -m 5 "http://127.0.0.1:$hp/"'
for attempt in $(seq 1 "$ATTEMPTS"); do
  manifest="$($SSH_BIN -o BatchMode=yes -o ConnectTimeout=15 "$CP_TARGET" "$remote" 2>/dev/null || true)"
  seen="$(printf '%s' "$manifest" | sed -n 's/.*"sourceVersion":"\(git:[0-9a-f]\{12\}\)".*/\1/p' | head -1)"
  if [ "$seen" = "$EXPECTED_VERSION" ]; then
    echo "control-plane-manifest: ready"
    exit 0
  fi
  [ "$attempt" -lt "$ATTEMPTS" ] && sleep "$SLEEP_SECONDS"
done
echo "control-plane-manifest: unavailable:exact-candidate-not-serving" >&2
exit 1
