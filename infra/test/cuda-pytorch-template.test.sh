#!/usr/bin/env bash
# infra/templates/cuda-pytorch: the driver build stays the one of infra/templates/cuda, and nothing in the
# image floats. The build itself checks the rest (check.py and the version step of the Dockerfile).
set -eu
REPO="$(cd "$(dirname "$0")/../.." && pwd)"
FAILED=0
pass() { echo "  ok   $1"; }
fail() { echo "  FAIL $1"; FAILED=1; }
T="$(mktemp -d)"; trap 'rm -rf "$T"' EXIT

# The build stage of the kernel modules, and the step that compares the driver's halves.
kmod() { sed -n '/^FROM index AS kmod$/,/^FROM index$/p' "$1"; }
match() { sed -n '/^RUN set -eu; mod=/,/firmware match"$/p' "$1"; }
same_driver() { # same_driver <cuda Dockerfile> <cuda-pytorch Dockerfile>
  [ -n "$(kmod "$1")" ] && [ "$(kmod "$1")" = "$(kmod "$2")" ] \
    && [ -n "$(match "$1")" ] && [ "$(match "$1")" = "$(match "$2")" ] \
    && [ "$(grep '^ARG DRIVER=' "$1")" = "$(grep '^ARG DRIVER=' "$2")" ]
}
pinned() { # pinned <Dockerfile>: every base image by digest, and Ubuntu's archive by its day
  ! grep '^FROM ' "$1" | grep -vE '^FROM (index|[^ ]+:[^ ]+@sha256:[0-9a-f]{64})( |$)' >/dev/null \
    && grep -qE '^ARG UBUNTU_SNAPSHOT=[0-9]{8}T[0-9]{6}Z$' "$1" \
    && grep -q -- '--require-hashes -r /tmp/requirements.txt' "$1"
}
resolved() { # resolved <dir>: each `name==version` of requirements.in is the one requirements.txt installs
  local want
  while read -r want; do
    grep -qxF "$want \\" "$1/requirements.txt" || return 1
  done < <(grep -E '^[a-z].*==' "$1/requirements.in")
  # Nothing in requirements.txt without a version.
  ! grep -E '^[a-z]' "$1/requirements.txt" | grep -vE '^[a-z0-9-]+==[^ ]+ \\$' >/dev/null
}

CUDA="$REPO/infra/templates/cuda/Dockerfile" TORCH="$REPO/infra/templates/cuda-pytorch"
if same_driver "$CUDA" "$TORCH/Dockerfile"; then pass "the driver build is the one of infra/templates/cuda"
else fail "the kmod stage, the version step or DRIVER differs from infra/templates/cuda: change both files"; fi
if pinned "$TORCH/Dockerfile"; then pass "base image, Ubuntu packages and Python packages are pinned"
else fail "something in $TORCH/Dockerfile floats"; fi
if resolved "$TORCH"; then pass "requirements.txt is requirements.in, resolved"
else fail "requirements.txt is not requirements.in resolved: run the command at the top of requirements.in"; fi

# Each check refuses the fault it is for.
cp -R "$TORCH" "$T/t"
sed 's/^ARG KVER=.*/ARG KVER=6.8.0-99/' "$TORCH/Dockerfile" > "$T/t/Dockerfile"
if same_driver "$CUDA" "$T/t/Dockerfile"; then fail "another guest kernel passed"; else pass "another guest kernel is refused"; fi
sed -E 's/@sha256:[0-9a-f]+//' "$TORCH/Dockerfile" > "$T/t/Dockerfile"
if pinned "$T/t/Dockerfile"; then fail "a floating base image passed"; else pass "a floating base image is refused"; fi
sed -E 's/^torch==[^+]+/torch==0.0.0/' "$TORCH/requirements.in" > "$T/t/requirements.in"
if resolved "$T/t"; then fail "a stale requirements.txt passed"; else pass "a stale requirements.txt is refused"; fi
exit "$FAILED"
