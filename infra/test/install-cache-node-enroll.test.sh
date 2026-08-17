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
    /) printf '/dev/vda1\n' ;;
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
    SERIAL) printf '%s\n' "${PT_TEST_DEV_SERIAL:-}" ;;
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
   "model":"Test HDD","serial":"HDDSERIAL1","wwn":"0x5000def","fstype":null,"pttype":"gpt","mountpoint":null,
   "children":[{"name":"sda1","path":"/dev/sda1","type":"part","fstype":"ext4","mountpoint":"/mnt/data"}]}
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
                'partition_table','mounted_at','holders','removable','is_os_disk'):
        assert key in dev, (dev, key)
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

printf 'install-cache-node-enroll: pass\n'
