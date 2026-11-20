#!/usr/bin/env bash
# A roll ships pt-sharedfs so the host agent hands each shared volume over to
# the new client (hosts/host-agent/cmd/host-agent/sharedfs_handover.go):
#   - build-host-binaries.sh builds it, stamped with the roll's version;
#   - deploy-hosts.sh stages it beside PT_SHAREDFS_BIN under another name,
#     runs it there first, and renames it into place only after the agent
#     restart has been gated. Copying over PT_SHAREDFS_BIN in place would let
#     the agent hash a half-written file and try it as a client.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
BUILD="$ROOT/infra/build-host-binaries.sh"
DEPLOY="$ROOT/infra/deploy-hosts.sh"
fail() { echo "deploy-hosts-sharedfs: $*" >&2; exit 1; }

bash -n "$BUILD"
bash -n "$DEPLOY"

grep -q 'go build .*-X main.version=\${VERSION}.* -o /out/pt-sharedfs ./cmd/sharedfs' "$BUILD" \
  || fail 'build-host-binaries.sh does not build pt-sharedfs with the roll version'
grep -Eq '^for binary in .*pt-sharedfs' "$BUILD" || fail 'pt-sharedfs is not moved into dist/'

grep -Fq 'sfs_new=\$(dirname \"\$sfs_bin\")/.pt-sharedfs.new' "$DEPLOY" || fail 'pt-sharedfs is not staged under another name'
grep -Fq 'sudo \"\$sfs_new\" version' "$DEPLOY" || fail 'the staged pt-sharedfs is not run before it is swapped in'
grep -Fq 'sudo mv -f \"\$sfs_new\" \"\$sfs_bin\"' "$DEPLOY" || fail 'pt-sharedfs is not swapped in by rename'
if grep -E 'install [^|]*dist/pt-sharedfs[^|]*(\\"\$sfs_bin\\"|/usr/local/bin/pt-sharedfs)' "$DEPLOY"; then
  fail 'pt-sharedfs is copied over PT_SHAREDFS_BIN in place'
fi

# The swap comes after the (last) agent restart and its gates.
last_restart=$(grep -n 'sudo systemctl restart platinum-host-agent' "$DEPLOY" | tail -1 | cut -d: -f1)
swap=$(grep -nF 'sudo mv -f \"\$sfs_new\" \"\$sfs_bin\"' "$DEPLOY" | cut -d: -f1)
pass=$(grep -n 'GATE PASS: host-agent active' "$DEPLOY" | cut -d: -f1)
[ -n "$last_restart" ] && [ -n "$swap" ] && [ -n "$pass" ] || fail 'could not locate the restart, the swap or the gate pass'
[ "$swap" -gt "$last_restart" ] && [ "$swap" -lt "$pass" ] \
  || fail "the swap (line $swap) must sit after the last agent restart (line $last_restart) and before GATE PASS (line $pass)"

grep -Fq "infra/test/deploy-hosts-sharedfs.test.sh" "$ROOT/.github/workflows/deploy-hosts.yml" \
  || fail 'deploy-hosts.yml does not list this test in its path filter'
echo "deploy-hosts-sharedfs: all checks passed"
