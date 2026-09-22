#!/usr/bin/env bash
# Unit tests for install-storage-node.sh, with directory mode as the subject.
#
# Same harness pattern as install-cache-node-enroll.test.sh: a fake $PATH of
# shell stand-ins for Linux-only tools (this suite runs on macOS in CI), source
# the installer to exercise its internal functions directly, and assert on what
# they actually did rather than on what they printed.
#
# The load-bearing stubs here are the DESTRUCTIVE ones. mkfs.ext4, wipefs,
# mount and blkid all record the fact that they were called and then fail: a
# directory-mode install that touches any of them fails this suite loudly,
# which is the only way to prove "formats nothing" rather than assert it.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
SCRIPT="$ROOT/infra/scripts/install-storage-node.sh"
TMP="$(cd "$(mktemp -d)" && pwd -P)"
trap 'rm -rf "$TMP"' EXIT

FORBIDDEN="$TMP/destructive-calls"
: > "$FORBIDDEN"

mkdir -p "$TMP/bin"

# ── The destructive toolchain: recorded, then refused ────────────────────────
for tool in mkfs.ext4 mkfs wipefs mount umount blkid sfdisk parted mkswap; do
  cat > "$TMP/bin/$tool" <<SH
#!/usr/bin/env bash
printf '%s %s\n' "$tool" "\$*" >> '$FORBIDDEN'
exit 1
SH
done

cat > "$TMP/bin/findmnt" <<'SH'
#!/usr/bin/env bash
# -J  : the filesystem tree phase 1 reports as directory candidates.
# -n -o SOURCE --target P : the OS-role-path lookup build_inventory_json does.
# -n -T P -o SOURCE,FSTYPE,OPTIONS : validate_directory_target's mount probe.
if [ "$1" = -J ]; then
  cat "${PT_TEST_FINDMNT_JSON:?PT_TEST_FINDMNT_JSON not set}"
  exit 0
fi
if [ "$1" = -n ] && [ "$2" = -o ] && [ "$3" = SOURCE ]; then
  printf '%s\n' "${PT_TEST_ROOT_SOURCE:-/dev/md1}"
  exit 0
fi
if [ "$1" = -n ] && [ "$2" = -T ]; then
  target="$3"
  if [ "$target" != "${PT_TEST_MOUNT_TARGET:-__none__}" ]; then
    exit 1
  fi
  printf '%s %s %s\n' "${PT_TEST_MOUNT_SOURCE:-/dev/md1}" \
    "${PT_TEST_MOUNT_FSTYPE:-ext4}" "${PT_TEST_MOUNT_OPTIONS:-rw,relatime}"
  exit 0
fi
exit 1
SH

cat > "$TMP/bin/mountpoint" <<'SH'
#!/usr/bin/env bash
# PT_TEST_MOUNTPOINTS is a space-separated list of paths that really are
# mount points. Everything else — in particular a directory-mode data root,
# which is always a plain subdirectory — reports as not one.
[ "$1" = -q ] || exit 2
for m in ${PT_TEST_MOUNTPOINTS:-}; do
  [ "$m" = "$2" ] && exit 0
done
exit 1
SH

cat > "$TMP/bin/df" <<'SH'
#!/usr/bin/env bash
printf 'Size Avail\n%s %s\n' "${PT_TEST_FS_SIZE:?PT_TEST_FS_SIZE not set}" "${PT_TEST_FS_AVAIL:?PT_TEST_FS_AVAIL not set}"
SH

cat > "$TMP/bin/du" <<'SH'
#!/usr/bin/env bash
printf '%s\t%s\n' "${PT_TEST_DU_BYTES:-0}" "${!#}"
SH

cat > "$TMP/bin/install" <<'SH'
#!/usr/bin/env bash
# Enough of GNU install for this script: -d creates directories, otherwise the
# last two arguments are SRC DST. Ownership flags are recorded, never applied
# (this suite does not run as root), so a test can still assert on them.
mode=''; owner=''; group=''; dirmode=0; args=()
while [ $# -gt 0 ]; do
  case "$1" in
    -d) dirmode=1 ;;
    -m) mode="$2"; shift ;;
    -o) owner="$2"; shift ;;
    -g) group="$2"; shift ;;
    *) args+=("$1") ;;
  esac
  shift
done
if [ "$dirmode" = 1 ]; then
  for d in "${args[@]}"; do
    mkdir -p "$d" || exit 1
    [ -n "$mode" ] && chmod "$mode" "$d"
    printf 'dir %s mode=%s owner=%s group=%s\n' "$d" "$mode" "$owner" "$group" >> "${PT_TEST_INSTALL_LOG:-/dev/null}"
  done
  exit 0
