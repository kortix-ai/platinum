#!/bin/sh
# Fixture command selected by argv[0] for the identity-mismatch test.
case "$(basename "$0")" in
  juicefs)
    case "$1" in
      config)
        printf '%s\n' '{"Name":"different-filesystem","Storage":"minio","Bucket":"http://minio:9000/pt-juicefs-rig-20260828","UUID":"fixture-uuid"}'
        ;;
      format) : >"$FORMAT_CALLED" ;;
      *) exit 64 ;;
    esac
    ;;
  pg_isready|curl) exit 0 ;;
  *) exit 64 ;;
esac
