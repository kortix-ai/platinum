#!/usr/bin/env bash
# Local end-to-end test of dr-sync: two MinIO containers (docker, 127.0.0.1
# only), a fake region bucket and a versioned DR bucket. ~2 minutes.
#   bash test/e2e.sh            (leaves the servers up; test/minio.sh stop removes them)
# Transcript: test/run/e2e.log. Exit 0 iff every check passed.
set -uo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
bash "$HERE/minio.sh" start || { echo "minio start failed"; exit 1; }
bun "$HERE/e2e.ts" 2>&1 | tee "$HERE/run/e2e.log"
exit "${PIPESTATUS[0]}"
