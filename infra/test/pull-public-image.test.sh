#!/usr/bin/env bash
# A public image named on mirror.gcr.io comes from the mirror, after a few tries
# from Docker Hub under the same name, and else ends in one clear error. Run
# with a stand-in for docker; the scripts that run such an image use this.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
SCRIPT="$ROOT/infra/scripts/pull-public-image.sh"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
fail() { echo "FAIL: $*" >&2; exit 1; }

# MIRROR, HUB: how many pulls fail there before one works (99: all).
mkdir -p "$TMP/bin"
cat > "$TMP/bin/docker" <<'SH'
#!/usr/bin/env bash
echo "$(basename "$0") $*" >> "$CALLS"
[ "$1" = pull ] || exit 0
case "${*: -1}" in mirror.gcr.io/*) left="$MIRROR"; at=mirror ;; docker.io/*) left="$HUB"; at=docker.io ;; *) exit 9 ;; esac
[ "$(grep -c " pull .* $at" "$CALLS")" -gt "$left" ] || { echo "Error response from daemon: $at: not found" >&2; exit 1; }
SH
cp "$TMP/bin/docker" "$TMP/bin/podman"
printf '#!/usr/bin/env bash\necho "sleep $*" >> "$SLEPT"\n' > "$TMP/bin/sleep"
chmod +x "$TMP/bin/"*
export PATH="$TMP/bin:$PATH" CALLS="$TMP/calls" SLEPT="$TMP/slept"
IMG=mirror.gcr.io/library/debian:trixie-slim HUBIMG=docker.io/library/debian:trixie-slim
run() { # <mirror failures> <hub failures> [arguments]; sets rc and out
  : > "$CALLS"; : > "$SLEPT"; rc=0
  out="$(MIRROR="$1" HUB="$2" bash "$SCRIPT" "${@:3}" 2>&1)" || rc=$?
}

run 0 0 --platform linux/amd64 "$IMG"
[ "$rc" = 0 ] && [ -z "$out" ] || fail "a good mirror: exit $rc: $out"
[ "$(cat "$CALLS")" = "docker pull -q --platform linux/amd64 $IMG" ] || fail "a good mirror: $(cat "$CALLS")"

run 2 0 "$IMG"
[ "$rc" = 0 ] && ! grep -q docker.io "$CALLS" || fail "a mirror that works on the third try: exit $rc: $(cat "$CALLS")"

run 99 1 --platform linux/amd64 "$IMG"
[ "$rc" = 0 ] || fail "the mirror failing: exit $rc: $out"
[ "$(grep -c "pull -q --platform linux/amd64 $IMG" "$CALLS")" = 3 ] || fail "not three tries at the mirror: $(cat "$CALLS")"
[ "$(tail -2 "$CALLS")" = "docker pull -q --platform linux/amd64 $HUBIMG
docker tag $HUBIMG $IMG" ] || fail "not taken from Docker Hub under the asked name: $(cat "$CALLS")"
grep -q "$IMG came from Docker Hub" <<<"$out" || fail "does not say where it came from: $out"

run 99 99 "$IMG"
[ "$rc" = 1 ] || fail "both failing: exit $rc"
grep -q "ERROR: $IMG could not be pulled, from the mirror or from Docker Hub" <<<"$(tail -1 <<<"$out")" || fail "both failing: no clear last line: $out"
grep -q 'mirror: not found' <<<"$out" && grep -q 'docker.io: not found' <<<"$out" || fail "the reasons are not shown: $out"
! grep -q ' tag ' "$CALLS" || fail "tagged an image that is not there"
[ "$(awk '{s+=$2} END {print s}' "$SLEPT")" -le 60 ] || fail "waits too long in all: $(cat "$SLEPT")"

: > "$CALLS"
MIRROR=99 HUB=0 PULL_WITH=podman bash "$SCRIPT" "$IMG" 2>/dev/null
grep -q "^podman tag $HUBIMG $IMG$" "$CALLS" && ! grep -q '^docker' "$CALLS" || fail "PULL_WITH=podman: $(cat "$CALLS")"

for bad in '' debian:trixie-slim mirror.gcr.io/library/debian "$IMG@sha256:abc"; do
  run 0 0 "$bad"; [ "$rc" = 2 ] && [ ! -s "$CALLS" ] || fail "accepted '$bad' (exit $rc)"
done

# Whoever runs an image by a name on the mirror gets it this way first.
for f in infra/build-host-binaries.sh infra/scripts/host-install.sh hosts/host-agent/cmd/pt-volfs/build.sh .github/workflows/tests.yml; do
  grep -q 'infra/scripts/pull-public-image.sh"* ' "$ROOT/$f" || fail "$f does not use pull-public-image.sh"
done
grep -Eq '(docker|podman) run .*mirror\.gcr\.io/library/|^ +mirror\.gcr\.io/library/[^ ]+ sh ' "$ROOT/infra/build-host-binaries.sh" "$ROOT/infra/scripts/host-install.sh" "$ROOT/hosts/host-agent/cmd/pt-volfs/build.sh" "$ROOT/.github/workflows/tests.yml" \
  && fail "one of them runs a mirror image without pulling it first"
echo 'pull-public-image: ok'
