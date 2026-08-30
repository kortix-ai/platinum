#!/usr/bin/env bash
# `no-manifest` used to mean three different things and say which was which
# never. A Development roll burned its whole 15-minute retry window and the log
# read only:
#
#   control-plane-manifest: unavailable:exact-candidate-not-serving
#
# — the legacy line every refusal ends on, with the actual reason
# (`refused:no-manifest`) carrying no detail. Whether ssh could not reach the
# node, or reached it and the active colour served nothing, or served something
# with no version field, was not recoverable from the output.
#
# These drive the real script with a stubbed SSH_BIN, one stub per failure.
set -eu
HERE="$(cd "$(dirname "$0")" && pwd)"
GATE="$HERE/../scripts/verify-control-plane-manifest.sh"
FAILED=0
pass() { echo "  ok   $1"; }
fail() { echo "  FAIL $1"; echo "     $2"; FAILED=1; }

TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
run_gate() { # <ssh-stub-body> -> combined output
  printf '#!/bin/sh\n%s\n' "$1" > "$TMP/ssh"
  chmod +x "$TMP/ssh"
  SSH_BIN="$TMP/ssh" PT_MANIFEST_VERIFY_ATTEMPTS=1 PT_MANIFEST_VERIFY_SLEEP_SECONDS=0 \
  PT_GATE_FETCH=0 \
    bash "$GATE" "dev-cp=ubuntu@10.0.0.1" "git:0123456789ab" 2>&1 || true
}

echo "── control-plane manifest gate: no-manifest is diagnosable"

out="$(run_gate 'exit 255')"
case "$out" in
  *"ssh/curl exited 255"*) pass "an unreachable node reports the ssh exit status" ;;
  *) fail "ssh failure detail" "$(echo "$out" | tail -2 | tr '\n' ' ')" ;;
esac

out="$(run_gate 'exit 0')"
case "$out" in
  *"served an empty body on its private health port"*) pass "a reachable node serving nothing says so" ;;
  *) fail "empty body detail" "$(echo "$out" | tail -2 | tr '\n' ' ')" ;;
esac

out="$(run_gate 'echo "{\"status\":\"ok\"}"; exit 0')"
case "$out" in
  *"carrying neither sourceVersion nor version"*) pass "a versionless body reports its size" ;;
  *) fail "unparseable detail" "$(echo "$out" | tail -2 | tr '\n' ' ')" ;;
esac

# The contract the header states: the CP target is never printed.
out="$(run_gate 'exit 255')"
case "$out" in
  *ubuntu@10.0.0.1*) fail "target leak" "the gate printed the CP target" ;;
  *) pass "the CP target is still never printed" ;;
esac

exit $FAILED