fi
src="${args[0]}"; dst="${args[1]}"
mkdir -p "$(dirname "$dst")"
cp "$src" "$dst" || exit 1
[ -n "$mode" ] && chmod "$mode" "$dst"
printf 'file %s -> %s mode=%s owner=%s group=%s\n' "$src" "$dst" "$mode" "$owner" "$group" >> "${PT_TEST_INSTALL_LOG:-/dev/null}"
exit 0
SH

cat > "$TMP/bin/chown" <<'SH'
#!/usr/bin/env bash
printf 'chown %s\n' "$*" >> "${PT_TEST_INSTALL_LOG:-/dev/null}"
exit 0
SH

cat > "$TMP/bin/runuser" <<'SH'
#!/usr/bin/env bash
# `runuser -u USER -- test -w PATH`. PT_TEST_UNWRITABLE names a path the
# service user cannot write.
[ "$1" = -u ] || exit 2
shift 2
[ "$1" = -- ] && shift
[ "$1" = test ] || exit 2
[ -n "${PT_TEST_UNWRITABLE:-}" ] && [ "${3:-}" = "$PT_TEST_UNWRITABLE" ] && exit 1
exit 0
SH

cat > "$TMP/bin/systemctl" <<'SH'
#!/usr/bin/env bash
printf 'systemctl %s\n' "$*" >> "${PT_TEST_INSTALL_LOG:-/dev/null}"
exit 0
SH

cat > "$TMP/bin/useradd" <<'SH'
#!/usr/bin/env bash
exit 0
SH

cat > "$TMP/bin/lsblk" <<'SH'
#!/usr/bin/env bash
if [ "$1" = -J ]; then
  cat "${PT_TEST_LSBLK_JSON:?PT_TEST_LSBLK_JSON not set}"
  exit 0
fi
exit 1
SH

cat > "$TMP/bin/curl" <<SH
#!/usr/bin/env bash
body=''
while [ \$# -gt 0 ]; do
  case "\$1" in
    --data-binary) body="\${2#@}"; shift 2 ;;
    *) shift ;;
  esac
done
if [ -n "\$body" ] && [ -f "\$body" ]; then
  cat "\$body" >> '$TMP/curl-bodies'
  printf '\n' >> '$TMP/curl-bodies'
fi
exit 0
SH

chmod +x "$TMP/bin/"*
export PATH="$TMP/bin:$PATH"

# shellcheck source=../scripts/install-storage-node.sh
source "$SCRIPT"

PASSED=0
fail() { printf 'FAIL: %s\n' "$*" >&2; exit 1; }
ok() { PASSED=$((PASSED + 1)); printf 'ok  %s\n' "$*"; }
assert_no_destructive_calls() {
  [ -s "$FORBIDDEN" ] && fail "$1 — destructive commands were invoked:
$(cat "$FORBIDDEN")"
  return 0
}

# A plan JSON with every field the on-box gate needs, overridable per case.
write_plan() {
  local out="$1"; shift
  python3 - "$out" "$@" <<'PY'
import json, sys
out = sys.argv[1]
plan = {
    'status': 'approved',
    'capacity_bytes': 700000000000,
    'listen': '100.85.91.114:18055',
    'binary_url': 'https://api.example.test/dist/storage-agent',
    'binary_sha256': 'a' * 64,
    'upstream_endpoint': 'https://s3.fr-par.scw.cloud',
    'upstream_region': 'fr-par',
    'upstream_bucket': 'platinum-local-storage',
    'upstream_prefix': 'local/cas',
}
for pair in sys.argv[2:]:
    key, _, value = pair.partition('=')
    if value == '__DELETE__':
        plan.pop(key, None)
        continue
    try:
        plan[key] = int(value)
    except ValueError:
        plan[key] = value
with open(out, 'w', encoding='utf-8') as f:
    json.dump(plan, f)
PY
}

# ── bash -n ──────────────────────────────────────────────────────────────────
bash -n "$SCRIPT" || fail 'install-storage-node.sh does not parse'
ok 'the installer parses (bash -n)'

# ── Phase 1 inventory reports directory candidates ──────────────────────────
cat > "$TMP/lsblk.json" <<'JSON'
{"blockdevices":[{"name":"nvme0n1","path":"/dev/nvme0n1","type":"disk","size":1000204886016,
  "rota":false,"rm":false,"model":"SAMSUNG","serial":"S1","wwn":"eui.1","fstype":"linux_raid_member",
  "label":null,"pttype":null,"mountpoint":null,"children":[]}]}
