#!/usr/bin/env bash
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
SCRIPT="$ROOT/infra/scripts/install-cache-node.sh"

# PROD 2026-09-19: storage-l2-node is a 125 GB box whose cache-agent ran with
# MemoryHigh=8.34 GB and reclaimed 83,449,085 times in 28 days (~33/s) while
# 109 GB of the machine sat unused. The cause was arithmetic, not sizing: the
# cgroup ceiling was derived from the INDEX estimate, which is clamped at
# 8.192 GB, so no amount of RAM could ever raise it. cgroup v2 charges the page
# cache to the unit and reclaims in the allocating task's context, so the cap
# landed on the write path of a box whose entire job is caching file reads.
#
# Both now follow the machine; the Go limit stays below the cgroup soft limit.

# shellcheck source=/dev/null
source "$SCRIPT"

derive_for() { # total_bytes
  local total="$1"
  host_total_memory_bytes() { printf '%s\n' "$total"; }
  INDEX_MEMORY_BYTES=''; MAX_INDEX_ENTRIES=''
  PROCESS_MEMORY_MAX_BYTES=''; PROCESS_MEMORY_HIGH_BYTES=''; GO_MEMORY_LIMIT_BYTES=''
  derive_memory_limits
}

GIB=$((1024 * 1024 * 1024))

# --- a production-sized node -------------------------------------------------
derive_for $((128 * GIB))

if [ "$PROCESS_MEMORY_HIGH_BYTES" -le $((32 * GIB)) ]; then
  echo "MemoryHigh=$PROCESS_MEMORY_HIGH_BYTES on a 128 GiB node: the ceiling is still pinned to the" >&2
  echo "index clamp, so the page cache gets squeezed and the unit reclaims on every write" >&2
  exit 1
fi
if [ "$PROCESS_MEMORY_MAX_BYTES" -gt $((128 * GIB * 3 / 4)) ]; then
  echo "MemoryMax=$PROCESS_MEMORY_MAX_BYTES exceeds three quarters of the box" >&2
  exit 1
fi
if [ "$PROCESS_MEMORY_HIGH_BYTES" -ge "$PROCESS_MEMORY_MAX_BYTES" ]; then
  echo 'MemoryHigh must stay below MemoryMax or the soft limit never throttles first' >&2
  exit 1
fi

# The Go limit is NOT the cgroup limit: the page cache lives outside the heap.
if [ "$GO_MEMORY_LIMIT_BYTES" -ge "$PROCESS_MEMORY_HIGH_BYTES" ]; then
  echo "GOMEMLIMIT=$GO_MEMORY_LIMIT_BYTES reaches the cgroup soft limit $PROCESS_MEMORY_HIGH_BYTES" >&2
  exit 1
fi

# PROD 2026-10-15: GOMEMLIMIT followed the clamped index estimate, 7875880550 on
# this shape. Both nodes sat at it with ~12M entries and a ~10 GB live heap,
# spent 14 of 16 cores in GC mark, and ~55% of L2 reads fell to S3. They run at
# 24 GiB now; the derivation must never land back under that.
if [ "$GO_MEMORY_LIMIT_BYTES" -lt $((24 * GIB)) ]; then
  echo "GOMEMLIMIT=$GO_MEMORY_LIMIT_BYTES on a 128 GiB node is back near the old clamp; the" >&2
  echo "heap of a full node does not fit and the agent spends its CPU in GC" >&2
  exit 1
fi

# The exact shape of the old bug: ceiling == index + 1 GiB overhead, forever.
if [ "$PROCESS_MEMORY_MAX_BYTES" -eq $((INDEX_MEMORY_BYTES + GIB)) ]; then
  echo 'MemoryMax is once again index + overhead, which cannot grow with the machine' >&2
  exit 1
fi

# --- adding RAM must actually raise the ceiling ------------------------------
derive_for $((32 * GIB)); small="$PROCESS_MEMORY_MAX_BYTES"
derive_for $((256 * GIB)); large="$PROCESS_MEMORY_MAX_BYTES"
if [ "$large" -le "$small" ]; then
  echo "MemoryMax did not grow with the box: 32 GiB -> $small, 256 GiB -> $large" >&2
  exit 1
fi

# --- a small node must still be bounded and coherent -------------------------
derive_for $((4 * GIB))
if [ "$PROCESS_MEMORY_MAX_BYTES" -gt $((4 * GIB * 3 / 4)) ]; then
  echo "MemoryMax=$PROCESS_MEMORY_MAX_BYTES exceeds three quarters of a 4 GiB box" >&2
  exit 1
fi
for v in "$INDEX_MEMORY_BYTES" "$MAX_INDEX_ENTRIES" "$PROCESS_MEMORY_MAX_BYTES" \
         "$PROCESS_MEMORY_HIGH_BYTES" "$GO_MEMORY_LIMIT_BYTES"; do
  [[ "$v" =~ ^[1-9][0-9]*$ ]] || { echo "derived a non-positive limit: $v" >&2; exit 1; }
done

echo 'install-cache-node memory envelope OK'
