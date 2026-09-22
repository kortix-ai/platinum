#!/usr/bin/env bash
# Re-attach the object-storage secret to a RESTORED JuiceFS filesystem.
#
# `juicefs dump` deliberately omits the object secret (that is why a metadata
# backup is not itself a credential), so a freshly `juicefs load`ed metadata
# engine has `"SecretKey": "removed"` in its format record and every mount
# fails with `format decrypt: secret was removed`. This is the one step that
# fixes it, and it exists as a script rather than as a line in a runbook for
# three reasons:
#
#   1. it must never be typed by hand, because the value would then live in the
#      operator's shell history;
#   2. it must be pointed at a RESTORE target, never at production — the guard
#      below refuses any metadata URL that resolves to the live metadata host;
#   3. it has a real, unavoidable exposure that has to be written down next to
#      the command rather than discovered.
#
# THE EXPOSURE. JuiceFS CE 1.4.1 accepts `--secret-key` only as a flag. It
# documents an env fallback and `juicefs config` does read it, but the command
# acts only on flags its CLI reports as explicitly SET, and an env-sourced value
# is not — a run with only the environment populated answers "Nothing changed."
# (verified on 1.4.1). So for the duration of this single call the secret is in
# argv, world-readable through /proc/<pid>/cmdline. Consequences:
#
#   * run this only on a restore host with no untrusted local shell users;
#   * the window is one short-lived process, not a service;
#   * everything this script prints is filtered so the value cannot reach a
#     terminal, a transcript, or an evidence file.
#
# There is no flagless spelling in 1.4.1. If a later release honours the
# environment for real, delete the flag here and this warning with it.
set -euo pipefail

: "${PT_JUICEFS_S3_SECRET_KEY:?the object secret must come from the root-only carrier, not from an argument}"
[ "$#" -eq 1 ] || { echo 'usage: juicefs-restore-set-object-secret.sh RESTORE-META-URL' >&2; exit 2; }
meta_url=$1

# Fail closed against the live filesystem. This script writes to the metadata
# engine it is given; pointed at production it would rewrite the format record
# of the filesystem the restore is supposed to be rehearsing against.
if [ -n "${PT_JUICEFS_META_URL:-}" ]; then
  live_host=${PT_JUICEFS_META_URL#*@}; live_host=${live_host%%/*}
  target_host=${meta_url#*@}; target_host=${target_host%%/*}
  [ "$live_host" != "$target_host" ] \
    || { echo 'refusing to reconfigure the live metadata engine; this is a restore-only helper' >&2; exit 2; }
fi

juicefs_bin=${PT_JUICEFS_BIN:-/usr/local/bin/juicefs}
[ -x "$juicefs_bin" ] || { echo 'JuiceFS client is not installed' >&2; exit 2; }

# Redact both object credentials out of everything this emits. `juicefs config`
# prints the whole format record on success, access key included.
"$juicefs_bin" config --yes "$meta_url" --secret-key "$PT_JUICEFS_S3_SECRET_KEY" 2>&1 \
  | sed -e "s|${PT_JUICEFS_S3_SECRET_KEY}|[redacted-secret]|g" \
        -e "s|${PT_JUICEFS_S3_ACCESS_KEY:-__no_access_key__}|[redacted-access-key]|g"
