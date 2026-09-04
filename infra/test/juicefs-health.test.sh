#!/usr/bin/env bash
# Exercise the host health check against the filesystem type the kernel really
# reports for a JuiceFS CE mount. The assertions below run the script, they do
# not read its source, so a matcher that cannot match a live mount fails here.
set -euo pipefail
repo=$(cd "$(dirname "$0")/../.." && pwd)
script="$repo/infra/scripts/juicefs-health.sh"

work=$(mktemp -d)
trap 'rm -rf -- "$work"' EXIT
mkdir -p "$work/bin" "$work/mount" "$work/cache"

cat >"$work/bin/systemctl" <<'EOF'
#!/usr/bin/env bash
exit 0
EOF
cat >"$work/bin/findmnt" <<'EOF'
#!/usr/bin/env bash
printf '%s\n' "$PT_TEST_FSTYPE"
EOF
cat >"$work/bin/df" <<'EOF'
#!/usr/bin/env bash
printf '%s\n' 'Filesystem 1B-blocks Used Available Capacity Mounted on'
printf '%s\n' "fake 1000 100 ${PT_TEST_AVAILABLE:-900} 10% /cache"
EOF
chmod 0755 "$work/bin/systemctl" "$work/bin/findmnt" "$work/bin/df"

run_health() {
  PATH="$work/bin:$PATH" PT_TEST_FSTYPE="$1" PT_TEST_AVAILABLE="${2:-900}" \
    PT_JUICEFS_VOLUMES_ENABLED=1 \
    PT_JUICEFS_MOUNT_ROOT="$work/mount" \
    PT_JUICEFS_CACHE_DIR="$work/cache" \
    PT_JUICEFS_FREE_SPACE_RATIO=0.1 \
    bash "$script"
}

# The literal kernel filesystem type of a mounted JuiceFS CE client.
if ! run_health 'fuse.juicefs'; then
  echo 'health check rejected a healthy fuse.juicefs mount' >&2
  exit 1
fi
# A bare `juicefs` fstype must stay acceptable for any non-FUSE delivery.
if ! run_health 'juicefs'; then
  echo 'health check rejected a juicefs mount' >&2
  exit 1
fi
# The mount root falling back to its parent filesystem is a real regression.
if run_health 'ext4' >/dev/null 2>&1; then
  echo 'health check accepted a mount root that is not JuiceFS' >&2
  exit 1
fi
if run_health 'fuse.sshfs' >/dev/null 2>&1; then
  echo 'health check accepted an unrelated FUSE filesystem' >&2
  exit 1
fi
# The cache free-space floor still has to bite.
if run_health 'fuse.juicefs' 10 >/dev/null 2>&1; then
  echo 'health check accepted a cache below the free-space floor' >&2
  exit 1
fi
# Disabled hosts stay silent.
PATH="$work/bin:$PATH" PT_JUICEFS_VOLUMES_ENABLED=0 bash "$script"
