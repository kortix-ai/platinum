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
# Build from the Platinum CH FORK — the authoritative source.
# kortix-ai/cloud-hypervisor branch v52.0-uffd-resnap-fix = upstream v52.0 + the
# background-prefault commit; patches/ adds the rest (see RECONCILE below).
#
# PINNED, not followed: the fork is checked out at one exact commit and built in
# one exact image, both by digest. A branch name and `rust:latest` let whoever
# can push to the fork, or the next Docker Hub rebuild, change the VMM every host
# runs as root with CAP_NET_ADMIN, with no change in this repo. The pins are the
# inputs of the binary the whole fleet runs today: every Dev and Prod host's
# /usr/local/bin/cloud-hypervisor is sha256 34667cc23b8a8d9e… (rolled 2026-10-18),
# built from fork commit ae713bde (the branch head; it has not moved since it was
# created 2026-05-28) + patches/0001-0006 with rustc 1.99.1 / Debian GCC 14.2.0-19,
# i.e. rust:latest = rust:1.99.1-trixie as Docker Hub served it 2026-10-16..21
# (index digest e259494b…). Rebuilding these pins reproduced that binary
# bit-for-bit on 2026-10-22. To move either pin: change it here, rebuild, and
# say in the commit what the new sha256 is and why.
# patches/0007 (2026-10-29, prefault on its own thread) changes the output, not
# the pins: the same fork commit and image + 0001-0007 build sha256
# fd5481cd283ea23ec63e9b06128fd6c76606bd123d0c0979671ad68161dee455. Hosts keep
# 34667cc2… until a deploy-hosts run with ch=patched reaches them.
# patches/0008 (2026-10-29, replay the wake-up pages): 0001-0008 build sha256
# 670b681b35e27b66da4dd00d930ec499c974136f74afa08d0bc57186343eb3d6.
# patches/0010 (2026-10-30, install the head of the wake-up list before the
# guest runs; 0009 is the incremental-snapshot draft #2206, not on main):
# 0001-0008 + 0010 build sha256
# d50411522d116731b6d7d0a707868d2f2a38a84db6f3532298de6dc2b2824db7.
# patches/0012 (2026-12-03, write a restore's wake-up pages to a file the host
# asks for, so a template restore can record its list; 0011 is the demand-fault
# block-read draft #2407, not on main): 0001-0008 + 0010 + 0012 build sha256
# 2df2a7370e33b1d4f29d8a0b3c1af2896885a3ebaf027aa32092ac5a81272248.
# patches/0013 (2026-12-15, serve a restore's snapshot holes natively when the
# host asks; rebuilding 0001-0012 with these pins gave 2df2a737… again):
# 0001-0008 + 0010 + 0012 + 0013 build sha256
# 93f18628b419aa8537ec3d7b908451381a7b541ad65edb9a0b6d91364690a1b0.
# patches/0014 (2026-12-24, the prefault on several threads when the host
# asks; rebuilding 0001-0013 with these pins gave 93f18628… again):
# 0001-0008 + 0010 + 0012 + 0013 + 0014 build sha256
# d547f9376a7b7cad1b1553514ff3a36f3e3b959dcc14270529b28c85800766f5.
# patches/0016 (2026-12-24, the io_uring backend keeps each read/write's
# iovec array until its completion is reaped, and a read or write that moved
# fewer bytes than it asked for fails with EIO instead of looking done):
# 0001-0008 + 0010 + 0012 + 0013 + 0014 + 0016 build sha256
# 4a0653075198c50f52b84fc9783a4fd459344150007affd73e9ded7fa69da177.
# patches/0015 (2026-12-24, a write of at least 64 KiB of whole zero blocks
# becomes a hole punch when the VMM's environment has PT_CH_ZERO_PUNCH=1):
# 0001-0008 + 0010 + 0012 + 0013 + 0014 + 0015 + 0016 build sha256
# ec5b4ad0471fda1681433bf66d98556cf4083286e41077e18e0525f269f86d11.
# patches/0017 (2026-12-25, a restore can map the snapshot's memory privately
# instead of copying it when the host leaves "restore-mmap" beside it; the
# balloon, virtio-mem, vhost-user and local migration never write such a
# region's file): 0001-0008 + 0010 + 0012 + 0013 + 0014 + 0015 + 0016 + 0017
# build sha256 fc4e245ba7d723e216f6d7051bbf7ee595ee82ebc6a90704ee70cc07d5898636.
# patches/0018 (2026-12-25, a guest flush of a raw disk is an fdatasync of the
# image instead of an fsync when the VMM's environment has PT_CH_FLUSH_DATASYNC=1;
# rebuilding 0001-0017 with these pins gave fc4e245b… again):
# 0001-0008 + 0010 + 0012 + 0013 + 0014 + 0015 + 0016 + 0017 + 0018 build sha256
# 3275628a582b3d52029602d3ec7fbd905db0c87beee06fddcc713099b9fccfb7.
CH_REPO="${CH_REPO:-https://github.com/kortix-ai/cloud-hypervisor.git}"
# A full 40-hex commit. A branch or tag name is refused (it can move).
CH_REF="${CH_REF:-ae713bdeffdef73d32fc586b842767b8a10260bf}"
HERE="$(cd "$(dirname "$0")" && pwd)"
PATCH_DIR="$HERE/patches"
WORK="${WORK:-/var/tmp/ch-patched-build}"
# Container runtime: podman OR docker (CI hosts have docker; dev laptops podman).
RUNTIME="${RUNTIME:-}"
# rust:1.99.1-trixie, pinned by index digest (podman and docker both pull a
# digest-only reference; tag@digest is not portable across podman versions).
RUST_IMAGE="${RUST_IMAGE:-docker.io/library/rust@sha256:e259494b14672950a909b4c54527e19d29cae6ebf980672114c8bb85e5594e4a}"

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

