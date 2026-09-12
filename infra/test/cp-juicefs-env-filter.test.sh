#!/usr/bin/env bash
set -euo pipefail

# Prove the same profile can render a complete root-only host carrier while a
# local/remote control-plane env receives only the three safe JuiceFS values.
# Values are fixture-only and are never echoed by this test.
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
fixture="$(mktemp -d)"
trap 'rm -rf -- "$fixture"' EXIT
mkdir -p "$fixture/infra" "$fixture/apps/api/node_modules/.bin"
cp "$ROOT/infra/env.sh" "$fixture/infra/env.sh"
touch "$fixture/apps/api/.env.dev"
cat >"$fixture/apps/api/node_modules/.bin/dotenvx" <<'EOF'
#!/usr/bin/env bash
if [ "$1" = decrypt ]; then printf '%s\n' "$PT_TEST_ENV_LINES"; else printf '%s\n' "$PT_TEST_ENV_JSON"; fi
EOF
chmod +x "$fixture/apps/api/node_modules/.bin/dotenvx"

json='{"DATABASE_URL":"fixture","PT_JUICEFS_ENVIRONMENT":"development","PT_JUICEFS_FILESYSTEM_NAME":"platinum-dev","PT_JUICEFS_BOOTSTRAP_CONFIG_FINGERPRINT":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","PT_JUICEFS_META_URL":"fixture","PT_JUICEFS_META_PASSWORD":"fixture","PT_JUICEFS_S3_ENDPOINT":"fixture","PT_JUICEFS_S3_BUCKET":"fixture","PT_JUICEFS_S3_ACCESS_KEY":"fixture","PT_JUICEFS_S3_SECRET_KEY":"fixture","PT_JUICEFS_MOUNT_ROOT":"fixture","PT_JUICEFS_CACHE_DIR":"fixture","PT_JUICEFS_LOG_DIR":"fixture","PT_JUICEFS_FILESYSTEM_UUID":"fixture"}'
lines=$'DATABASE_URL=fixture\nPT_JUICEFS_ENVIRONMENT=development\nPT_JUICEFS_FILESYSTEM_NAME=platinum-dev\nPT_JUICEFS_BOOTSTRAP_CONFIG_FINGERPRINT=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\nPT_JUICEFS_META_URL=fixture\nPT_JUICEFS_META_PASSWORD=fixture\nPT_JUICEFS_S3_ENDPOINT=fixture\nPT_JUICEFS_S3_BUCKET=fixture\nPT_JUICEFS_S3_ACCESS_KEY=fixture\nPT_JUICEFS_S3_SECRET_KEY=fixture\nPT_JUICEFS_MOUNT_ROOT=fixture\nPT_JUICEFS_CACHE_DIR=fixture\nPT_JUICEFS_LOG_DIR=fixture\nPT_JUICEFS_FILESYSTEM_UUID=fixture'

PT_ENV_NO_ARMOR=1 PT_TEST_ENV_JSON="$json" PT_TEST_ENV_LINES="$lines" "$fixture/infra/env.sh" pull dev >/dev/null
out="$fixture/apps/api/.env.local"
for key in PT_JUICEFS_ENVIRONMENT PT_JUICEFS_FILESYSTEM_NAME PT_JUICEFS_BOOTSTRAP_CONFIG_FINGERPRINT; do grep -q "^${key}=" "$out"; done
for key in PT_JUICEFS_META_URL PT_JUICEFS_META_PASSWORD PT_JUICEFS_S3_ENDPOINT PT_JUICEFS_S3_BUCKET PT_JUICEFS_S3_ACCESS_KEY PT_JUICEFS_S3_SECRET_KEY PT_JUICEFS_MOUNT_ROOT PT_JUICEFS_CACHE_DIR PT_JUICEFS_LOG_DIR PT_JUICEFS_FILESYSTEM_UUID; do
  if grep -q "^${key}=" "$out"; then echo "CP render retained host-only JuiceFS key: $key" >&2; exit 1; fi
done

# Source-level rig assertion is deliberately narrow: the API app.env must not
# grow a local metadata/object/mount coordinate while host simulator fixtures
# retain their own out-of-process identity files.
rig="$ROOT/infra/test/juicefs-rig/app-rig.sh"
for key in PT_JUICEFS_META_URL PT_JUICEFS_S3_ENDPOINT PT_JUICEFS_S3_REGION PT_JUICEFS_S3_BUCKET PT_JUICEFS_S3_PREFIX PT_JUICEFS_MOUNT_ROOT PT_JUICEFS_CACHE_SIZE_MIB PT_JUICEFS_FREE_SPACE_RATIO; do
  if sed -n '/cat >"\$app_env" <<EOF/,/^EOF$/p' "$rig" | grep -q "^${key}="; then echo "rig API env retained host-only JuiceFS key: $key" >&2; exit 1; fi
done
grep -q '^PT_JUICEFS_BOOTSTRAP_CONFIG_FINGERPRINT=\$bootstrap_fp$' "$rig"

printf 'cp-juicefs-env-filter: pass\n'
