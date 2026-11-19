#!/usr/bin/env bash
# Install Cloud Hypervisor + ch-remote on the host. The PRIMARY binary
# is the Platinum CH FORK built by build-patched-ch.sh (kortix-ai/cloud-hypervisor
# @ v52.0-uffd-resnap-fix). The upstream download below is only a fallback if that
# build can't run — and it MUST be v52.0, not v51.1: v51.1 has a vsock-boot
# regression (guest registers PF_VSOCK but the CP→guest handshake times out → every
# first spawn dies "guest not ready").

set -euo pipefail
[ "$(id -u)" -eq 0 ] || { echo "Run as root"; exit 1; }

# Fallback-download version ONLY. The patched fork (build-patched-ch.sh) is primary.
CH_VERSION="${CH_VERSION:-v52.0}"
# The downloads are checked against pinned sha256s before they are made
# executable: both land in /usr/local/bin as root, cloud-hypervisor then gets
# CAP_NET_ADMIN, and ch-remote is never replaced by the fork build. Digests are
# GitHub's asset digests for the upstream x86_64 static release assets; the v52.0
# ch-remote-static one is what every Dev and Prod host runs as
# /usr/local/bin/ch-remote (cross-checked 2026-10-22). Another CH_VERSION needs
# CH_SHA256 + CH_REMOTE_SHA256 from that release, or the install refuses.
case "$CH_VERSION" in
  v52.0) pin_ch=829af01ff075bb96c4f183905134c453a88d68cbabdc6b87df21098842581ee9
         pin_remote=d4e8709ed3ef8ba5c66d98770342a2d7c3c96174cfa9c5ae9e3e55de999869a3 ;;
  *)     pin_ch=""; pin_remote="" ;;
esac
CH_SHA256="${CH_SHA256:-$pin_ch}"
CH_REMOTE_SHA256="${CH_REMOTE_SHA256:-$pin_remote}"
if [ -z "$CH_SHA256" ] || [ -z "$CH_REMOTE_SHA256" ]; then
  echo "[!] no pinned sha256 for Cloud Hypervisor ${CH_VERSION}: set CH_SHA256 and CH_REMOTE_SHA256 from that release's assets"
  exit 2
fi
ARCH=$(uname -m)
INSTALL_DIR=/usr/local/bin

log() { printf "\n\033[36m▶ %s\033[0m\n" "$*"; }
ok()  { printf "\033[32m✓ %s\033[0m\n" "$*"; }

# Resolve the script's own dir NOW, before `cd /tmp` below — $0 is relative
# ("infra/ch/install.sh"), so resolving it after the cd fails ("cd: infra/ch: No
# such file or directory") and silently leaves CH unpatched / the install broken.
HERE_CH="$(cd "$(dirname "$0")" && pwd)"

log "Downloading Cloud Hypervisor ${CH_VERSION} for ${ARCH}"
# A private directory, not /tmp itself: what is verified is what gets installed.
DL_DIR="$(mktemp -d)"
trap 'rm -rf "$DL_DIR"' EXIT
cd "$DL_DIR"
# Drop `-q` so a 404 / DNS failure shows up in the operator's terminal
# instead of leaving them with a silently-missing binary. --fail makes
# 404/5xx exit non-zero; -L follows redirects.
curl -fL --retry 3 --retry-delay 2 \
  "https://github.com/cloud-hypervisor/cloud-hypervisor/releases/download/${CH_VERSION}/cloud-hypervisor-static" \
  -o cloud-hypervisor
curl -fL --retry 3 --retry-delay 2 \
  "https://github.com/cloud-hypervisor/cloud-hypervisor/releases/download/${CH_VERSION}/ch-remote-static" \
  -o ch-remote
[ -s cloud-hypervisor ] && [ -s ch-remote ] || { echo "[!] download failed — release ${CH_VERSION} unreachable?"; exit 2; }
for pair in "cloud-hypervisor $CH_SHA256" "ch-remote $CH_REMOTE_SHA256"; do
  f=${pair%% *}; want=${pair#* }
  got=$(sha256sum "$f" | cut -c1-64)
  [ "$got" = "$want" ] || { echo "[!] $f ${CH_VERSION} sha256 $got != pinned $want — refusing to install"; exit 2; }
done
chmod +x cloud-hypervisor ch-remote
mv cloud-hypervisor ch-remote ${INSTALL_DIR}/

# RX-stall patch — REQUIRED for snapshot-restore to work. The OFFICIAL binary
# intermittently stalls inbound virtio-net RX (~35%) after a demand-paged restore
# (the host TAP backs up); see infra/ch/build-patched-ch.sh + patches/ for the
# root cause + fix. Build the patched cloud-hypervisor and install it over the
# official one (ch-remote stays official; the patch is net-RX only). Fall back to
# official with a LOUD warning if the build can't run — restore will then stall.
mkdir -p /var/platinum/data/builds
if command -v podman >/dev/null 2>&1 && [ -f "$HERE_CH/build-patched-ch.sh" ]; then
  log "Building RX-stall-patched cloud-hypervisor (~5 min)"
  if bash "$HERE_CH/build-patched-ch.sh" && [ -x "$HERE_CH/cloud-hypervisor" ]; then
    install -m0755 "$HERE_CH/cloud-hypervisor" ${INSTALL_DIR}/cloud-hypervisor
    install -m0755 "$HERE_CH/cloud-hypervisor" /var/platinum/data/builds/cloud-hypervisor-patched
    touch /var/platinum/data/builds/.ch-fork   # provenance: host-install skips rebuild iff present
    ok "Installed RX-stall-patched cloud-hypervisor (Platinum fork)"
  elif [ -x /var/platinum/data/builds/cloud-hypervisor-patched ]; then
    install -m0755 /var/platinum/data/builds/cloud-hypervisor-patched ${INSTALL_DIR}/cloud-hypervisor
    touch /var/platinum/data/builds/.ch-fork
    ok "Build failed; installed previously-built patched binary from /var/platinum/data/builds"
  else
    echo "[!] WARNING: patched CH build failed and no cached patched binary — using OFFICIAL cloud-hypervisor. SNAPSHOT-RESTORE RX WILL STALL ~35%. Re-run infra/ch/build-patched-ch.sh."
  fi
elif [ -x /var/platinum/data/builds/cloud-hypervisor-patched ]; then
  install -m0755 /var/platinum/data/builds/cloud-hypervisor-patched ${INSTALL_DIR}/cloud-hypervisor
  touch /var/platinum/data/builds/.ch-fork
  ok "Installed cached patched cloud-hypervisor (no podman to rebuild)"
else
  echo "[!] WARNING: no podman + no cached patched binary — using OFFICIAL cloud-hypervisor (restore RX stalls). Apply infra/ch/build-patched-ch.sh later."
fi

log "Granting CAP_NET_ADMIN to cloud-hypervisor for TAP creation"
setcap cap_net_admin+ep ${INSTALL_DIR}/cloud-hypervisor

log "Verifying"
${INSTALL_DIR}/cloud-hypervisor --version
${INSTALL_DIR}/ch-remote --version

ok "Cloud Hypervisor ${CH_VERSION} installed"
