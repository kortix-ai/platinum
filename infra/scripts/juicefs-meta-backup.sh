#!/usr/bin/env bash
# Portable, off-namespace backup of the JuiceFS metadata engine.
#
# WHY THIS EXISTS AT ALL
#
# JuiceFS is two halves. The object bucket holds slices of file *content* named
# only by an integer slice id (`<prefix>/chunks/<id/1000/1000>/<id/1000>/<id>_<idx>_<len>`).
# Everything that turns those integers back into a filesystem — the tree, the
# names, the modes, the owners, the chunk->slice maps, the quotas — lives in the
# metadata engine, which here is a managed PostgreSQL database. Lose the
# metadata and the bucket is a pile of numbered byte ranges: intact, complete,
# and unreadable. A backup of the object store alone is not a backup.
#
# WHAT JUICEFS ALREADY DOES, AND WHY IT IS NOT ENOUGH
#
# A JuiceFS client mounts with `--backup-meta` defaulting to 1h, so every mount
# in this fleet has been writing an hourly `dump-<ts>.json.gz` into
# `<object-prefix>/meta/` for as long as it has been mounted. That is a real
# backup and it is why this filesystem was never actually naked. It is also:
#
#   * in the SAME bucket and under the SAME prefix as the data it describes, so
#     one bucket-level accident, one lifecycle rule, one credential compromise
#     takes the metadata and the data together;
#   * thinned by JuiceFS on its own schedule (all backups <2d, then daily to
#     14d, weekly to 8w, monthly after) with no say from us;
#   * SILENTLY SKIPPED once the filesystem exceeds ~1,000,000 inodes at the
#     default 1h interval — the client logs a line and stops backing up, and
#     nothing anywhere notices;
#   * produced by whichever client happens to be mounted, so it stops the
#     moment the last mount stops and nobody is told;
#   * unverified, unchecksummed, and not covered by any retention we chose.
#
# So the automatic backup is a convenience copy. THIS script's output is the
# authoritative one: a different prefix, our retention, a SHA-256 sidecar, a
# fixed cadence that does not depend on a mount being up, and a freshness check
# on the control plane that pages when it stops. When the two disagree, the
# object written here wins, because it is the one whose age is monitored.
#
# CONSISTENCY — READ THIS BEFORE BELIEVING THE OUTPUT
#
# `juicefs dump` is NOT a snapshot. The JuiceFS documentation is explicit:
# "if files are modified during the export, the final backup file will contain
# information from different points in time, which might prove unusable for
# some applications (like databases)", and it recommends suspending writes when
# consistency matters. So the dump this script takes against a live filesystem
# is CRASH-CONSISTENT AT BEST, per-inode rather than filesystem-wide: every
# individual inode and its chunk map are internally coherent, but two inodes may
# be from different instants, and a rename that moved a subtree mid-dump can be
# observed from both ends or neither.
#
# That is accepted deliberately. Quiescing means stopping every writer in the
# fleet, and a backup that only runs during a maintenance window is a backup
# that does not run. The consequence is written down in the runbook instead:
# docs/internal/juicefs-metadata-restore.md states what a restore from a
# non-quiesced dump can and cannot promise.
#
# SECRETS
#
# Nothing secret reaches argv, the environment of any child that does not need
# it, a log line, or an object key:
#   * the metadata password is read from its root-only file by
#     juicefs-with-meta-password.sh immediately before exec, exactly as the
#     mount path does;
#   * the object credentials are used only to derive a SigV4 signature inside
#     this process; the access key id and signature reach curl through a
#     `-K -` config on STDIN, never as arguments;
#   * `juicefs dump` omits the object-storage secret key from its output by
#     default (we never pass --keep-secret-key), so the dump itself carries no
#     credential and the restore re-supplies it. See the runbook.
# Every stream that could echo a coordinate passes through juicefs-safe-log.sh.
set -euo pipefail

: "${PT_JUICEFS_VOLUMES_ENABLED:=0}"
[ "$PT_JUICEFS_VOLUMES_ENABLED" = 1 ] || exit 0