JSON
cat > "$TMP/findmnt.json" <<'JSON'
{"filesystems":[{"target":"/","source":"/dev/md1","fstype":"ext4","size":1001847554048,
  "avail":944892805120,"options":"rw,relatime","children":[
    {"target":"/boot","source":"/dev/md0","fstype":"ext4","size":1063256064,"avail":800000000,"options":"rw,relatime"},
    {"target":"/run","source":"tmpfs","fstype":"tmpfs","size":13000000000,"avail":12900000000,"options":"rw,nosuid",
      "children":[{"target":"/run/real","source":"/dev/sdz1","fstype":"xfs","size":500000000000,"avail":400000000000,"options":"rw"}]},
    {"target":"/snap/core/1","source":"/dev/loop0","fstype":"squashfs","size":100000000,"avail":0,"options":"ro"}]}]}
JSON
(
  export PT_TEST_LSBLK_JSON="$TMP/lsblk.json" PT_TEST_FINDMNT_JSON="$TMP/findmnt.json"
  INSTALL_TEMP_DIR="$TMP/inv"; mkdir -p "$INSTALL_TEMP_DIR"
  NODE_ID_ARG=midday-hot-storage
  LISTEN_ADDR=100.85.91.114:18055
  build_inventory_json "$TMP/inventory.json"
)
python3 - "$TMP/inventory.json" <<'PY'
import json, sys
inv = json.load(open(sys.argv[1], encoding='utf-8'))
fs = {f['mount']: f for f in inv['filesystems']}
assert set(fs) == {'/', '/boot', '/run/real'}, ('wrong candidate set', sorted(fs))
assert fs['/']['is_root'] is True
assert fs['/']['size_bytes'] == 1001847554048
assert fs['/']['avail_bytes'] == 944892805120
assert fs['/']['fstype'] == 'ext4'
assert fs['/']['read_only'] is False
# 880 GiB free - 64 GiB reserve - 10% of 933 GiB
assert fs['/']['usable_bytes'] == 944892805120 - 64 * 1024**3 - (1001847554048 * 10) // 100, fs['/']['usable_bytes']
assert inv['headroom'] == {'min_free_gib': 64, 'min_free_pct': 10}
# /run is a tmpfs and is dropped, but a real filesystem mounted UNDER it is not.
assert 'tmpfs' not in {f['fstype'] for f in inv['filesystems']}
print('inventory OK')
PY
ok 'phase 1 reports mounted filesystems, drops pseudo/snap mounts, and descends into skipped parents'

# ── extract_plan_fields: structural path validation ─────────────────────────
refuse_plan() {
  local label="$1"; shift
  write_plan "$TMP/plan.json" "$@"
  if (extract_plan_fields "$TMP/plan.json") >/dev/null 2>&1; then
    fail "$label was accepted by the on-box plan gate"
  fi
  ok "$label is refused"
}

write_plan "$TMP/plan.json" target_kind=directory mount=/ data_root=/var/lib/platinum-storage
FIELDS="$(extract_plan_fields "$TMP/plan.json")" || fail 'a valid directory plan was refused'
grep -Fqx 'TARGET_KIND=directory' <<< "$FIELDS" || fail 'TARGET_KIND was not carried through'
grep -Fqx 'DEVICE=' <<< "$FIELDS" || fail 'a directory plan emitted a device path'
grep -Fqx 'FS_LABEL=' <<< "$FIELDS" || fail 'a directory plan emitted a filesystem label'
grep -Fqx 'DATA_ROOT=/var/lib/platinum-storage' <<< "$FIELDS" || fail 'DATA_ROOT was not carried through'
ok 'a valid directory plan yields no device fields'

refuse_plan 'a traversing data_root' target_kind=directory mount=/ data_root=/var/lib/../../etc
refuse_plan 'a traversing mount' target_kind=directory mount=/mnt/../etc data_root=/mnt/../etc/x
refuse_plan 'a relative data_root' target_kind=directory mount=/ data_root=var/lib/storage
refuse_plan 'a relative mount' target_kind=directory mount=mnt data_root=/mnt/storage
refuse_plan 'a data_root outside the approved mount' target_kind=directory mount=/mnt/data data_root=/var/lib/storage
refuse_plan 'a data_root that is the mount itself' target_kind=directory mount=/mnt/data data_root=/mnt/data
refuse_plan 'a data_root with a newline' target_kind=directory mount=/ 'data_root=/var/lib/s
torage'
refuse_plan 'a directory plan with no mount at all' target_kind=directory data_root=/var/lib/storage
refuse_plan 'a directory plan with no data_root at all' target_kind=directory mount=/
refuse_plan 'an unknown target kind' target_kind=btrfs mount=/ data_root=/var/lib/storage
# A near-miss prefix must not count as "under the mount".
refuse_plan 'a data_root that only shares a prefix with the mount' \
  target_kind=directory mount=/mnt/data data_root=/mnt/data-evil/storage

