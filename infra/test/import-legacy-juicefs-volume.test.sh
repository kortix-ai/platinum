#!/usr/bin/env bash
# The legacy JuiceFS import is dry-run by default, never writes the legacy
# tree, and refuses to report success unless every file read back from the v1
# volume matches the source's sha256.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
SCRIPT="$ROOT/infra/scripts/import-legacy-juicefs-volume.sh"
bash -n "$SCRIPT"

TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
SRC="$TMP/legacy"          # what the legacy volume holds
REMOTE="$TMP/remote"       # what the fake v1 volume holds
mkdir -p "$SRC/dir/sub" "$REMOTE"
printf 'alpha\n' > "$SRC/a.txt"
printf 'beta\n' > "$SRC/dir/b.txt"
printf 'gamma gamma\n' > "$SRC/dir/sub/c d.txt"
printf 'hidden\n' > "$SRC/.dot"

# Fake juicefs: "mounts" by copying the fixture into the mountpoint (last arg).
cat > "$TMP/juicefs" <<FAKE
#!/usr/bin/env bash
case "\$1" in
  mount) for a in "\$@"; do mnt="\$a"; done; cp -R "$SRC/." "\$mnt/"; echo "\$*" > "$TMP/mount-args" ;;
  umount) exit 0 ;;
esac
FAKE
# Fake pt: a v1 volume is the directory \$REMOTE. CORRUPT=1 flips one file.
cat > "$TMP/pt" <<FAKE
#!/usr/bin/env bash
set -e
[ "\$1" = vol ] || exit 2
case "\$2" in
  info) [ -f "$TMP/exists" ] ;;
  cp) src="\$4"; cp -R "\$src" "$REMOTE/"; [ "\${CORRUPT:-0}" = 1 ] && [ -f "$REMOTE/a.txt" ] && printf 'tampered\n' > "$REMOTE/a.txt"; exit 0 ;;
  ls) python3 -c 'import json,os,sys
r=sys.argv[1]; out=[]
for d,ds,fs in os.walk(r):
    for f in fs: out.append({"path": "/"+os.path.relpath(os.path.join(d,f), r), "type": "file"})
    for x in ds: out.append({"path": "/"+os.path.relpath(os.path.join(d,x), r), "type": "dir"})
print(json.dumps(out))' "$REMOTE" ;;
  cat) cat "$REMOTE/\${3#*:/}" ;;
  *) exit 2 ;;
esac
FAKE
# Fake curl: the admin import route. Records its arguments and the header
# file it was handed, answers like the control plane.
cat > "$TMP/curl" <<FAKE
#!/usr/bin/env bash
printf '%s\n' "\$*" >> "$TMP/curl-args"
for a in "\$@"; do case "\$a" in @*) cat "\${a#@}" >> "$TMP/curl-headers" ;; esac; done
[ "\${IMPORT_FAIL:-0}" = 1 ] && { echo '{"code":"volume_exists"}'; exit 22; }
echo '{"volume":{"id":"vol_01V1"},"legacy_volume_id":"vol_legacy1","created":true,"billing_handoff_at":"2026-09-24T10:00:00.000Z"}'
FAKE
chmod +x "$TMP/juicefs" "$TMP/pt" "$TMP/curl"
export JUICEFS="$TMP/juicefs" PT="$TMP/pt" CURL="$TMP/curl" PT_JUICEFS_META_URL='postgres://jfs@db.invalid/juicefs_prod'
export PT_API_URL='http://cp.invalid:3000' PT_ADMIN_TOKEN='admintok-secret'
args=(--org org_1 --volume vol_legacy1 --to imported)
before="$(cd "$SRC" && find . -type f -exec cat {} + | cksum)"

# --- dry run: hashes the source, uploads nothing ------------------------------
out="$(bash "$SCRIPT" "${args[@]}")"
printf '%s\n' "$out" | grep -q 'DRY RUN: would copy 4 files' || { echo "dry run did not report 4 files: $out" >&2; exit 1; }
[ -z "$(ls -A "$REMOTE")" ] || { echo 'dry run uploaded something' >&2; exit 1; }
[ ! -e "$TMP/curl-args" ] || { echo 'dry run called the import route' >&2; exit 1; }
grep -q -- '--read-only' "$TMP/mount-args" || { echo 'the legacy volume was not mounted read-only' >&2; exit 1; }
grep -q -- '--subdir orgs/org_1/volumes/vol_legacy1/live' "$TMP/mount-args" || { echo 'mounted the wrong subdir' >&2; exit 1; }

# --- a path that could walk out of the volume dir is refused --------------------
if bash "$SCRIPT" --org org_1 --volume '../x' --to imported >/dev/null 2>&1; then echo 'accepted a traversal volume id' >&2; exit 1; fi

# --- execute + a copy that does not match: must fail, loudly ------------------
if CORRUPT=1 bash "$SCRIPT" "${args[@]}" --execute >"$TMP/o" 2>&1; then
  echo 'a corrupted copy was reported as verified' >&2; cat "$TMP/o" >&2; exit 1
fi
grep -q 'VERIFY FAILED' "$TMP/o" || { echo 'no VERIFY FAILED on a corrupted copy' >&2; cat "$TMP/o" >&2; exit 1; }

