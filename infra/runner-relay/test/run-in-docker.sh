#!/usr/bin/env bash
# Run netns-test.sh in a throwaway privileged container (needs a host kernel
# with WireGuard and nftables, e.g. Docker Desktop, OrbStack, any modern Linux).
#
#   bash infra/runner-relay/test/run-in-docker.sh
#   AZR_TEST_IMAGE=ubuntu:24.04 bash infra/runner-relay/test/run-in-docker.sh
#   AZR_TEST_SCRIPTS=/abs/path/to/other/infra/runner-relay bash infra/runner-relay/test/run-in-docker.sh
#       # same test against another version of the scripts (e.g. an old one)
set -euo pipefail
repo="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)"
image="${AZR_TEST_IMAGE:-ubuntu:26.04}"
extra=()
if [ -n "${AZR_TEST_SCRIPTS:-}" ]; then
  extra=(-v "$AZR_TEST_SCRIPTS:/scripts:ro" -e AZR_TEST_SCRIPTS=/scripts)
fi
exec docker run --rm --privileged -v "$repo:/src:ro" ${extra[@]+"${extra[@]}"} "$image" bash -c '
  set -e
  export DEBIAN_FRONTEND=noninteractive
  apt-get update -qq >/dev/null
  apt-get install -y -qq --no-install-recommends wireguard-tools nftables iproute2 python3 curl iputils-ping kmod procps >/dev/null
  bash /src/infra/runner-relay/test/netns-test.sh'
