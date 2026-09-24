#!/usr/bin/env bash
# Copy ONE legacy JuiceFS volume into a v1 volume, and prove the copy.
#
# The retired JuiceFS engine kept each volume at
#   <fs root>/orgs/<org>/volumes/<vol>/live
# in one shared JuiceFS filesystem. Nothing in the platform reads it any more;
# this operator tool mounts that one directory READ-ONLY (juicefs --subdir),
# uploads its tree with `pt vol cp -r`, then reads every file back from the v1
# volume and compares sha256 manifests and file counts. The legacy data is
# never written, moved or deleted.
#
# DRY RUN BY DEFAULT: without --execute it mounts, counts and hashes the
# source, prints what it would copy, and unmounts. Nothing is uploaded.
#
# Run it on a host that can reach the legacy metadata database and bucket (any
# former JuiceFS host). The juicefs client is used from PATH (or $JUICEFS), else
# the pinned release archive is kept in a private cache dir (0700, owned by the
# caller), its sha256 checked on EVERY run, and it is unpacked into this run's
# own private temp dir.
#
# The legacy tree is tenant-written. Nothing in it is ever followed: a symlink
# or special file at the top level is skipped (and listed), and the upload walk
# skips them below it too. Symlinks are not carried into the v1 volume at all.
#
# Environment (the operator's own, never read from a host carrier):
#   PT_JUICEFS_META_URL        legacy metadata URL (postgres://user@host/db?...)
#   META_PASSWORD or PT_JUICEFS_META_PASSWORD_FILE   its password
#   PT_JUICEFS_S3_BUCKET       optional bucket endpoint override (juicefs --bucket)
#   PT_JUICEFS_S3_ACCESS_KEY / PT_JUICEFS_S3_SECRET_KEY   optional object-store keys
#   pt must be logged in (or PT_API_KEY set) as a key of the volume's org.
#   PT_API_URL, PT_ADMIN_TOKEN   (--execute only) the control plane and its admin
#                                token: the v1 volume is created through
#                                POST /internal/admin/vol/legacy/<VOL_ID>/import,
#                                which moves the legacy volume's billing onto it
#                                at one instant (no gap, no double charge) and
#                                records the link in the audit log.
#
# Usage:
#   import-legacy-juicefs-volume.sh --org ORG --volume VOL_ID --to V1_NAME [--execute] [--allow-existing]
#
# After a verified import, retire the legacy row so it stops being listed:
#   POST /internal/admin/vol/legacy/<VOL_ID>/retire {"v1_volume_id": ...}   (admin token)
set -euo pipefail

JUICEFS_VERSION=1.4.1
# Upstream release archive hashes, the same pins as infra/test/juicefs-rig.
JUICEFS_SHA256_AMD64=01ee09a21a9351a465e09906f113845e1c6a19bea70f530e5e2b2125b2dd3b82
JUICEFS_SHA256_ARM64=1015ade83a7a93180a29f6c93ee5780a3eda52522331934ef2ef0cc0921995fd
PT="${PT:-pt}"
CURL="${CURL:-curl}"
JUICEFS="${JUICEFS:-}"
PARALLEL="${PT_IMPORT_PARALLEL:-8}"

die() { echo "import-legacy: $*" >&2; exit 1; }
say() { echo "import-legacy: $*"; }

org="" vol="" to="" execute=0 allow_existing=0
while [ "$#" -gt 0 ]; do
  case "$1" in
    --org) org="${2:-}"; shift 2 ;;
    --volume) vol="${2:-}"; shift 2 ;;
    --to) to="${2:-}"; shift 2 ;;
    --execute) execute=1; shift ;;
    --allow-existing) allow_existing=1; shift ;;
    -h|--help) sed -n '2,42p' "$0"; exit 0 ;;
    *) die "unknown argument: $1 (see --help)" ;;
  esac
