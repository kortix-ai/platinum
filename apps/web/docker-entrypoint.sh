#!/bin/sh
# Fills in the control-plane origin for an image built without the
# NEXT_PUBLIC_API_ORIGIN build arg: the build inlined a placeholder, replaced
# here with NEXT_PUBLIC_API_ORIGIN from the environment, in plain and
# URL-encoded form (prerendered docs pages carry it inside query strings). An
# image built with the arg has no placeholder, and this does nothing.
set -eu
placeholder=http://platinum-api-origin.invalid
placeholder_enc=http%3A%2F%2Fplatinum-api-origin.invalid
if grep -rqF -e "$placeholder" -e "$placeholder_enc" /app/.next; then
  origin="${NEXT_PUBLIC_API_ORIGIN:-}"
  origin="${origin%/}"
  case "$origin" in
    http://*|https://*) ;;
    *) echo "console: set NEXT_PUBLIC_API_ORIGIN to the control plane URL (for example https://api.example.com)" >&2; exit 1 ;;
  esac
  case "$origin" in
    *[!A-Za-z0-9.:/-]*) echo "console: NEXT_PUBLIC_API_ORIGIN is not a plain URL: $origin" >&2; exit 1 ;;
  esac
  origin_enc=$(printf '%s' "$origin" | sed 's#:#%3A#g; s#/#%2F#g')
  grep -rlF -e "$placeholder" -e "$placeholder_enc" /app/.next | while IFS= read -r f; do
    sed -i "s#$placeholder#$origin#g; s#$placeholder_enc#$origin_enc#g" "$f"
  done
fi
exec "$@"