# ── validate_directory_target: forbidden system paths ───────────────────────
setup_directory_case() {
  MOUNT="$1"; DATA_ROOT="$2"; CAPACITY_BYTES="${3:-700000000000}"
  TARGET_KIND=directory
  CAPACITY_MODE="${4:-plan}"
  INSTALL_TEMP_DIR="$TMP/apply"; mkdir -p "$INSTALL_TEMP_DIR"
  export PT_TEST_MOUNT_TARGET="$MOUNT" PT_TEST_MOUNTPOINTS="$MOUNT"
  export PT_TEST_FS_SIZE=1001847554048 PT_TEST_FS_AVAIL=944892805120 PT_TEST_DU_BYTES=0
  export PT_TEST_MOUNT_FSTYPE=ext4 PT_TEST_MOUNT_OPTIONS=rw,relatime
}

# The mount has to be a real directory on the test box for the -d/-w checks.
REALMOUNT="$TMP/mnt"
mkdir -p "$REALMOUNT"

for forbidden in / /boot /etc /usr /var /var/lib /var/platinum /proc /sys /dev /home /opt /mnt /run /srv /tmp /root; do
  (
    setup_directory_case "$REALMOUNT" "$forbidden"
    validate_directory_target
  ) >/dev/null 2>&1 && fail "the forbidden system path $forbidden was accepted as a data root"
done
ok 'every forbidden system path is refused as a data root'

# ── validate_directory_target: the mount itself ─────────────────────────────
(
  setup_directory_case "$REALMOUNT" "$REALMOUNT/objects"
  export PT_TEST_MOUNTPOINTS=''          # the mount is not a mount point
  validate_directory_target
) >/dev/null 2>&1 && fail 'a mount that is not a mount point was accepted'
ok 'a mount that is not actually a mount point is refused'

(
  setup_directory_case "$TMP/does-not-exist" "$TMP/does-not-exist/objects"
  validate_directory_target
) >/dev/null 2>&1 && fail 'a missing mount was accepted'
ok 'a missing mount is refused'

(
  setup_directory_case "$REALMOUNT" "$REALMOUNT/objects"
  export PT_TEST_MOUNT_OPTIONS=ro,relatime
  validate_directory_target
) >/dev/null 2>&1 && fail 'a read-only mount was accepted'
ok 'a read-only mount is refused'

(
  setup_directory_case "$REALMOUNT" "$REALMOUNT/objects"
  export PT_TEST_MOUNT_FSTYPE=tmpfs
  validate_directory_target
) >/dev/null 2>&1 && fail 'a tmpfs mount was accepted'
ok 'a pseudo filesystem is refused as a directory target'

mkdir -p "$REALMOUNT/already-a-mount"
(
  setup_directory_case "$REALMOUNT" "$REALMOUNT/already-a-mount"
  export PT_TEST_MOUNTPOINTS="$REALMOUNT $REALMOUNT/already-a-mount"
  validate_directory_target
) >/dev/null 2>&1 && fail 'a data root that is itself a mount point was accepted'
ok 'a data root that is itself a mount point is refused'

# ── The capacity arithmetic ─────────────────────────────────────────────────
# Pure-function level first: these are the numbers the real box produces.
GIB=$((1024 * 1024 * 1024))
FS_SIZE=$((933 * GIB))
FS_AVAIL=$((880 * GIB))
EXPECT_USABLE=$((FS_AVAIL - 64 * GIB - (FS_SIZE / 100 * 10 + FS_SIZE % 100 * 10 / 100)))
got="$(usable_directory_capacity_bytes "$FS_SIZE" "$FS_AVAIL" 0)"
[ "$got" = "$EXPECT_USABLE" ] || fail "usable pool is $got, expected $EXPECT_USABLE"
[ "$got" -lt "$FS_AVAIL" ] || fail 'the usable pool is not smaller than the free space'
ok "the 933 GiB / 880 GiB-free root yields a $got byte pool"

# A filesystem smaller than the reserve has no pool at all, and says so.
(usable_directory_capacity_bytes $((32 * GIB)) $((30 * GIB)) 0) >/dev/null 2>&1 \
  && fail 'a filesystem smaller than the OS reserve reported a usable pool'
