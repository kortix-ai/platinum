# syntax=docker/dockerfile:1.7
#
# Platinum control plane image.
#
# Build from the REPOSITORY ROOT: the server imports the MCP server from
# packages/, and the host-install bundle it serves needs the agent binaries,
# infra/ and the edge proxy sources.
#
#   docker build -f apps/api/Dockerfile \
#     --build-arg VERSION="git:$(git rev-parse --short=12 HEAD)" -t platinum-server:dev .
#
# The image mirrors the repository layout under /app, so the server finds
# everything where a checkout has it (repo root = /app):
#   /app/dist/host-agent, /app/dist/invm-agent   statically linked linux/amd64
#       agents served to new sandbox hosts by GET /install/source.tar.gz
#   /app/dist/pt-volfs, /app/dist/pt-ka          the volume helper and the guest
#       keepalive, in the same bundle
#   /app/dist/pt-sharedfs                        the Drive client, in the same bundle,
#       and the Drive metadata service (pt-sharedfs metad)
#   /app/dist/vmlinux, /app/dist/modules-<kver>.tar.zst   the fleet guest kernel
#       (stage 2), shipped in the same bundle so every host stages the same one
#   /app/infra, /app/apps/edge                   host side of the bundle
#   /app/infra/scripts/migrate-all.sh            both migration lanes (the
#       compose `migrate` service)
#   psql                                         for the hand-written SQL lane
#
# Runs as the unprivileged `bun` user. The only writable state is
# /var/lib/platinum (mount a volume there: it holds the pinned sandbox-host
# certificates referenced by PT_VSOCK_PROXY_CA).

ARG BUN_VERSION=1.4.2
ARG GO_VERSION=1.26.10

# ── 1. Go agents (shipped to sandbox hosts, never run in this container) ─────
FROM --platform=$BUILDPLATFORM golang:${GO_VERSION}-bookworm AS agents
# Must equal the control plane's PT_SOURCE_VERSION, in the exact form
# git:<12 hex>: the server serves the host bundle only when the agent carries
# that stamp, and the host installer checks it again after download.
ARG VERSION=git:000000000000
ENV CGO_ENABLED=0 GOOS=linux GOARCH=amd64 GOFLAGS=-buildvcs=false
WORKDIR /src
COPY hosts/host-agent/go.mod hosts/host-agent/go.sum hosts/host-agent/
COPY hosts/invm-agent/go.mod hosts/invm-agent/go.sum hosts/invm-agent/
# Whole trees: sharedfs replaces two modules with local ones (volfmt, third_party).
COPY hosts/volfmt hosts/volfmt
COPY hosts/sharedfs hosts/sharedfs
RUN --mount=type=cache,target=/root/go/pkg/mod \
    (cd hosts/host-agent && go mod download) && \
    (cd hosts/invm-agent && go mod download) && \
    (cd hosts/sharedfs && go mod download)
COPY hosts/host-agent hosts/host-agent
COPY hosts/invm-agent hosts/invm-agent
COPY hosts/pt-ka hosts/pt-ka
RUN --mount=type=cache,target=/root/go/pkg/mod --mount=type=cache,target=/root/.cache/go-build \
    mkdir -p /out && \
    (cd hosts/host-agent && go build -trimpath -ldflags="-s -w -X main.agentVersion=${VERSION}" -o /out/host-agent ./cmd/host-agent) && \
    (cd hosts/invm-agent && go build -trimpath -ldflags="-s -w" -o /out/invm-agent ./cmd/invm-agent) && \
    (cd hosts/pt-ka && go build -trimpath -ldflags="-s -w" -o /out/pt-ka .) && \
    (cd hosts/sharedfs && go build -trimpath -ldflags="-s -w -X main.version=${VERSION}" -o /out/pt-sharedfs ./cmd/sharedfs)

