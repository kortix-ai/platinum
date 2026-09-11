#!/usr/bin/env bash
# Read only the non-secret formatted filesystem UUID for app-rig's simulated
# host receipts. The database and bucket configuration never leave client-a.
set -euo pipefail

readonly PROJECT='pt-juicefs-rig-20260828'
ROOT=$(CDPATH= cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)
STATE="$ROOT/.state"
# shellcheck source=lib.sh
source "$ROOT/lib.sh"

die() { echo "juicefs-rig filesystem UUID: $*" >&2; exit 64; }
[[ "$ROOT" == */infra/test/juicefs-rig ]] || die 'refusing to run outside infra/test/juicefs-rig'
[[ -f "$STATE/rig-id" && ! -L "$STATE/rig-id" && "$(<"$STATE/rig-id")" == "$PROJECT" ]] || die 'fixed rig state marker is absent or mismatched'
[[ -f "$STATE/compose.env" && ! -L "$STATE/compose.env" ]] || die 'private rig configuration is absent'
juicefs_rig_require_mode "$STATE/compose.env" 600 || die 'private rig configuration mode is unsafe'

compose() { juicefs_rig_compose --project-name "$PROJECT" --project-directory "$ROOT" -f "$ROOT/compose.yaml" "$@"; }
uuid=$(compose exec -T client-a sh -eu -c '. /run/juicefs-meta.env; export META_PASSWORD; juicefs config "$JFS_META_URL" | jq -er ".UUID | strings | ascii_downcase | select(test(\"^[0-9a-f-]{8,128}$\"))"')
[[ "$uuid" =~ ^[0-9a-f-]{8,128}$ ]] || die 'formatted filesystem identity is invalid'
printf '%s\n' "$uuid"
