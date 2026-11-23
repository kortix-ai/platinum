#!/bin/bash
# The runner's ACTIONS_RUNNER_HOOK_JOB_COMPLETED: after every job, find the
# test reports the usual reporters write under the workspace and upload them
# (upload.sh, installed in the runner image as /opt/platinum/tests/upload.sh).
# Bounded in files, size, depth and time, and it never fails the job: a hook
# that exits non-zero would.
#
# Collected: **/junit*.xml, **/TEST-*.xml (Maven, Gradle, Ant),
# **/test-results/**/*.xml; node_modules, .git and vendor are not searched.
# Anything else: an explicit upload step running upload.sh with its own paths.
# A file both send is stored once.
set -uo pipefail
WS="${GITHUB_WORKSPACE:-}"
[ -n "$WS" ] && [ -d "$WS" ] || exit 0
MAX_FILES="${PT_TESTS_MAX_FILES:-50}"
UPLOAD="${PT_TESTS_UPLOAD:-/opt/platinum/tests/upload.sh}"
[ -x "$UPLOAD" ] || exit 0

files=()
while IFS= read -r -d '' f; do
  files+=("$f")
  [ "${#files[@]}" -ge "$MAX_FILES" ] && break
done < <(find "$WS" -maxdepth 12 \( -name node_modules -o -name .git -o -name vendor \) -prune -o -type f \
  \( -iname 'junit*.xml' -o -name 'TEST-*.xml' -o -path '*/test-results/*.xml' \) -size -10240k -print0 2>/dev/null)
[ "${#files[@]}" -gt 0 ] || exit 0

echo "platinum tests: uploading ${#files[@]} report file(s)"
if command -v timeout >/dev/null 2>&1; then
  timeout 120 "$UPLOAD" "${files[@]}" || true
else
  "$UPLOAD" "${files[@]}" || true
fi
exit 0
