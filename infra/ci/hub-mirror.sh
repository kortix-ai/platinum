#!/usr/bin/env bash
# Docker Hub's public images through mirror.gcr.io, for the Docker daemon of
# this job. Docker Hub limits anonymous pulls per address, and the jobs of one
# host share an address, so an image build could fail with 429 before it began.
#
# This covers what dockerd pulls: BuildKit's own image, a stack started with
# compose, and a build in dockerd's BuildKit. A docker-container builder reads
# its own configuration: images.yml gives it the same mirror. Both go to Docker
# Hub for an image the mirror does not have.
#
# A mirror that is configured already (a runner host's own) stays, and is asked
# first. Nothing here can fail the job: without the mirror, Docker pulls as before.
set -uo pipefail

MIRROR=https://mirror.gcr.io
conf="${DAEMON_JSON:-/etc/docker/daemon.json}"

old="$(sudo cat "$conf" 2>/dev/null)" || old=""
new="$(jq --arg m "$MIRROR" '."registry-mirrors" = ((."registry-mirrors" // []) | if index($m) then . else . + [$m] end)' <<<"${old:-{\}}")" || new=""
if [ -z "$new" ]; then echo "::warning::$conf could not be read: pulling from Docker Hub directly"; exit 0; fi
sudo mkdir -p "$(dirname "$conf")" && sudo tee "$conf" <<<"$new" >/dev/null
# dockerd reads registry-mirrors again on SIGHUP: nothing it runs is stopped.
sudo pkill -HUP -x dockerd
for _ in $(seq 1 20); do
  if docker info -f '{{json .RegistryConfig.Mirrors}}' 2>/dev/null | grep -qF "$MIRROR"; then
    echo "Docker Hub images come through $MIRROR"; exit 0
  fi
  sleep 0.5
done
echo "::warning::dockerd did not take $MIRROR: pulling from Docker Hub directly"
