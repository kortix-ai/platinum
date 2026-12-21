#!/usr/bin/env bash
# The DR backup tool's (infra/dr) unit tests: copy rules, decisions, age record, formats and
# run-file sealing. Pure and offline (no S3, no Postgres). The MinIO and Postgres end-to-end
# suites are infra/dr/test/e2e.sh and infra/dr/test/pg-e2e.sh (docker; run by hand).
set -euo pipefail
repo=$(CDPATH='' cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../.." && pwd -P)
cd "$repo/infra/dr"
command -v bun >/dev/null || { echo "dr-unit: bun not found" >&2; exit 1; }
bun install --frozen-lockfile >/dev/null
bun test test/unit
