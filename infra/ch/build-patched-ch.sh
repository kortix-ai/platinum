#!/usr/bin/env bash
# Build a Cloud Hypervisor v52.0 binary with the Platinum RX-stall patch
# (patches/0001-net-rx-tap-always-listen.patch).
#
# WHY THIS EXISTS — the bug:
#   A microVM restored from a memory snapshot with demand-paged memory
#   (--restore ...,prefault=off / memory_restore_mode=ondemand UFFD) hits an
#   intermittent virtio-net RX stall: ~35% of inbound connections hang ~6s and
#   the host TAP backs up. Cold-boot VMs never stall. Root cause (verified by
#   tcpdump-at-tap + reading CH source): NetEpollHandler::run registers the host
#   TAP fd on epoll ONLY IF used_idx < avail_idx — a read of the guest avail ring.
#   Under demand-paged restore that page is cold → faults/returns stale 0 → gate
#   false → TAP never on epoll → inbound RX stalls. PR #8004's resume-kick (in
#   v52) races UFFD page residency, so it doesn't cover this. prefault=on makes it
#   WORSE (widens the UFFD race). No upstream issue/PR exists for our case.
#
# THE FIX: always register the TAP RX listener at worker start (drop the cold-
# memory gate). process_rx() unregisters when there are no RX descriptors, so
# always-arming is self-correcting (this is what Firecracker does). Verified on
# prod: restored-VM proxy stalls 35% → ~0.
#
# Output: ./cloud-hypervisor (patched, glibc, x86_64). Run as: bash build-patched-ch.sh
set -euo pipefail
CH_VERSION="${CH_VERSION:-v52.0}"
HERE="$(cd "$(dirname "$0")" && pwd)"
WORK="${WORK:-/var/tmp/ch-patched-build}"
RUST_IMAGE="${RUST_IMAGE:-docker.io/library/rust:latest}"

# Patch set (applied in lexicographic order; each touches a disjoint file):
#   0001-net-rx-tap-always-listen.patch    — virtio-net RX stall fix (header above)
#   0002-uffd-prefault-background.patch    — upstream 6ef9b586158e backport:
#       the UFFD handler background-prefaults ALL pages after an ondemand
#       restore and logs "UFFD handler: prefault done in …". Without it, a
#       re-snapshot of an ondemand-restored VM captures only the resident
#       pages (incomplete memory image → braindead guest on the next
#       resume), and the host-agent's snapshot-safety gate can never
#       confirm prefault, so every gated stop degrades to disk-only.
#       Regenerate ONLY if CH_VERSION changes: cherry-pick 6ef9b586158e
#       onto the new tag, `git format-patch -1 --stdout`.
#       Prod has run v52.0 + this exact commit since 2026-05-28.
log() { printf "\n\033[36m▶ %s\033[0m\n" "$*"; }
command -v podman >/dev/null || { echo "[!] podman required to build CH"; exit 2; }
ls "$HERE"/patches/*.patch >/dev/null 2>&1 || { echo "[!] no patches in $HERE/patches/"; exit 2; }

log "Cloning Cloud Hypervisor ${CH_VERSION}"
rm -rf "$WORK"; git clone --depth 1 --branch "$CH_VERSION" \
  https://github.com/cloud-hypervisor/cloud-hypervisor.git "$WORK"

for P in "$HERE"/patches/*.patch; do
  log "Applying $(basename "$P")"
  git -C "$WORK" apply --check "$P"   # fail loudly before half-applying the set
  git -C "$WORK" apply "$P"
done

# Build env quirk: the host/container cargo rejects workspace `resolver = "3"`
# ("valid options are 1 or 2"). resolver 2 vs 3 only changes feature unification —
# zero effect on the net.rs fix — so downgrade it to build. (Drop this once the
# build toolchain accepts resolver 3.)
sed -i 's/^resolver = "3"/resolver = "2"/' "$WORK/Cargo.toml"

log "Building (rust container; glibc; ~5 min with warm crate cache)"
sha256sum "$HERE"/patches/*.patch > "$WORK/.applied-patches"  # provenance manifest
podman run --rm -v "$WORK:/src" -w /src "$RUST_IMAGE" \
  cargo build --release --bin cloud-hypervisor

BIN="$WORK/target/release/cloud-hypervisor"
[ -x "$BIN" ] || { echo "[!] build produced no binary"; exit 2; }
cp "$BIN" "$HERE/cloud-hypervisor"
"$HERE/cloud-hypervisor" --version
# Capability self-check: --version stays "v52.0-dirty" regardless of patch
# count, but the prefault commit's log format string lives in .rodata, so a
# byte-scan proves 0002 made it in (the host-agent runs the same probe).
grep -qa "prefault done" "$HERE/cloud-hypervisor" \
  && echo "    capability check: background-prefault PRESENT" \
  || { echo "[!] capability check FAILED: binary lacks the prefault commit (0002 not applied?)"; exit 2; }
log "Patched CH at $HERE/cloud-hypervisor ($(sed 's/  .*patches\// /' "$WORK/.applied-patches" | tr '\n' ';'))"