# ── 1b. pt-volfs, the volume helper (C, libext2fs linked statically) ─────────
# Shipped to sandbox hosts; a host without it takes no sandboxes with volumes.
# Debian trixie: it needs libext2fs >= 1.47.2 (ext2fs_set_dtime), which Ubuntu
# 24.04 does not have. Static, so it runs on any amd64 host.
FROM --platform=linux/amd64 debian:trixie-slim AS volfs
RUN apt-get update \
 && apt-get install -y --no-install-recommends gcc make libc6-dev libext2fs-dev \
 && rm -rf /var/lib/apt/lists/*
WORKDIR /src
COPY hosts/host-agent/cmd/pt-volfs/main.c hosts/host-agent/cmd/pt-volfs/Makefile ./
RUN mkdir -p /out && make -s OUT=/out/pt-volfs && /out/pt-volfs --version

# ── 2. Fleet guest kernel (shipped to sandbox hosts, never run here) ─────────
# One pinned Ubuntu generic kernel for every guest. Without it each host stages
# its own host kernel as the guest kernel, and templates are only placed on hosts
# whose guest kernel matches the builder's, so a fleet with mixed host kernels
# silently splits. The .debs are verified against the sha256 values below, then
# only unpacked: nothing from them is executed.
#
# Override GUEST_KVER, the three URLs and the three hashes together to pin another
# kernel. GUEST_KERNEL_MODULES_EXTRA_URL="" leaves out linux-modules-extra.
# GUEST_KVER="" ships no guest kernel.
FROM --platform=$BUILDPLATFORM ubuntu:24.04 AS guest-kernel
ARG GUEST_KVER=6.8.0-88-generic
ARG GUEST_KERNEL_IMAGE_URL=https://launchpad.net/ubuntu/+archive/primary/+files/linux-image-unsigned-6.8.0-88-generic_6.8.0-88.89_amd64.deb
ARG GUEST_KERNEL_IMAGE_SHA256=18941b8983492ccecfc2357fc8e37cbd160b12c27f13d1b142726224790fe3e0
ARG GUEST_KERNEL_MODULES_URL=https://launchpad.net/ubuntu/+archive/primary/+files/linux-modules-6.8.0-88-generic_6.8.0-88.89_amd64.deb
ARG GUEST_KERNEL_MODULES_SHA256=33517219eb7b4a86709b6863c74005596b57e37829fafc4f41d99f199de42745
ARG GUEST_KERNEL_MODULES_EXTRA_URL=https://launchpad.net/ubuntu/+archive/primary/+files/linux-modules-extra-6.8.0-88-generic_6.8.0-88.89_amd64.deb
ARG GUEST_KERNEL_MODULES_EXTRA_SHA256=07ed8ed981e78483a4bda7dfbcff4ec69cc0c7f2c063235b905758a90a1a0709
RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates curl kmod zstd \
 && rm -rf /var/lib/apt/lists/*
RUN set -eu; mkdir -p /out; \
    [ -n "$GUEST_KVER" ] || { echo "GUEST_KVER empty: no guest kernel in this image"; exit 0; }; \
    x=/work/x; mkdir -p "$x"; \
    fetch() { \
      curl -fsSL --retry 5 --retry-all-errors --retry-delay 3 -o /work/pkg.deb "$1"; \
      echo "$2  /work/pkg.deb" | sha256sum -c - >/dev/null \
        || { echo "sha256 mismatch for $1" >&2; exit 1; }; \
      dpkg-deb -x /work/pkg.deb "$x"; rm -f /work/pkg.deb; \
    }; \
    fetch "$GUEST_KERNEL_IMAGE_URL" "$GUEST_KERNEL_IMAGE_SHA256"; \
    fetch "$GUEST_KERNEL_MODULES_URL" "$GUEST_KERNEL_MODULES_SHA256"; \
    if [ -n "$GUEST_KERNEL_MODULES_EXTRA_URL" ]; then \
      fetch "$GUEST_KERNEL_MODULES_EXTRA_URL" "$GUEST_KERNEL_MODULES_EXTRA_SHA256"; \
    fi; \
    [ -s "$x/boot/vmlinuz-$GUEST_KVER" ] || { echo "no boot/vmlinuz-$GUEST_KVER in the image package" >&2; exit 1; }; \
    m="$x/lib/modules/$GUEST_KVER"; \
    depmod -b "$x" "$GUEST_KVER"; \
    for k in vsock vmw_vsock_virtio_transport_common vmw_vsock_virtio_transport virtiofs; do \
      grep -Ec "(^|/)$k\.ko" "$m/modules.dep" >/dev/null || { echo "guest module $k missing from $GUEST_KVER" >&2; exit 1; }; \
    done; \
    install -m 0644 "$x/boot/vmlinuz-$GUEST_KVER" /out/vmlinux; \
    tar -C "$m" -cf - . | zstd -q -T0 -3 -o "/out/modules-$GUEST_KVER.tar.zst"; \
    rm -rf /work; ls -la /out

# ── 3. JS dependencies ───────────────────────────────────────────────────────
FROM oven/bun:${BUN_VERSION}-slim AS deps
WORKDIR /app
# The TypeScript SDK is a file: dependency of the MCP package, which the server
# imports directly. Build it first, then install the MCP and server trees.
COPY packages/sdk-ts packages/sdk-ts
RUN cd packages/sdk-ts && bun install --frozen-lockfile && bun run build
# Not --production: the SDK is a devDependency of the MCP package, but the
# server runs the MCP source, which imports it. So is the CAPTCHA solver
# (packages/captcha-turnstile, a file: dependency copied in at install).
COPY packages/captcha-turnstile packages/captcha-turnstile
COPY packages/mcp/package.json packages/mcp/bun.lock packages/mcp/
RUN cd packages/mcp && bun install --frozen-lockfile --ignore-scripts
COPY apps/api/package.json apps/api/bun.lock apps/api/
COPY apps/api/patches apps/api/patches
# --ignore-scripts: the server's postinstall rebuilds the SDKs, done above.
RUN cd apps/api && bun install --frozen-lockfile --production --ignore-scripts

# ── 4. Runtime ───────────────────────────────────────────────────────────────
FROM oven/bun:${BUN_VERSION}-slim AS runtime
# postgresql-client: hand-written migration lane (psql).
# iproute2: the server falls back to `ip route get` to learn its own address.
RUN apt-get update \
 && apt-get install -y --no-install-recommends postgresql-client iproute2 ca-certificates \
 && rm -rf /var/lib/apt/lists/*

WORKDIR /app
COPY --from=deps --chown=root:root /app/packages /app/packages
COPY --from=deps --chown=root:root /app/apps/api/node_modules /app/apps/api/node_modules
# Sources are layered over the installed trees (COPY merges directories;
# node_modules/ is excluded from the build context by Dockerfile.dockerignore).
COPY --chown=root:root packages/mcp /app/packages/mcp
COPY --chown=root:root apps/api /app/apps/api
# Managed PI: the message fold and protocol types apps/api/src/agents/history.ts imports.
COPY --chown=root:root packages/pi-worker/src /app/packages/pi-worker/src
# Host side of the install bundle; never run in this container.
COPY --chown=root:root infra /app/infra
COPY --chown=root:root apps/edge /app/apps/edge
COPY --from=agents --chown=root:root /out/host-agent /out/invm-agent /out/pt-ka /out/pt-sharedfs /app/dist/
COPY --from=volfs --chown=root:root /out/pt-volfs /app/dist/
COPY --from=guest-kernel --chown=root:root /out/ /app/dist/

RUN chmod 0755 /app/dist/host-agent /app/dist/invm-agent /app/dist/pt-ka /app/dist/pt-volfs /app/dist/pt-sharedfs /app/infra/scripts/migrate-all.sh \
 && install -d -o bun -g bun -m 0750 /var/lib/platinum

# Declared here, after the last RUN, not at the top of the stage: a build arg
# is part of every later RUN's cache key, and VERSION changes every commit, so
# declared earlier it re-ran the apt-get above and everything after it.
ARG VERSION=git:000000000000
ENV NODE_ENV=production \
    PORT=3000 \
    PT_SOURCE_VERSION=${VERSION} \
    PT_VSOCK_PROXY_CA=/var/lib/platinum/host-certs.pem

USER bun
WORKDIR /app/apps/api
EXPOSE 3000
VOLUME ["/var/lib/platinum"]

HEALTHCHECK --interval=15s --timeout=5s --start-period=30s --retries=3 \
  CMD ["bun", "-e", "fetch('http://127.0.0.1:'+(process.env.PORT||3000)+'/health').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"]

CMD ["bun", "src/server.ts"]
