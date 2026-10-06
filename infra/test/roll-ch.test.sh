#!/usr/bin/env bash
# infra/ch/roll-ch.sh is the only thing between a fleet roll and a host's
# hypervisor. It must refuse a binary that is not the pin and a downgrade, and
# leave the host untouched when it refuses.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
ROLL="$ROOT/infra/ch/roll-ch.sh"
command -v sha256sum >/dev/null || { echo "roll-ch: skip (no sha256sum)"; exit 0; }

T="$(mktemp -d)"; trap 'rm -rf "$T"' EXIT
export PT_CH_DEST="$T/bin/cloud-hypervisor" PT_CH_RECORD="$T/builds/ch.installed" PT_CH_CACHE="$T/builds/cloud-hypervisor-patched"
mkdir -p "$T/bin"
fake() { printf '#!/bin/sh\necho "cloud-hypervisor v%s"\n# %s\n' "$1" "$2" > "$3"; chmod +x "$3"; }
pin() { printf 'CH_BUILD=%s\nCH_SHA256=%s\nCH_UPSTREAM=%s\n' "$1" "$(sha256sum "$2" | cut -d' ' -f1)" "$3" > "$T/pin"; }
fail() { echo "FAIL: $*" >&2; exit 1; }

fake 52.0.0 old "$PT_CH_DEST"            # a host built before pinning: no record
fake 52.0.0 build-2 "$T/b2"
fake 52.0.0 build-1 "$T/b1"

# A staged binary that is not the pinned one is refused, nothing changes.
pin 2 "$T/b2" 52.0.0
before="$(sha256sum "$PT_CH_DEST")"
bash "$ROLL" "$T/b1" "$T/pin" 2>/dev/null && fail "accepted a binary whose sha256 is not the pin"
[ "$(sha256sum "$PT_CH_DEST")" = "$before" ] || fail "a refused roll changed the binary"

# An unrecorded host takes the pin; the old binary is kept as .prev.
out="$(bash "$ROLL" "$T/b2" "$T/pin")"
cmp -s "$PT_CH_DEST" "$T/b2" || fail "pin not installed"
cmp -s "$PT_CH_DEST.prev" <(printf '#!/bin/sh\necho "cloud-hypervisor v52.0.0"\n# old\n') || fail "previous binary not kept"
case "$out" in "CH: build=2 sha256="*"version=52.0.0 (installed"*) ;; *) fail "report: $out" ;; esac
grep -qx CH_BUILD=2 "$PT_CH_RECORD" || fail "no install record"

# Re-running is a no-op.
case "$(bash "$ROLL" "$T/b2" "$T/pin")" in *"(already current)") ;; *) fail "re-run not idempotent" ;; esac

# A lower build is a downgrade: refused, binary and record untouched.
pin 1 "$T/b1" 52.0.0
bash "$ROLL" "$T/b1" "$T/pin" 2>"$T/err" && fail "accepted a downgrade"
grep -q 'Refusing to downgrade' "$T/err" || fail "downgrade refused for the wrong reason: $(cat "$T/err")"
cmp -s "$PT_CH_DEST" "$T/b2" || fail "a refused downgrade changed the binary"

# A binary reporting another upstream release than the pin declares is refused.
fake 53.0.0 build-3 "$T/b3"
pin 3 "$T/b3" 52.0.0
bash "$ROLL" "$T/b3" "$T/pin" 2>/dev/null && fail "accepted a binary whose version contradicts the pin"
cmp -s "$PT_CH_DEST" "$T/b2" || fail "a refused version mismatch changed the binary"

echo "roll-ch: pass"