# Explicitly opt in. A carrier that predates this feature must not start writing
# objects into a new prefix because a unit file arrived.
: "${PT_JUICEFS_META_BACKUP_ENABLED:=0}"
[ "$PT_JUICEFS_META_BACKUP_ENABLED" = 1 ] || exit 0

# One host per filesystem takes the authoritative dump. Every enabled host
# COULD (the dump is read-only and safe to run concurrently), but N hosts would
# write N near-identical objects an hour and each would pay a full metadata
# read. Defaulting to the bootstrap owner reuses the flag that already means
# "this host performs filesystem-wide operations". The obvious failure mode —
# the owner dies and backups silently stop — is precisely what the control
# plane's freshness check exists to page on.
: "${PT_JUICEFS_META_BACKUP_OWNER:=${PT_JUICEFS_BOOTSTRAP_OWNER:-0}}"
case "$PT_JUICEFS_META_BACKUP_OWNER" in 0|1) ;; *) echo 'PT_JUICEFS_META_BACKUP_OWNER must be 0 or 1' >&2; exit 2;; esac
[ "$PT_JUICEFS_META_BACKUP_OWNER" = 1 ] || exit 0

: "${PT_JUICEFS_META_URL:?}"
: "${PT_JUICEFS_META_PASSWORD_FILE:?}"
: "${PT_JUICEFS_META_TLS_CA_SHA256:?}"
: "${PT_JUICEFS_S3_ENDPOINT:?}"
: "${PT_JUICEFS_S3_REGION:?}"
: "${PT_JUICEFS_S3_BUCKET:?}"
: "${PT_JUICEFS_S3_PREFIX:?}"
: "${PT_JUICEFS_S3_ACCESS_KEY:?}"
: "${PT_JUICEFS_S3_SECRET_KEY:?}"
: "${PT_JUICEFS_FILESYSTEM_NAME:?}"

data_prefix=${PT_JUICEFS_S3_PREFIX#/}; data_prefix=${data_prefix%/}
[ -n "$data_prefix" ] || { echo 'JuiceFS object prefix is required' >&2; exit 2; }

# Destination. Defaults to a SIBLING prefix of the data prefix in the same
# bucket, which is the smallest change that stops one `rm -r <data prefix>` from
# taking the metadata with it. A separate bucket is strictly better and is what
# PT_JUICEFS_META_BACKUP_BUCKET is for; the guards below are what make either
# safe.
: "${PT_JUICEFS_META_BACKUP_BUCKET:=$PT_JUICEFS_S3_BUCKET}"
: "${PT_JUICEFS_META_BACKUP_PREFIX:=${data_prefix}-meta-backups}"
backup_prefix=${PT_JUICEFS_META_BACKUP_PREFIX#/}; backup_prefix=${backup_prefix%/}
[ -n "$backup_prefix" ] || { echo 'JuiceFS metadata backup prefix is required' >&2; exit 2; }
case "$backup_prefix" in *[!a-zA-Z0-9._/-]*) echo 'JuiceFS metadata backup prefix has an unsupported character' >&2; exit 2;; esac

# Never mix the backup with the object data it describes, in either direction.
# `platinum-dev-juicefs` and `platinum-dev-juicefs-meta-backups` are siblings;
# `platinum-dev-juicefs/meta` would NOT be, and is refused.
if [ "$PT_JUICEFS_META_BACKUP_BUCKET" = "$PT_JUICEFS_S3_BUCKET" ]; then
  case "$backup_prefix/" in "$data_prefix/"*) echo 'JuiceFS metadata backup prefix must not sit inside the object-data prefix' >&2; exit 2;; esac
  case "$data_prefix/" in "$backup_prefix/"*) echo 'JuiceFS object-data prefix must not sit inside the metadata backup prefix' >&2; exit 2;; esac
fi

# The CAS/template/backup bucket is a different system with a different
# lifecycle, a different GC sweep (casGC.ts) and a different blast radius. A
# metadata dump landing there would be swept as an unreferenced object.
for forbidden in "${PT_S3_BUCKET:-}" "${PT_VOLUME_S3_BUCKET:-}" platinum-local-storage; do
  [ -z "$forbidden" ] || [ "$PT_JUICEFS_META_BACKUP_BUCKET" != "$forbidden" ] \
    || { echo 'JuiceFS metadata backups must not be written to the CAS/template bucket' >&2; exit 2; }
