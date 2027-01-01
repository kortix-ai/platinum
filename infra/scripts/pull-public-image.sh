#!/usr/bin/env bash
# Pull a public image that a script names on mirror.gcr.io, before it runs it.
#
#   pull-public-image.sh [pull options] mirror.gcr.io/<repository>:<tag>
#
# `docker run` pulls an image once and does not try again, and a name on the
# mirror has no other place to come from: when the mirror was missing a part of
# an image for half an hour, every job that ran it failed. So: a few tries at the
# mirror, then the same image from Docker Hub, tagged with the name that was
# asked for. After that the image is here under that name, whichever it was.
#
# PULL_WITH: the program (docker; podman on a host that is being installed).
# hub-mirror.sh (infra/ci) is the other way round, for images named as on Docker Hub.
set -euo pipefail

with="${PULL_WITH:-docker}"
image="${*: -1}"
case "$image" in
  *@*) echo "pull-public-image: $image: name a tag, a digest cannot be given to an image from elsewhere" >&2; exit 2 ;;
  mirror.gcr.io/?*:?*) ;;
  *) echo "pull-public-image: '$image' is not mirror.gcr.io/<repository>:<tag>" >&2; exit 2 ;;
esac
hub="docker.io/${image#mirror.gcr.io/}"

# try <name> [pull options]
try() {
  local name="$1" i; shift
  for i in 1 2 3; do
    "$with" pull -q "$@" "$name" >/dev/null && return 0
    echo "pull-public-image: $with pull $name failed (try $i of 3)" >&2
    [ "$i" = 3 ] || sleep $((i * 5))
  done
  return 1
}

if try "$image" "${@:1:$#-1}"; then exit 0; fi
echo "pull-public-image: $image is not to be had from the mirror; trying Docker Hub" >&2
if try "$hub" "${@:1:$#-1}"; then
  "$with" tag "$hub" "$image"
  echo "pull-public-image: $image came from Docker Hub" >&2
  exit 0
fi
echo "pull-public-image: ERROR: $image could not be pulled, from the mirror or from Docker Hub ($hub); the reasons are above" >&2
exit 1
