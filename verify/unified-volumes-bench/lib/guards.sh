#!/usr/bin/env bash
# Pre-flight guards that refuse to measure something that would produce a lie.

# Returns 0 when /proc/mdstat text shows an array rebuild of any kind in progress.
# A resync/recovery/check/reshape saturates the array; a fio number taken during one
# describes the rebuild, not the device.
mdstat_resync_in_progress() {
  local text="${1:-}"
  printf '%s\n' "$text" | grep -Eq '(resync|recovery|reshape|check)[[:space:]]*=' && return 0
  # DELAYED/PENDING rebuilds are queued work on the same array.
  printf '%s\n' "$text" | grep -Eq '(resync|recovery|reshape)[[:space:]]*(=)?[[:space:]]*(DELAYED|PENDING)' && return 0
  return 1
}

# Returns 0 when any array in the text is degraded, e.g. [2/1] [U_].
mdstat_degraded() {
  local text="${1:-}"
  printf '%s\n' "$text" | grep -Eq '\[[U_]*_[U_]*\]' && return 0
  return 1
}

# Full fio gate. Args: mdstat_text host_id
# Prints the reason and returns non-zero when fio must not run.
uvbench_fio_guard() {
  local text="${1:-}" host="${2:-unknown-host}"
  if mdstat_resync_in_progress "$text"; then
    echo "REFUSED: fio profiles will not run on $host: /proc/mdstat shows an array rebuild in progress." >&2
    echo "         A sequential or random profile taken during a resync measures the resync, not the device." >&2
    printf '%s\n' "$text" | grep -E '(resync|recovery|reshape|check)[[:space:]]*=' | sed 's/^/         /' >&2
    return 1
  fi
  if mdstat_degraded "$text"; then
    echo "REFUSED: fio profiles will not run on $host: an array is degraded (missing member)." >&2
    echo "         A degraded array has different durability and different latency than the one under test." >&2
    return 1
  fi
  return 0
}

# Reads /proc/mdstat over SSH, read-only, and applies the gate.
uvbench_fio_guard_ssh() {
  local ssh_target="${1:-}" host="${2:-$1}"
  local text
  if ! text="$(ssh -o BatchMode=yes -o ConnectTimeout=10 "$ssh_target" 'cat /proc/mdstat' 2>/dev/null)"; then
    echo "REFUSED: cannot read /proc/mdstat on $host; the resync state is unknown and fio will not run." >&2
    return 1
  fi
  uvbench_fio_guard "$text" "$host"
}