done
[ -n "$org" ] && [ -n "$vol" ] && [ -n "$to" ] || die "--org, --volume and --to are required"
# Ids are interpolated into a path: refuse anything that could walk out of it.
[[ "$org" =~ ^[A-Za-z0-9_-]{1,128}$ ]] || die "bad --org"
[[ "$vol" =~ ^[A-Za-z0-9_-]{1,128}$ ]] || die "bad --volume"
[[ "$to" =~ ^[A-Za-z0-9][A-Za-z0-9._-]{0,62}$ ]] && [[ "$to" != vol_* ]] && [[ "$to" != tmp-* ]] || die "bad --to (a v1 volume name)"
[ -n "${PT_JUICEFS_META_URL:-}" ] || die "PT_JUICEFS_META_URL (the legacy metadata URL) is required"
command -v "$PT" >/dev/null 2>&1 || die "the pt CLI is not on PATH"
command -v sha256sum >/dev/null 2>&1 || die "sha256sum is required"
command -v python3 >/dev/null 2>&1 || die "python3 is required"

if [ -z "${META_PASSWORD:-}" ] && [ -n "${PT_JUICEFS_META_PASSWORD_FILE:-}" ]; then
  IFS= read -r -d '' META_PASSWORD <"$PT_JUICEFS_META_PASSWORD_FILE" || true
  META_PASSWORD="${META_PASSWORD%$'\n'}"
fi
export META_PASSWORD="${META_PASSWORD:-}"
if [ -n "${PT_JUICEFS_S3_ACCESS_KEY:-}" ]; then export ACCESS_KEY="$PT_JUICEFS_S3_ACCESS_KEY" SECRET_KEY="${PT_JUICEFS_S3_SECRET_KEY:-}"; fi

# ── this run's private work dir ────────────────────────────────────────────
# mktemp -d makes it 0700 and owned by us; nothing another user can predict
# or pre-create is ever executed or read back.
umask 077
work="$(mktemp -d "${TMPDIR:-/tmp}/pt-legacy-import.XXXXXX")"
chmod 0700 "$work"
mnt="$work/mnt"
mkdir -p "$mnt" "$work/cache"
mounted=0
cleanup() {
  if [ "$mounted" = 1 ]; then "$JUICEFS" umount "$mnt" >/dev/null 2>&1 || umount "$mnt" >/dev/null 2>&1 || say "WARN: could not unmount $mnt"; fi
  rm -rf "$work" 2>/dev/null || true
}
trap cleanup EXIT

# ── the juicefs client ─────────────────────────────────────────────────────
# A directory we would read an executable from: ours, and writable by no one
# else. Anything looser could have been swapped under us.
private_dir() {
  local d="$1" owner perm
  [ -d "$d" ] && [ ! -L "$d" ] || return 1
  owner=$(stat -c %u "$d" 2>/dev/null || stat -f %u "$d")
  perm=$(stat -c %a "$d" 2>/dev/null || stat -f %Lp "$d")
  [ "$owner" = "$(id -u)" ] && [ "$perm" = 700 ]
}
if [ -z "$JUICEFS" ]; then
  if command -v juicefs >/dev/null 2>&1; then JUICEFS="$(command -v juicefs)"
  else
    case "$(uname -m)" in
      x86_64|amd64) arch=amd64; sum="$JUICEFS_SHA256_AMD64" ;;
      aarch64|arm64) arch=arm64; sum="$JUICEFS_SHA256_ARM64" ;;
      *) die "no pinned juicefs release for $(uname -m)" ;;
    esac
    cache="${PT_IMPORT_CACHE_DIR:-${XDG_CACHE_HOME:-$HOME/.cache}/pt-legacy-import}"
    mkdir -p -m 0700 "$cache"
    private_dir "$cache" || die "$cache must be a directory owned by $(id -un) with mode 0700 (not a symlink); fix or remove it"
    archive="juicefs-$JUICEFS_VERSION-linux-$arch.tar.gz"
    if [ ! -f "$cache/$archive" ] || ! printf '%s  %s\n' "$sum" "$cache/$archive" | sha256sum -c - >/dev/null 2>&1; then
      rm -f "$cache/$archive"
      say "downloading juicefs $JUICEFS_VERSION"
      curl --fail --location --retry 3 --silent --show-error \
        "https://github.com/juicedata/juicefs/releases/download/v$JUICEFS_VERSION/$archive" -o "$work/$archive"
      mv "$work/$archive" "$cache/$archive"
    fi
    # Verified on every run, cached or not, and unpacked into this run's own
    # dir: the binary executed is always the one the pin names.
    cp "$cache/$archive" "$work/$archive"
    printf '%s  %s\n' "$sum" "$work/$archive" | sha256sum -c - >/dev/null || die "juicefs archive checksum mismatch"
    mkdir -p "$work/bin"
    tar -xzf "$work/$archive" -C "$work/bin" juicefs
    rm -f "$work/$archive"
    JUICEFS="$work/bin/juicefs"
  fi