done

# Retention. Age alone is not a policy: a filesystem whose backups stopped a
# year ago must not have its last good dump deleted by its own retention run.
# So the floor is a COUNT, applied first, and age only ever removes objects the
# count has already decided are surplus.
: "${PT_JUICEFS_META_BACKUP_RETENTION_DAYS:=30}"
: "${PT_JUICEFS_META_BACKUP_RETENTION_MIN:=14}"
case "$PT_JUICEFS_META_BACKUP_RETENTION_DAYS" in ''|*[!0-9]*) echo 'PT_JUICEFS_META_BACKUP_RETENTION_DAYS must be a non-negative integer' >&2; exit 2;; esac
case "$PT_JUICEFS_META_BACKUP_RETENTION_MIN" in ''|*[!0-9]*) echo 'PT_JUICEFS_META_BACKUP_RETENTION_MIN must be a non-negative integer' >&2; exit 2;; esac
[ "$PT_JUICEFS_META_BACKUP_RETENTION_MIN" -ge 1 ] || { echo 'PT_JUICEFS_META_BACKUP_RETENTION_MIN must keep at least one dump' >&2; exit 2; }

[ -f "$PT_JUICEFS_META_PASSWORD_FILE" ] && [ ! -L "$PT_JUICEFS_META_PASSWORD_FILE" ] || exit 2
test "$(stat -c '%a' "$PT_JUICEFS_META_PASSWORD_FILE")" = 600
[ -f /etc/platinum/juicefs-meta-ca.pem ] && [ ! -L /etc/platinum/juicefs-meta-ca.pem ] || exit 2
test "$(stat -c '%a' /etc/platinum/juicefs-meta-ca.pem)" = 600
[ "$(sha256sum /etc/platinum/juicefs-meta-ca.pem | awk '{print $1}')" = "$PT_JUICEFS_META_TLS_CA_SHA256" ] \
  || { echo 'JuiceFS metadata CA file mismatches carrier identity' >&2; exit 2; }

script_dir=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
juicefs_bin=${PT_JUICEFS_BIN:-/usr/local/bin/juicefs}
[ -x "$juicefs_bin" ] || { echo 'JuiceFS client is not installed' >&2; exit 2; }

state_root=/var/lib/platinum/juicefs
staging="$state_root/meta-backup"
install -d -m 0700 -o root -g root "$state_root" "$staging"

# Serialize against the previous run rather than piling dumps on top of each
# other when one is slow. A skipped run is invisible to the filesystem and
# visible to the freshness check, which is the correct order of priorities.
exec 9>"$staging/.lock"
flock -n 9 || { echo 'a JuiceFS metadata backup is already running; skipping this interval' >&2; exit 0; }

: "${PT_JUICEFS_META_BACKUP_LOG_DIR:=${PT_JUICEFS_LOG_DIR:-$state_root/log}}"
install -d -m 0700 -o root -g root "$PT_JUICEFS_META_BACKUP_LOG_DIR"
log_file="$PT_JUICEFS_META_BACKUP_LOG_DIR/meta-backup.log"

# Every message this script emits about its own progress is non-secret by
# construction, but anything JuiceFS prints is not, so JuiceFS output is routed
# through the redactor exactly as the mount path routes it.
say() { printf '[juicefs-meta-backup] %s\n' "$*"; }

started_at=$(date -u +%Y-%m-%dT%H:%M:%SZ)
stamp=$(date -u +%Y%m%dT%H%M%SZ)
host_tag=$(hostname -s 2>/dev/null || hostname)
case "$host_tag" in ''|*[!a-zA-Z0-9._-]*) host_tag=host;; esac
object_base="${backup_prefix}/${PT_JUICEFS_FILESYSTEM_NAME}/${stamp}-${host_tag}"
dump_key="${object_base}.dump.json.gz"
sidecar_key="${object_base}.dump.json.gz.sha256"

