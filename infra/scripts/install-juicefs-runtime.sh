#!/usr/bin/env bash
# Install the checksum-pinned locally-built checkpoint client. This never
# falls back to the public CE release: that binary lacks the private ABI.
set -euo pipefail
artifact=${1:-/opt/platinum/dist/juicefs}
digest_file=${2:-/opt/platinum/dist/juicefs.sha256}
target=${3:-/usr/local/bin/juicefs}
[ -f "$artifact" ] && [ ! -L "$artifact" ] && [ -f "$digest_file" ] && [ ! -L "$digest_file" ] || { echo 'missing runtime artifact or digest' >&2; exit 2; }
expected=$(awk 'NF == 2 { print $1; exit }' "$digest_file")
printf '%s\n' "$expected" | grep -Eq '^[0-9a-f]{64}$' || { echo 'invalid runtime digest' >&2; exit 2; }
actual=$(sha256sum "$artifact" | awk '{print $1}')
[ "$actual" = "$expected" ] || { echo 'runtime checksum mismatch' >&2; exit 2; }
target_dir=$(dirname "$target")
[ -d "$target_dir" ] && [ ! -L "$target_dir" ] || { echo 'runtime target directory is invalid' >&2; exit 2; }
[ ! -L "$target" ] && { [ ! -e "$target" ] || [ -f "$target" ]; } || { echo 'runtime target is invalid' >&2; exit 2; }
stage=$(mktemp "$target_dir/.juicefs.stage.XXXXXX")
cleanup() { rm -f -- "$stage"; }
trap cleanup EXIT
# Validate the staged inode completely before replacing a known-good client.
install -o root -g root -m 0755 "$artifact" "$stage"
[ "$(sha256sum "$stage" | awk '{print $1}')" = "$expected" ] || { echo 'staged runtime checksum mismatch' >&2; exit 2; }
file "$stage" | grep -q 'ELF 64-bit.*x86-64' || { echo 'staged runtime is not linux amd64 ELF' >&2; exit 2; }
capabilities=$("$stage" platinum-control --capabilities) || { echo 'staged runtime capabilities failed' >&2; exit 2; }
printf '%s' "$capabilities" | python3 -c 'import json,sys; c=json.load(sys.stdin, object_pairs_hook=lambda p: (_ for _ in ()).throw(ValueError()) if len({k for k,v in p}) != len(p) else dict(p)); assert type(c.get("protocolVersion")) is int and c["protocolVersion"] == 1 and c.get("runtimeAbi") == "platinum-juicefs-control-v1" and c.get("sourceCommit") == "0b90c7db5a929ae6adc5faad948d108efd2c99f9"' \
  || { echo 'staged runtime capabilities mismatch' >&2; exit 2; }
sync -f "$stage"
mv -Tf "$stage" "$target"
sync -f "$target_dir"
[ "$(sha256sum "$target" | awk '{print $1}')" = "$expected" ] || { echo 'installed runtime checksum mismatch' >&2; exit 2; }
trap - EXIT
