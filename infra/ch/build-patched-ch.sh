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
# Build from the Platinum CH FORK (fixes committed on a branch) — the authoritative
# source. kortix-ai/cloud-hypervisor @ v52.0-uffd-resnap-fix = upstream v52.0 + the
# net.rs RX-stall fix + the tsc/prefault/UFFD-resnap migration fixes. This supersedes
# the old clone-upstream-then-apply-patches/ flow (patches/ is kept as the
# human-readable record of what the branch carries). Override CH_REPO/CH_REF to pin
# a different ref.
CH_REPO="${CH_REPO:-https://github.com/kortix-ai/cloud-hypervisor.git}"
CH_REF="${CH_REF:-v52.0-uffd-resnap-fix}"
HERE="$(cd "$(dirname "$0")" && pwd)"
PATCH_DIR="$HERE/patches"
WORK="${WORK:-/var/tmp/ch-patched-build}"
# Container runtime: podman OR docker (CI hosts have docker; dev laptops podman).
RUNTIME="${RUNTIME:-}"
RUST_IMAGE="${RUST_IMAGE:-docker.io/library/rust:latest}"

log() { printf "\n\033[36m▶ %s\033[0m\n" "$*"; }
# RUNTIME=native builds with the host's own cargo (no container) — use on an
# x86_64 Linux box with rust installed (e.g. a drained host). On an arm laptop
# the container path would cross-compile under qemu (very slow), so native on a
# real x86_64 box is the fast path. Auto-pick: native if cargo present & no
# container runtime, else podman/docker.
if [ -z "$RUNTIME" ]; then
  if command -v podman >/dev/null; then RUNTIME=podman
  elif command -v docker >/dev/null; then RUNTIME=docker
  elif command -v cargo >/dev/null; then RUNTIME=native
  else echo "[!] need podman, docker, or a native cargo to build CH"; exit 2; fi
fi

log "Cloning Platinum CH fork ${CH_REPO}@${CH_REF}"
rm -rf "$WORK"; git clone --depth 1 --branch "$CH_REF" "$CH_REPO" "$WORK" \
  || { echo "[!] clone failed — is $CH_REPO@$CH_REF reachable?"; exit 2; }

# RECONCILE: the fork branch carries the UFFD/tsc/prefault fixes but may NOT carry
# every Platinum patch (the v52.0-uffd-resnap-fix branch is missing the net.rs
# RX-stall fix). Apply each patch in patches/ ONLY if it isn't already present.
# This makes the build complete regardless of how far the fork branch has caught up.
#
# THREE OUTCOMES, NOT TWO (fixed 2026-08-14). This loop used to treat `git apply
# --check` failing as proof the patch was already in the tree, and print "already
# on CH_REF — skip". But --check fails for TWO completely different reasons: the
# change is already there, or the patch does not apply at all (the fork moved, the
# hunk context drifted, the patch is malformed). Those were indistinguishable, so
# a patch that could not be applied was silently dropped and the build produced a
# binary missing it, reporting success. The only thing standing between that and
# prod was the single hard grep below, which covers 0001 and nothing else.
#
# `--reverse --check` is the honest test for "already applied": it succeeds only
# if the change IS in the tree (the patch can be un-applied). Failing BOTH
# directions means the patch applies to nothing and matches nothing — that is a
# broken patch series, and it is fatal.
log "Reconciling Platinum patch series against $CH_REF"
for p in "$PATCH_DIR"/*.patch; do
  if git -C "$WORK" apply --check "$p" 2>/dev/null; then
    echo "  • applying $(basename "$p") (absent on $CH_REF)"
    git -C "$WORK" apply "$p" || { echo "[!] FAILED to apply $(basename "$p")"; exit 2; }
  elif git -C "$WORK" apply --check --reverse "$p" 2>/dev/null; then
    echo "  • $(basename "$p") already on $CH_REF — skip"
  else
    echo "[!] FATAL: $(basename "$p") NEITHER applies to $CH_REF NOR is already present."
    echo "           The patch and the fork have diverged. Skipping it here is how a"
    echo "           merged fix ends up missing from the binary with the build green —"
    echo "           refuse instead. Rebase the patch onto $CH_REF, or fold it into the fork."
    exit 2
  fi
done
# HARD gate: the RX-stall fix MUST be present (in the branch or just applied), or
# every restored VM stalls ~35% — don't ship a binary that silently lacks it.
grep -q "FAA patch (Platinum)\|register the TAP RX" "$WORK/virtio-devices/src/net.rs" 2>/dev/null \
  || { echo "[!] FATAL: net.rs RX-stall fix absent after reconciliation"; exit 2; }

# Build env quirk: the host/container cargo may reject workspace `resolver = "3"`
# ("valid options are 1 or 2"). resolver 2 vs 3 only changes feature unification —
# no effect on the fixes — so downgrade if present. (No-op once the toolchain accepts 3.)
sed -i 's/^resolver = "3"/resolver = "2"/' "$WORK/Cargo.toml" 2>/dev/null || true

log "Building (${RUNTIME}; glibc; ~5-10 min)"
if [ "$RUNTIME" = native ]; then
  # nice'd so a build on a (drained but live) host doesn't starve any VMs.
  ( cd "$WORK" && nice -n 19 cargo build --release --bin cloud-hypervisor )
else
  "$RUNTIME" run --rm -v "$WORK:/src" -w /src "$RUST_IMAGE" \
    cargo build --release --bin cloud-hypervisor
fi

BIN="$WORK/target/release/cloud-hypervisor"
[ -x "$BIN" ] || { echo "[!] build produced no binary"; exit 2; }
cp "$BIN" "$HERE/cloud-hypervisor"
"$HERE/cloud-hypervisor" --version
log "Patched CH at $HERE/cloud-hypervisor (sha256 $(sha256sum "$HERE/cloud-hypervisor" | cut -d' ' -f1))"
