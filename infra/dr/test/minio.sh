#!/usr/bin/env bash
# Two throwaway local MinIO servers for the DR e2e tests (docker, loopback only).
#   test/minio.sh start   -> test/run/{src,dst,restore,dst-unversioned}.env (0600), buckets created,
#                            versioning ON for the DR bucket
#   test/minio.sh stop
# Only touches the two containers it names (ptdr-e2e-src / ptdr-e2e-dst).
# Server credentials reach docker through a 0600 --env-file, never argv.
set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
RUN="$HERE/run"
IMAGE="${PTDR_MINIO_IMAGE:-mirror.gcr.io/bitnamilegacy/minio@sha256:6dabb4a2088c9a79908de3bc05f4586c23ad2182c8908e7e3acbf61c1467fb20}"
SRC_PORT="${PTDR_SRC_PORT:-19111}"
DST_PORT="${PTDR_DST_PORT:-19112}"

stop() {
  for n in ptdr-e2e-src ptdr-e2e-dst; do docker rm -f "$n" >/dev/null 2>&1 || true; done
}

start() {
  stop
  mkdir -p "$RUN"; chmod 700 "$RUN"
  umask 077
  local side port user pass
  for side in src dst; do
    if [ "$side" = src ]; then port=$SRC_PORT; else port=$DST_PORT; fi
    user="dr${side}$(head -c4 /dev/urandom | od -An -tx1 | tr -d ' \n')"
    pass="$(head -c24 /dev/urandom | od -An -tx1 | tr -d ' \n')"
    printf 'MINIO_ROOT_USER=%s\nMINIO_ROOT_PASSWORD=%s\n' "$user" "$pass" > "$RUN/$side.docker.env"
    if [ "$side" = src ]; then
      printf 'PT_S3_ENDPOINT=http://127.0.0.1:%s\nPT_S3_REGION=us-east-1\nPT_S3_ACCESS_KEY=%s\nPT_S3_SECRET_KEY=%s\nPT_S3_BUCKET=platinum-production\nPT_S3_PREFIX=prod\n' "$port" "$user" "$pass" > "$RUN/src.env"
      # The bucket a restore writes into (same server, another bucket).
      printf 'PT_S3_ENDPOINT=http://127.0.0.1:%s\nPT_S3_REGION=us-east-1\nPT_S3_ACCESS_KEY=%s\nPT_S3_SECRET_KEY=%s\nPT_S3_BUCKET=restore-test\nPT_S3_PREFIX=prod\n' "$port" "$user" "$pass" > "$RUN/restore.env"
    else
      printf 'PT_DR_S3_ENDPOINT=http://127.0.0.1:%s\nPT_DR_S3_REGION=us-east-1\nPT_DR_S3_ACCESS_KEY=%s\nPT_DR_S3_SECRET_KEY=%s\nPT_DR_S3_BUCKET=pt-dr\nPT_DR_S3_PREFIX=dr\n' "$port" "$user" "$pass" > "$RUN/dst.env"
      printf 'PT_DR_S3_ENDPOINT=http://127.0.0.1:%s\nPT_DR_S3_REGION=us-east-1\nPT_DR_S3_ACCESS_KEY=%s\nPT_DR_S3_SECRET_KEY=%s\nPT_DR_S3_BUCKET=pt-dr-unversioned\nPT_DR_S3_PREFIX=dr\n' "$port" "$user" "$pass" > "$RUN/dst-unversioned.env"
    fi
    chmod 600 "$RUN"/*.env
    docker run -d --name "ptdr-e2e-$side" -p "127.0.0.1:$port:9000" --env-file "$RUN/$side.docker.env" \
      --tmpfs /data:rw,mode=1777,size=2g --entrypoint /opt/bitnami/minio/bin/minio "$IMAGE" \
      server /data --address :9000 >/dev/null
  done
  for port in "$SRC_PORT" "$DST_PORT"; do
    for _ in $(seq 1 60); do
      curl -fsS "http://127.0.0.1:$port/minio/health/ready" >/dev/null 2>&1 && break
      sleep 0.5
    done
  done
  bun "$HERE/s3util.ts" mb "$RUN/src.env" platinum-production
  bun "$HERE/s3util.ts" mb "$RUN/src.env" restore-test
  bun "$HERE/s3util.ts" mb "$RUN/dst.env" pt-dr
  bun "$HERE/s3util.ts" versioning "$RUN/dst.env" pt-dr
  bun "$HERE/s3util.ts" mb "$RUN/dst.env" pt-dr-unversioned
  echo "minio up: src 127.0.0.1:$SRC_PORT dst 127.0.0.1:$DST_PORT"
}

case "${1:-}" in
  start) start ;;
  stop) stop ;;
  *) echo "usage: $0 start|stop" >&2; exit 2 ;;
esac
