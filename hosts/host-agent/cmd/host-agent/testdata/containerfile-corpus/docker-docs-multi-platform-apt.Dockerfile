# syntax=docker/dockerfile:1
# source: https://docs.docker.com/build/building/multi-platform/
# code block at line 304 of https://raw.githubusercontent.com/docker/docs/main/content/manuals/build/building/multi-platform.md (fetched 2026-11-16)
FROM debian:bookworm AS build
WORKDIR /work
RUN --mount=type=cache,target=/var/cache/apt,sharing=locked \
    --mount=type=cache,target=/var/lib/apt,sharing=locked \
    apt-get update && apt-get install -y \
    build-essential \
    cmake \
    curl \
    gettext \
    ninja-build \
    unzip
ADD https://github.com/neovim/neovim.git#stable .
RUN make CMAKE_BUILD_TYPE=RelWithDebInfo

FROM scratch
COPY --from=build /work/build/bin/nvim /
