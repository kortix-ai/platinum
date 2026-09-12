#!/usr/bin/env bash

# Ensure the running host kernel has the nftables modules required by sandbox
# isolation and protected-secret delivery. This repairs incomplete kernel
# package installs without changing the running kernel or rebooting the host.

set -euo pipefail

NFT_BIN="${PT_NFT_BIN:-nft}"
UNAME_BIN="${PT_UNAME_BIN:-uname}"
APT_GET_BIN="${PT_APT_GET_BIN:-apt-get}"
DEPMOD_BIN="${PT_DEPMOD_BIN:-depmod}"
MODPROBE_BIN="${PT_MODPROBE_BIN:-modprobe}"

if "$NFT_BIN" list ruleset >/dev/null 2>&1; then
  printf 'host netfilter: available\n'
  exit 0
fi

kernel_release="$($UNAME_BIN -r)"
printf 'host netfilter: repairing module packages for %s\n' "$kernel_release"

export DEBIAN_FRONTEND=noninteractive
"$APT_GET_BIN" update -qq
"$APT_GET_BIN" install -y -q --reinstall \
  "linux-modules-$kernel_release" \
  "linux-modules-extra-$kernel_release"
"$DEPMOD_BIN" -a "$kernel_release"

for module in nfnetlink nf_tables; do
  if ! module_output="$($MODPROBE_BIN "$module" 2>&1)"; then
    printf 'host netfilter: modprobe %s failed: %s\n' "$module" "$module_output" >&2
    exit 1
  fi
done

if ! nft_output="$($NFT_BIN list ruleset 2>&1)"; then
  printf 'host netfilter: nft remains unavailable after package repair: %s\n' "$nft_output" >&2
  exit 1
fi

printf 'host netfilter: repaired for %s\n' "$kernel_release"