fi

# ── mount the one volume, read-only ────────────────────────────────────────
subdir="orgs/$org/volumes/$vol/live"
bucket_args=()
[ -n "${PT_JUICEFS_S3_BUCKET:-}" ] && bucket_args=(--bucket "$PT_JUICEFS_S3_BUCKET")
say "mounting $subdir read-only"
"$JUICEFS" mount -d --read-only --no-usage-report --no-bgjob --subdir "$subdir" \
  --cache-dir "$work/cache" --attr-cache 1 --entry-cache 1 ${bucket_args[@]+"${bucket_args[@]}"} \
  "$PT_JUICEFS_META_URL" "$mnt" >"$work/mount.log" 2>&1 || { cat "$work/mount.log" >&2; die "juicefs mount failed (is $subdir the right volume?)"; }
mounted=1

# ── the source manifest ────────────────────────────────────────────────────
# One line per regular file, "sha256  path" with the path relative to the
# volume root and without a leading ./, sorted bytewise.
manifest_local() {
  (cd "$mnt" && find . -type f -print0 | LC_ALL=C sort -z \
    | xargs -0 -r -n 64 -P "$PARALLEL" sha256sum) | sed 's#  \./#  #' | LC_ALL=C sort -k2
}
files=$(cd "$mnt" && find . -type f | wc -l | tr -d ' ')
bytes=$(python3 -c 'import os,sys
t=0
for d,_,fs in os.walk(sys.argv[1]):
    for f in fs:
        p=os.path.join(d,f)
        if os.path.isfile(p) and not os.path.islink(p): t+=os.path.getsize(p)
print(t)' "$mnt")
(cd "$mnt" && find -P . ! -type f ! -type d) >"$work/skipped"
others=$(wc -l <"$work/skipped" | tr -d ' ')
say "source: $files files, $bytes bytes, $others symlinks or special files"
if [ "$others" != 0 ]; then
  say "these symlinks and special files are SKIPPED (never followed, never copied); recreate any that matter by hand:"
  head -50 "$work/skipped"
  if [ "$others" -gt 50 ]; then say "... and $((others - 50)) more"; fi
fi
manifest_local >"$work/source.sha256"

if [ "$execute" != 1 ]; then
  say "DRY RUN: would copy $files files ($bytes bytes) from legacy $vol into v1 volume $to, then verify every sha256."
  say "rerun with --execute to copy."
  exit 0
fi

# ── the v1 volume, and the billing hand-off ─────────────────────────────────
[ -n "${PT_API_URL:-}" ] || die "PT_API_URL (the control plane) is required with --execute"
[ -n "${PT_ADMIN_TOKEN:-}" ] || die "PT_ADMIN_TOKEN is required with --execute (the import target is created by an admin route)"
adopt=false
if "$PT" vol info "$to" >/dev/null 2>&1; then
  [ "$allow_existing" = 1 ] || die "v1 volume $to already exists; pass --allow-existing to copy into it"
  adopt=true
fi
# The token goes in a header file in this run's private dir, never on a
# command line another user could read.
printf 'Authorization: Bearer %s\n' "$PT_ADMIN_TOKEN" >"$work/auth-header"
"$CURL" --fail-with-body --silent --show-error --retry 3 -X POST \
  -H @"$work/auth-header" -H 'content-type: application/json' \
  --data "{\"name\":\"$to\",\"adopt\":$adopt}" \
  "${PT_API_URL%/}/internal/admin/vol/legacy/$vol/import" >"$work/import.json" \
  || { cat "$work/import.json" >&2 2>/dev/null || true; die "could not create the import target $to (see above)"; }
v1_id=$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["volume"]["id"])' "$work/import.json") \
  || die "unexpected answer from the import route: $(cat "$work/import.json")"
