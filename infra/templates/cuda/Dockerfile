# A GPU sandbox template: the NVIDIA driver and CUDA, for the fleet's guest
# kernel (infra/kernel). Build it like any other template:
#
#   pt template build cuda --repo https://github.com/kortix-ai/platinum \
#     --subdir infra/templates/cuda --cpu 4 --ram 16384 --disk 40 --size-mb 12288
#
# It adds three things to a stock image, and any image of yours can do the same:
#   1. NVIDIA's open kernel modules, built against the guest kernel's headers
#      and left in /lib/modules/<guest kernel>/updates (Turing or newer GPUs);
#   2. the matching user space: nvidia-smi, libcuda, the GSP firmware;
#   3. kmod, so pt-init can load the modules when a GPU is attached.
#
# The driver branch is the DRIVER build argument. The two halves must be the
# same version: both install from the one package index of the stage below, and
# the last step fails the build when they differ all the same.
ARG DRIVER=595-server

FROM ubuntu:24.04 AS index
RUN apt-get update -qq

FROM index AS kmod
ARG DRIVER
# The guest kernel every host boots. The archive dropped this build; Launchpad
# keeps it (infra/kernel/README.md).
ARG KVER=6.8.0-88
ARG KBUILD=6.8.0-88.89
ENV DEBIAN_FRONTEND=noninteractive
RUN apt-get install -y -qq --no-install-recommends build-essential ca-certificates curl kmod libelf1t64 "nvidia-kernel-source-${DRIVER}-open"
RUN cd /tmp && lp=https://launchpad.net/ubuntu/+archive/primary/+files \
 && curl -fsSLO "$lp/linux-headers-${KVER}_${KBUILD}_all.deb" \
 && curl -fsSLO "$lp/linux-headers-${KVER}-generic_${KBUILD}_amd64.deb" \
 && printf '%s\n' \
      "4d11136eb0c8f261619d76db54f20206789fc48a5ad083a4f9642833ada243bb  linux-headers-6.8.0-88_6.8.0-88.89_all.deb" \
      "f1a3e13beec9fd6279870ae0d978216f4b07d7c5f2a4b2226a463ad3b373350d  linux-headers-6.8.0-88-generic_6.8.0-88.89_amd64.deb" \
    | sha256sum -c - \
 && dpkg --force-depends --unpack linux-headers-*.deb
RUN src=$(ls -d /usr/src/nvidia-[0-9]*) out="/lib/modules/${KVER}-generic/updates" \
 && make -C "$src" -j"$(nproc)" modules SYSSRC="/usr/src/linux-headers-${KVER}-generic" KERNEL_UNAME="${KVER}-generic" >/tmp/make.log 2>&1 \
    || { tail -40 /tmp/make.log; exit 1; } \
 && mkdir -p "$out" && find "$src" -name 'nvidia*.ko' -exec strip --strip-debug {} + -exec cp -t "$out" {} + \
 && ls -l "$out"

FROM index
ARG DRIVER
ENV DEBIAN_FRONTEND=noninteractive
RUN apt-get install -y -qq --no-install-recommends ca-certificates curl kmod python3 python3-pip \
      "nvidia-utils-${DRIVER}" "libnvidia-compute-${DRIVER}" "nvidia-kernel-common-${DRIVER}" nvidia-modprobe \
 && rm -rf /var/lib/apt/lists/*
COPY --from=kmod /lib/modules/ /lib/modules/
# The driver refuses user space or firmware of another version, at run time only.
RUN set -eu; mod=$(modinfo -F version /lib/modules/*/updates/nvidia.ko) \
 && for p in "nvidia-utils-${DRIVER}" "libnvidia-compute-${DRIVER}"; do \
      v=$(dpkg-query -W -f '${Version}' "$p"); \
      [ "${v%%-*}" = "$mod" ] || { echo "$p is $v, the kernel module is $mod"; exit 1; }; \
    done \
 && ls "/lib/firmware/nvidia/$mod"/gsp_*.bin && echo "driver $mod: module, user space and firmware match"