# --- execute + a faithful copy: verified ---------------------------------------
rm -rf "$REMOTE"; mkdir -p "$REMOTE"
bash "$SCRIPT" "${args[@]}" --execute >"$TMP/o" 2>&1 || { echo 'a faithful import failed' >&2; cat "$TMP/o" >&2; exit 1; }
grep -q 'verified: 4 files' "$TMP/o" || { echo 'the import did not verify 4 files' >&2; cat "$TMP/o" >&2; exit 1; }
# The import target was created through the admin route (the billing
# hand-off), with the token only in a header file, never on the command line.
grep -q 'http://cp.invalid:3000/internal/admin/vol/legacy/vol_legacy1/import' "$TMP/curl-args" || { echo 'the import route was not called' >&2; cat "$TMP/curl-args" >&2; exit 1; }
grep -q '"name":"imported","adopt":false' "$TMP/curl-args" || { echo 'the import route got the wrong body' >&2; cat "$TMP/curl-args" >&2; exit 1; }
if grep -q 'admintok-secret' "$TMP/curl-args"; then echo 'the admin token was on the curl command line' >&2; exit 1; fi
grep -q 'Authorization: Bearer admintok-secret' "$TMP/curl-headers" || { echo 'the admin token was not sent' >&2; exit 1; }
grep -q 'v1_volume_id.*vol_01V1' "$TMP/o" || { echo 'the retire hint does not name the v1 volume' >&2; cat "$TMP/o" >&2; exit 1; }

# --- no import target, no copy ---------------------------------------------------
rm -rf "$REMOTE"; mkdir -p "$REMOTE"
if IMPORT_FAIL=1 bash "$SCRIPT" "${args[@]}" --execute >"$TMP/o" 2>&1; then echo 'copied without an import target' >&2; exit 1; fi
[ -z "$(ls -A "$REMOTE")" ] || { echo 'copied although the import route refused' >&2; exit 1; }
if env -u PT_ADMIN_TOKEN bash "$SCRIPT" "${args[@]}" --execute >/dev/null 2>&1; then echo 'executed without PT_ADMIN_TOKEN' >&2; exit 1; fi

# --- an existing v1 volume is not written unless asked --------------------------
touch "$TMP/exists"
if bash "$SCRIPT" "${args[@]}" --execute >/dev/null 2>&1; then echo 'copied into an existing volume without --allow-existing' >&2; exit 1; fi

# --- a tenant's symlink is never followed onto the host --------------------------
# A top-level link to a host secret must not reach pt at all (pt follows the
# path it is given); the import reports it as skipped and still verifies.
rm -f "$TMP/exists"; rm -rf "$REMOTE"; mkdir -p "$REMOTE"
printf 'HOST SECRET\n' > "$TMP/host.env"
ln -s "$TMP/host.env" "$SRC/leak"
ln -s "$TMP" "$SRC/leakdir"
: > "$TMP/cp-args"
cat > "$TMP/pt-wrap" <<FAKE
#!/usr/bin/env bash
[ "\$2" = cp ] && printf '%s\n' "\$4" >> "$TMP/cp-args"
exec "$TMP/pt" "\$@"
FAKE
chmod +x "$TMP/pt-wrap"
PT="$TMP/pt-wrap" bash "$SCRIPT" "${args[@]}" --execute >"$TMP/o" 2>&1 || { echo 'an import with symlinks failed' >&2; cat "$TMP/o" >&2; exit 1; }
if grep -q 'leak' "$TMP/cp-args"; then echo 'a top-level symlink was handed to pt' >&2; cat "$TMP/cp-args" >&2; exit 1; fi
grep -q 'skipping /leak ' "$TMP/o" || { echo 'the skipped symlink was not reported' >&2; cat "$TMP/o" >&2; exit 1; }
if grep -rq 'HOST SECRET' "$REMOTE"; then echo 'a host file reached the v1 volume' >&2; exit 1; fi
grep -q 'verified: 4 files' "$TMP/o" || { echo 'the import with symlinks did not verify 4 files' >&2; cat "$TMP/o" >&2; exit 1; }
rm -f "$SRC/leak" "$SRC/leakdir"

# --- the downloaded juicefs is only ever run from a private, verified place -----
# A shared or loose cache dir is refused before anything is fetched or run.
mkdir -p "$TMP/loose-cache" "$TMP/pathbin"; chmod 0755 "$TMP/loose-cache"
for t in sha256sum python3 curl tar; do p="$(command -v "$t" || true)"; [ -n "$p" ] && ln -sf "$p" "$TMP/pathbin/$t"; done
if env -u JUICEFS PATH="$TMP/pathbin:/usr/bin:/bin" PT_IMPORT_CACHE_DIR="$TMP/loose-cache" \
     bash "$SCRIPT" "${args[@]}" >"$TMP/o" 2>&1; then
  echo 'ran with a juicefs cache dir other users could write' >&2; cat "$TMP/o" >&2; exit 1
fi
grep -q 'mode 0700' "$TMP/o" || { echo 'no refusal of the loose cache dir' >&2; cat "$TMP/o" >&2; exit 1; }

# --- the legacy tree itself is never modified -----------------------------------
[ "$before" = "$(cd "$SRC" && find . -type f -exec cat {} + | cksum)" ] || { echo 'the legacy tree changed' >&2; exit 1; }

echo "ok   legacy JuiceFS import is dry-run by default, read-only, never follows a symlink, and verifies every sha256"