say "import target $to is $v1_id; legacy billing handed off at $(python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["billing_handoff_at"])' "$work/import.json")"

# ── copy ──────────────────────────────────────────────────────────────────
# Each top-level entry lands at the volume root under its own name (a
# destination ending in / keeps the basename). Only real directories and
# regular files are handed to pt: `pt vol cp` follows the path it is given, so
# a top-level symlink (say, to /etc/platinum/host.env) would upload whatever it
# points at on THIS host. Below the top level the upload walk never follows one.
shopt -s dotglob nullglob
entries=("$mnt"/*)
shopt -u dotglob nullglob
[ "${#entries[@]}" -gt 0 ] || die "the legacy volume is empty; nothing to import"
copied=0
for e in "${entries[@]}"; do
  if [ -L "$e" ] || { [ ! -d "$e" ] && [ ! -f "$e" ]; }; then
    say "skipping /$(basename "$e") (symlink or special file)"
    continue
  fi
  say "copying /$(basename "$e")"
  "$PT" vol cp -r "$e" "$to:/" || die "pt vol cp failed for $e (rerun is safe: only missing blocks are sent)"
  copied=$((copied + 1))
done
[ "$copied" -gt 0 ] || die "nothing to import: every top-level entry is a symlink or special file"

# ── verify: read every file back from the v1 volume ─────────────────────────
say "verifying: reading every file back from $to"
"$PT" vol ls "$to:/" -r -o json >"$work/remote.json" || die "could not list $to"
python3 - "$work/remote.json" >"$work/remote.paths" <<'PY'
import json, sys
rows = json.load(open(sys.argv[1]))
rows = rows.get('entries', rows) if isinstance(rows, dict) else rows
for r in rows:
    if r.get('type') == 'file':
        print(r['path'].lstrip('/'))
PY
remote_files=$(wc -l <"$work/remote.paths" | tr -d ' ')
export PT to
# shellcheck disable=SC2016
LC_ALL=C sort "$work/remote.paths" | tr '\n' '\0' | xargs -0 -r -n 1 -P "$PARALLEL" sh -c \
  'h=$("$PT" vol cat "$to:/$1" | sha256sum | cut -d" " -f1) && printf "%s  %s\n" "$h" "$1"' _ \
  | LC_ALL=C sort -k2 >"$work/remote.sha256"
if [ "$remote_files" != "$files" ]; then
  die "VERIFY FAILED: $files files in the legacy volume, $remote_files in $to"
fi
if ! diff -u "$work/source.sha256" "$work/remote.sha256" >"$work/diff" 2>&1; then
  head -40 "$work/diff" >&2
  die "VERIFY FAILED: the sha256 manifests differ (see above); the legacy volume is untouched"
fi
say "verified: $files files, $bytes bytes, every sha256 matches."
say "retire the legacy row: POST /internal/admin/vol/legacy/$vol/retire {\"v1_volume_id\":\"$v1_id\"}"