ok 'a filesystem smaller than the OS reserve yields no pool'

# Bytes the node already holds are credited back, so a re-run is idempotent
# rather than ratcheting the capacity down by whatever it had cached.
a="$(usable_directory_capacity_bytes "$FS_SIZE" "$FS_AVAIL" 0)"
b="$(usable_directory_capacity_bytes "$FS_SIZE" $((FS_AVAIL - 100 * GIB)) $((100 * GIB)))"
[ "$a" = "$b" ] || fail "a re-run moved the pool from $a to $b"
ok 'the pool credits back the bytes the node already holds'

[ "$(clamped_capacity_bytes 100 200)" = 100 ] || fail 'a capacity within the pool was altered'
[ "$(clamped_capacity_bytes 1000 950)" = 950 ] || fail 'a 5% overshoot was not clamped to the pool'
(clamped_capacity_bytes 1000 400) >/dev/null 2>&1 && fail 'a 60% overshoot was silently clamped'
(clamped_capacity_bytes 1000 899) >/dev/null 2>&1 && fail 'a 10.1% overshoot was silently clamped'
[ "$(clamped_capacity_bytes 1000 900)" = 900 ] || fail 'an exactly-10% overshoot was refused'
ok 'clamping absorbs drift and refuses a plan that is off by more than 10%'

# …and end to end, through validate_directory_target.
(
  setup_directory_case "$REALMOUNT" "$REALMOUNT/objects" $((870 * GIB))
  export PT_TEST_FS_SIZE=$FS_SIZE PT_TEST_FS_AVAIL=$FS_AVAIL
  validate_directory_target
) >/dev/null 2>&1 && fail 'a plan asking for 870 GiB of a 722 GiB pool was accepted'
ok 'an approved capacity far above the pool is refused, not silently shrunk'

CLAMP_OUT="$TMP/clamp.out"
(
  setup_directory_case "$REALMOUNT" "$REALMOUNT/objects" $((EXPECT_USABLE + EXPECT_USABLE / 100))
  export PT_TEST_FS_SIZE=$FS_SIZE PT_TEST_FS_AVAIL=$FS_AVAIL
  validate_directory_target
  printf 'CAPACITY_BYTES=%s\n' "$CAPACITY_BYTES"
) > "$CLAMP_OUT" 2>&1 || fail "a 1% overshoot was refused instead of clamped: $(cat "$CLAMP_OUT")"
grep -Fq "CAPACITY_BYTES=$EXPECT_USABLE" "$CLAMP_OUT" || fail "the clamp did not land on the pool: $(cat "$CLAMP_OUT")"
grep -Fq 'usable pool' "$CLAMP_OUT" || fail 'the install output does not show the usable pool'
grep -Fq 'OS reserve' "$CLAMP_OUT" || fail 'the install output does not show the OS reserve'
grep -Fq 'safety margin' "$CLAMP_OUT" || fail 'the install output does not show the safety margin'
grep -Fq 'clamped to' "$CLAMP_OUT" || fail 'the clamp is not surfaced to the operator'
ok 'a small overshoot is clamped, and the whole arithmetic is printed'

# ── capacity_mode=max: size from the machine, under the same floor ──────────
MAX_OUT="$TMP/max.out"
(
  setup_directory_case "$REALMOUNT" "$REALMOUNT/objects" 700000000000 max
  export PT_TEST_FS_SIZE=$FS_SIZE PT_TEST_FS_AVAIL=$FS_AVAIL
  validate_directory_target
  printf 'CAPACITY_BYTES=%s\n' "$CAPACITY_BYTES"
) > "$MAX_OUT" 2>&1 || fail "capacity_mode=max was refused: $(cat "$MAX_OUT")"
grep -Fq "CAPACITY_BYTES=$EXPECT_USABLE" "$MAX_OUT" \
  || fail "max did not land on the usable pool: $(cat "$MAX_OUT")"
grep -Fq 'capacity_mode=max' "$MAX_OUT" || fail 'the max resolution is not surfaced to the operator'
grep -Fq 'resolved from box' "$MAX_OUT" || fail 'the resolved capacity is not printed'
# The whole point: the box claims the pool, not the 700 GB a human typed.
[ "$EXPECT_USABLE" -gt 700000000000 ] || fail 'the fixture no longer strands capacity'
ok "max claims the whole $EXPECT_USABLE byte pool instead of the plan's 700000000000"

