# syntax=docker/dockerfile:1
# source: https://docs.docker.com/reference/dockerfile/
# code block at line 944 of https://raw.githubusercontent.com/moby/buildkit/master/frontend/dockerfile/docs/reference.md (fetched 2026-11-16)
FROM ubuntu
RUN rm -f /etc/apt/apt.conf.d/docker-clean; echo 'Binary::apt::APT::Keep-Downloaded-Packages "true";' > /etc/apt/apt.conf.d/keep-cache
RUN --mount=type=cache,target=/var/cache/apt,sharing=locked \
  --mount=type=cache,target=/var/lib/apt,sharing=locked \
  apt-get update && apt-get --no-install-recommends install -y gcc
