#!/usr/bin/env bash
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
DEPLOY="$ROOT/infra/deploy-cache-nodes.sh"

bash -n "$DEPLOY"
grep -Fq 'PT_CACHE_NODE_FLEET' "$DEPLOY"
grep -Fq 'platinum-cache-agent-alert.service' "$DEPLOY"
grep -Fq 'MemoryMax --value' "$DEPLOY"
grep -Fq 'http://127.0.0.1:9092/readyz' "$DEPLOY"
grep -Fq 'cache-node-api-key' "$DEPLOY"
grep -Fq 'sha256sum /usr/local/bin/platinum-cache-agent' "$DEPLOY"
if grep -Eq 'bootstrap-token|token-stdin|token-file' "$DEPLOY"; then
  echo 'cache upgrade path attempts enrollment or token handling' >&2
  exit 1
fi
printf 'deploy-cache-nodes: pass\n'