printf '%s' "$CH_REF" | grep -Eqx '[0-9a-f]{40}' \
  || { echo "[!] CH_REF must be a full 40-hex commit sha, not a branch or tag (got: $CH_REF)"; exit 2; }
if [ "$RUNTIME" != native ]; then
  case "$RUST_IMAGE" in
    *@sha256:*) ;;
    *) echo "[!] RUST_IMAGE must be pinned by digest (…@sha256:<64 hex>), not a tag (got: $RUST_IMAGE)"; exit 2 ;;
  esac
fi

log "Fetching Platinum CH fork ${CH_REPO}@${CH_REF}"
# Fetch the one commit by sha (GitHub serves any reachable commit) and check
# that HEAD is exactly it. --no-tags keeps `git describe` failing as it did for
# the fleet build, so the binary still reports v52.0.0 and stays reproducible.
rm -rf "$WORK"; mkdir -p "$WORK"
{ git -C "$WORK" init -q \
  && git -C "$WORK" fetch -q --depth 1 --no-tags "$CH_REPO" "$CH_REF" \
  && git -C "$WORK" checkout -q FETCH_HEAD; } \
  || { echo "[!] fetch failed — is commit $CH_REF reachable in $CH_REPO?"; exit 2; }
[ "$(git -C "$WORK" rev-parse HEAD)" = "$CH_REF" ] \
  || { echo "[!] checked out $(git -C "$WORK" rev-parse HEAD), expected $CH_REF"; exit 2; }

# RECONCILE: the fork branch carries the UFFD/tsc/prefault fixes but may NOT carry
# every Platinum patch (the v52.0-uffd-resnap-fix branch is missing the net.rs
# RX-stall fix). Apply each patch in patches/ ONLY if it isn't already present —
# `git apply --check` succeeds iff the patch would apply cleanly (i.e. not yet in
# the tree). This makes the build complete regardless of how far the fork branch
# has caught up.
log "Reconciling Platinum patch series against $CH_REF"
for p in "$PATCH_DIR"/*.patch; do
  if git -C "$WORK" apply --check "$p" 2>/dev/null; then
    echo "  • applying $(basename "$p") (absent on $CH_REF)"
    git -C "$WORK" apply "$p" || { echo "[!] FAILED to apply $(basename "$p")"; exit 2; }
  else
    echo "  • $(basename "$p") already on $CH_REF — skip"
  fi
  # A stopgap says when it can go and when to look again; past that date
  # infra/test/ch-patches.test.sh fails. Printed so every roll's log shows it.
  temp=$(sed -n 's/^Platinum-Temporary: *//p' "$p" | head -1)
  [ -z "$temp" ] || echo "    TEMPORARY until: $temp (review by $(sed -n 's/^Platinum-Review-By: *//p' "$p" | head -1))"
