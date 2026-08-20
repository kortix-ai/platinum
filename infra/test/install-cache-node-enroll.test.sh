#!/usr/bin/env bash
# Unit tests for the managed --enroll mode added to install-cache-node.sh.
# Sibling to install-cache-node.test.sh, same harness pattern: a fake $PATH of
# shell stand-ins for Linux-only tools (this runs on macOS in CI), source the
# script to unit-test its internal functions directly, grep -Fq for structure.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
SCRIPT="$ROOT/infra/scripts/install-cache-node.sh"
TMP="$(cd "$(mktemp -d)" && pwd -P)"
trap 'rm -rf "$TMP"' EXIT

mkdir -p "$TMP/bin"

cat > "$TMP/bin/findmnt" <<'SH'
#!/usr/bin/env bash
# Covers every shape the installer calls findmnt with: the root-source lookup
# in build_inventory_json, the -J filesystem inventory it also gathers, and
# the mount-scoped SOURCE/FSTYPE/OPTIONS lookups validate_data_root and
# verify_shared_mount_present use to re-check a directory-mode target.
if [ "$1" = -J ]; then
  cat "${PT_TEST_FINDMNT_JSON:?PT_TEST_FINDMNT_JSON not set}"
  exit 0
fi
if [ "$1" = -n ] && [ "$2" = -o ] && [ "$3" = SOURCE ] && [ "$#" -eq 4 ]; then
  case "$4" in
    /) printf '%s\n' "${PT_TEST_ROOT_SOURCE:-/dev/vda1}" ;;
    /boot) [ -n "${PT_TEST_BOOT_SOURCE:-}" ] && printf '%s\n' "$PT_TEST_BOOT_SOURCE" || exit 1 ;;
    *) exit 1 ;;
  esac
  exit 0
fi
if [ "$1" = -n ] && [ "$2" = -T ]; then
  target="$3"
  cols="$5"
  if [ "$target" != "${PT_TEST_MOUNT_TARGET:-__none__}" ]; then
    exit 1
  fi
  case "$cols" in
    SOURCE,FSTYPE,OPTIONS)
      printf '%s %s %s\n' "${PT_TEST_MOUNT_SOURCE:-/dev/fake-shared}" "${PT_TEST_MOUNT_FSTYPE:-ext4}" "${PT_TEST_MOUNT_OPTIONS:-rw,relatime}" ;;
    OPTIONS) printf '%s\n' "${PT_TEST_MOUNT_OPTIONS:-rw,relatime}" ;;
    SOURCE) printf '%s\n' "${PT_TEST_MOUNT_SOURCE:-/dev/fake-shared}" ;;
    *) exit 1 ;;
  esac
  exit 0
fi
exit 1
SH

cat > "$TMP/bin/mountpoint" <<'SH'
#!/usr/bin/env bash
# Only PT_TEST_MOUNTPOINT_YES is ever reported as an actual mountpoint; every
# other path (in particular a directory-mode data root, which is always a
# plain subdirectory) reports as not-a-mountpoint, matching a real box.
[ "$1" = -q ] || exit 2
[ -n "${PT_TEST_MOUNTPOINT_YES:-}" ] && [ "$2" = "$PT_TEST_MOUNTPOINT_YES" ] && exit 0
exit 1
SH

cat > "$TMP/bin/df" <<'SH'
#!/usr/bin/env bash
printf 'Size Avail\n%s %s\n' "${PT_TEST_FS_SIZE:-1000000000000}" "${PT_TEST_FS_AVAIL:-900000000000}"
SH

cat > "$TMP/bin/sed" <<'SH'
#!/usr/bin/env bash
# GNU sed shim for macOS: implements only the one invocation shape
# write_cache_agent_dropin uses, `sed -i "/PATTERN/a TEXT" FILE` (insert TEXT
# after the line matching PATTERN, in place). BSD sed's -i takes a mandatory
# (even if empty) backup-suffix argument, which is why real macOS sed fails
# on a script written for GNU sed; production always runs this on Linux.
if [ "$1" = -i ]; then
  script="$2"
  file="$3"
  pattern="${script#/}"
  pattern="${pattern%%/a *}"
  text="${script#*/a }"
  awk -v pat="$pattern" -v txt="$text" '{print} $0 ~ pat {print txt}' "$file" > "$file.pt-sed-tmp" \
    && mv "$file.pt-sed-tmp" "$file"
  exit $?
fi
exec /usr/bin/sed "$@"
SH

cat > "$TMP/bin/lsblk" <<'SH'
#!/usr/bin/env bash
if [ "$1" = -J ]; then
  cat "${PT_TEST_LSBLK_JSON:?PT_TEST_LSBLK_JSON not set}"
  exit 0
fi
if [ "$1" = -ndo ]; then
  col="$2"
  # SIZE is the one column whose UNITS depend on the flags: real lsblk prints
  # "953.9G" unless it is given -b, and the plan the on-box check compares
  # against carries bytes. This shim reproduces that difference exactly,
  # because collapsing it is what hid the bug on every real box.
  bytes=0
  for arg in "$@"; do
    [ "$arg" = -b ] && bytes=1
  done
  case "$col" in
    SERIAL)
      # A per-device map, so a test can give two physical disks two different
      # serials — which is the whole content of an md fingerprint.
      dev="$(basename "${!#}")"
      found=''
      for pair in ${PT_TEST_SERIAL_MAP:-}; do
        [ "${pair%%=*}" = "$dev" ] && found="${pair#*=}"
      done
      printf '%s\n' "${found:-${PT_TEST_DEV_SERIAL:-}}"
      ;;
    WWN) printf '%s\n' "${PT_TEST_DEV_WWN:-}" ;;
    SIZE)
      if [ "$bytes" = 1 ]; then
        printf '%s\n' "${PT_TEST_DEV_SIZE:-}"
      else
        printf '%s\n' "${PT_TEST_DEV_SIZE_HUMAN:-953.9G}"
      fi
      ;;
    MODEL) printf '%s\n' "${PT_TEST_DEV_MODEL:-}" ;;
    ROTA) printf '%s\n' "${PT_TEST_DEV_ROTA:-0}" ;;
    FSTYPE) printf '%s\n' "${PT_TEST_DEV_FSTYPE:-}" ;;
    *) printf '\n' ;;
  esac
  exit 0
fi
exit 1
SH

