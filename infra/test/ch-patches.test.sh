#!/usr/bin/env bash
# A Cloud Hypervisor patch can be a stopgap: a mitigation carried only until the
# real fix lands somewhere else. patches/0006 blocks CVE-2026-99999 in the VMM
# until the host kernels carry the upstream kernel fix. Such a patch says so in
# its header, above the first `---`:
#
#   Platinum-Temporary: <what has to be true before it can go>
#   Platinum-Review-By: YYYY-MM-DD
#
# This suite fails once a review date has passed, so a stopgap cannot quietly
# become permanent: remove the patch, or move the date and say why in the same
# commit. build-patched-ch.sh prints both lines on every build.
set -eu
HERE="$(cd "$(dirname "$0")" && pwd)"
PATCHES="$HERE/../ch/patches"
FAILED=0
pass() { echo "  ok   $1"; }
fail() { echo "  FAIL $1"; echo "     $2"; FAILED=1; }

# Prints why <patch> is not acceptable on <today> (YYYY-MM-DD), or nothing.
temporary_problem() {
  local p=$1 today=$2 until review
  until=$(sed -n 's/^Platinum-Temporary: *//p' "$p" | head -1)
  review=$(sed -n 's/^Platinum-Review-By: *//p' "$p" | head -1)
  if [ -z "$until" ]; then
    [ -z "$review" ] || echo "has Platinum-Review-By but no Platinum-Temporary"
    return 0
  fi
  if ! printf '%s' "$review" | grep -qE '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'; then
    echo "temporary (until: $until) but has no Platinum-Review-By: YYYY-MM-DD"
    return 0
  fi
  if [[ "$today" > "$review" ]]; then
    echo "review date $review has passed. Temporary until: $until. Remove the patch, or move the date and say why."
  fi
}

echo "── the review-date check"
T=$(mktemp -d); trap 'rm -rf "$T"' EXIT
printf 'Subject: x\n\nPlatinum-Temporary: until the kernel fix\nPlatinum-Review-By: 2026-11-17\n---\n' > "$T/dated.patch"
printf 'Subject: x\n\nPlatinum-Temporary: until the kernel fix\n---\n' > "$T/undated.patch"
printf 'Subject: x\n\nPlatinum-Review-By: 2026-11-17\n---\n' > "$T/orphan.patch"
printf 'Subject: x\n---\n+Platinum-Temporary: inside the diff\n' > "$T/permanent.patch"
[ -z "$(temporary_problem "$T/dated.patch" 2026-11-17)" ] && pass "accepted up to and on its review date" \
  || fail "on the date" "$(temporary_problem "$T/dated.patch" 2026-11-17)"
[ -n "$(temporary_problem "$T/dated.patch" 2026-11-18)" ] && pass "refused the day after its review date" \
  || fail "after the date" "an expired temporary patch was accepted"
[ -n "$(temporary_problem "$T/undated.patch" 2026-10-18)" ] && pass "a temporary patch must carry a review date" \
  || fail "no date" "a temporary patch without a review date was accepted"
[ -n "$(temporary_problem "$T/orphan.patch" 2026-10-18)" ] && pass "a review date without Platinum-Temporary is refused" \
  || fail "orphan date" "a review date with no Platinum-Temporary was accepted"
[ -z "$(temporary_problem "$T/permanent.patch" 2099-01-01)" ] && pass "a permanent patch is never flagged, whatever its diff says" \
  || fail "permanent" "$(temporary_problem "$T/permanent.patch" 2099-01-01)"

echo "── infra/ch/patches"
today=$(date -u +%F)
for p in "$PATCHES"/*.patch; do
  name=$(basename "$p")
  why=$(temporary_problem "$p" "$today")
  if [ -n "$why" ]; then
    fail "$name" "$why"
  elif grep -q '^Platinum-Temporary:' "$p"; then
    pass "$name: temporary, review by $(sed -n 's/^Platinum-Review-By: *//p' "$p" | head -1)"
  else
    pass "$name: permanent"
  fi
done
P6="$PATCHES/0006-net-tx-validate-csum-start.patch"
if [ -f "$P6" ]; then
  grep -q '^Platinum-Temporary:' "$P6" && pass "0006 says it is a stopgap for the host kernel fix" \
    || fail "0006" "patches/0006 only bridges until the host kernels carry the CVE-2026-99999 fix; mark it Platinum-Temporary"
fi

echo "── the built binary does not dirty the tree"
# deploy-hosts.sh calls a tree with any `git status --porcelain` line dirty and
# refuses to roll a host-agent built before the CH build wrote its binary.
if git -C "$HERE/../.." check-ignore -q infra/ch/cloud-hypervisor; then
  pass "infra/ch/cloud-hypervisor is gitignored"
else
  fail "gitignore" "build-patched-ch.sh writes infra/ch/cloud-hypervisor; ignore it or deploy-hosts.sh sees -dirty"
fi

exit $FAILED
