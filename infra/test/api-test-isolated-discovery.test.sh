#!/usr/bin/env bash
# A PRODUCTION source file must never become a Bun test target.
#
# scripts/test-isolated.sh splits the suite into "files that call mock.module()"
# (one process each, because the mock is process-global) and everything else.
# The discovery grep used to scan all of src/, so any file whose text contained
# mock.module() was routed into group B and handed to `bun test` — including
# src/api/admin.ts, whose COMMENT explains the mocking hazard. A route module
# then loaded as a test file.
#
# This test drives the real script with a fake `bun` that records every target
# it is asked to run, and asserts the production fixture is never among them.
set -euo pipefail

repo=$(CDPATH= cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../.." && pwd -P)
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT

mkdir -p "$tmp/app/scripts" "$tmp/app/src" "$tmp/bin"
cp "$repo/apps/api/scripts/test-isolated.sh" "$tmp/app/scripts/test-isolated.sh"

# A production module that merely TALKS about the hazard, exactly like admin.ts.
printf '%s\n' '// This route is split out because a sibling test file that' \
              '// mock.module()s a dependency would otherwise poison it.' \
              'export const handler = () => null' >"$tmp/app/src/admin.ts"
# A real test that genuinely installs a global mock -> belongs in group B.
printf '%s\n' 'mock.module("./db/client", () => ({}))' >"$tmp/app/src/mocker.test.ts"
# A real test that does not -> belongs in group A.
printf '%s\n' '// plain' >"$tmp/app/src/plain.test.ts"

# Fake bun: append every argument it is given, then report a clean run so the
# script proceeds through both groups.
cat >"$tmp/bin/bun" <<'FAKE'
#!/usr/bin/env bash
for a in "$@"; do [ "$a" = "test" ] || printf '%s\n' "$a" >>"$TARGET_LOG"; done
printf ' 1 pass\n 0 fail\n'
FAKE
chmod 0755 "$tmp/bin/bun"

export TARGET_LOG="$tmp/targets.txt"
: >"$TARGET_LOG"
PATH="$tmp/bin:$PATH" bash "$tmp/app/scripts/test-isolated.sh" >"$tmp/out.txt" 2>&1

# THE ASSERTION: the production file was never handed to the runner.
if grep -qx 'src/admin.ts' "$TARGET_LOG"; then
  echo "FAIL: src/admin.ts was passed to bun test" >&2
  cat "$TARGET_LOG" >&2
  exit 1
fi
# Both genuine tests still ran, in the correct groups.
grep -qx 'src/mocker.test.ts' "$TARGET_LOG" || { echo "FAIL: mocking test never ran" >&2; exit 1; }
grep -qx 'src/plain.test.ts'  "$TARGET_LOG" || { echo "FAIL: plain test never ran" >&2; exit 1; }
grep -Fq 'group B: 1 files' "$tmp/out.txt" || { echo "FAIL: group B should hold exactly the 1 mocking test" >&2; cat "$tmp/out.txt" >&2; exit 1; }

# And the partition guard fires when discovery drifts.
printf '%s\n' 'export const x = 1' >"$tmp/app/src/extra.ts"
set +e
PATH="$tmp/bin:$PATH" bash "$tmp/app/scripts/test-isolated.sh" >/dev/null 2>&1
rc=$?
set -e
[ "$rc" -eq 0 ] || { echo "FAIL: an unrelated non-test source file must not break the run" >&2; exit 1; }

printf 'api-test-isolated-discovery: pass\n'
