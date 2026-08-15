#!/usr/bin/env bash
set -euo pipefail

ROOT=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../.." && pwd -P)

grep -q 'BUN_1_3_14_SHA256=' "$ROOT/infra/scripts/install-host-bun.sh"
grep -q 'sha256sum --check --status' "$ROOT/infra/scripts/install-host-bun.sh"
! grep -q 'https://bun.sh/install' "$ROOT/infra/01-bootstrap.sh"

grep -q 'CH_SHA256=' "$ROOT/infra/scripts/scaleway-gpu-host-install.sh"
grep -q 'CH_REMOTE_SHA256=' "$ROOT/infra/scripts/scaleway-gpu-host-install.sh"
grep -q -- '--token-stdin' "$ROOT/infra/scripts/scaleway-gpu-host-install.sh"

! grep -Eq 'bootstrap_token=\$HTOK|bootstrap_token=\$\{HTOK\}|echo .*HTOK' \
  "$ROOT/infra/scripts/scaleway-gpu-provision.sh"
grep -q 'umask 077' "$ROOT/infra/scripts/scaleway-gpu-provision.sh"
