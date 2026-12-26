# The GPU template to start from: infra/templates/cuda (the NVIDIA driver for the
# fleet's guest kernel) with PyTorch for CUDA installed. Build it like any other:
#
#   pt template build cuda-pytorch --repo https://github.com/kortix-ai/platinum \
#     --subdir infra/templates/cuda-pytorch --cpu 4 --ram 16384 --disk 40 --size-mb 20480
#
# `python3 -c "import torch"` works as it is, and `pip install` adds to the same
# Python. Everything is pinned: the base image by digest, Ubuntu's packages (the
# driver too) by the day of the archive, Python's by hash (requirements.txt).
#
# The kmod stage is the one of infra/templates/cuda, line for line
# (infra/test/cuda-pytorch-template.test.sh compares them).
ARG DRIVER=595-server

FROM ubuntu:24.04@sha256:541f4bc68ba6724c7bbf055e3f8e9fd1be134f690a5521a22e7904249ed82f09 AS index
# Ubuntu's archive as it was at this moment: snapshot.ubuntu.com keeps every
# version, the live archive only the last. The image has no CA certificates to
# check that host with yet; apt checks the archive's own signature either way.
ARG UBUNTU_SNAPSHOT=20261226T000000Z
RUN printf 'APT::Snapshot "%s";\nAcquire::Retries "5";\n' "$UBUNTU_SNAPSHOT" > /etc/apt/apt.conf.d/50snapshot \
 && apt-get -o Acquire::https::Verify-Peer=false update -qq \
 && apt-get -o Acquire::https::Verify-Peer=false install -y -qq --no-install-recommends ca-certificates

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
RUN apt-get install -y -qq --no-install-recommends build-essential curl git kmod python3 python3-dev python3-pip python3-venv \
      "nvidia-utils-${DRIVER}" "libnvidia-compute-${DRIVER}" "nvidia-kernel-common-${DRIVER}" nvidia-modprobe \
 && rm -rf /var/lib/apt/lists/* /etc/apt/apt.conf.d/50snapshot
# The sandbox is the environment: pip may install next to Ubuntu's own packages.
RUN printf '[global]\nbreak-system-packages = true\n' > /etc/pip.conf
COPY requirements.txt /tmp/requirements.txt
RUN pip install --no-cache-dir --progress-bar off --require-hashes -r /tmp/requirements.txt && rm /tmp/requirements.txt
COPY --from=kmod /lib/modules/ /lib/modules/
# The driver refuses user space or firmware of another version, at run time only.
RUN set -eu; mod=$(modinfo -F version /lib/modules/*/updates/nvidia.ko) \
 && for p in "nvidia-utils-${DRIVER}" "libnvidia-compute-${DRIVER}"; do \
      v=$(dpkg-query -W -f '${Version}' "$p"); \
      [ "${v%%-*}" = "$mod" ] || { echo "$p is $v, the kernel module is $mod"; exit 1; }; \
    done \
 && ls "/lib/firmware/nvidia/$mod"/gsp_*.bin && echo "driver $mod: module, user space and firmware match"
# PyTorch loads, is a CUDA build, and its CUDA is one this driver runs. No GPU is
# needed to ask the driver's library which CUDA it speaks.
COPY check.py /tmp/check.py
RUN python3 /tmp/check.py && rm /tmp/check.py