cat > "$TMP/bin/runuser" <<'SH'
#!/usr/bin/env bash
# `runuser -u USER -- test -x PATH` and `-- test -w PATH`, the only two shapes
# the installer uses. PT_TEST_UNTRAVERSABLE names a directory the service user
# cannot traverse; exactly like a real 0750 directory, that also makes every
# path underneath it unreachable, which is what makes the blocker (rather than
# the data root) the interesting thing to report.
[ "$1" = -u ] || exit 2
shift 2
[ "$1" = -- ] && shift
[ "$1" = test ] || exit 2
path="${3:-}"
blocked="${PT_TEST_UNTRAVERSABLE:-}"
if [ -n "$blocked" ]; then
  case "$path" in
    "$blocked"|"$blocked"/*) exit 1 ;;
  esac
fi
exit 0
SH

cat > "$TMP/bin/curl" <<SH
#!/usr/bin/env bash
# Records the body of every request the installer posts, so a test can assert
# what actually reached the control plane (and keeps the suite off the
# network). Always succeeds: post_stage is best-effort by design.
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

cat > "$TMP/bin/ip" <<'SH'
#!/usr/bin/env bash
if [ "$1" = -j ] && [ "$2" = addr ]; then
  cat "${PT_TEST_IP_JSON:?PT_TEST_IP_JSON not set}"
  exit 0
fi
exit 1
SH

cat > "$TMP/bin/uname" <<'SH'
#!/usr/bin/env bash
[ "${1:-}" = -r ] && { printf '6.8.0-test\n'; exit 0; }
/usr/bin/uname "$@"
SH

cat > "$TMP/bin/blkid" <<'SH'
#!/usr/bin/env bash
printf '%s\n' "${PT_TEST_BLKID_UUID:-aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee}"
SH

cat > "$TMP/bin/stat" <<'SH'
#!/usr/bin/env bash
# GNU `stat -f -c %c/%a/%b` (statfs: total inodes, available blocks, total
# blocks) is the only shape this shim answers; BSD stat has neither -f in that
# sense nor -c. Everything else falls through to the real one, which the
# installer's file-mode checks still use.
if [ "${1:-}" = -f ] && [ "${2:-}" = -c ]; then
  case "$3" in
    %c) printf '%s\n' "${PT_TEST_STATFS_INODES:-120000000}" ;;
    %a) printf '%s\n' "${PT_TEST_STATFS_BAVAIL:-999000000}" ;;
    %b) printf '%s\n' "${PT_TEST_STATFS_BLOCKS:-1000000000}" ;;
    *) exit 2 ;;
  esac
  exit 0
fi
exec /usr/bin/stat "$@"
SH

chmod +x "$TMP/bin/"*
export PATH="$TMP/bin:$PATH"

# shellcheck source=../scripts/install-cache-node.sh
source "$SCRIPT"

fail() { printf 'FAIL: %s\n' "$*" >&2; exit 1; }

# ── Structural: embedded units are byte-identical to their infra/ siblings ──
# (this is how #581-style drift gets caught: the box that runs --enroll never
# has a repo checkout, so these heredocs are the only copy it ever sees.)
write_enroll_cache_agent_unit "$TMP/gen-agent.service"
diff -u "$ROOT/infra/systemd/platinum-cache-agent.service" "$TMP/gen-agent.service" \
  || fail 'embedded platinum-cache-agent.service drifted from infra/systemd/platinum-cache-agent.service'

write_enroll_cache_agent_alert_unit "$TMP/gen-agent-alert.service"
diff -u "$ROOT/infra/systemd/platinum-cache-agent-alert.service" "$TMP/gen-agent-alert.service" \
  || fail 'embedded platinum-cache-agent-alert.service drifted from infra/systemd/platinum-cache-agent-alert.service'

write_enroll_onfailure_alert_script "$TMP/gen-onfailure-alert"
diff -u "$ROOT/infra/scripts/onfailure-alert.sh" "$TMP/gen-onfailure-alert" \
  || fail 'embedded onfailure-alert.sh drifted from infra/scripts/onfailure-alert.sh'

(
  DATA_ROOT=/var/platinum/cache
  write_enroll_cache_mount_missing_unit "$TMP/gen-mount-missing.service"
)
diff -u "$ROOT/infra/systemd/platinum-cache-mount-missing.service" "$TMP/gen-mount-missing.service" \
  || fail 'embedded platinum-cache-mount-missing.service drifted from infra/systemd/platinum-cache-mount-missing.service'

# The one line that turns a silent skip into an alert. `OnFailure=` on the
# agent unit does not fire for a condition-failed start — systemd counts a
# skipped unit as a successful no-op — so the inverted condition is the only
# thing that runs when the mount is gone.
grep -Fq 'ConditionPathIsMountPoint=!/var/platinum/cache' "$ROOT/infra/systemd/platinum-cache-mount-missing.service" \
  || fail 'the mount-missing unit does not invert the agent unit condition'
grep -Fq 'platinum-onfailure-alert cache-mount-missing' "$ROOT/infra/systemd/platinum-cache-mount-missing.service" \
  || fail 'the mount-missing unit does not raise an alert'
grep -Fq 'WantedBy=multi-user.target' "$ROOT/infra/systemd/platinum-cache-mount-missing.service" \
  || fail 'the mount-missing unit is not wanted at boot, so it never runs'
# The agent unit's own condition must survive untouched. Moving that
# systemd-enforced guarantee into application code is precisely what this
# companion unit exists to make unnecessary.
grep -Fq 'ConditionPathIsMountPoint=$DATA_ROOT' "$SCRIPT" \
  || fail 'the cache agent drop-in no longer carries ConditionPathIsMountPoint'

# …and it is installed and enabled only where the data root really is a mount
# point. A directory data root is never one, so an unguarded install would fire
# this alert on every single boot and teach the operator to ignore it.
(
  DATA_ROOT=/mnt/bigdisk/var/platinum/cache-l2
  write_enroll_cache_mount_missing_unit "$TMP/gen-mount-missing-dir.service"
)
grep -Fq 'ConditionPathIsMountPoint=!/mnt/bigdisk/var/platinum/cache-l2' "$TMP/gen-mount-missing-dir.service" \
  || fail 'the mount-missing unit does not template the data root'
python3 - "$SCRIPT" <<'PY'
import sys
lines = open(sys.argv[1], encoding='utf-8').read().splitlines()
# Every line that writes, installs or enables the unit must have a
# DEDICATED_MOUNT test within the three lines above it — either the `if` that
# opens its block or a `||` guard on the line itself.
interesting = ('MOUNT_MISSING_UNIT_DEST', 'write_enroll_cache_mount_missing_unit',
               'systemctl enable platinum-cache-mount-missing')
found = 0
for i, line in enumerate(lines):
    s = line.strip()
    if s.startswith('#') or not any(k in s for k in interesting):
        continue
    if s.startswith(('MOUNT_MISSING_UNIT_DEST=', 'write_enroll_cache_mount_missing_unit()')):
        continue
    found += 1
    window = '\n'.join(lines[max(0, i - 3):i + 1])
    assert 'DEDICATED_MOUNT' in window, (
        'the mount-missing unit is written, installed or enabled without a '
        'DEDICATED_MOUNT guard, so a directory data root would alert on every '
        'boot: %s' % s)
assert found >= 5, ('the mount-missing unit is not wired into both install paths', found)
print('mount-missing unit OK')
PY

write_enroll_unit_file "$TMP/gen-cache-enroll.service"
diff -u "$ROOT/infra/systemd/platinum-cache-enroll.service" "$TMP/gen-cache-enroll.service" \
  || fail 'embedded platinum-cache-enroll.service drifted from infra/systemd/platinum-cache-enroll.service'

# ── Structural: no token in argv, ExecStart, or any non-secret env file ────
grep -Fq 'ExecStart=/usr/local/libexec/platinum-cache-enroll-apply --enroll --apply-plan' \
  "$ROOT/infra/systemd/platinum-cache-enroll.service" \
  || fail 'oneshot ExecStart is not the fixed, flag-only literal it must be'
if grep -Eq -- '--(token|ctok)(=| )' "$ROOT/infra/systemd/platinum-cache-enroll.service"; then
  fail 'oneshot unit carries token material on its ExecStart line'
fi
if grep -Eq -- '--(token|secret)(=| )' "$SCRIPT"; then
  fail 'installer exposes a token-value command-line argument'
fi
grep -Fq 'ConditionPathExists=/etc/platinum/cache-enroll-token' "$ROOT/infra/systemd/platinum-cache-enroll.service" \
  || fail 'oneshot is missing the ConditionPathExists re-run guard'
grep -Fq 'install -m 0600 -o root -g root "$token_file" "$ENROLL_TOKEN_DEST"' "$SCRIPT" \
  || fail 'persisted enrollment token is not installed 0600 root-only'
grep -Fq 'PT_CACHE_ENROLL_CONTROL_PLANE_URL=$CONTROL_PLANE_URL' "$SCRIPT" \
  || fail 'enroll env file no longer carries the control-plane URL for the oneshot'
if grep -Eq 'PT_CACHE_ENROLL_(TOKEN|CTOK)=' "$SCRIPT"; then
  fail 'enroll env file writer embeds the token itself'
fi

# ── parse_args: new flags ───────────────────────────────────────────────────
ENROLL_MODE=0; APPLY_PLAN_MODE=0; ALLOW_WIPE_SIGNATURES=0; NODE_ID_ARG=''; CONTROL_PLANE_URL=''
parse_args --control-plane https://api.example.test --node cache_abc123 --enroll --apply-plan --allow-wipe-signatures
[ "$ENROLL_MODE" -eq 1 ] || fail '--enroll did not set ENROLL_MODE'
[ "$APPLY_PLAN_MODE" -eq 1 ] || fail '--apply-plan did not set APPLY_PLAN_MODE'
[ "$ALLOW_WIPE_SIGNATURES" -eq 1 ] || fail '--allow-wipe-signatures did not set ALLOW_WIPE_SIGNATURES'
[ "$NODE_ID_ARG" = cache_abc123 ] || fail '--node was not captured'
[ "$CONTROL_PLANE_URL" = https://api.example.test ] || fail '--control-plane (the alias printed by the admin panel) was not captured'

# ── validate_enroll_inputs ──────────────────────────────────────────────────
ENROLL_MODE=1; APPLY_PLAN_MODE=0; ALLOW_WIPE_SIGNATURES=0; TOKEN_MODE=''
NODE_ID_ARG='cache_abc123'; CONTROL_PLANE_URL='https://api.example.test'
validate_enroll_inputs || fail 'valid phase-1 enroll inputs were rejected'

NODE_ID_ARG='has a space'
if (validate_enroll_inputs) >/dev/null 2>&1; then
  fail 'a node id with whitespace was accepted'
fi
NODE_ID_ARG='cache_abc123'

ALLOW_WIPE_SIGNATURES=1; APPLY_PLAN_MODE=0
if (validate_enroll_inputs) >/dev/null 2>&1; then
  fail '--allow-wipe-signatures without --apply-plan was accepted'
fi
ALLOW_WIPE_SIGNATURES=0

APPLY_PLAN_MODE=1; TOKEN_MODE=stdin
if (validate_enroll_inputs) >/dev/null 2>&1; then
  fail '--apply-plan combined with --token-stdin was accepted'
fi
TOKEN_MODE=''; APPLY_PLAN_MODE=0

# --apply-plan pulls control-plane URL and node id from the env file the
# oneshot's EnvironmentFile= supplies, never from argv (see the unit above).
APPLY_PLAN_MODE=1; CONTROL_PLANE_URL=''; NODE_ID_ARG=''
PT_CACHE_ENROLL_CONTROL_PLANE_URL='https://api.example.test' \
  PT_CACHE_ENROLL_NODE_ID='cache_env1' \
  bash -c "source '$SCRIPT'; APPLY_PLAN_MODE=1; validate_enroll_inputs; [ \"\$CONTROL_PLANE_URL\" = https://api.example.test ] && [ \"\$NODE_ID_ARG\" = cache_env1 ]" \
  || fail '--apply-plan did not fall back to the EnvironmentFile-supplied URL/node id'
APPLY_PLAN_MODE=0

# ── extract_plan_fields: shape + the strict charset gate ───────────────────
cat > "$TMP/plan-good.json" <<'JSON'
{"status":"approved","node_id":"cache_abc123","region":"fr-par","expires_at":"2999-01-01T00:00:00Z",
 "endpoint":"https://10.0.0.12:8082","capacity_bytes":900000000000,
 "plan":{"device_by_id":"/dev/disk/by-id/nvme-Test_SSD_SERIAL123",
         "device_serial":"SERIAL123","device_wwn":"0x5000abc","device_size_bytes":1000000000000,
         "device_model":"Test SSD","filesystem_label":"ptcache","weight":100}}
JSON
out="$(extract_plan_fields "$TMP/plan-good.json")" || fail 'a well-formed approved plan was rejected'
grep -Fq 'BY_ID=/dev/disk/by-id/nvme-Test_SSD_SERIAL123' <<<"$out" || fail 'BY_ID not extracted'
grep -Fq 'SERIAL=SERIAL123' <<<"$out" || fail 'SERIAL not extracted'
grep -Fq 'CAPACITY_BYTES=900000000000' <<<"$out" || fail 'CAPACITY_BYTES not extracted'
grep -Fq 'FS_LABEL=ptcache' <<<"$out" || fail 'FS_LABEL not extracted'

# default filesystem_label when the plan omits it
cat > "$TMP/plan-nolabel.json" <<'JSON'
{"status":"approved","node_id":"cache_abc123","region":"fr-par","expires_at":"2999-01-01T00:00:00Z",
 "endpoint":"https://10.0.0.12:8082","capacity_bytes":900000000000,
 "plan":{"device_by_id":"/dev/disk/by-id/nvme-Test_SSD_SERIAL123",
         "device_serial":"SERIAL123","device_wwn":"0x5000abc","device_size_bytes":1000000000000,
         "device_model":"Test SSD"}}
JSON
out="$(extract_plan_fields "$TMP/plan-nolabel.json")" || fail 'a plan without filesystem_label was rejected'
grep -Fq 'FS_LABEL=ptcache' <<<"$out" || fail 'default filesystem_label did not apply'

not_approved="$TMP/plan-not-approved.json"
python3 -c "
import json
d = json.load(open('$TMP/plan-good.json'))
d['status'] = 'awaiting_plan'
json.dump(d, open('$not_approved', 'w'))
"
if (extract_plan_fields "$not_approved") >/dev/null 2>&1; then
  fail 'a not-yet-approved plan was accepted'
fi

# bare /dev/sdX device path in a plan: not a stable identifier, must be refused
bare_dev="$TMP/plan-bare-dev.json"
python3 -c "
import json
d = json.load(open('$TMP/plan-good.json'))
d['plan']['device_by_id'] = '/dev/sdb'
json.dump(d, open('$bare_dev', 'w'))
"
if (extract_plan_fields "$bare_dev") >/dev/null 2>&1; then
  fail 'a bare /dev/sdX device path in a plan was accepted'
fi
bare_dev2="$TMP/plan-bare-dev2.json"
python3 -c "
import json
d = json.load(open('$TMP/plan-good.json'))
d['plan']['device_by_id'] = '/dev/nvme0n1'
json.dump(d, open('$bare_dev2', 'w'))
"
if (extract_plan_fields "$bare_dev2") >/dev/null 2>&1; then
  fail 'a bare /dev/nvmeXnY device path in a plan was accepted'
fi

# a newline smuggled into the filesystem label (fstab injection) must be refused
newline_label="$TMP/plan-newline-label.json"
python3 -c "
import json
d = json.load(open('$TMP/plan-good.json'))
d['plan']['filesystem_label'] = 'cache\n/etc evil'
json.dump(d, open('$newline_label', 'w'))
"
if (extract_plan_fields "$newline_label") >/dev/null 2>&1; then
  fail 'a newline in the plan filesystem_label was accepted'
fi

# a shell metacharacter in the by-id path must be refused
shellmeta="$TMP/plan-shellmeta.json"
python3 -c "
import json
d = json.load(open('$TMP/plan-good.json'))
d['plan']['device_by_id'] = '/dev/disk/by-id/nvme-x; rm -rf /'
json.dump(d, open('$shellmeta', 'w'))
"
if (extract_plan_fields "$shellmeta") >/dev/null 2>&1; then
  fail 'a shell metacharacter in the plan device path was accepted'
fi

# missing serial (empty string) must be refused, same as the disk-side check
noserial="$TMP/plan-noserial.json"
python3 -c "
import json
d = json.load(open('$TMP/plan-good.json'))
d['plan']['device_serial'] = ''
json.dump(d, open('$noserial', 'w'))
"
if (extract_plan_fields "$noserial") >/dev/null 2>&1; then
  fail 'a plan with an empty device serial was accepted'
fi

# ── assert_*: every disk-refusal path, driven directly (no real disk needed)
if (assert_device_path_is_by_id '/dev/sdb') >/dev/null 2>&1; then fail 'assert_device_path_is_by_id accepted a bare /dev/sdX path'; fi
assert_device_path_is_by_id '/dev/disk/by-id/nvme-abc' || fail 'assert_device_path_is_by_id rejected a valid by-id path'

if (assert_fingerprint_complete '' 'wwn1' 100 'Model') >/dev/null 2>&1; then fail 'assert_fingerprint_complete accepted a missing serial'; fi
if (assert_fingerprint_complete 'ser1' '' 100 'Model') >/dev/null 2>&1; then fail 'assert_fingerprint_complete accepted a missing wwn'; fi
assert_fingerprint_complete 'ser1' 'wwn1' 100 'Model' || fail 'assert_fingerprint_complete rejected a complete fingerprint'

if (assert_fields_match_plan 0 1 1 1) >/dev/null 2>&1; then fail 'assert_fields_match_plan accepted a serial mismatch'; fi
if (assert_fields_match_plan 1 1 1 0) >/dev/null 2>&1; then fail 'assert_fields_match_plan accepted a model mismatch'; fi
assert_fields_match_plan 1 1 1 1 || fail 'assert_fields_match_plan rejected a full match'

if (assert_not_os_disk 1) >/dev/null 2>&1; then fail 'assert_not_os_disk accepted the OS disk'; fi
assert_not_os_disk 0 || fail 'assert_not_os_disk rejected a non-OS disk'

if (assert_not_mounted '/mnt/data') >/dev/null 2>&1; then fail 'assert_not_mounted accepted a mounted device'; fi
assert_not_mounted '' || fail 'assert_not_mounted rejected an unmounted device'

if (assert_no_holders 'dm-0') >/dev/null 2>&1; then fail 'assert_no_holders accepted a device with a holder'; fi
assert_no_holders '' || fail 'assert_no_holders rejected a device with no holders'

if (assert_not_lvm_pv 1) >/dev/null 2>&1; then fail 'assert_not_lvm_pv accepted an LVM PV'; fi
assert_not_lvm_pv 0 || fail 'assert_not_lvm_pv rejected a non-PV device'

if (assert_not_md_member 1) >/dev/null 2>&1; then fail 'assert_not_md_member accepted an mdadm member'; fi
assert_not_md_member 0 || fail 'assert_not_md_member rejected a non-member device'

if (assert_exclusive_open 0) >/dev/null 2>&1; then fail 'assert_exclusive_open accepted a failed O_EXCL open'; fi
assert_exclusive_open 1 || fail 'assert_exclusive_open rejected a successful O_EXCL open'

if (assert_serial_reverified 0) >/dev/null 2>&1; then fail 'assert_serial_reverified accepted a major:minor mismatch'; fi
assert_serial_reverified 1 || fail 'assert_serial_reverified rejected a matching major:minor'

# the wipe-signatures escape hatch: refused without the flag, refused without
# a matching typed serial, accepted only with both
if (assert_signature_allowed 'TYPE="ext4"' 0 '' 'SERIAL123') >/dev/null 2>&1; then
  fail 'a signature was accepted without --allow-wipe-signatures'
fi
if (assert_signature_allowed 'TYPE="ext4"' 1 'WRONGSERIAL' 'SERIAL123') >/dev/null 2>&1; then
  fail 'a signature was accepted with a mistyped serial'
fi
assert_signature_allowed 'TYPE="ext4"' 1 'SERIAL123' 'SERIAL123' \
  || fail 'a signature was rejected despite --allow-wipe-signatures and a matching typed serial'
assert_signature_allowed '' 0 '' 'SERIAL123' \
  || fail 'a blank disk (no signature) required the wipe escape hatch'

# ── idempotent re-run: a matching prior label skips mkfs, anything else does not
is_our_own_prior_format ext4 ptcache ptcache || fail 'a matching prior format was not recognised as idempotent'
if is_our_own_prior_format ext4 someoneelse ptcache; then fail 'a different label was treated as our own prior format'; fi
if is_our_own_prior_format xfs ptcache ptcache; then fail 'a different fstype was treated as our own prior format'; fi
if is_our_own_prior_format '' '' ptcache; then fail 'a blank disk was treated as an idempotent retry'; fi

# ── read_device_facts: the JSON->KEY=VALUE bridge the apply loop parses ────
cat > "$TMP/facts.json" <<'JSON'
{"exists":1,"realpath":"/dev/nvme1n1","kname":"nvme1n1","serial_match":1,"wwn_match":1,
 "size_match":1,"model_match":1,"rotational":0,"holders":"","mounted_at":"",
 "is_os_disk":0,"is_pv":0,"is_md":0,"signature":"","existing_fstype":"","existing_label":"",
 "excl_ok":1,"reverify_serial_ok":1,"flock_ok":1}
JSON
dfields="$(read_device_facts "$TMP/facts.json")"
grep -Fq 'EXISTS=1' <<<"$dfields" || fail 'read_device_facts dropped EXISTS'
grep -Fq 'REALPATH=/dev/nvme1n1' <<<"$dfields" || fail 'read_device_facts dropped REALPATH'
grep -Fq 'SERIAL_MATCH=1' <<<"$dfields" || fail 'read_device_facts dropped SERIAL_MATCH'
grep -Fq 'EXCL_OK=1' <<<"$dfields" || fail 'read_device_facts dropped EXCL_OK'

# ── near-expiry refusal: the 15-minute floor before touching a disk ────────
future="$(python3 -c 'import datetime; print((datetime.datetime.now(datetime.timezone.utc)+datetime.timedelta(hours=1)).strftime("%Y-%m-%dT%H:%M:%S.%f")[:-3]+"Z")')"
soon="$(python3 -c 'import datetime; print((datetime.datetime.now(datetime.timezone.utc)+datetime.timedelta(minutes=5)).strftime("%Y-%m-%dT%H:%M:%S.%f")[:-3]+"Z")')"
check_token_not_near_expiry "$future" || fail 'a token with an hour of TTL was refused'
if check_token_not_near_expiry "$soon"; then
  fail 'a token 5 minutes from expiry was accepted (must refuse under 15 minutes)'
fi

# ── fstab: UUID + nofail, idempotent on a second apply ──────────────────────
INSTALL_TEMP_DIR="$TMP/fstab-work"
mkdir -p "$INSTALL_TEMP_DIR"
fstab_file="$TMP/fstab"
: > "$fstab_file"
PT_TEST_BLKID_UUID='11111111-2222-3333-4444-555555555555' add_fstab_entry /dev/fake-cache /var/platinum/cache "$fstab_file"
grep -Fq 'UUID=11111111-2222-3333-4444-555555555555 /var/platinum/cache ext4 defaults,nofail 0 2' "$fstab_file" \
  || fail 'fstab entry is not UUID-addressed with nofail'
lines_after_first="$(wc -l < "$fstab_file" | tr -d '[:space:]')"
PT_TEST_BLKID_UUID='11111111-2222-3333-4444-555555555555' add_fstab_entry /dev/fake-cache /var/platinum/cache "$fstab_file"
lines_after_second="$(wc -l < "$fstab_file" | tr -d '[:space:]')"
[ "$lines_after_first" = "$lines_after_second" ] || fail 'a second apply duplicated the fstab entry instead of being idempotent'

# ── inventory JSON shape ────────────────────────────────────────────────────
cat > "$TMP/lsblk-fixture.json" <<'JSON'
{"blockdevices":[
  {"name":"nvme0n1","path":"/dev/nvme0n1","type":"disk","size":2000000000000,"rota":false,"rm":false,
   "model":"Test NVMe","serial":"NVMESERIAL1","wwn":"0x5000abc","fstype":null,"pttype":null,"mountpoint":null,"children":[]},
  {"name":"sda","path":"/dev/sda","type":"disk","size":500000000000,"rota":true,"rm":false,
   "model":"Test HDD","serial":"HDDSERIAL1","wwn":"0x5000def","fstype":null,"label":null,"pttype":"gpt","mountpoint":null,
   "children":[{"name":"sda1","path":"/dev/sda1","type":"part","fstype":"ext4","label":"data","mountpoint":"/mnt/data"}]}
]}
JSON
cat > "$TMP/ip-fixture.json" <<'JSON'
[
 {"ifname":"lo","addr_info":[{"family":"inet","local":"127.0.0.1","scope":"host"}]},
 {"ifname":"eth0","addr_info":[{"family":"inet","local":"10.0.0.12","scope":"global"}]},
 {"ifname":"eth1","addr_info":[{"family":"inet","local":"8.8.8.8","scope":"global"}]}
]
JSON
INSTALL_TEMP_DIR="$TMP/inv-work"
mkdir -p "$INSTALL_TEMP_DIR"
PT_TEST_LSBLK_JSON="$TMP/lsblk-fixture.json" PT_TEST_IP_JSON="$TMP/ip-fixture.json" \
  build_inventory_json "$TMP/inventory.json"
python3 -c "
import json
d = json.load(open('$TMP/inventory.json'))
assert set(d.keys()) >= {'agent_version','os','kernel','ram_bytes','devices','addresses'}, d.keys()
assert len(d['devices']) == 2, d['devices']
by_name = {x['name']: x for x in d['devices']}
assert by_name['nvme0n1']['serial'] == 'NVMESERIAL1'
assert by_name['nvme0n1']['rotational'] is False
assert by_name['sda']['rotational'] is True
assert by_name['sda']['mounted_at'] == '/mnt/data'
assert by_name['sda']['partition_table'] == 'gpt'
for dev in d['devices']:
    for key in ('name','by_id','serial','wwn','model','size_bytes','rotational','fstype',
                'fs_label','partition_table','mounted_at','holders','removable','is_os_disk'):
        assert key in dev, (dev, key)
# The label is what separates 'this device carries somebody's filesystem' from
# 'this device carries the one a crashed apply of ours left behind'. Without it
# the control plane cannot make that distinction at approval and must treat
# every signature as foreign.
assert by_name['nvme0n1']['fs_label'] == '', by_name['nvme0n1']
assert len(d['addresses']) == 2, d['addresses']
addrs = {a['address']: a for a in d['addresses']}
assert '127.0.0.1' not in addrs, 'loopback address leaked into inventory'
assert addrs['10.0.0.12']['private'] is True
assert addrs['8.8.8.8']['private'] is False
print('inventory shape OK')
"

# ── directory-mode: filesystems appear in inventory JSON, pseudo/snap mounts
# do not (a directory-mode plan must never be able to target a tmpfs or an
# ext4 that only exists because a snap mounted it) ─────────────────────────
cat > "$TMP/findmnt-fixture.json" <<'JSON'
{"filesystems":[
  {"target":"/","fstype":"ext4","size":600000000000,"avail":50000000000,"options":"rw,relatime"},
  {"target":"/mnt/bigdisk","fstype":"xfs","size":700000000000,"avail":650000000000,"options":"rw,noatime"},
  {"target":"/data-ro","fstype":"ext4","size":200000000000,"avail":100000000000,"options":"ro,relatime"},
  {"target":"/run","fstype":"tmpfs","size":8000000000,"avail":8000000000,"options":"rw,nosuid"},
  {"target":"/sys","fstype":"sysfs","size":0,"avail":0,"options":"rw"},
  {"target":"/snap/core/1","fstype":"squashfs","size":100000000,"avail":0,"options":"ro"}
]}
JSON
INSTALL_TEMP_DIR="$TMP/inv-fs-work"
mkdir -p "$INSTALL_TEMP_DIR"
PT_TEST_LSBLK_JSON="$TMP/lsblk-fixture.json" PT_TEST_IP_JSON="$TMP/ip-fixture.json" \
  PT_TEST_FINDMNT_JSON="$TMP/findmnt-fixture.json" \
  build_inventory_json "$TMP/inventory-fs.json"
python3 -c "
import json
d = json.load(open('$TMP/inventory-fs.json'))
assert 'filesystems' in d, d.keys()
by_mount = {f['mount']: f for f in d['filesystems']}
assert by_mount['/']['is_root'] is True, by_mount['/']
assert by_mount['/']['read_only'] is False
assert by_mount['/mnt/bigdisk']['avail_bytes'] == 650000000000
assert by_mount['/mnt/bigdisk']['is_root'] is False
assert by_mount['/data-ro']['read_only'] is True
assert '/run' not in by_mount, 'tmpfs leaked into filesystems inventory'
assert '/sys' not in by_mount, 'sysfs leaked into filesystems inventory'
assert not any(m.startswith('/snap') for m in by_mount), 'a snap mount leaked into filesystems inventory'
print('filesystems inventory shape OK')
"

# ── findmnt -J returns a TREE, not a flat list: every mount other than / hangs
# off some other entry's children. Iterating only the top level saw ONE entry
# on a real box (top-level = 1, children of [0] = 5), so /boot and /boot/efi
# were mounted and never reported, and a dedicated /data could never be
# offered to the admin — the control plane refuses to plan against a mount it
# was never told about. ─────────────────────────────────────────────────────
cat > "$TMP/findmnt-tree-fixture.json" <<'JSON'
{"filesystems":[
  {"target":"/","fstype":"ext4","size":600000000000,"avail":50000000000,"options":"rw,relatime",
   "children":[
     {"target":"/boot","fstype":"ext4","size":2000000000,"avail":1500000000,"options":"rw,relatime",
      "children":[
        {"target":"/boot/efi","fstype":"vfat","size":1000000000,"avail":900000000,"options":"rw,relatime"}
      ]},
     {"target":"/data","fstype":"xfs","size":900000000000,"avail":880000000000,"options":"rw,noatime"},
     {"target":"/data-ro","fstype":"ext4","size":200000000000,"avail":100000000000,"options":"ro,relatime"},
     {"target":"/run","fstype":"tmpfs","size":8000000000,"avail":8000000000,"options":"rw,nosuid",
      "children":[
        {"target":"/run/lock","fstype":"tmpfs","size":5000000,"avail":5000000,"options":"rw"},
        {"target":"/run/real","fstype":"ext4","size":300000000000,"avail":200000000000,"options":"rw,relatime"}
      ]},
     {"target":"/snap/core/1","fstype":"squashfs","size":100000000,"avail":0,"options":"ro"},
     {"target":"/dev/hugepages","fstype":"hugetlbfs","size":0,"avail":0,"options":"rw,relatime"}
   ]}
]}
JSON
INSTALL_TEMP_DIR="$TMP/inv-tree-work"
mkdir -p "$INSTALL_TEMP_DIR"
PT_TEST_LSBLK_JSON="$TMP/lsblk-fixture.json" PT_TEST_IP_JSON="$TMP/ip-fixture.json" \
  PT_TEST_FINDMNT_JSON="$TMP/findmnt-tree-fixture.json" \
  build_inventory_json "$TMP/inventory-tree.json"
python3 -c "
import json
d = json.load(open('$TMP/inventory-tree.json'))
by_mount = {f['mount']: f for f in d['filesystems']}
assert '/boot' in by_mount, ('nested /boot was never reported: findmnt tree not recursed', by_mount)
assert '/boot/efi' in by_mount, ('nested /boot/efi was never reported', by_mount)
assert '/data' in by_mount, ('a dedicated data mount was never reported, so it can never be planned against', by_mount)
assert by_mount['/data']['avail_bytes'] == 880000000000, by_mount['/data']
assert by_mount['/data']['is_root'] is False
assert by_mount['/']['is_root'] is True
assert by_mount['/data-ro']['read_only'] is True
assert by_mount['/boot/efi']['fstype'] == 'vfat', by_mount['/boot/efi']
# the existing pseudo/snap filtering has to keep working now that it is
# reached at all — it was dead code while nothing below the top level was
# ever visited
assert '/run' not in by_mount, 'a nested tmpfs leaked into the inventory'
assert '/run/lock' not in by_mount, 'a tmpfs under a tmpfs leaked into the inventory'
assert not any(m.startswith('/snap') for m in by_mount), 'a nested snap mount leaked into the inventory'
# a real filesystem underneath a skipped one is unusual but must not be
# dropped just because its parent was
assert '/run/real' in by_mount, 'recursion stopped at a filtered parent'
# hugetlbfs came back from a real box as a selectable 0-byte filesystem;
# kernel bookkeeping mounts are never a place to put a cache.
assert '/dev/hugepages' not in by_mount, 'a kernel pseudo filesystem (hugetlbfs) leaked into the inventory'
print('filesystems tree recursion OK')
"

# the control-plane schema caps this array at 32; deeper trees are truncated,
# not sent long
python3 -c "
import json
node = {'target': '/deep/0', 'fstype': 'ext4', 'size': 1, 'avail': 1, 'options': 'rw'}
root = node
for i in range(1, 40):
    child = {'target': '/deep/%d' % i, 'fstype': 'ext4', 'size': 1, 'avail': 1, 'options': 'rw'}
    node['children'] = [child]
    node = child
json.dump({'filesystems': [root]}, open('$TMP/findmnt-deep-fixture.json', 'w'))
"
INSTALL_TEMP_DIR="$TMP/inv-deep-work"
mkdir -p "$INSTALL_TEMP_DIR"
PT_TEST_LSBLK_JSON="$TMP/lsblk-fixture.json" PT_TEST_IP_JSON="$TMP/ip-fixture.json" \
  PT_TEST_FINDMNT_JSON="$TMP/findmnt-deep-fixture.json" \
  build_inventory_json "$TMP/inventory-deep.json"
python3 -c "
import json
d = json.load(open('$TMP/inventory-deep.json'))
assert len(d['filesystems']) == 32, len(d['filesystems'])
print('filesystems cap OK')
"

# ── md arrays: the operator's whole array as a device target ───────────────
# A synthetic /sys, because the interesting facts are topology facts and no
# CI box has the operator's layout: two NVMe disks, an OS mirror (md0) on
# p1 of each, and a cache stripe (md1) on p2 of each.
build_md_sysfs() {
  local root="$1"
  rm -rf "$root"
  mkdir -p "$root/class/block" "$root/block"
  local disk part
  for disk in nvme0n1 nvme1n1; do
    mkdir -p "$root/devices/$disk"
    ln -s "../../devices/$disk" "$root/class/block/$disk"
    for part in 1 2; do
      mkdir -p "$root/devices/$disk/${disk}p${part}"
      : > "$root/devices/$disk/${disk}p${part}/partition"
      ln -s "../../devices/$disk/${disk}p${part}" "$root/class/block/${disk}p${part}"
    done
  done
  local md idx
  for md in md0:1 md1:2; do
    idx="${md#*:}"; md="${md%%:*}"
    mkdir -p "$root/devices/$md/slaves" "$root/block/$md/holders"
    ln -s "../../devices/$md" "$root/class/block/$md"
    ln -s "../../../$disk" "$root/devices/$md/slaves/nvme0n1p$idx"
    ln -s "../../../$disk" "$root/devices/$md/slaves/nvme1n1p$idx"
  done
}
MD_SYS="$TMP/sys-md"
build_md_sysfs "$MD_SYS"

# The closure is member-granular: partitions and md devices, never the whole
# disks underneath. That is the whole point — the OS mirror and the cache
# stripe live on the SAME two physical disks.
os_closure="$(block_member_closure "$MD_SYS" /dev/md0)"
[ "$os_closure" = 'md0 nvme0n1p1 nvme1n1p1' ] || fail "OS closure = '$os_closure'"
target_closure="$(block_member_closure "$MD_SYS" /dev/md1)"
[ "$target_closure" = 'md1 nvme0n1p2 nvme1n1p2' ] || fail "target closure = '$target_closure'"
# A whole disk contributes nothing: it is excluded by construction, so a
# whole-disk target keeps the unchanged disk-granularity check instead.
[ -z "$(block_member_closure "$MD_SYS" /dev/nvme0n1)" ] || fail 'a whole disk appeared in its own member closure'

# The worked example: disjoint, so the operator's array may be formatted.
[ -z "$(os_member_conflict "$target_closure" "$os_closure")" ] \
  || fail 'the cache array the operator built was refused as an OS device'
# /dev/md0 is the OS mirror itself.
[ "$(os_member_conflict "$(block_member_closure "$MD_SYS" /dev/md0)" "$os_closure")" = 'md0,nvme0n1p1,nvme1n1p1' ] \
  || fail '/dev/md0 was not refused as an OS device'
# …and so is a bare member partition of it.
[ "$(os_member_conflict "$(block_member_closure "$MD_SYS" /dev/nvme0n1p1)" "$os_closure")" = 'nvme0n1p1' ] \
  || fail 'an OS member partition was not refused'
# A member of the CACHE array is not an OS device, but it is refused anyway by
# the unchanged holders guard — this only asserts the OS rule stays honest.
[ -z "$(os_member_conflict "$(block_member_closure "$MD_SYS" /dev/nvme0n1p2)" "$os_closure")" ] \
  || fail 'a cache-array member was reported as an OS device'
# Nested md: an array built on top of the OS mirror inherits its conflict.
mkdir -p "$MD_SYS/devices/md9/slaves" "$MD_SYS/block/md9/holders"
ln -s "../../devices/md9" "$MD_SYS/class/block/md9"
ln -s "../../../md0" "$MD_SYS/devices/md9/slaves/md0"
ln -s "../../../md1" "$MD_SYS/devices/md9/slaves/md1"
nested="$(block_member_closure "$MD_SYS" /dev/md9)"
[ "$nested" = 'md0 md1 md9 nvme0n1p1 nvme0n1p2 nvme1n1p1 nvme1n1p2' ] || fail "nested closure = '$nested'"
[ -n "$(os_member_conflict "$nested" "$os_closure")" ] || fail 'a nested md over the OS mirror was allowed'
rm -rf "$MD_SYS/devices/md9" "$MD_SYS/class/block/md9" "$MD_SYS/block/md9"

# The pure grader refuses exactly what it is told to and nothing else.
[ -z "$(os_member_conflict '' 'md0 nvme0n1p1')" ] || fail 'an empty target closure produced a conflict'
[ -z "$(os_member_conflict 'md1' '')" ] || fail 'an empty OS closure produced a conflict'

# Loop-backed members are refused by default; the override is a documented
# test-only door and it says so out loud.
mkdir -p "$MD_SYS/devices/nvme0n1/nvme0n1p2/../../../devices" 2>/dev/null || true
mkdir -p "$MD_SYS/devices/loop0/loop" "$MD_SYS/devices/loop0"
: > "$MD_SYS/devices/loop0/loop/backing_file"
ln -s "../../devices/loop0" "$MD_SYS/class/block/loop0"
[ -z "$(loop_backed_members "$MD_SYS" "$target_closure")" ] || fail 'a real array was called loop-backed'
[ "$(loop_backed_members "$MD_SYS" 'md1 loop0')" = 'loop0' ] || fail 'a loop-backed member was not found'
if (assert_no_loop_members 'loop0' ) >/dev/null 2>&1; then
  fail 'a loop-backed member was accepted without the override'
fi
(PT_CACHE_INSTALL_ALLOW_LOOP_MEMBERS=1 assert_no_loop_members 'loop0') >/dev/null 2>&1 \
  || fail 'the documented test-only override did not admit a loop-backed member'
assert_no_loop_members '' || fail 'a device with no loop members was refused'

# ── the md row in the inventory ────────────────────────────────────────────
# lsblk -J lists an md device as a child of EVERY member partition, so md1
# appears twice. The walk has to flatten and dedupe, or the admin is offered
# the same array twice with identical identity fields.
cat > "$TMP/lsblk-md-fixture.json" <<'JSON'
{"blockdevices":[
  {"name":"nvme0n1","path":"/dev/nvme0n1","type":"disk","size":2000000000000,"rota":false,"rm":false,
   "model":"Test NVMe","serial":"NVMESERIAL1","wwn":"0x5000abc","fstype":null,"pttype":"gpt","mountpoint":null,
   "children":[
     {"name":"nvme0n1p1","path":"/dev/nvme0n1p1","type":"part","size":500000000000,"fstype":"linux_raid_member","mountpoint":null,
      "children":[{"name":"md0","path":"/dev/md0","type":"raid1","size":499000000000,"rota":false,"rm":false,"fstype":"ext4","mountpoint":"/"}]},
     {"name":"nvme0n1p2","path":"/dev/nvme0n1p2","type":"part","size":1500000000000,"fstype":"linux_raid_member","mountpoint":null,
      "children":[{"name":"md1","path":"/dev/md1","type":"raid0","size":2999000000000,"rota":false,"rm":false,"fstype":"ext4","label":"ptcache","mountpoint":null}]}]},
  {"name":"nvme1n1","path":"/dev/nvme1n1","type":"disk","size":2000000000000,"rota":false,"rm":false,
   "model":"Test NVMe","serial":"NVMESERIAL2","wwn":"0x5000def","fstype":null,"pttype":"gpt","mountpoint":null,
   "children":[
     {"name":"nvme1n1p1","path":"/dev/nvme1n1p1","type":"part","size":500000000000,"fstype":"linux_raid_member","mountpoint":null,
      "children":[{"name":"md0","path":"/dev/md0","type":"raid1","size":499000000000,"rota":false,"rm":false,"fstype":"ext4","mountpoint":"/"}]},
     {"name":"nvme1n1p2","path":"/dev/nvme1n1p2","type":"part","size":1500000000000,"fstype":"linux_raid_member","mountpoint":null,
      "children":[{"name":"md1","path":"/dev/md1","type":"raid0","size":2999000000000,"rota":false,"rm":false,"fstype":"ext4","label":"ptcache","mountpoint":null}]}]}
]}
JSON
MD_BYID="$TMP/by-id-md"
mkdir -p "$MD_BYID"
# udev's /dev/md: a bare <name> for an array whose homehost is this box (or
# `any`), <host>:<name> for one that belongs to somebody else. The colon IS the
# report — the installer reads it and never repairs it.
MD_NAMEDIR="$TMP/dev-md"
mkdir -p "$MD_NAMEDIR"
ln -s /dev/md1 "$MD_NAMEDIR/1"
ln -s /dev/md0 "$MD_NAMEDIR/0"
ln -s /dev/md1 "$MD_BYID/md-uuid-9d1f2b3c:4e5f6a7b:8c9d0e1f:2a3b4c5d"
ln -s /dev/md1 "$MD_BYID/md-name-testbox:1"
ln -s /dev/md0 "$MD_BYID/md-uuid-1111aaaa:2222bbbb:3333cccc:4444dddd"
ln -s /dev/nvme0n1 "$MD_BYID/nvme-Test_NVMe_NVMESERIAL1"
ln -s /dev/nvme1n1 "$MD_BYID/nvme-Test_NVMe_NVMESERIAL2"

INSTALL_TEMP_DIR="$TMP/inv-md-work"
mkdir -p "$INSTALL_TEMP_DIR"
(
  SYSFS_ROOT="$MD_SYS"
  DEV_DISK_BY_ID_DIR="$MD_BYID"
  DEV_MD_DIR="$MD_NAMEDIR"
  export PT_TEST_LSBLK_JSON="$TMP/lsblk-md-fixture.json" PT_TEST_IP_JSON="$TMP/ip-fixture.json"
  export PT_TEST_ROOT_SOURCE=/dev/md0
  build_inventory_json "$TMP/inventory-md.json"
)
python3 -c "
import json
d = json.load(open('$TMP/inventory-md.json'))
by_name = {x['name']: x for x in d['devices']}
# Flattened AND deduped: md1 is listed under both member partitions.
assert [x['name'] for x in d['devices']].count('md1') == 1, d['devices']
assert set(by_name) == {'nvme0n1', 'nvme1n1', 'md0', 'md1'}, sorted(by_name)
md1 = by_name['md1']
assert md1['kind'] == 'md', md1
# The by-id DIRECTORY is a fixture here; what matters is which link was
# chosen — the array UUID, never the hostname-derived md-name-* one.
assert md1['by_id'].endswith('/md-uuid-9d1f2b3c:4e5f6a7b:8c9d0e1f:2a3b4c5d'), md1
assert (md1['serial'], md1['wwn'], md1['model']) == ('', '', ''), md1
assert md1['size_bytes'] == 2999000000000, md1
assert md1['is_os_disk'] is False, md1
# A leftover cache filesystem on the array is reported WITH its label, which is
# the only thing that lets the control plane tell a crashed apply of ours from
# somebody else's data before it burns a token on the difference.
assert md1['fstype'] == 'ext4' and md1['fs_label'] == 'ptcache', md1
# /dev/md/1, not /dev/md/somebox:1 — this array belongs to this host.
assert md1['foreign_homehost'] is False, md1
members = {m['name']: m for m in md1['members']}
assert set(members) == {'nvme0n1p2', 'nvme1n1p2'}, members
assert members['nvme0n1p2']['parent_disk'] == 'nvme0n1', members
assert members['nvme0n1p2']['parent_serial'] == 'NVMESERIAL1', members
assert members['nvme1n1p2']['parent_serial'] == 'NVMESERIAL2', members
# The canonical id both sides compare: the disk serial where there is one.
assert members['nvme0n1p2']['id'] == 'NVMESERIAL1', members
assert members['nvme1n1p2']['id'] == 'NVMESERIAL2', members
# The two facts a drive label actually carries, plus how big the member is.
# An admin told only 'nvme0n1p2' cannot check that against the hardware in
# front of them before agreeing to erase it.
assert members['nvme0n1p2']['parent_model'] == 'Test NVMe', members
assert members['nvme0n1p2']['size_bytes'] == 1500000000000, members
assert members['nvme1n1p2']['parent_model'] == 'Test NVMe', members
# raid1 is recognised as readily as raid0 — and md0 IS the OS, by the member
# rule, even though it shares no WHOLE DISK the OS does not also share.
md0 = by_name['md0']
assert md0['kind'] == 'md', md0
assert md0['is_os_disk'] is True, md0
# The physical disks are still reported, unchanged, and still refused.
disk = by_name['nvme0n1']
assert disk['kind'] == 'disk', disk
assert disk['serial'] == 'NVMESERIAL1' and disk['members'] == [], disk
assert disk['by_id'].endswith('/nvme-Test_NVMe_NVMESERIAL1'), disk
assert disk['is_os_disk'] is True, disk
print('md inventory OK')
"

# …and the same array under a hostname-pinned homehost. `mdadm --create`
# without --homehost=any records the creating host's name, udev then names the
# array /dev/md/<host>:<name>, and the array does not auto-assemble after a
# rename or a reimage. A cache sized to a whole filesystem would come back one
# boot later to a bare directory on the root disk.
rm -f "$MD_NAMEDIR/1"
ln -s /dev/md1 "$MD_NAMEDIR/oldbox:1"
(
  SYSFS_ROOT="$MD_SYS"
  DEV_DISK_BY_ID_DIR="$MD_BYID"
  DEV_MD_DIR="$MD_NAMEDIR"
  export PT_TEST_LSBLK_JSON="$TMP/lsblk-md-fixture.json" PT_TEST_IP_JSON="$TMP/ip-fixture.json"
  export PT_TEST_ROOT_SOURCE=/dev/md0
  build_inventory_json "$TMP/inventory-md-foreign.json"
)
python3 -c "
import json
d = json.load(open('$TMP/inventory-md-foreign.json'))
by_name = {x['name']: x for x in d['devices']}
assert by_name['md1']['foreign_homehost'] is True, ('a /dev/md/<host>:<name> array was not reported as foreign', by_name['md1'])
# The array next to it is still named bare, and is still this box's.
assert by_name['md0']['foreign_homehost'] is False, by_name['md0']
# A whole disk has no homehost at all and never claims one.
assert 'foreign_homehost' not in by_name['nvme0n1'], by_name['nvme0n1']
print('foreign homehost OK')
"
rm -f "$MD_NAMEDIR/oldbox:1"
ln -s /dev/md1 "$MD_NAMEDIR/1"

# What the box re-derives live, from the same rule the inventory used.
actual_ids="$(PT_TEST_SERIAL_MAP='nvme0n1=NVMESERIAL1 nvme1n1=NVMESERIAL2' member_ids "$MD_SYS" md1)"
[ "$actual_ids" = 'NVMESERIAL1,NVMESERIAL2' ] || fail "member_ids for md1 = '$actual_ids'"
[ -z "$(member_non_nvme_parents "$MD_SYS" md1)" ] || fail 'an all-NVMe array was not derived as nvme storage'

# ── a loop-backed array: whole-device members, and the loop refusal ────────
# Two things this catches that the partition layout above cannot. A member that
# is a whole device (`mdadm --create /dev/md1 /dev/loop0 /dev/loop1`) has no
# parent disk and no serial, so the id falls back to its kernel name; and the
# loop devices are not in the MEMBER closure at all — that closure excludes
# whole devices by design — so loop detection has to walk the full slaves tree.
mkdir -p "$MD_SYS/devices/md95/slaves" "$MD_SYS/block/md95/holders"
ln -s "../../devices/md95" "$MD_SYS/class/block/md95"
for lp in loop1 loop2; do
  mkdir -p "$MD_SYS/devices/$lp/loop"
  : > "$MD_SYS/devices/$lp/loop/backing_file"
  ln -s "../../devices/$lp" "$MD_SYS/class/block/$lp"
  ln -s "../../../$lp" "$MD_SYS/devices/md95/slaves/$lp"
done
[ "$(block_member_closure "$MD_SYS" /dev/md95)" = 'md95' ] \
  || fail 'a loop-backed array member closure was not just the array'
full="$(block_slaves_closure "$MD_SYS" /dev/md95)"
[ "$full" = 'loop1 loop2 md95' ] || fail "full slaves closure = '$full'"
[ "$(loop_backed_members "$MD_SYS" "$full")" = 'loop1,loop2' ] \
  || fail 'loop-backed members were not found through the full slaves closure'
[ "$(member_ids "$MD_SYS" md95)" = 'loop1,loop2' ] \
  || fail "a whole-device member without a serial was not identified by kernel name: '$(member_ids "$MD_SYS" md95)'"

# ── an md plan on the box ─────────────────────────────────────────────────
cat > "$TMP/plan-md.json" <<'JSON'
{"status":"approved","node_id":"cache_abc123","region":"fr-par","expires_at":"2999-01-01T00:00:00Z",
 "endpoint":"https://10.0.0.12:8082","capacity_bytes":2000000000000,
 "plan":{"target_kind":"device","device_by_id":"/dev/disk/by-id/md-uuid-9d1f2b3c:4e5f6a7b:8c9d0e1f:2a3b4c5d",
         "device_serial":"","device_wwn":"","device_size_bytes":2999000000000,"device_model":"",
         "device_members":["NVMESERIAL1","NVMESERIAL2"],"weight":100}}
JSON
out="$(extract_plan_fields "$TMP/plan-md.json")" || fail 'a well-formed md plan was rejected'
grep -Fq 'BY_ID=/dev/disk/by-id/md-uuid-9d1f2b3c:4e5f6a7b:8c9d0e1f:2a3b4c5d' <<<"$out" || fail 'md BY_ID not extracted'
grep -Fqx 'MEMBERS=NVMESERIAL1,NVMESERIAL2' <<<"$out" || fail 'md MEMBERS not extracted'
grep -Fqx 'SERIAL=' <<<"$out" || fail 'an md plan must be allowed an empty serial'
assert_fingerprint_complete '' '' 2999000000000 '' \
  '/dev/disk/by-id/md-uuid-9d1f2b3c:4e5f6a7b:8c9d0e1f:2a3b4c5d' 'NVMESERIAL1,NVMESERIAL2' \
  || fail 'a complete md fingerprint was refused'
if (assert_fingerprint_complete '' '' 2999000000000 '' \
      '/dev/disk/by-id/md-uuid-9d1f2b3c:4e5f6a7b:8c9d0e1f:2a3b4c5d' '') >/dev/null 2>&1; then
  fail 'an md target naming no members was accepted'
fi
if (assert_fingerprint_complete '' '' 2999000000000 '' \
      '/dev/disk/by-id/md-name-testbox:1' 'NVMESERIAL1') >/dev/null 2>&1; then
  fail 'an md target addressed by hostname-derived md-name was accepted'
fi
if (assert_fingerprint_complete '' '' 4000787030016 '' \
      '/dev/disk/by-id/nvme-SPARE' '') >/dev/null 2>&1; then
  fail 'a whole disk with an empty fingerprint was accepted'
fi
# A non-md plan with empty identity fields never even parses.
md_less="$TMP/plan-md-noserial.json"
python3 -c "
import json
d = json.load(open('$TMP/plan-md.json'))
d['plan']['device_by_id'] = '/dev/disk/by-id/nvme-SPARE'
json.dump(d, open('$md_less', 'w'))
"
if (extract_plan_fields "$md_less") >/dev/null 2>&1; then
  fail 'a non-md plan with empty identity fields was accepted'
fi

# ── extract_plan_fields: the target_kind discriminated union ───────────────
# Absent target_kind still means device (every plan minted before this field
# existed, and the admin panel's "format a whole disk" path).
out="$(extract_plan_fields "$TMP/plan-good.json")" || fail 'a device plan without target_kind was rejected'
grep -Fq 'TARGET_KIND=device' <<<"$out" || fail 'an absent target_kind did not default to device'

cat > "$TMP/plan-dir-good.json" <<'JSON'
{"status":"approved","node_id":"cache_abc123","region":"fr-par","expires_at":"2999-01-01T00:00:00Z",
 "endpoint":"https://10.0.0.12:8082","capacity_bytes":600000000000,
 "plan":{"target_kind":"directory","mount":"/mnt/bigdisk","data_root":"/mnt/bigdisk/var/platinum/cache-l2","weight":100}}
JSON
out="$(extract_plan_fields "$TMP/plan-dir-good.json")" || fail 'a well-formed directory plan was rejected'
grep -Fq 'TARGET_KIND=directory' <<<"$out" || fail 'TARGET_KIND not extracted for a directory plan'
grep -Fq 'MOUNT=/mnt/bigdisk' <<<"$out" || fail 'MOUNT not extracted for a directory plan'
grep -Fq 'DATA_ROOT=/mnt/bigdisk/var/platinum/cache-l2' <<<"$out" || fail 'DATA_ROOT not extracted for a directory plan'
grep -Fq 'BY_ID=' <<<"$out" || fail 'a directory plan should still emit an (empty) BY_ID key for the fixed shell parser'

# a data_root outside the approved mount must be refused on the box too, even
# though plan-approval (apps/api) is supposed to have already refused it
outside_mount="$TMP/plan-dir-outside.json"
python3 -c "
import json
d = json.load(open('$TMP/plan-dir-good.json'))
d['plan']['data_root'] = '/somewhere/else/cache-l2'
json.dump(d, open('$outside_mount', 'w'))
"
if (extract_plan_fields "$outside_mount") >/dev/null 2>&1; then
  fail 'a directory plan data_root outside its own mount was accepted'
fi

# a .. component smuggled into data_root must be refused (path traversal)
dotdot="$TMP/plan-dir-dotdot.json"
python3 -c "
import json
d = json.load(open('$TMP/plan-dir-good.json'))
d['plan']['data_root'] = '/mnt/bigdisk/../etc/cache-l2'
json.dump(d, open('$dotdot', 'w'))
"
if (extract_plan_fields "$dotdot") >/dev/null 2>&1; then
  fail 'a .. component in a directory plan data_root was accepted'
fi

# an unrecognised target_kind must be refused, not silently treated as device
bad_kind="$TMP/plan-dir-badkind.json"
python3 -c "
import json
d = json.load(open('$TMP/plan-dir-good.json'))
d['plan']['target_kind'] = 'wipe-everything'
json.dump(d, open('$bad_kind', 'w'))
"
if (extract_plan_fields "$bad_kind") >/dev/null 2>&1; then
  fail 'an unrecognised target_kind was accepted'
fi

# a bare mount ("/" itself) is a legitimate MOUNT value, distinct from the
# general path pattern which requires at least one path segment
cat > "$TMP/plan-dir-rootmount.json" <<'JSON'
{"status":"approved","node_id":"cache_abc123","region":"fr-par","expires_at":"2999-01-01T00:00:00Z",
 "endpoint":"https://10.0.0.12:8082","capacity_bytes":600000000000,
 "plan":{"target_kind":"directory","mount":"/","data_root":"/var/platinum/cache-l2"}}
JSON
out="$(extract_plan_fields "$TMP/plan-dir-rootmount.json")" || fail 'a directory plan mounted at / was rejected'
grep -Fq 'MOUNT=/' <<<"$out" || fail 'MOUNT=/ was not extracted for a root-mounted directory plan'

# ── write_cache_agent_dropin: the ConditionPathIsMountPoint bug this whole
# addendum exists to fix. A shared/directory data root is not a mountpoint —
# writing that condition anyway means the unit's start condition can never be
# satisfied, and it silently refuses to start. ──────────────────────────────
DATA_ROOT=/var/platinum/cache
DEDICATED_MOUNT=1
PROCESS_MEMORY_HIGH_BYTES=900000000
PROCESS_MEMORY_MAX_BYTES=1000000000
write_cache_agent_dropin "$TMP/dropin-device.conf"
grep -Fq 'ConditionPathIsMountPoint=/var/platinum/cache' "$TMP/dropin-device.conf" \
  || fail 'device-mode drop-in is missing ConditionPathIsMountPoint (regression)'

DATA_ROOT=/mnt/bigdisk/var/platinum/cache-l2
DEDICATED_MOUNT=0
write_cache_agent_dropin "$TMP/dropin-directory.conf"
if grep -Fq ConditionPathIsMountPoint "$TMP/dropin-directory.conf"; then
  fail 'directory-mode drop-in carries ConditionPathIsMountPoint — the unit will refuse to start (a directory is not a mountpoint)'
fi
grep -Fq 'ReadWritePaths=/mnt/bigdisk/var/platinum/cache-l2' "$TMP/dropin-directory.conf" \
  || fail 'directory-mode drop-in lost ReadWritePaths'

# ── directory-mode capacity/rw re-verification: this is validate_data_root,
# the SAME function and the SAME 70%-of-available-bytes rule the unmanaged
# --allow-shared-filesystem path has always enforced, driven this time
# through a managed-enrollment directory target. ────────────────────────────
shared_mount="$TMP/shared-mount"
mkdir -p "$shared_mount"
dir_data_root="$shared_mount/var/platinum/cache-l2"
mkdir -p "$dir_data_root"

(
  DATA_ROOT="$dir_data_root"
  CAPACITY_BYTES=600000000000
  ALLOW_SHARED_FILESYSTEM=1
  export PT_TEST_MOUNT_TARGET="$dir_data_root"
  export PT_TEST_MOUNT_OPTIONS='rw,relatime'
  export PT_TEST_FS_SIZE=1000000000000
  export PT_TEST_FS_AVAIL=900000000000
  validate_data_root || exit 1
  [ "$DEDICATED_MOUNT" -eq 0 ] || exit 2
) || fail 'a directory-mode data root within the 70% cap was rejected, or wrongly treated as a dedicated mount'

if (
  DATA_ROOT="$dir_data_root"
  CAPACITY_BYTES=650000000001
  ALLOW_SHARED_FILESYSTEM=1
  export PT_TEST_MOUNT_TARGET="$dir_data_root"
  export PT_TEST_MOUNT_OPTIONS='rw,relatime'
  export PT_TEST_FS_SIZE=1000000000000
  export PT_TEST_FS_AVAIL=900000000000
  validate_data_root
) >/dev/null 2>&1; then
  fail 'directory-mode capacity above 70% of currently-available bytes was accepted (disk may have filled since approval)'
fi

if (
  DATA_ROOT="$dir_data_root"
  CAPACITY_BYTES=1
  ALLOW_SHARED_FILESYSTEM=1
  export PT_TEST_MOUNT_TARGET="$dir_data_root"
  export PT_TEST_MOUNT_OPTIONS='ro,relatime'
  export PT_TEST_FS_SIZE=1000000000000
  export PT_TEST_FS_AVAIL=900000000000
  validate_data_root
) >/dev/null 2>&1; then
  fail 'a read-only shared mount was accepted for a directory-mode data root'
fi

# ── --check-array: the read-only preflight ─────────────────────────────────
# Every refusal the control plane can make is knowable from facts the box reads
# without touching anything. Printing them all before a token exists is what
# keeps the operator from discovering them one burned token at a time.
[ -z "$(device_blocked_reasons md /dev/disk/by-id/md-uuid-abc 0 '' '' 0 '' '' '' NVMESERIAL1,NVMESERIAL2)" ] \
  || fail 'a clean array was reported as blocked'
[ -z "$(device_blocked_reasons disk /dev/disk/by-id/nvme-SPARE 0 '' '' 0 '' '' '' '')" ] \
  || fail 'a clean whole disk was reported as blocked'

check_reason() {
  grep -Fq "$2" <<<"$1" || fail "expected a '$2' reason, got: $1"
}
check_reason "$(device_blocked_reasons md /dev/disk/by-id/md-uuid-abc 1 '' '' 0 '' '' '' M1)" 'is_os_disk:'
check_reason "$(device_blocked_reasons md /dev/disk/by-id/md-uuid-abc 0 /var/lib/x '' 0 '' '' '' M1)" 'mounted:'
check_reason "$(device_blocked_reasons md /dev/disk/by-id/md-uuid-abc 0 '' md9 0 '' '' '' M1)" 'has_holders:'
check_reason "$(device_blocked_reasons md /dev/disk/by-id/md-uuid-abc 0 '' '' 1 '' '' '' M1)" 'foreign_homehost:'
check_reason "$(device_blocked_reasons md /dev/disk/by-id/md-uuid-abc 0 '' '' 0 xfs '' '' M1)" 'has_signature:'
check_reason "$(device_blocked_reasons md /dev/disk/by-id/md-uuid-abc 0 '' '' 0 '' gpt '' M1)" 'has_signature:'
check_reason "$(device_blocked_reasons md /dev/disk/by-id/md-name-box:1 0 '' '' 0 '' '' '' M1)" 'no array uuid:'
check_reason "$(device_blocked_reasons md /dev/disk/by-id/md-uuid-abc 0 '' '' 0 '' '' '' '')" 'no member ids:'
check_reason "$(device_blocked_reasons disk '' 0 '' '' 0 '' '' '' '')" 'no stable id:'
# The same is_our_own_prior_format carve-out the control plane makes.
[ -z "$(device_blocked_reasons md /dev/disk/by-id/md-uuid-abc 0 '' '' 0 ext4 '' ptcache M1)" ] \
  || fail 'a crashed apply of our own was reported as a foreign signature'
check_reason "$(device_blocked_reasons md /dev/disk/by-id/md-uuid-abc 0 '' '' 0 ext4 '' ptcache M1 l2cache)" 'has_signature:'
# Every reason at once, because the operator should fix them in one pass.
all_reasons="$(device_blocked_reasons md /dev/disk/by-id/md-name-box:1 1 /mnt md9 1 xfs gpt '' '')"
[ "$(printf '%s\n' "$all_reasons" | wc -l | tr -d '[:space:]')" -ge 7 ] \
  || fail "--check-array reports only the first reason, not all of them: $all_reasons"
unset -f check_reason

# It must never be able to reach a code path that writes.
python3 - "$SCRIPT" <<'PY'
import re, sys
src = open(sys.argv[1], encoding='utf-8').read()
body = src.split('run_check_array() {', 1)[1].split('\n}\n', 1)[0]
# Comments describe the refusals it prints; only executable lines are judged.
code = '\n'.join(l for l in body.splitlines() if not l.strip().startswith('#'))
for forbidden in ('post_stage', 'mkfs', 'add_fstab_entry', 'register_node',
                  'write_storage_marker', 'systemctl', 'curl', 'CONTROL_PLANE_URL',
                  'ENROLL_TOKEN_DEST', 'poll_plan', 'extract_plan_fields',
                  'prepare_data_disk', 'prepare_shared_directory', 'install -'):
    assert forbidden not in code, (
        '--check-array reaches %r; it must be read-only, tokenless and offline' % forbidden)
# …and it takes its device from argv, never from anywhere a plan could reach.
assert 'CHECK_ARRAY_DEVICE' in body
main_body = src.split('\nmain() {', 1)[1]
assert 'run_check_array' in main_body.split('\n}', 1)[0], '--check-array is not dispatched from main'
print('check-array read-only OK')
PY

# It refuses to run beside anything that writes, and it refuses a token. The
# expected wording is asserted, not just a non-zero exit: an unknown-argument
# die would satisfy "it failed" while proving the flag does not exist.
refuses_with() {
  local want="$1"; shift
  local out
  # Each case starts from a clean set of mode globals — the tests above this
  # one drive parse_args directly and leave ENROLL_MODE set.
  if out="$(ENROLL_MODE=0 APPLY_PLAN_MODE=0 TOKEN_MODE='' CHECK_ARRAY_MODE=0 CHECK_ARRAY_DEVICE=''
            main "$@" 2>&1)"; then
    fail "--check-array accepted: $* "
  fi
  grep -Fq "$want" <<<"$out" || fail "expected '$want', got: $out"
}
refuses_with 'read-only and cannot be combined' \
  --check-array /dev/md1 --enroll --node cache_abc123 --control-plane https://api.example.test
refuses_with 'needs no token' --check-array /dev/md1 --token-stdin
refuses_with 'takes a /dev path' --check-array not-a-dev-path
refuses_with 'takes a /dev path' --check-array '/dev/md1; rm -rf /'
refuses_with 'is not a block device' --check-array /dev/definitely-not-here
refuses_with 'needs a device path' --check-array
unset -f refuses_with

# And the facts it prints come straight out of the inventory the box would
# report, for the array row and for a whole disk alike.
md_fields="$(inventory_device_fields "$TMP/inventory-md.json" /dev/md1)"
grep -Fqx 'KIND=md' <<<"$md_fields" || fail "check-array did not read the array row: $md_fields"
grep -Fqx 'MEMBER_IDS=NVMESERIAL1,NVMESERIAL2' <<<"$md_fields" || fail 'check-array did not read the member ids'
grep -Fqx 'FSTYPE=ext4' <<<"$md_fields" || fail 'check-array did not read the filesystem'
grep -Fqx 'FS_LABEL=ptcache' <<<"$md_fields" || fail 'check-array did not read the filesystem label'
grep -Fqx 'IS_OS_DISK=0' <<<"$md_fields" || fail 'check-array did not read the OS-device flag'
grep -Fqx 'FOREIGN_HOMEHOST=0' <<<"$md_fields" || fail 'check-array did not read the homehost'
grep -Fq 'MEMBERS=nvme0n1p2 on nvme0n1 (serial NVMESERIAL1' <<<"$md_fields" \
  || fail 'check-array did not name the array members and the disks under them'
disk_fields="$(inventory_device_fields "$TMP/inventory-md.json" /dev/nvme0n1)"
grep -Fqx 'KIND=disk' <<<"$disk_fields" || fail 'check-array did not read a whole-disk row'
grep -Fqx 'IS_OS_DISK=1' <<<"$disk_fields" || fail 'check-array did not read the OS-device flag on a disk'
if (inventory_device_fields "$TMP/inventory-md.json" /dev/nope) >/dev/null 2>&1; then
  fail 'check-array accepted a device the inventory does not report'
fi

# ── --rearm-storage-guard: recovery after a disk replacement ───────────────
# A recreated array is a NEW filesystem. The marker naming this node went with
# the old one and the fstab UUID no longer exists, so the storage guard refuses
# to serve — correctly, and permanently, until somebody re-stamps the box.
# Nothing about that needs the control plane or a new node id.
rearm_marker_conflict '' cache_abc123 && fail 'a blank filesystem was treated as another node'\''s'
rearm_marker_conflict unenrolled cache_abc123 && fail 'a half-finished install was treated as another node'\''s'
rearm_marker_conflict cache_abc123 cache_abc123 && fail 'this node'\''s own marker was treated as a conflict'
rearm_marker_conflict cache_other99 cache_abc123 \
  || fail 'a marker naming ANOTHER node was accepted — two nodes would then each own the whole budget'

# The md fact is the presence of a directory, and nothing is read out of it.
# An array uuid parsed and normalised by three separate implementations is a
# string-format bug waiting to refuse a healthy node.
REARM_SYS="$TMP/sys-rearm"
mkdir -p "$REARM_SYS/dev/block/9:127/md" "$REARM_SYS/dev/block/259:1"
device_is_md_array "$REARM_SYS" 9:127 || fail 'an md array was not recognised by its own sysfs md/ directory'
if device_is_md_array "$REARM_SYS" 259:1; then fail 'a bare partition was reported as an md array'; fi
if device_is_md_array "$REARM_SYS" 0:35; then fail 'a device with no sysfs entry at all was reported as an md array'; fi
python3 - "$SCRIPT" <<'PY'
import sys
src = open(sys.argv[1], encoding='utf-8').read()
body = src.split('device_is_md_array() {', 1)[1].split('\n}\n', 1)[0]
for forbidden in ('uuid', 'UUID', 'cat ', 'read ', 'grep'):
    assert forbidden not in body, (
        'the md check parses %r out of sysfs; it must only test that the '
        'directory exists' % forbidden)
print('md check is presence-only OK')
PY

# The env rewrite keeps every other key, in order, and never duplicates one.
rearm_env="$TMP/rearm-cache-agent.env"
cat > "$rearm_env" <<'ENV'
PT_CACHE_LISTEN=10.0.0.12:8082
PT_CACHE_DATA_ROOT=/var/platinum/cache
PT_CACHE_NODE_ID=cache_abc12345
PT_CACHE_HIGH_WATERMARK=0.92
ENV
[ "$(read_env_file_key "$rearm_env" PT_CACHE_NODE_ID)" = cache_abc12345 ] \
  || fail 'read_env_file_key did not read the node id out of the installed env file'
[ -z "$(read_env_file_key "$rearm_env" PT_CACHE_STORAGE_GUARD_MOUNT || true)" ] \
  || fail 'read_env_file_key invented a value for an absent key'
set_env_file_key "$rearm_env" PT_CACHE_STORAGE_GUARD_MOUNT /var/platinum/cache
set_env_file_key "$rearm_env" PT_CACHE_STORAGE_GUARD_MOUNT /var/platinum/cache
[ "$(grep -c '^PT_CACHE_STORAGE_GUARD_MOUNT=' "$rearm_env")" = 1 ] \
  || fail 'a second re-arm duplicated the guard key instead of rewriting it'
grep -Fqx 'PT_CACHE_STORAGE_GUARD_MOUNT=/var/platinum/cache' "$rearm_env" || fail 'the guard key was not written'
set_env_file_key "$rearm_env" PT_CACHE_HIGH_WATERMARK 0.80
grep -Fqx 'PT_CACHE_HIGH_WATERMARK=0.80' "$rearm_env" || fail 'set_env_file_key did not rewrite an existing key'
[ "$(head -n 1 "$rearm_env")" = 'PT_CACHE_LISTEN=10.0.0.12:8082' ] \
  || fail 'set_env_file_key reordered or dropped the keys around the one it rewrote'
[ "$(wc -l < "$rearm_env" | tr -d '[:space:]')" = 5 ] || fail 'set_env_file_key lost or duplicated a line'

# It refuses everything that writes, and it refuses a token, with the wording
# that proves the flag exists rather than an unknown-argument die.
rearm_refuses_with() {
  local want="$1"; shift
  local out
  if out="$(ENROLL_MODE=0 APPLY_PLAN_MODE=0 TOKEN_MODE='' CHECK_ARRAY_MODE=0 REARM_GUARD_MODE=0
            main "$@" 2>&1)"; then
    fail "--rearm-storage-guard accepted: $*"
  fi
  grep -Fq "$want" <<<"$out" || fail "expected '$want', got: $out"
}
rearm_refuses_with 'cannot be combined' \
  --rearm-storage-guard --enroll --node cache_abc123 --control-plane https://api.example.test
rearm_refuses_with 'needs no token' --rearm-storage-guard --token-stdin
unset -f rearm_refuses_with

# ── mkfs flags: -m 1, and nothing more adventurous ─────────────────────────
# ext4's default -m 5 puts ~197 GB of a 3.96 TB array permanently out of the
# cache's reach. -m 1 recovers ~158 GB of it and leaves ~39 GB the KERNEL
# enforces against the unprivileged service account, underneath the store's own
# sampled floor. An inode-ratio flag would spend the invariant that makes the
# store's entry cap bind before the filesystem's inode ceiling, so there is
# none.
mkfs_line="$(grep -nE '^\s*mkfs\.ext4 ' "$SCRIPT" | head -1 | cut -d: -f2-)"
[ -n "$mkfs_line" ] || fail 'no mkfs.ext4 invocation found in the installer'
grep -Eq -- '(^|[[:space:]])-m 1([[:space:]]|$)' <<<"$mkfs_line" \
  || fail "the cache filesystem is still formatted with ext4's default 5% root reserve: $mkfs_line"
for flag in -i -N -E -T; do
  if grep -Eq -- "(^|[[:space:]])$flag " <<<"$mkfs_line"; then
    fail "mkfs carries $flag — inode/geometry tuning is deliberately not shipped: $mkfs_line"
  fi
done

# ── device-mode capacity clamp ─────────────────────────────────────────────
# A plan is approved against the RAW device size lsblk reported; mkfs then
# spends some of it on the md data offset and ext4 metadata. That shortfall
# used to be a die AFTER prepare_data_disk had already formatted the disk, and
# re-planning the same token answers 409 — so the oneshot retried the identical
# plan forever against a disk it had already destroyed.
[ "$(clamped_capacity_bytes 900 1000)" = 900 ] || fail 'a capacity that fits was altered'
[ "$(clamped_capacity_bytes 1000 1000)" = 1000 ] || fail 'a capacity exactly filling the filesystem was clamped'
[ "$(clamped_capacity_bytes 1000 960)" = 960 ] || fail 'a 4% overhead shortfall was not clamped to the filesystem size'
[ "$(clamped_capacity_bytes 1000 900)" = 900 ] || fail 'a shortfall of exactly 10% was refused instead of clamped'
if (clamped_capacity_bytes 1000 899) >/dev/null 2>&1; then
  fail 'a clamp costing more than 10% of the plan was accepted — that is the wrong device, not fs overhead'
fi
if (clamped_capacity_bytes 4000000000000 100000000000) >/dev/null 2>&1; then
  fail 'a 40x capacity overshoot was silently clamped instead of refused'
fi

# …and the same rule driven through validate_data_root itself, which is what
# register_node and write_env_file then read.
dedicated_root="$TMP/dedicated-mount"
mkdir -p "$dedicated_root"
clamp_out="$(
  DATA_ROOT="$dedicated_root"
  CAPACITY_BYTES=1000000000000
  ALLOW_SHARED_FILESYSTEM=0
  export PT_TEST_MOUNT_TARGET="$dedicated_root"
  export PT_TEST_MOUNTPOINT_YES="$dedicated_root"
  export PT_TEST_MOUNT_OPTIONS='rw,relatime'
  export PT_TEST_FS_SIZE=980000000000
  export PT_TEST_FS_AVAIL=980000000000
  validate_data_root >/dev/null || exit 1
  printf '%s' "$CAPACITY_BYTES"
)" || fail 'a device-mode capacity 2% over the real filesystem size wedged the install instead of clamping'
[ "$clamp_out" = 980000000000 ] \
  || fail "validate_data_root did not clamp CAPACITY_BYTES to the filesystem size (got '$clamp_out')"

if (
  DATA_ROOT="$dedicated_root"
  CAPACITY_BYTES=1000000000000
  ALLOW_SHARED_FILESYSTEM=0
  export PT_TEST_MOUNT_TARGET="$dedicated_root"
  export PT_TEST_MOUNTPOINT_YES="$dedicated_root"
  export PT_TEST_MOUNT_OPTIONS='rw,relatime'
  export PT_TEST_FS_SIZE=100000000000
  export PT_TEST_FS_AVAIL=100000000000
  validate_data_root
) >/dev/null 2>&1; then
  fail 'a 10x capacity overshoot was clamped rather than refused'
fi

# ── watermarks by measurement, never by mode ───────────────────────────────
# 0.92/0.89 is safe only on a filesystem the cache genuinely has to itself. The
# honest test of that is what the freshly mounted filesystem measures, not
# which branch of the installer ran — a re-adopted filesystem someone else
# formatted reaches the device-mode branch too.
inode_headroom_ok 48000000 32000000 || fail 'exactly 1.5x the entry cap in inodes was refused'
inode_headroom_ok 120000000 32000000 || fail 'a default-geometry ext4 inode count was refused'
if inode_headroom_ok 47999999 32000000; then fail 'an inode count just under 1.5x the entry cap passed'; fi
if inode_headroom_ok 4096 32000000; then fail 'an mkfs -N 4096 filesystem passed the inode invariant'; fi
if inode_headroom_ok '' 32000000; then fail 'an unreadable inode count passed the invariant'; fi
if inode_headroom_ok 120000000 ''; then fail 'an unknown entry cap passed the invariant'; fi

wm="$(measured_watermarks 999000000 1000000000 1)"
[ "$wm" = '0.92 0.89 ' ] || fail "an empty dedicated filesystem did not get the high watermarks: '$wm'"
wm="$(measured_watermarks 980000000 1000000000 1)"
[ "$wm" = '0.92 0.89 ' ] || fail "a filesystem at exactly 98% available did not get the high watermarks: '$wm'"
# -m 5 leaves ~95% available on a freshly mounted, completely empty filesystem.
wm="$(measured_watermarks 949000000 1000000000 1)"
[[ "$wm" == '0.80 0.70 '* ]] || fail "an ext4 -m 5 filesystem was given the high watermarks: '$wm'"
grep -Fq 'under 98%' <<<"$wm" || fail "the -m 5 fallback did not say why: '$wm'"
# and the inode half of the same decision
wm="$(measured_watermarks 999000000 1000000000 0)"
[[ "$wm" == '0.80 0.70 '* ]] || fail "an inode-starved filesystem was given the high watermarks: '$wm'"
grep -Fq 'entry cap in inodes' <<<"$wm" || fail "the inode fallback did not say why: '$wm'"
wm="$(measured_watermarks '' '' 1)"
[[ "$wm" == '0.80 0.70 '* ]] || fail "unreadable counters were given the high watermarks: '$wm'"

wm_root="$TMP/wm-mount"
mkdir -p "$wm_root"
# The whole decision, driven through the function the installer actually calls.
(
  STORAGE_FORMATTED=1
  MAX_INDEX_ENTRIES=32000000
  export PT_TEST_STATFS_INODES=120000000 PT_TEST_STATFS_BAVAIL=999000000 PT_TEST_STATFS_BLOCKS=1000000000
  measure_prepared_filesystem '' "$wm_root" >/dev/null || exit 1
  [ "$FS_WATERMARK_HIGH" = 0.92 ] && [ "$FS_WATERMARK_LOW" = 0.89 ] && [ -z "$FS_WATERMARK_REASON" ]
) || fail 'a freshly formatted, empty, inode-rich filesystem did not measure its way to 0.92/0.89'

# A filesystem we were HANDED (a crashed apply re-adopting its own prior
# format, a directory target) is not ours to reformat — it takes the
# conservative pair with the reason recorded, and the install continues.
(
  STORAGE_FORMATTED=0
  MAX_INDEX_ENTRIES=32000000
  export PT_TEST_STATFS_INODES=4096 PT_TEST_STATFS_BAVAIL=950000000 PT_TEST_STATFS_BLOCKS=1000000000
  measure_prepared_filesystem '' "$wm_root" >/dev/null || exit 1
  [ "$FS_WATERMARK_HIGH" = 0.80 ] && [ "$FS_WATERMARK_LOW" = 0.70 ] && [ -n "$FS_WATERMARK_REASON" ]
) || fail 'a re-adopted -m 5 / inode-poor filesystem did not fall back to 0.80/0.70 with a reason'

# …but a filesystem THIS installer just created and that cannot hold 1.5x the
# entry cap is a mkfs to redo, and it says so before registration rather than
# ENOSPC-ing weeks later.
if msg="$(
  STORAGE_FORMATTED=1
  MAX_INDEX_ENTRIES=32000000
  export PT_TEST_STATFS_INODES=4096 PT_TEST_STATFS_BAVAIL=999000000 PT_TEST_STATFS_BLOCKS=1000000000
  measure_prepared_filesystem '' "$wm_root" 2>&1
)"; then
  fail 'a freshly formatted filesystem with 4096 inodes was accepted'
fi
grep -Fq 'below 1.5x' <<<"$msg" || fail "the post-mkfs inode assertion does not name the invariant: $msg"

# and the env file carries what was measured, not a constant
(
  DATA_ROOT="$wm_root"
  INDEX_MEMORY_BYTES=1 MAX_INDEX_ENTRIES=1 GO_MEMORY_LIMIT_BYTES=1 CAPACITY_BYTES=1
  STORAGE_GUARD_MOUNT=''
  FS_WATERMARK_HIGH=0.92 FS_WATERMARK_LOW=0.89
  write_env_file "$TMP/wm.env" cache_12345678 fr-par
  grep -Fqx 'PT_CACHE_HIGH_WATERMARK=0.92' "$TMP/wm.env" && grep -Fqx 'PT_CACHE_LOW_WATERMARK=0.89' "$TMP/wm.env"
) || fail 'write_env_file still hardcodes the eviction watermarks'

# nothing may key the watermark on storage_mode
if grep -nE 'STORAGE_MODE.*(0\.92|WATERMARK)|WATERMARK.*STORAGE_MODE' "$SCRIPT" | grep -q .; then
  fail 'the eviction watermark is keyed on storage_mode instead of on measurement'
fi

# ── verify_shared_mount_present: the mount itself, before anything under it
# is even inspected ─────────────────────────────────────────────────────────
if (
  export PT_TEST_MOUNT_TARGET="$shared_mount"
  export PT_TEST_MOUNT_OPTIONS='rw,relatime'
  export PT_TEST_MOUNTPOINT_YES="$shared_mount"
  verify_shared_mount_present "$shared_mount"
); then
  :
else
  fail 'verify_shared_mount_present rejected a mounted, read-write filesystem'
fi

if (
  export PT_TEST_MOUNTPOINT_YES=''
  verify_shared_mount_present "$shared_mount"
) >/dev/null 2>&1; then
  fail 'verify_shared_mount_present accepted a mount that no longer exists'
fi

if (
  export PT_TEST_MOUNT_TARGET="$shared_mount"
  export PT_TEST_MOUNT_OPTIONS='ro,relatime'
  export PT_TEST_MOUNTPOINT_YES="$shared_mount"
  verify_shared_mount_present "$shared_mount"
) >/dev/null 2>&1; then
  fail 'verify_shared_mount_present accepted a mount that is no longer read-write'
fi

# ── directory-mode apply reaches no destructive function: no mkfs, no mount,
# no fstab write. Poisoned stand-ins fail loud and leave a marker if invoked
# at all, so this proves the code path never reaches them rather than merely
# asserting today's control flow does not call them by name. ───────────────
poison_dir="$TMP/poison"
mkdir -p "$poison_dir"
cat > "$TMP/bin/mkfs.ext4" <<SH
#!/usr/bin/env bash
touch '$poison_dir/mkfs-called'
exit 1
SH
cat > "$TMP/bin/mount" <<SH
#!/usr/bin/env bash
touch '$poison_dir/mount-called'
exit 1
SH
cat > "$TMP/bin/blkid" <<SH
#!/usr/bin/env bash
touch '$poison_dir/blkid-called'
exit 1
SH
chmod +x "$TMP/bin/mkfs.ext4" "$TMP/bin/mount" "$TMP/bin/blkid"
hash -r

poison_data_root="$shared_mount/var/platinum/cache-l2-poison"
poison_token_file="$TMP/poison-token"
printf 'ctok_poisontest1\n' > "$poison_token_file"
INSTALL_TEMP_DIR="$TMP/poison-work"
mkdir -p "$INSTALL_TEMP_DIR"
(
  export PT_TEST_MOUNT_TARGET="$shared_mount"
  export PT_TEST_MOUNT_OPTIONS='rw,relatime'
  export PT_TEST_MOUNTPOINT_YES="$shared_mount"
  prepare_shared_directory "$poison_token_file" "$shared_mount" "$poison_data_root" >/dev/null
) || fail 'prepare_shared_directory rejected a valid shared mount and data root'
[ -d "$poison_data_root" ] || fail 'prepare_shared_directory did not create the cache directory'
[ ! -e "$poison_dir/mkfs-called" ] || fail 'directory-mode preparation invoked mkfs.ext4'
[ ! -e "$poison_dir/mount-called" ] || fail 'directory-mode preparation invoked mount'
[ ! -e "$poison_dir/blkid-called" ] || fail 'directory-mode preparation invoked blkid (add_fstab_entry has no business running)'

# ── ordering: the enroll path's service-user preflight must also run before
# its token-consuming registration (same discipline as the unmanaged path).
enroll_preflight_line="$(grep -nF 'runuser -u platinum-cache -- test -x "$DATA_ROOT"' "$SCRIPT" | tail -1 | cut -d: -f1)"
enroll_register_line="$(grep -nF 'register_node "$token_file"' "$SCRIPT" | tail -1 | cut -d: -f1)"
if [ "$enroll_preflight_line" -ge "$enroll_register_line" ]; then
  fail 'enroll-path service-user data-root preflight must run before token-consuming registration'
fi

# ── the directory holding the enroll runner must be created before the
# runner is installed into it. /usr/local/libexec does not exist on a stock
# Ubuntu image, and the other `install -d` calls for it run later than this
# path, so managed enrollment has to make it itself. Getting this wrong strands
# a node in the panel with its inventory posted and no unit behind it.
runner_mkdir_line="$(grep -nF 'install -d -m 0755 "$(dirname "$ENROLL_RUNNER_DEST")"' "$SCRIPT" | tail -1 | cut -d: -f1)"
runner_install_line="$(grep -nF 'install -m 0755 -o root -g root "${BASH_SOURCE[0]}" "$ENROLL_RUNNER_DEST"' "$SCRIPT" | tail -1 | cut -d: -f1)"
[ -n "$runner_mkdir_line" ] || fail 'enroll path never creates the directory holding ENROLL_RUNNER_DEST'
if [ "$runner_mkdir_line" -ge "$runner_install_line" ]; then
  fail 'ENROLL_RUNNER_DEST directory must be created before the runner is installed into it'
fi

# ── device-mode size check: the inventory is gathered in bytes (`lsblk -J -b`)
# and the approved plan carries those bytes, so the on-box re-read has to be
# bytes too. Without -b lsblk prints "953.9G", which string-compares equal to
# 1024209543168 exactly never: size_match was 0 on EVERY box and
# assert_fields_match_plan refused every device plan with a size error that
# had nothing to do with the disk. ──────────────────────────────────────────
[ "$(PT_TEST_DEV_SIZE=1024209543168 lsblk -ndo SIZE -b /dev/fake-disk)" = 1024209543168 ] \
  || fail 'lsblk shim does not report bytes for -b (the fixture itself is wrong)'
[ "$(PT_TEST_DEV_SIZE=1024209543168 lsblk -ndo SIZE /dev/fake-disk)" = 1024209543168 ] \
  && fail 'lsblk shim reports bytes without -b, so it cannot catch the unit mismatch'
# The lsblk shim serves a fixture and ignores the columns it was asked for, so
# only the source can prove the inventory actually requests LABEL. Without it
# every signature reads as foreign and a crashed apply of our own can never be
# re-adopted through a fresh approval.
python3 - "$SCRIPT" <<'PY'
import re, sys
src = open(sys.argv[1], encoding='utf-8').read()
m = re.search(r'^\s*lsblk -J -b -o ([A-Z,]+)', src, re.M)
assert m, 'no lsblk inventory enumeration found'
cols = set(m.group(1).split(','))
for col in ('NAME', 'TYPE', 'SIZE', 'FSTYPE', 'LABEL', 'PTTYPE', 'MODEL', 'SERIAL'):
    assert col in cols, (
        'the inventory does not read %s, so the control plane decides without it' % col, sorted(cols))
print('inventory columns OK')
PY

python3 - "$SCRIPT" <<'PY'
import re, sys
src = open(sys.argv[1], encoding='utf-8').read()
size_calls = [c for c in re.findall(r'lsblk_field\((.*?)\)', src) if 'SIZE' in c]
assert size_calls, 'no on-box lsblk SIZE read found in gather_device_facts'
for call in size_calls:
    assert "'-b'" in call, (
        'on-box device size is re-read in human-readable units and then compared '
        'against the plan\'s byte count: lsblk_field(%s)' % call)
# and nothing else may reintroduce the same mismatch: any lsblk/findmnt read
# that asks for a size-bearing column must ask for it in bytes
for m in re.finditer(r'^\s*(?:lsblk|findmnt)\b[^\n|>]*', src, re.M):
    inv = m.group(0)
    if re.search(r'\b(SIZE|AVAIL)\b', inv) and ' -b' not in inv:
        raise AssertionError('size-bearing read without -b: %s' % inv.strip())
print('byte-unit size reads OK')
PY

# guard order: an OS disk must be refused for being an OS disk. Running the
# fingerprint comparison first reported it as a size/serial mismatch instead,
# which sends the operator looking for a swapped disk.
# (|| true throughout: a missing match must reach its own fail message, not
# die silently on pipefail)
os_disk_guard_line="$(grep -nF 'assert_not_os_disk "$IS_OS_DISK"' "$SCRIPT" | tail -1 | cut -d: -f1 || true)"
fields_guard_line="$(grep -nF 'assert_fields_match_plan "$SERIAL_MATCH"' "$SCRIPT" | tail -1 | cut -d: -f1 || true)"
[ -n "$os_disk_guard_line" ] && [ -n "$fields_guard_line" ] \
  || fail 'the device guards are no longer where the ordering check can find them'
if [ "$os_disk_guard_line" -ge "$fields_guard_line" ]; then
  fail 'assert_not_os_disk must run before assert_fields_match_plan, so an OS disk is refused for being the OS disk'
fi

# ── a token that dies mid-poll: the plan endpoint answers 409 once it has
# been consumed or expired. Falling through to the retry branch cost the
# operator the full 60-minute timeout before the box said anything. ─────────
poll_case_line="$(grep -nE '^ *401\|403(\|409)?\)' "$SCRIPT" | tail -1 || true)"
grep -Fq '409' <<<"$poll_case_line" \
  || fail 'poll_plan still treats a 409 (token consumed/expired mid-poll) as "keep waiting"'

# ── phase-2 failures have to reach the admin panel. enroll_apply_cleanup used
# to rm -rf the temp dir FIRST, and the token it needs to authenticate the
# failure tick lives inside that temp dir — so the `-s` test was always false
# and failed=1 was never posted. Observed live: enrollment died and the panel
# showed state=installing / install_stage "generating tls key" forever. ─────
: > "$TMP/curl-bodies"
INSTALL_TEMP_DIR="$TMP/cleanup-work"
mkdir -p "$INSTALL_TEMP_DIR"
printf 'ctok_cleanuptest1\n' > "$INSTALL_TEMP_DIR/token"
ENROLL_CURRENT_TOKEN_FILE="$INSTALL_TEMP_DIR/token"
ENROLL_LAST_STAGE='generating tls key'
CONTROL_PLANE_URL='https://api.example.test'
(
  set +e
  false
  enroll_apply_cleanup
  exit 0
) >/dev/null || fail 'enroll_apply_cleanup itself blew up'
grep -Fq '"failed": true' "$TMP/curl-bodies" \
  || fail 'a failed phase-2 apply posted no failed=1 stage tick — the node stays "installing" in the panel forever'
grep -Fq 'generating tls key' "$TMP/curl-bodies" \
  || fail 'the failure tick did not carry the stage the install actually died on'
grep -Fq 'journalctl -u platinum-cache-enroll' "$TMP/curl-bodies" \
  || fail 'the failure tick did not carry the detail pointing at the journal'
[ ! -d "$INSTALL_TEMP_DIR" ] \
  || fail 'enroll_apply_cleanup reported the failure but stopped cleaning up the temp dir'

# a clean exit must stay silent: no failure tick on status 0
: > "$TMP/curl-bodies"
INSTALL_TEMP_DIR="$TMP/cleanup-ok-work"
mkdir -p "$INSTALL_TEMP_DIR"
printf 'ctok_cleanuptest2\n' > "$INSTALL_TEMP_DIR/token"
ENROLL_CURRENT_TOKEN_FILE="$INSTALL_TEMP_DIR/token"
(
  set +e
  true
  enroll_apply_cleanup
  exit 0
) >/dev/null || fail 'enroll_apply_cleanup itself blew up on a successful exit'
[ ! -s "$TMP/curl-bodies" ] || fail 'a successful apply posted a failure tick'
[ ! -d "$INSTALL_TEMP_DIR" ] || fail 'enroll_apply_cleanup skipped cleanup on a successful exit'
ENROLL_CURRENT_TOKEN_FILE=''
ENROLL_LAST_STAGE=''

# ── traversal: the refusal has to name the ancestor that actually blocks the
# service user. /var/platinum is drwxr-x--- platinum:platinum on every box
# that has run the compute host-agent, and the default cache root lives
# underneath it — naming only the data root sent operators to the wrong
# directory. ────────────────────────────────────────────────────────────────
blocker="$(PT_TEST_UNTRAVERSABLE=/var/platinum first_untraversable_ancestor platinum-cache /var/platinum/cache-l2)"
[ "$blocker" = /var/platinum ] \
  || fail "first_untraversable_ancestor named '$blocker' instead of the ancestor that blocks traversal"
[ -z "$(first_untraversable_ancestor platinum-cache /var/platinum/cache-l2)" ] \
  || fail 'first_untraversable_ancestor named a blocker on a fully traversable chain'

if msg="$(PT_TEST_UNTRAVERSABLE=/var/platinum refuse_untraversable_data_root platinum-cache /var/platinum/cache-l2 2>&1)"; then
  fail 'refuse_untraversable_data_root returned instead of refusing'
fi
grep -Fq 'cannot traverse /var/platinum' <<<"$msg" \
  || fail "the traversal refusal does not name the blocking ancestor: $msg"
if grep -Fq 'cannot traverse /var/platinum/cache-l2' <<<"$msg"; then
  fail 'the traversal refusal still blames the data root instead of the ancestor that blocks it'
fi
grep -Fq 'cache data root /var/platinum/cache-l2' <<<"$msg" \
  || fail 'the traversal refusal no longer says which data root could not be reached'
grep -Fq 'setfacl -m u:platinum-cache:x /var/platinum' <<<"$msg" \
  || fail 'the traversal refusal states no remedy for the blocking ancestor'

# ── and the other half: a directory THIS installer creates must be
# traversable. A pre-existing one belongs to whoever made it and is never
# silently widened. ─────────────────────────────────────────────────────────
anc_pre="$TMP/anc/pre-existing"
mkdir -p "$anc_pre"
chmod 700 "$anc_pre"
ensure_traversable_ancestors "$anc_pre/platinum/cache/chunks"
[ -d "$anc_pre/platinum/cache" ] || fail 'ensure_traversable_ancestors did not create the missing ancestors'
[ ! -e "$anc_pre/platinum/cache/chunks" ] || fail 'ensure_traversable_ancestors created the leaf, which is the caller\''s to create with its own mode'
python3 -c "
import os, sys
made = [os.stat('$anc_pre/platinum').st_mode & 0o777, os.stat('$anc_pre/platinum/cache').st_mode & 0o777]
assert made == [0o755, 0o755], ('installer-created ancestors are not traversable', [oct(m) for m in made])
pre = os.stat('$anc_pre').st_mode & 0o777
assert pre == 0o700, ('a pre-existing directory owned by another component was widened', oct(pre))
print('ancestor traversability OK')
"

# and both paths that create a cache directory have to do it before the
# directory itself is made, or the service user cannot reach what we just made
dir_anc_line="$(grep -nF 'ensure_traversable_ancestors "$data_root"' "$SCRIPT" | tail -1 | cut -d: -f1 || true)"
dir_mk_line="$(grep -nF 'install -d -m 0755 "$data_root"' "$SCRIPT" | tail -1 | cut -d: -f1 || true)"
[ -n "$dir_anc_line" ] || fail 'prepare_shared_directory never makes its ancestors traversable'
[ "$dir_anc_line" -lt "$dir_mk_line" ] \
  || fail 'prepare_shared_directory creates its data root before making the ancestors traversable'

disk_anc_line="$(grep -nF 'ensure_traversable_ancestors "$mount_point"' "$SCRIPT" | tail -1 | cut -d: -f1 || true)"
disk_mk_line="$(grep -nF 'install -d -m 0755 "$mount_point"' "$SCRIPT" | tail -1 | cut -d: -f1 || true)"
[ -n "$disk_anc_line" ] || fail 'prepare_data_disk never makes its mount-point ancestors traversable'
[ "$disk_anc_line" -lt "$disk_mk_line" ] \
  || fail 'prepare_data_disk creates its mount point before making the ancestors traversable'

# Device mode is safe by construction only if the filesystem that ends up at
# the cache path is proved to be the device we approved. `mountpoint -q`
# alone reintroduced the mount-shadowing bug: it accepts any mount at that
# path, including one over the parent/root filesystem.
python3 - "$SCRIPT" <<'PY'
import re, sys
src = open(sys.argv[1], encoding='utf-8').read()
fn = re.search(r'^assert_mount_is_device\(\) \{(.*?)^\}', src, re.M | re.S)
assert fn, 'missing post-mount device identity assertion'
for required in ('mount_device_major_minor', 'st_rdev', 'not approved device'):
    assert required in fn.group(1), 'mount identity assertion does not compare kernel device numbers: %s' % required
prepare = re.search(r'^prepare_data_disk\(\) \{(.*?)^\}', src, re.M | re.S)
assert prepare, 'missing prepare_data_disk'
body = prepare.group(1)
assert 'already mounted; refusing to format' in body, 'fresh format accepts an existing mount at the cache path'
mount = body.index('mountpoint -q "$mount_point" || mount "$devpath" "$mount_point"')
assert body.index('assert_mount_is_device "$mount_point" "$devpath"') > mount, 'new mount is never bound back to the approved device'
print('device mount identity guard OK')
PY

printf 'install-cache-node-enroll: pass\n'
