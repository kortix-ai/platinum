# The GPU scrub image: a root disk that holds pt-gpu-scrub as its init, the
# NVIDIA driver for the fleet's guest kernel, and nothing else. Built on each GPU
# host by build-image.sh; the last stage is the one file gpu-scrub.ext4.
#
# The kernel, headers and driver branch are infra/templates/cuda's (that file says
# why each is what it is); infra/test/gpu-scrub.test.sh fails when they differ.
#
# Nothing here moves by itself: the base is named by digest, every package comes
# from one dated snapshot of the archive, and the driver by its exact version. To
# take a newer driver, change all three; the image's version (build-image.sh) and
# the host agent's gpuScrubVersion change with them.
ARG REPO=docker.io/library/ubuntu

# ubuntu:24.04 of 2026-12-14
FROM ${REPO}@sha256:541f4bc68ba6724c7bbf055e3f8e9fd1be134f690a5521a22e7904249ed82f09 AS index
ARG SNAPSHOT=20261220T000000Z
# The base has no CA certificates to check the snapshot's with; the signature on the
# archive's index, which decides what is installed, is checked all the same.
RUN rm -f /etc/apt/sources.list /etc/apt/sources.list.d/* \
 && printf 'Types: deb\nURIs: https://snapshot.ubuntu.com/ubuntu/%s\nSuites: noble noble-updates noble-security\nComponents: main restricted universe multiverse\nSigned-By: /usr/share/keyrings/ubuntu-archive-keyring.gpg\n' "$SNAPSHOT" > /etc/apt/sources.list.d/snapshot.sources \
 && printf 'Acquire::Retries "3";\nAcquire::https::Timeout "30";\n' > /etc/apt/apt.conf.d/90snapshot \
 && apt-get -qq -o Acquire::https::Verify-Peer=false update \
 && apt-get -qq -y -o Acquire::https::Verify-Peer=false install --no-install-recommends ca-certificates >/dev/null \
 && apt-get -qq update

FROM index AS modules
ARG DRIVER=595-server
ARG DRIVER_VERSION=595.112.07-0ubuntu0.24.04.1
ARG KVER=6.8.0-88
ARG KBUILD=6.8.0-88.89
ENV DEBIAN_FRONTEND=noninteractive
RUN apt-get install -y -qq --no-install-recommends build-essential curl kmod libelf1t64 zstd "nvidia-kernel-source-${DRIVER}-open=${DRIVER_VERSION}"
RUN cd /tmp && lp=https://launchpad.net/ubuntu/+archive/primary/+files \
 && for f in "linux-headers-${KVER}_${KBUILD}_all" "linux-headers-${KVER}-generic_${KBUILD}_amd64" "linux-modules-${KVER}-generic_${KBUILD}_amd64"; do \
      curl -fsSLO --retry 3 "$lp/$f.deb" || exit 1; done \
 && printf '%s\n' \
      "4d11136eb0c8f261619d76db54f20206789fc48a5ad083a4f9642833ada243bb  linux-headers-6.8.0-88_6.8.0-88.89_all.deb" \
      "f1a3e13beec9fd6279870ae0d978216f4b07d7c5f2a4b2226a463ad3b373350d  linux-headers-6.8.0-88-generic_6.8.0-88.89_amd64.deb" \
      "33517219eb7b4a86709b6863c74005596b57e37829fafc4f41d99f199de42745  linux-modules-6.8.0-88-generic_6.8.0-88.89_amd64.deb" \
    | sha256sum -c - \
 && dpkg --force-depends --unpack linux-headers-*.deb \
 && dpkg-deb -x linux-modules-*.deb /tmp/mods
# ecc is the kernel's own; nvidia.ko needs it.
RUN set -eu; src=$(ls -d /usr/src/nvidia-[0-9]*); mkdir /modules; \
    make -C "$src" -j"$(nproc)" modules SYSSRC="/usr/src/linux-headers-${KVER}-generic" KERNEL_UNAME="${KVER}-generic" >/tmp/make.log 2>&1 \
      || { tail -40 /tmp/make.log; exit 1; }; \
    strip --strip-debug -o /modules/nvidia.ko "$(find "$src" -name nvidia.ko)"; \
    strip --strip-debug -o /modules/nvidia-uvm.ko "$(find "$src" -name nvidia-uvm.ko)"; \
    unzstd -q "/tmp/mods/lib/modules/${KVER}-generic/kernel/crypto/ecc.ko.zst" -o /modules/ecc.ko; \
    [ "$(modinfo -F depends /modules/nvidia.ko)" = ecc ] && [ "$(modinfo -F depends /modules/nvidia-uvm.ko)" = nvidia ] \
      || { echo "the driver needs modules this image does not carry"; modinfo -F depends /modules/nvidia.ko; exit 1; }; \
    modinfo -p /modules/nvidia.ko | grep -q '^NVreg_NvLinkDisable:' && modinfo -p /modules/nvidia-uvm.ko | grep -q '^uvm_disable_hmm:' \
      || { echo "the driver lost a parameter pt-gpu-scrub.c sets"; exit 1; }

FROM index AS disk
ARG DRIVER=595-server
ARG DRIVER_VERSION=595.112.07-0ubuntu0.24.04.1
ARG VERSION=dev
ENV DEBIAN_FRONTEND=noninteractive
RUN apt-get install -y -qq --no-install-recommends e2fsprogs gcc kmod libc6-dev \
      "libnvidia-compute-${DRIVER}=${DRIVER_VERSION}" "nvidia-kernel-common-${DRIVER}=${DRIVER_VERSION}"
COPY --from=modules /modules /r/modules
COPY pt-gpu-scrub.c /src/
# The chroot run gets as far as looking for a GPU: every library it needs is there.
RUN set -eu; lib=/usr/lib/x86_64-linux-gnu; \
    mkdir -p /r/dev /r/proc /r/sys /r/tmp /r/etc /r$lib /r/lib64 /r/usr/sbin /out; \
    ln -s usr/lib /r/lib; \
    gcc -O3 -DPT_SCRUB_VERSION="\"$VERSION\"" -o /r/usr/sbin/pt-gpu-scrub /src/pt-gpu-scrub.c; \
    driver=$(modinfo -F version /r/modules/nvidia.ko); \
    for l in libcuda libnvidia-ptxjitcompiler libnvidia-ml; do \
      [ -f "$lib/$l.so.$driver" ] || { echo "the kernel module is $driver, there is no $l.so.$driver"; exit 1; }; \
      cp "$lib/$l.so.$driver" "/r$lib/$l.so.1"; \
    done; \
    cp -L /lib64/ld-linux-x86-64.so.2 /r/lib64/; \
    cp -L $lib/libc.so.6 $lib/libm.so.6 $lib/libdl.so.2 $lib/libpthread.so.0 $lib/librt.so.1 $lib/libgcc_s.so.1 /r$lib/; \
    ls /lib/firmware/nvidia/"$driver"/gsp_*.bin >/dev/null; \
    mkdir -p /r/usr/lib/firmware/nvidia; cp -r /lib/firmware/nvidia/"$driver" /r/usr/lib/firmware/nvidia/; \
    ldconfig -r /r; \
    chroot /r /usr/sbin/pt-gpu-scrub | tee /tmp/dry; grep -q '/sys/bus/pci/devices: No such file' /tmp/dry; \
    mke2fs -q -t ext4 -O ^has_journal -m 0 -d /r /out/gpu-scrub.ext4 "$(($(du -sm /r | cut -f1) + 48))M"

FROM scratch
COPY --from=disk /out/gpu-scrub.ext4 /