work=$(mktemp -d "$staging/run.XXXXXX")
chmod 0700 "$work"
trap 'rm -rf -- "$work"' EXIT

say "starting dump for ${PT_JUICEFS_FILESYSTEM_NAME} at ${started_at}"

# The dump itself. JSON rather than --binary on purpose: this artifact has to
# stay readable by a human and loadable by a client that is not necessarily
# this exact build, and `juicefs load` of a JSON dump recomputes the filesystem
# statistics from the restored records instead of trusting counters captured
# mid-flush. --keep-secret-key is deliberately absent; see the header.
#
# `juicefs dump` writes a .gz itself when the path ends in .gz, which keeps the
# uncompressed image off the disk entirely.
dump_file="$work/dump.json.gz"
set +e
"$script_dir/juicefs-with-meta-password.sh" "$juicefs_bin" dump \
  "$PT_JUICEFS_META_URL" "$dump_file" 2>&1 \
  | "$script_dir/juicefs-safe-log.sh" >>"$log_file"
statuses=("${PIPESTATUS[@]}")
set -e
[ "${statuses[1]:-1}" -eq 0 ] || { say 'the output redactor failed; refusing to publish this dump'; exit 1; }
[ "${statuses[0]:-1}" -eq 0 ] || { say 'juicefs dump failed; see the root-only meta-backup log'; exit 1; }
[ -s "$dump_file" ] || { say 'juicefs dump produced an empty file'; exit 1; }

# A truncated .gz is the failure mode that silently produces an unrestorable
# backup, so prove the artifact decompresses and that its first bytes are the
# JSON object `juicefs load` expects BEFORE anything is uploaded.
gzip -t "$dump_file" || { say 'the dump did not survive a gzip integrity test'; exit 1; }
head_bytes=$( { gzip -dc "$dump_file" 2>/dev/null || true; } | head -c 200 | tr -d ' \n\r\t')
case "$head_bytes" in '{"Setting":'*|'{"setting":'*) ;; *) say 'the dump does not begin with a JuiceFS Setting block'; exit 1;; esac

dump_bytes=$(stat -c '%s' "$dump_file")
dump_sha=$(sha256sum "$dump_file" | awk '{print $1}')
say "dump complete: ${dump_bytes} bytes, sha256 ${dump_sha}"

