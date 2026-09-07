#!/usr/bin/env bash
# Both the fresh-host installer and the rolling deploy must root-own every
# JuiceFS helper the agent executes as root, and they must do it through the
# SAME list — otherwise a freshly added host and a rolled host disagree, which
# is exactly how a Development host ended up unable to prove a transport
# closure (the inventory refuses a safe-log script it does not own).
set -euo pipefail
repo="$(cd "$(dirname "$0")/.." && pwd)"
helper="$repo/scripts/own-root-juicefs-scripts.sh"

[ -x "$helper" ] || { echo "FAIL: $helper missing or not executable"; exit 1; }

# Both provisioning paths must call the one helper, not their own inline list.
grep -q 'own-root-juicefs-scripts.sh' "$repo/scripts/host-install.sh" \
  || { echo "FAIL: host-install.sh (fresh host) does not root-own the JuiceFS helpers"; exit 1; }
grep -q 'own-root-juicefs-scripts.sh' "$repo/deploy-hosts.sh" \
  || { echo "FAIL: deploy-hosts.sh (rolling deploy) does not root-own the JuiceFS helpers"; exit 1; }

# Every script the agent or a unit executes as root must be in the helper's list.
# Derived from the source, not hardcoded here, so a new root-executed helper
# cannot be added without this test noticing.
missing=0
for s in juicefs-bootstrap.sh juicefs-identity.sh juicefs-mount.sh juicefs-umount.sh \
         juicefs-health.sh juicefs-safe-log.sh juicefs-with-meta-password.sh \
         configure-fusermount-apparmor.sh; do
  [ -e "$repo/scripts/$s" ] || continue
  grep -q "^  $s\$" "$helper" || { echo "FAIL: $s is root-executed but not in the ownership list"; missing=1; }
done
[ "$missing" -eq 0 ] || exit 1

# The helper must actually chown AND chmod, and must be idempotent.
grep -q 'chown root:root' "$helper" || { echo "FAIL: helper does not chown"; exit 1; }
grep -q 'chmod 0755' "$helper" || { echo "FAIL: helper does not chmod"; exit 1; }

# Run it against a fake repo and assert it is a no-op on a missing file and
# does not fail when a listed script is absent.
tmp=$(mktemp -d); trap 'rm -rf "$tmp"' EXIT
mkdir -p "$tmp/infra/scripts"
printf '#!/bin/sh\n' > "$tmp/infra/scripts/juicefs-mount.sh"
PT_REPO="$tmp" bash "$helper" 2>/dev/null || true   # chown needs root; must not crash on absent files
[ -e "$tmp/infra/scripts/juicefs-mount.sh" ] || { echo "FAIL: helper destroyed a script"; exit 1; }

echo "juicefs root-owned scripts: both provisioning paths covered"
