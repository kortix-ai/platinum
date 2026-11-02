#!/bin/sh
# Fills in the control-plane origin for an image built without the
# NEXT_PUBLIC_API_ORIGIN build arg (the published image): the build inlined a
# placeholder, replaced here with NEXT_PUBLIC_API_ORIGIN from the environment.
# An image built with the arg has no placeholder, and this does nothing.
set -eu
placeholder=http://platinum-api-origin.invalid
if grep -rqF "$placeholder" /app/.next; then
  origin="${NEXT_PUBLIC_API_ORIGIN:-}"
  origin="${origin%/}"
  case "$origin" in
    http://*|https://*) ;;
    *) echo "console: set NEXT_PUBLIC_API_ORIGIN to the control plane URL (for example https://api.example.com)" >&2; exit 1 ;;
  esac
  case "$origin" in
    *[!A-Za-z0-9.:/-]*) echo "console: NEXT_PUBLIC_API_ORIGIN is not a plain URL: $origin" >&2; exit 1 ;;
  esac
  grep -rlF "$placeholder" /app/.next | while IFS= read -r f; do
    sed -i "s#$placeholder#$origin#g" "$f"
  done
fi
exec "$@"