# ---------------------------------------------------------------------------
# SigV4 over curl. No aws-cli, no boto3, no rclone: a backup that only runs on
# hosts that happen to have a third-party object client installed is a backup
# that quietly does not run. curl and python3 are already hard requirements of
# this host (juicefs-mount.sh shells out to python3 too).
#
# THE SECRET NEVER BECOMES AN ARGUMENT. An earlier draft of this signed with
# `openssl dgst -macopt "key:AWS4$SECRET"`, which puts the object-storage secret
# in argv for the life of the call — world-readable in /proc/<pid>/cmdline and
# in `ps`. The signing therefore happens inside python3, which reads the secret
# from its own environment (root-only, the same carrier the metadata password
# uses) and writes only a curl config to stdout. That config carries the access
# key id and the derived signature, which are not the secret, and it travels
# through a pipe rather than a file or an argument: during an upload `ps` shows
# `curl -sS -K -` and nothing else.
# ---------------------------------------------------------------------------
command -v python3 >/dev/null || { echo 'python3 is required to sign object-storage requests' >&2; exit 2; }
endpoint=$PT_JUICEFS_S3_ENDPOINT
case "$endpoint" in http://*|https://*) ;; *) endpoint="https://$endpoint";; esac
endpoint_host=${endpoint#*://}; endpoint_host=${endpoint_host%%/*}
export PT_S3V4_SCHEME=${endpoint%%://*}
export PT_S3V4_HOST="${PT_JUICEFS_META_BACKUP_BUCKET}.${endpoint_host}"

# `s3_request METHOD RAW_KEY RAW_QUERY PAYLOAD_FILE OUT_FILE`
#   RAW_KEY   — unencoded object key, '' for a bucket-level request
#   RAW_QUERY — newline-separated `name=value` pairs, unencoded; python sorts
#               and percent-encodes them into a canonical query string
#   PAYLOAD   — file to upload, '' for GET/DELETE
# Returns non-zero on any HTTP error or signing failure.
s3_request() {
  PT_S3V4_METHOD=$1 PT_S3V4_KEY=$2 PT_S3V4_QUERY=$3 PT_S3V4_PAYLOAD=$4 PT_S3V4_OUT=$5 \
  python3 -c '
import hashlib, hmac, os, sys
from datetime import datetime, timezone

def q(value, keep_slash=False):
    safe = "/-_.~" if keep_slash else "-_.~"
    out = []
    for byte in value.encode():
        ch = chr(byte)
        if ch.isalnum() and byte < 128 or ch in safe:
            out.append(ch)
        else:
            out.append("%%%02X" % byte)
    return "".join(out)

method  = os.environ["PT_S3V4_METHOD"]
key     = os.environ["PT_S3V4_KEY"]
payload = os.environ["PT_S3V4_PAYLOAD"]
out     = os.environ["PT_S3V4_OUT"]
host    = os.environ["PT_S3V4_HOST"]
scheme  = os.environ["PT_S3V4_SCHEME"]
region  = os.environ["PT_JUICEFS_S3_REGION"]
access  = os.environ["PT_JUICEFS_S3_ACCESS_KEY"]
secret  = os.environ["PT_JUICEFS_S3_SECRET_KEY"]

pairs = [p for p in os.environ["PT_S3V4_QUERY"].split("\n") if p]
canon_query = "&".join(
    "%s=%s" % (q(n), q(v))
    for n, v in sorted((p.split("=", 1) + [""])[:2] for p in pairs))

if payload:
    h = hashlib.sha256()
    with open(payload, "rb") as fh:
        for block in iter(lambda: fh.read(1 << 20), b""):
            h.update(block)
    payload_hash = h.hexdigest()
else:
    payload_hash = hashlib.sha256(b"").hexdigest()

now = datetime.now(timezone.utc)
amzdate = now.strftime("%Y%m%dT%H%M%SZ")
datestamp = now.strftime("%Y%m%d")
uri = "/" + q(key, keep_slash=True)
signed = "host;x-amz-content-sha256;x-amz-date"
canonical = "\n".join([
    method, uri, canon_query,
    "host:" + host, "x-amz-content-sha256:" + payload_hash, "x-amz-date:" + amzdate,
    "", signed, payload_hash])
scope = "%s/%s/s3/aws4_request" % (datestamp, region)
to_sign = "\n".join([
    "AWS4-HMAC-SHA256", amzdate, scope,
    hashlib.sha256(canonical.encode()).hexdigest()])

def sign(k, m):
    return hmac.new(k, m.encode(), hashlib.sha256).digest()

k = sign(sign(sign(("AWS4" + secret).encode(), datestamp), region), "s3")
signature = hmac.new(sign(k, "aws4_request"), to_sign.encode(), hashlib.sha256).hexdigest()

url = "%s://%s%s%s" % (scheme, host, uri, ("?" + canon_query) if canon_query else "")
lines = [
    "url = \"%s\"" % url,
    "request = \"%s\"" % method,
    "header = \"x-amz-date: %s\"" % amzdate,
    "header = \"x-amz-content-sha256: %s\"" % payload_hash,
    "header = \"Authorization: AWS4-HMAC-SHA256 Credential=%s/%s, SignedHeaders=%s, Signature=%s\""
        % (access, scope, signed, signature),
]
if payload:
    lines.append("upload-file = \"%s\"" % payload)
lines += ["output = \"%s\"" % out, "silent", "show-error", "fail-with-body",
          "max-time = 900", "retry = 3", "retry-delay = 5"]
sys.stdout.write("\n".join(lines) + "\n")
' | curl -K -
}

resp="$work/resp"
printf '%s  %s\n' "$dump_sha" "$(basename "$dump_key")" >"$work/sha256"

say "uploading s3://${PT_JUICEFS_META_BACKUP_BUCKET}/${dump_key}"
s3_request PUT "$dump_key" '' "$dump_file" "$resp" \
  || { say 'the dump upload was refused by object storage'; exit 1; }
s3_request PUT "$sidecar_key" '' "$work/sha256" "$resp" \
  || { say 'the checksum sidecar upload was refused by object storage'; exit 1; }

# Read the object back and re-hash it. An upload that returned 200 and stored
# truncated bytes is exactly the failure this whole file exists to prevent, and
# it costs one GET of a few hundred kilobytes to rule out.
verify="$work/verify"
s3_request GET "$dump_key" '' '' "$verify" \
  || { say 'the stored dump could not be read back'; exit 1; }
stored_sha=$(sha256sum "$verify" | awk '{print $1}')
[ "$stored_sha" = "$dump_sha" ] || { say 'the stored dump does not match the checksum that was uploaded'; exit 1; }
say "verified round-trip: s3://${PT_JUICEFS_META_BACKUP_BUCKET}/${dump_key}"

# ---------------------------------------------------------------------------
# Retention. Fail-open: a refused DELETE costs storage, while a retention error
# that fails the unit would page as "the backup is broken" about a backup that
# was taken, verified, and is sitting in the bucket.
# ---------------------------------------------------------------------------
prune() {
  local listing="$work/list" token='' query keys=() key
  while :; do
    query=$(printf 'list-type=2\nmax-keys=1000\nprefix=%s/%s/' "$backup_prefix" "$PT_JUICEFS_FILESYSTEM_NAME")
    [ -z "$token" ] || query=$(printf '%s\ncontinuation-token=%s' "$query" "$token")
    s3_request GET '' "$query" '' "$listing" || return 1
    while read -r key; do [ -z "$key" ] || keys+=("$key"); done < <(
      tr '<' '\n' <"$listing" | sed -n 's|^Key>||p')
    if grep -q '<IsTruncated>true</IsTruncated>' "$listing"; then
      token=$(tr '<' '\n' <"$listing" | sed -n 's|^NextContinuationToken>||p' | head -1)
      [ -n "$token" ] || break
    else break; fi
  done
  # The keys embed a sortable UTC stamp, so lexical order is chronological and
  # no LastModified parsing is needed. Only `<stamp>-<host>.dump.json.gz` and
  # its sidecar are ever considered: anything else under the prefix is left
  # alone rather than deleted by a backup script.
  local dumps=() k
  for k in "${keys[@]}"; do
    case "$k" in "${backup_prefix}/${PT_JUICEFS_FILESYSTEM_NAME}/"*.dump.json.gz) dumps+=("$k");; esac
  done
  [ "${#dumps[@]}" -gt "$PT_JUICEFS_META_BACKUP_RETENTION_MIN" ] || return 0
  local sorted=() surplus cutoff
  mapfile -t sorted < <(printf '%s\n' "${dumps[@]}" | sort)
  surplus=$((${#sorted[@]} - PT_JUICEFS_META_BACKUP_RETENTION_MIN))
  [ "$PT_JUICEFS_META_BACKUP_RETENTION_DAYS" -gt 0 ] || return 0
  cutoff=$(date -u -d "-${PT_JUICEFS_META_BACKUP_RETENTION_DAYS} days" +%Y%m%dT%H%M%SZ)
  local i base stamp_of removed=0
  for ((i = 0; i < surplus; i++)); do
    base=${sorted[i]}
    stamp_of=$(basename "$base"); stamp_of=${stamp_of%%-*}
    [[ "$stamp_of" < "$cutoff" ]] || break
    s3_request DELETE "$base" '' '' "$resp" || return 1
    s3_request DELETE "${base}.sha256" '' '' "$resp" || true
    removed=$((removed + 1))
  done
  [ "$removed" -eq 0 ] || say "retention removed ${removed} dump(s) older than ${PT_JUICEFS_META_BACKUP_RETENTION_DAYS} days, keeping at least ${PT_JUICEFS_META_BACKUP_RETENTION_MIN}"
  return 0
}
prune || say 'retention pass did not complete; the new dump is stored and this run is still a success'

say "done"