done
# HARD gate: the RX-stall fix MUST be present (in the branch or just applied), or
# every restored VM stalls ~35% — don't ship a binary that silently lacks it.
grep -q "FAA patch (Platinum)\|register the TAP RX" "$WORK/virtio-devices/src/net.rs" 2>/dev/null \
  || { echo "[!] FATAL: net.rs RX-stall fix absent after reconciliation"; exit 2; }
# HARD gate: the UFFD unregister-before-close fix (patches/0005) MUST be present.
# Without it, on kernels older than Ubuntu 6.8.0-98, a resume whose hole-aware
# prefault ends while KVM's async page-fault worker touches a hole wedges the VMM
# for good (it can never exit) and pins a kworker at 100% CPU until reboot.
grep -q "fn unregister_uffd_ranges" "$WORK/vmm/src/memory_manager.rs" 2>/dev/null \
  || { echo "[!] FATAL: UFFD unregister-before-close fix (patches/0005) absent after reconciliation"; exit 2; }
# ...and the seccomp rule that lets the uffd-handler thread issue that ioctl. The
# handler runs under the vmm thread's filter; without UFFDIO_UNREGISTER on its
# ioctl allow-list the unregister traps and seccomp kills the VMM right after
# every on-demand restore's prefault (twin 2026-10-16). Never ship one without it.
grep -q "Eq, UFFDIO_UNREGISTER" "$WORK/vmm/src/seccomp_filters.rs" 2>/dev/null \
  || { echo "[!] FATAL: seccomp allow-list lacks UFFDIO_UNREGISTER (patches/0005): every restored VM would be SIGSYS-killed"; exit 2; }
# HARD gate: patches/0006 MUST be present, or a guest can hand the host kernel
# a checksum offload that overwrites an IPv4 header (CVE-2026-99999, PwnEscape).
grep -q "tx_guard::check" "$WORK/net_util/src/queue_pair.rs" 2>/dev/null \
  || { echo "[!] FATAL: net_util TX checksum guard (0006) absent after reconciliation"; exit 2; }
# HARD gate: patches/0016 MUST be present, or a direct-I/O disk (every attached
# volume, and the root disk under flags.root_disk_direct) can report a write the
# kernel never made as done: the io_uring backend's SQEs pointed at a freed iovec
# array, and a short or empty transfer looked complete to the guest.
grep -q "fn full_or_eio" "$WORK/block/src/raw_async.rs" 2>/dev/null \
  || { echo "[!] FATAL: io_uring iovec lifetime + short-transfer fix (0016) absent after reconciliation"; exit 2; }
# HARD gate: patches/0015 MUST be present: a host that sets PT_CH_ZERO_PUNCH=1
# expects zero writes to be punched, and its giga check fails a CH without it.
grep -q "pub struct ZeroPunch" "$WORK/block/src/zero_punch.rs" 2>/dev/null \
  && grep -q "with_zero_punch(zero_punch)" "$WORK/block/src/factory.rs" 2>/dev/null \
  || { echo "[!] FATAL: zero-punch (0015) absent after reconciliation"; exit 2; }
