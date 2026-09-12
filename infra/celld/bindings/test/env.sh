# Shared by the bindings' Docker suites. Sourced, not executed.
#
# These used to be read from ../agent/agent.config.json — the pi agent's config —
# and the celld image was taken from whatever node that agent had running. The
# agent is a client workload and left this repo; the bindings are the platform's
# Cloudflare-parity layer and stand on their own.
#
# The secret is the LOCAL MinIO dev credential (the container is started with
# it), not a real key. AWS_SECRET_ACCESS_KEY in the environment wins, which is
# how all.sh drives every suite.
CELLD_IMAGE="${CELLD_IMAGE:-pt-celld:0.3.0}"
MINIO_PORT="${MINIO_PORT:-19000}"
MINIO_ACCESS="${AWS_ACCESS_KEY_ID:-celldev}"
SECRET="${AWS_SECRET_ACCESS_KEY:-celldev123}"