# Both reserves still come off the top. Max is the top of the POOL, never the
# top of the filesystem — this is the assertion that would fail if a future
# change reached for avail instead.
MAX_CAPACITY="$(grep -o 'CAPACITY_BYTES=[0-9]*' "$MAX_OUT" | cut -d= -f2)"
[ "$MAX_CAPACITY" -le "$((FS_AVAIL - 64 * GIB))" ] || fail 'max ignored the absolute OS reserve'
[ "$MAX_CAPACITY" -le "$((FS_AVAIL - FS_SIZE / 10))" ] || fail 'max ignored the percentage safety margin'
ok 'max still holds back both the absolute reserve and the percentage margin'

# A filesystem with no pool to speak of refuses rather than enrolling a node
# with a nonsense capacity.
(
  setup_directory_case "$REALMOUNT" "$REALMOUNT/objects" 700000000000 max
  export PT_TEST_FS_SIZE=$((70 * GIB)) PT_TEST_FS_AVAIL=$((65 * GIB))
  validate_directory_target
) >/dev/null 2>&1 && fail 'max produced a capacity on a filesystem with no pool'
ok 'max refuses a filesystem too small to satisfy the reserve and the margin'

# Positive, but below the minimum a plan may name at all.
(
  setup_directory_case "$REALMOUNT" "$REALMOUNT/objects" 700000000000 max
  export PT_TEST_FS_SIZE=$((70 * GIB)) PT_TEST_FS_AVAIL=$((64 * GIB + 7 * GIB + 500000))
  validate_directory_target
) >/dev/null 2>&1 && fail 'max enrolled a node on a pool below the minimum capacity'
ok 'max refuses a pool below the minimum capacity a node may be enrolled with'

# ── The plan gate: the sentinel, and where it does not apply ────────────────
write_plan "$TMP/plan.json" target_kind=directory mount=/ data_root=/var/lib/platinum-storage capacity_mode=max
FIELDS="$(extract_plan_fields "$TMP/plan.json")" || fail 'a directory plan with capacity_mode=max was refused'
grep -Fqx 'CAPACITY_MODE=max' <<< "$FIELDS" || fail 'CAPACITY_MODE was not carried through'
ok 'a directory plan may ask for capacity_mode=max'

write_plan "$TMP/plan.json" target_kind=directory mount=/ data_root=/var/lib/platinum-storage
FIELDS="$(extract_plan_fields "$TMP/plan.json")" || fail 'a plan with no capacity_mode was refused'
grep -Fqx 'CAPACITY_MODE=plan' <<< "$FIELDS" || fail 'an absent capacity_mode did not default to plan'
ok 'a plan that names no capacity_mode is a plan-mode plan'

refuse_plan 'capacity_mode=max on a device target' \
  target_kind=device device_path=/dev/disk/by-id/nvme-X device_serial=S1 capacity_mode=max
refuse_plan 'an unknown capacity_mode' \
  target_kind=directory mount=/ data_root=/var/lib/platinum-storage capacity_mode=whatever

# A capacity inside the pool is passed through untouched.
(
  setup_directory_case "$REALMOUNT" "$REALMOUNT/objects" $((600 * GIB))
  export PT_TEST_FS_SIZE=$FS_SIZE PT_TEST_FS_AVAIL=$FS_AVAIL
  validate_directory_target
  [ "$CAPACITY_BYTES" = "$((600 * GIB))" ] || exit 3
) >/dev/null 2>&1 || fail 'a capacity inside the pool was not passed through unchanged'
ok 'a capacity inside the pool is passed through unchanged'

assert_no_destructive_calls 'validation'

# ── prepare_directory: creates a directory and nothing else ─────────────────
DATA="$REALMOUNT/pt-storage"
export PT_TEST_INSTALL_LOG="$TMP/install.log"
: > "$PT_TEST_INSTALL_LOG"
(
  SERVICE_USER=platinum-storage
  prepare_directory "$REALMOUNT" "$DATA"
  printf 'MARKER_DIR=%s\nSTORAGE_ROOT=%s\nGUARD_MOUNT=[%s]\n' "$MARKER_DIR" "$STORAGE_ROOT" "$GUARD_MOUNT"
) > "$TMP/prepare.out" 2>&1 || fail "prepare_directory failed: $(cat "$TMP/prepare.out")"

[ -d "$DATA" ] || fail 'prepare_directory did not create the data root'
[ -d "$DATA/objects" ] || fail 'prepare_directory did not create the agent-owned objects directory'
[ "$(cat "$DATA/.platinum-storage-node")" = unenrolled ] || fail 'the enrollment marker was not written'
grep -Fq "dir $DATA mode=0755 owner=root group=root" "$PT_TEST_INSTALL_LOG" \
  || fail "the data root was not created 0755 root-owned: $(cat "$PT_TEST_INSTALL_LOG")"
