#!/usr/bin/env bash
# Build the aec-cuda template from scratch — reproducible.
#
# Bakes Ubuntu 24.04 + NVIDIA 535 driver + CUDA 12.1 + PyTorch 2.5.1 + torchvision
# into a 16 GiB rootfs.ext4, then wires the templates row to point at the
# stock Ubuntu vmlinux (not AEC's custom vmlinux — the custom kernel was
# built without CONFIG_MODULES so nvidia.ko can't load on it).
#
# Prereqs on the host where this runs:
#   - podman + buildah
#   - /var/platinum/data/builds/invm-agent (static binary built from hosts/invm-agent)
#   - /var/platinum/data/templates/_kernel/vmlinux-stock-117 — extracted from
#       linux-image-unsigned-6.8.0-117-generic .deb via the kernel-source
#       scripts/extract-vmlinux. See `infra/scripts/get-vmlinux.sh`.
#
# Usage:
#   sudo ./template-cuda.sh [--size-gb 16] [--cuda-channel cu121] [--torch-version 2.5.1]
#
# Result:
#   /var/platinum/data/templates/aec-cuda/rootfs.ext4
#   PSQL: UPDATE templates SET kernel_path='/var/platinum/data/templates/_kernel/vmlinux-stock-117', region=NULL WHERE name='aec-cuda';

set -euo pipefail
[ "$(id -u)" -eq 0 ] || { echo "Run as root"; exit 1; }

SIZE_GB=16
CUDA_CHANNEL=cu121
TORCH_VERSION=2.5.1
DRIVER_PKG="nvidia-535-server"   # ships precompiled .ko for stock 6.8.0-117
while [ $# -gt 0 ]; do
  case "$1" in
    --size-gb)         SIZE_GB="$2"; shift 2;;
    --cuda-channel)    CUDA_CHANNEL="$2"; shift 2;;
    --torch-version)   TORCH_VERSION="$2"; shift 2;;
    --driver-pkg)      DRIVER_PKG="$2"; shift 2;;
    *) echo "unknown flag: $1"; exit 1;;
  esac
done

SCRIPT_DIR=$(cd "$(dirname "$0")" && pwd)
WORK=$(mktemp -d)
trap "rm -rf $WORK" EXIT
log() { printf "\n\033[36m▶\033[0m %s\n" "$*"; }

log "Writing Dockerfile (Ubuntu 24.04 + NVIDIA $DRIVER_PKG + torch $TORCH_VERSION+$CUDA_CHANNEL)"
cat > "$WORK/Dockerfile" <<DOCKERFILE
FROM ubuntu:24.04
ENV DEBIAN_FRONTEND=noninteractive
RUN apt-get update -qq && apt-get install -y -q --no-install-recommends \
        ca-certificates curl python3 python3-pip iproute2 iputils-ping \
        dnsutils kmod mount util-linux procps \
        linux-modules-${DRIVER_PKG}-6.8.0-117-generic \
        ${DRIVER_PKG} \
        ${DRIVER_PKG}-server-open \
    && rm -rf /var/lib/apt/lists/*
# Real DNS — minimal images symlink /etc/resolv.conf to systemd-resolved's
# stub (127.0.0.53) which doesn't exist inside our microVM. Hard-write
# upstream resolvers; the bridge has internet egress via host nftables NAT.
RUN rm -f /etc/resolv.conf && \\
    printf "nameserver 1.1.1.1\\nnameserver 8.8.8.8\\noptions timeout:1 attempts:3\\n" > /etc/resolv.conf
# Bake PyTorch + torchvision so the first user sandbox doesn't pay a 3 GB
# pip download at runtime (and so we don't depend on PyPI staying up).
RUN pip3 install --break-system-packages --no-cache-dir \\
        --index-url https://download.pytorch.org/whl/${CUDA_CHANNEL} \\
        torch==${TORCH_VERSION} torchvision
# Friendly default — user lands in /workspace with PYTHONPATH set, matches
# what aec-python does so SDKs that ship code via /share/* "just work".
ENV PYTHONUNBUFFERED=1
WORKDIR /workspace
RUN mkdir -p /workspace
CMD ["/bin/bash"]
DOCKERFILE

log "Building OCI image via podman (this is the slow step — ~3 min)"
podman build -t aec-cuda:build -f "$WORK/Dockerfile" "$WORK"

log "Handing off to template-from-docker.sh (rootfs.ext4 + pt-init + GPU dev-node hook)"
# template-from-docker.sh writes /var/platinum/data/templates/aec-cuda/rootfs.ext4
# with the SIZE in MiB. CUDA libs are ~3 GB so 16 GiB is the floor.
"$SCRIPT_DIR/template-from-docker.sh" aec-cuda:build aec-cuda \
    --size-mb $((SIZE_GB * 1024)) \
    --entrypoint none

log "Done. rootfs at /var/platinum/data/templates/aec-cuda/rootfs.ext4 ($(du -h /var/platinum/data/templates/aec-cuda/rootfs.ext4 | awk '{print $1}'))"
cat <<NEXT

Next steps:
  1. If not done, extract the stock kernel:
       ./infra/scripts/get-vmlinux.sh 6.8.0-117-generic \\
         /var/platinum/data/templates/_kernel/vmlinux-stock-117

  2. Register the template + point it at the stock kernel:
       psql "\$DATABASE_URL" -c "
         INSERT INTO templates (id, name, kernel_path, rootfs_path, state, min_cpu, min_ram_mb, min_disk_gb)
         VALUES ('tpl_'||(SELECT 'XX'||substr(md5(random()::text),1,24)), 'aec-cuda',
                 '/var/platinum/data/templates/_kernel/vmlinux-stock-117',
                 '/var/platinum/data/templates/aec-cuda/rootfs.ext4',
                 'ready', 2, 4096, 4)
         ON CONFLICT (name) DO UPDATE SET
           kernel_path = EXCLUDED.kernel_path,
           rootfs_path = EXCLUDED.rootfs_path,
           state = 'ready';"

  3. Spawn:  POST /v1/sandboxes  {"template":"aec-cuda","gpus":1, ...}

NEXT
