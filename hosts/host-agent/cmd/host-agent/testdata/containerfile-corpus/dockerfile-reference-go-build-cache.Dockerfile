# syntax=docker/dockerfile:1
# source: https://docs.docker.com/reference/dockerfile/
# code block at line 935 of https://raw.githubusercontent.com/moby/buildkit/master/frontend/dockerfile/docs/reference.md (fetched 2026-11-16)
FROM golang
RUN --mount=type=cache,target=/root/.cache/go-build \
  go build ...
