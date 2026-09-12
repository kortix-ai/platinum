#!/usr/bin/env bash
set -euo pipefail

repo=$(CDPATH= cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../.." && pwd -P)
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT

mkdir -p "$tmp/app/scripts" "$tmp/app/src" "$tmp/bin"
cp "$repo/apps/api/scripts/test-isolated.sh" "$tmp/app/scripts/test-isolated.sh"
printf '%s\n' '// non-mocking fixture' >"$tmp/app/src/crash.test.ts"
printf '%s\n' '#!/usr/bin/env bash' 'exit 133' >"$tmp/bin/bun"
chmod 0755 "$tmp/bin/bun"

set +e
output=$(PATH="$tmp/bin:$PATH" bash "$tmp/app/scripts/test-isolated.sh" 2>&1)
status=$?
set -e

[[ "$status" -ne 0 ]]
grep -Fq 'runner exited 133 without a failure summary' <<<"$output"
grep -Fq 'TOTAL  pass=0  fail=1' <<<"$output"

printf 'api-test-isolated-crash-gate: pass\n'