grep -Fq "dir $DATA/objects mode=0700 owner=platinum-storage group=platinum-storage" "$PT_TEST_INSTALL_LOG" \
  || fail 'the objects directory was not created 0700 for the service user'
grep -Fq "MARKER_DIR=$DATA" "$TMP/prepare.out" || fail 'MARKER_DIR was not set to the data root'
grep -Fq "STORAGE_ROOT=$DATA/objects" "$TMP/prepare.out" || fail 'STORAGE_ROOT was not set to the objects directory'
grep -Fq 'GUARD_MOUNT=[]' "$TMP/prepare.out" || fail 'the boot-drift guard was not disarmed for a directory node'
assert_no_destructive_calls 'prepare_directory'
ok 'prepare_directory creates a 0755 root-owned data root, an agent-owned objects dir, and formats nothing'

# The service user must be able to write the objects directory before the
# one-time token is spent on registration.
(
  SERVICE_USER=platinum-storage
  export PT_TEST_UNWRITABLE="$REALMOUNT/blocked/objects"
  prepare_directory "$REALMOUNT" "$REALMOUNT/blocked"
) >/dev/null 2>&1 && fail 'a data root the service user cannot write was accepted'
ok 'a data root the service user cannot write is refused'

# The mount table is never touched. FSTAB_PATH is the single place the script
# appends a mount line (prepare_filesystem, device mode only), so pointing it at
# a file of our own and asserting the file stays empty is the whole claim.
FSTAB_PATH="$TMP/fstab"
: > "$FSTAB_PATH"
(
  SERVICE_USER=platinum-storage
  prepare_directory "$REALMOUNT" "$REALMOUNT/pt-storage-again"
) >/dev/null 2>&1 || fail 'a second prepare_directory failed'
[ -s "$FSTAB_PATH" ] && fail "a directory-mode install appended to the mount table: $(cat "$FSTAB_PATH")"
[ "$FSTAB_PATH" != /etc/fstab ] || fail 'the test did not actually redirect the fstab path'
grep -Fq 'FSTAB_PATH=/etc/fstab' "$SCRIPT" || fail 'the installer no longer defaults to /etc/fstab'
ok 'a directory-mode install appends nothing to the mount table'

# ── The units differ exactly where they must ───────────────────────────────
render_dropin() {
  local kind="$1" mount="$2" storage_root="$3"
  TARGET_KIND="$kind" MOUNT="$mount" STORAGE_ROOT="$storage_root"
  INSTALL_TEMP_DIR="$TMP/units-$kind"; mkdir -p "$INSTALL_TEMP_DIR"
  DROPIN_DIR="$TMP/dropin-$kind"
  UNIT_DEST="$TMP/unit-$kind.service"
  ALERT_UNIT_DEST="$TMP/alert-$kind.service"
  install_units
  cat "$DROPIN_DIR/20-storage.conf"
}
( render_dropin directory "$REALMOUNT" "$DATA/objects" ) > "$TMP/dropin-directory.conf"
( render_dropin device /var/lib/platinum-storage /var/lib/platinum-storage/objects ) > "$TMP/dropin-device.conf"

grep -Fq "ConditionPathIsMountPoint=/var/lib/platinum-storage" "$TMP/dropin-device.conf" \
  || fail 'the device-mode drop-in lost ConditionPathIsMountPoint'
grep -q 'ConditionPathIsMountPoint' "$TMP/dropin-directory.conf" \
  && fail 'the directory-mode drop-in asserts a mount point that can never exist, so systemd would skip the unit on every boot'
grep -Fq "ReadWritePaths=$DATA/objects" "$TMP/dropin-directory.conf" \
  || fail 'the directory-mode drop-in does not grant write access to the objects directory'
grep -Fq "RequiresMountsFor=$REALMOUNT" "$TMP/dropin-directory.conf" \
  || fail 'the directory-mode drop-in does not require its underlying mount'
ok 'the drop-in asserts a mount point for a device node and never for a directory node'

