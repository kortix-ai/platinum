#!/usr/bin/env bash
# Redact every root-only JuiceFS coordinate/credential from a command stream.
# Values are read only from this process environment: none is placed in an
# argument, shell trace, journal message, or output file. The caller keeps the
# real JuiceFS process status separately, so filtering output cannot turn a
# mount failure into success.
set -euo pipefail

exec awk '
function escape_regex(value,    i,ch,out) {
  out = ""
  for (i = 1; i <= length(value); i++) {
    ch = substr(value, i, 1)
    if (ch ~ /[\\.^$*+?()[\]{}|]/) out = out "\\" ch
    else out = out ch
  }
  return out
}
BEGIN {
  names[1] = "PT_JUICEFS_META_URL"
  names[2] = "PT_JUICEFS_META_PASSWORD_FILE"
  names[3] = "PT_JUICEFS_S3_ENDPOINT"
  names[4] = "PT_JUICEFS_S3_REGION"
  names[5] = "PT_JUICEFS_S3_BUCKET"
  names[6] = "PT_JUICEFS_S3_PREFIX"
  names[7] = "PT_JUICEFS_S3_ACCESS_KEY"
  names[8] = "PT_JUICEFS_S3_SECRET_KEY"
  names[9] = "PT_JUICEFS_MOUNT_ROOT"
  names[10] = "PT_JUICEFS_CACHE_DIR"
  names[11] = "PT_JUICEFS_LOG_DIR"
  names[12] = "PT_JUICEFS_FILESYSTEM_NAME"
  names[13] = "PT_JUICEFS_FILESYSTEM_UUID"
  names[14] = "PT_JUICEFS_META_PASSWORD"
  names[15] = "META_PASSWORD"
  names[16] = "META_PASSWORD_FILE"
  names[17] = "ACCESS_KEY"
  names[18] = "SECRET_KEY"
  names[19] = "AWS_REGION"
  names[20] = "AWS_DEFAULT_REGION"
  for (i = 1; i <= 20; i++) {
    value = ENVIRON[names[i]]
    if (value != "") values[++count] = escape_regex(value)
  }
  # Metadata passwords are normally file-only. Read complete nonempty lines
  # directly from the root-owned file inside awk, so they never appear in an
  # argument or a shell variable. A newline-delimited password is redacted one
  # line at a time, matching this stream-oriented logger.
  password_file = ENVIRON["PT_JUICEFS_META_PASSWORD_FILE"]
  if (password_file != "") {
    while ((getline password_line < password_file) > 0) {
      if (password_line != "") values[++count] = escape_regex(password_line)
    }
    close(password_file)
  }
}
{
  line = $0
  for (i = 1; i <= count; i++) gsub(values[i], "[juicefs-redacted]", line)
  print line
}
'
