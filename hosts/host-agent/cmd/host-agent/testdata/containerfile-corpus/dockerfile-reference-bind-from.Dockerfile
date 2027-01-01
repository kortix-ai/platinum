# syntax=docker/dockerfile:1.11
# source: https://docs.docker.com/reference/dockerfile/
# code block at line 3022 of https://raw.githubusercontent.com/moby/buildkit/master/frontend/dockerfile/docs/reference.md (fetched 2026-11-16)
FROM alpine AS baseimage
ONBUILD COPY --from=build /usr/bin/app /app
ONBUILD RUN --mount=from=config,target=/opt/appconfig ...
