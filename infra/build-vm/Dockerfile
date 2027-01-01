# The builder image: the root disk of a build VM, which holds what the host agent
# calls to build a template and to bake its rootfs, at the hosts' own versions
# (Ubuntu 24.04). build-image.sh builds it on each host and bakes it as every
# template is, so a build VM boots the way a sandbox does.
#
# Not in here: the host agent, its scripts and the kernel's modules. They go with
# the host and come to the VM on disks of their own.
#
# Nothing here moves by itself: the base is named by digest and every package comes
# from one dated snapshot of the archive (infra/gpu-scrub/Dockerfile has the same).
# To take newer ones, change both; the image's version changes with this file.
ARG REPO=docker.io/library/ubuntu

# ubuntu:24.04 of 2026-12-14
FROM ${REPO}@sha256:541f4bc68ba6724c7bbf055e3f8e9fd1be134f690a5521a22e7904249ed82f09
ARG SNAPSHOT=20261220T000000Z
ENV DEBIAN_FRONTEND=noninteractive
# The base has no CA certificates to check the snapshot's with; the signature on the
# archive's index, which decides what is installed, is checked all the same.
RUN rm -f /etc/apt/sources.list /etc/apt/sources.list.d/* \
 && printf 'Types: deb\nURIs: https://snapshot.ubuntu.com/ubuntu/%s\nSuites: noble noble-updates noble-security\nComponents: main restricted universe multiverse\nSigned-By: /usr/share/keyrings/ubuntu-archive-keyring.gpg\n' "$SNAPSHOT" > /etc/apt/sources.list.d/snapshot.sources \
 && printf 'Acquire::Retries "3";\nAcquire::https::Timeout "30";\n' > /etc/apt/apt.conf.d/90snapshot \
 && apt-get -qq -o Acquire::https::Verify-Peer=false update \
 && apt-get -qq -y -o Acquire::https::Verify-Peer=false install --no-install-recommends ca-certificates >/dev/null \
 && apt-get -qq update \
 && apt-get -qq -y install --no-install-recommends \
      podman buildah crun netavark aardvark-dns uidmap iptables nftables \
      e2fsprogs file git python3-minimal tar xz-utils zstd \
      iproute2 iputils-ping kmod procps >/dev/null \
 && rm -rf /var/lib/apt/lists/* /var/cache/apt/*.bin /var/log/apt /var/log/dpkg.log

# podman as on the hosts (host-install.sh, ensure-build-rootless.sh): short names are
# Docker Hub's, there is no systemd to ask for a cgroup or a journal, and layers are
# staged in the image store.
RUN mkdir -p /etc/containers/registries.conf.d /etc/containers/containers.conf.d \
 && printf 'unqualified-search-registries = ["docker.io"]\n' > /etc/containers/registries.conf.d/00-platinum-unqualified.conf \
 && printf '[storage]\ndriver = "overlay"\ngraphroot = "/var/lib/containers/storage"\nrunroot = "/run/containers/storage"\n' > /etc/containers/storage.conf \
 && printf '[engine]\ncgroup_manager = "cgroupfs"\nevents_logger = "file"\nimage_copy_tmp_dir = "storage"\n' > /etc/containers/containers.conf.d/00-platinum.conf