# ── write_env_file: the guard mount is the one thing that differs ───────────
render_env() {
  local kind="$1"
  TARGET_KIND="$kind"
  INSTALL_TEMP_DIR="$TMP/env-$kind"; mkdir -p "$INSTALL_TEMP_DIR"
  ENV_DEST="$TMP/storage-agent-$kind.env"
  LISTEN=100.85.91.114:18055
  CAPACITY_BYTES=700000000000
  MIN_FREE_BYTES=8589934592
  MAX_OBJECT_BYTES=67108864
  REVALIDATE_TTL_SECONDS=300
  UPSTREAM_ENDPOINT=https://s3.fr-par.scw.cloud
  UPSTREAM_REGION=fr-par
  UPSTREAM_BUCKET=platinum-local-storage
  UPSTREAM_PREFIX=local/cas
  CONTROL_PLANE_URL=https://api.example.test
  NODE_ID=snode_abcdef012345
  SERVICE_USER=platinum-storage
  if [ "$kind" = directory ]; then
    STORAGE_ROOT="$DATA/objects"; GUARD_MOUNT=''
  else
    STORAGE_ROOT=/var/lib/platinum-storage/objects; GUARD_MOUNT=/var/lib/platinum-storage
  fi
  write_env_file
  cat "$ENV_DEST"
}
( render_env directory ) > "$TMP/env-directory.out"
( render_env device ) > "$TMP/env-device.out"
grep -Fqx 'PT_STORAGE_GUARD_MOUNT=' "$TMP/env-directory.out" \
  || fail 'a directory node arms the boot-drift guard, which can only ever fail'
grep -Fqx 'PT_STORAGE_GUARD_MOUNT=/var/lib/platinum-storage' "$TMP/env-device.out" \
  || fail 'a device node no longer arms the boot-drift guard'
grep -Fqx "PT_STORAGE_ROOT=$DATA/objects" "$TMP/env-directory.out" \
  || fail 'a directory node points the agent at the wrong root'
# The scope pin reaches the agent, or the agent refuses to start and a node
# that did start would re-sign anything a caller asked for.
for f in "$TMP/env-directory.out" "$TMP/env-device.out"; do
  grep -Fqx 'PT_STORAGE_UPSTREAM_BUCKET=platinum-local-storage' "$f" \
    || fail "the env file does not pin the node to its bucket: $f"
  grep -Fqx 'PT_STORAGE_UPSTREAM_PREFIX=local/cas' "$f" \
    || fail "the env file does not pin the node to its prefix: $f"
done
for f in "$TMP/env-directory.out" "$TMP/env-device.out"; do
  grep -Eq 'SECRET|ACCESS_KEY=|PASSWORD' "$f" && fail "the env file embeds a credential: $f"
done
ok 'the env file differs only in the guard mount and the storage root, and holds no credential'

# ── Device mode regression ─────────────────────────────────────────────────
write_plan "$TMP/device-plan.json" \
  device_path=/dev/disk/by-id/nvme-SAMSUNG_S1 device_serial=S1 mount=/var/lib/platinum-storage \
  data_root=/var/lib/platinum-storage/objects
DEVFIELDS="$(extract_plan_fields "$TMP/device-plan.json")" || fail 'a device plan with no target_kind was refused'
grep -Fqx 'TARGET_KIND=device' <<< "$DEVFIELDS" || fail 'an absent target_kind did not default to device'
grep -Fqx 'DEVICE=/dev/disk/by-id/nvme-SAMSUNG_S1' <<< "$DEVFIELDS" || fail 'the device path was not carried through'
grep -Fqx 'FS_LABEL=pt-storage' <<< "$DEVFIELDS" || fail 'the default filesystem label was lost'
grep -Fqx 'MOUNT=/var/lib/platinum-storage' <<< "$DEVFIELDS" || fail 'the device-mode mount default was lost'
ok 'a plan with no target_kind is still a device plan, unchanged'

write_plan "$TMP/device-plan.json" target_kind=device mount=/var/lib/platinum-storage
if (extract_plan_fields "$TMP/device-plan.json") >/dev/null 2>&1; then
  fail 'a device plan with no device_path was accepted'
fi
ok 'a device plan still requires a by-id device path'

write_plan "$TMP/device-plan.json" device_path=/dev/sda device_serial=S1
if (extract_plan_fields "$TMP/device-plan.json") >/dev/null 2>&1; then
  fail 'a device plan naming a bare /dev/sda was accepted'
fi
ok 'a device plan still refuses anything not addressed by /dev/disk/by-id'

# The device forensics themselves are untouched: a plan device that is not a
# block device on this box is still refused before anything is formatted.
(assert_device_is_safe_to_format /dev/disk/by-id/does-not-exist S1) >/dev/null 2>&1 \
  && fail 'a nonexistent device passed the device-mode safety gate'
ok 'the device-mode safety gate still refuses a device that is not there'

assert_no_destructive_calls 'the whole suite'

printf '\n%s assertions passed; no destructive command was invoked at any point.\n' "$PASSED"
