# The GPU scrub image: a root disk that holds pt-gpu-scrub as its init, the
# NVIDIA driver for the fleet's guest kernel, and nothing else. Built on each GPU
# host by build-image.sh; the last stage is the one file gpu-scrub.ext4.
#
# The kernel, headers and driver branch are infra/templates/cuda's (that file says
# why each is what it is); infra/test/gpu-scrub.test.sh fails when they differ.
ARG BASE=docker.io/library/ubuntu:24.04

FROM ${BASE} AS index
RUN apt-get update -qq

FROM index AS modules
ARG DRIVER=595-server
ARG KVER=6.8.0-88
ARG KBUILD=6.8.0-88.89
ENV DEBIAN_FRONTEND=noninteractive
RUN apt-get install -y -qq --no-install-recommends build-essential ca-certificates curl kmod libelf1t64 zstd "nvidia-kernel-source-${DRIVER}-open"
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
ENV DEBIAN_FRONTEND=noninteractive
RUN apt-get install -y -qq --no-install-recommends e2fsprogs gcc kmod libc6-dev \
      "libnvidia-compute-${DRIVER}" "nvidia-kernel-common-${DRIVER}"
COPY --from=modules /modules /r/modules
COPY pt-gpu-scrub.c /src/
# The chroot run gets as far as looking for a GPU: every library it needs is there.
RUN set -eu; lib=/usr/lib/x86_64-linux-gnu; \
    mkdir -p /r/dev /r/proc /r/sys /r/tmp /r/etc /r$lib /r/lib64 /r/usr/sbin /out; \
    ln -s usr/lib /r/lib; \
    gcc -O3 -o /r/usr/sbin/pt-gpu-scrub /src/pt-gpu-scrub.c; \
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