# HARD gate: patches/0017 MUST be present with every guard that keeps a template
# image unwritten: a host that sets PT_CH_RESTORE_MMAP maps images privately, and
# the balloon, virtio-mem, vhost-user, local migration and the snapshot writer must
# never write or hand out such a region's file.
for g in "vmm/src/memory_manager.rs:fn restore_mmap_layout" \
         "vmm/src/memory_manager.rs:private_snapshot_route(self.restored_by_private_mapping" \
         "vmm/src/config.rs:pub fn private_memory_mapping_allowed" \
         "vmm/src/vm.rs:refuse_local_migration(" \
         "virtio-devices/src/lib.rs:fn punchable_file_offset" \
         "virtio-devices/src/balloon.rs:crate::punchable_file_offset(region)" \
         "virtio-devices/src/mem.rs:crate::punchable_file_offset(&region)" \
         "virtio-devices/src/vhost_user/vu_common_ctrl.rs:crate::backend_region_fd(region)"; do
  grep -qF -- "${g#*:}" "$WORK/${g%%:*}" 2>/dev/null \
    || { echo "[!] FATAL: restore-mmap (0017) guard absent after reconciliation: ${g%%:*} lacks '${g#*:}'"; exit 2; }
done
# HARD gate: patches/0018 MUST be present in every raw backend: a host that sets
# PT_CH_FLUSH_DATASYNC=1 expects each guest flush to be an fdatasync of the image, and
# the host agent takes a CH holding 0018's log literal to honour it.
CH_0018_PROBE="RAW disk: a guest flush is an fdatasync of the image (PT_CH_FLUSH_DATASYNC)"
for g in "block/src/raw_disk.rs:log::info!(\"$CH_0018_PROBE\");" \
         "block/src/raw_disk.rs:RawFileSync::new(self.file.as_raw_fd()).with_flush(self.flush)" \
         "block/src/raw_disk.rs:RawFileAsync::new(self.file.as_raw_fd(), ring_depth)?.with_flush(self.flush)" \
         "block/src/raw_disk.rs:RawFileAsyncAio::new(self.file.as_raw_fd(), ring_depth)?.with_flush(self.flush)" \
         "block/src/raw_sync.rs:let result = self.flush.sync(self.fd);" \
         "block/src/raw_async.rs:.flags(flush.uring_flags())" \
         "block/src/raw_async_aio.rs:aio_lio_opcode: self.flush.aio_opcode()," \
         "block/src/factory.rs:.with_flush_datasync()"; do
  grep -qF -- "${g#*:}" "$WORK/${g%%:*}" 2>/dev/null \
    || { echo "[!] FATAL: flush-datasync (0018) absent after reconciliation: ${g%%:*} lacks '${g#*:}'"; exit 2; }
done

# Build env quirk: the host/container cargo may reject workspace `resolver = "3"`
# ("valid options are 1 or 2"). resolver 2 vs 3 only changes feature unification —
# no effect on the fixes — so downgrade if present. (No-op once the toolchain accepts 3.)
sed -i 's/^resolver = "3"/resolver = "2"/' "$WORK/Cargo.toml" 2>/dev/null || true

log "Building (${RUNTIME}; glibc; ~5-10 min)"
if [ "$RUNTIME" = native ]; then
  # nice'd so a build on a (drained but live) host doesn't starve any VMs.
  # Uses the host's own toolchain, so it does not reproduce the pinned binary.
  ( cd "$WORK" && nice -n 19 cargo build --locked --release --bin cloud-hypervisor )
else
  # --network host: a CI guest runs with IPv4 forwarding off, so a bridged
  # container has no network ("IPv4 forwarding is disabled") and cargo cannot
  # fetch the git dependencies (micro_http). deploy-hosts ch=patched failed
  # exactly so on 2026-10-18.
  "$RUNTIME" run --rm --network host -v "$WORK:/src" -w /src "$RUST_IMAGE" \
    cargo build --locked --release --bin cloud-hypervisor
fi

BIN="$WORK/target/release/cloud-hypervisor"
[ -x "$BIN" ] || { echo "[!] build produced no binary"; exit 2; }
# The host agent finds 0018 by this literal (flush_datasync.go chFlushDatasyncProbe): it
# must be in the binary whole, not split across two string pieces.
grep -aqF "$CH_0018_PROBE" "$BIN" \
  || { echo "[!] FATAL: the built binary lacks 0018's literal '$CH_0018_PROBE'"; exit 2; }
cp "$BIN" "$HERE/cloud-hypervisor"
"$HERE/cloud-hypervisor" --version
log "Patched CH at $HERE/cloud-hypervisor (sha256 $(sha256sum "$HERE/cloud-hypervisor" | cut -d' ' -f1))"
