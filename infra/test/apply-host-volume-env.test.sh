#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
APPLY="$ROOT/infra/scripts/apply-host-volume-env.sh"
fixture="$(mktemp -d)"
trap 'rm -rf "$fixture"' EXIT

carrier="$fixture/carrier"
target="$fixture/host.env"
cat > "$carrier" <<'EOF'
PT_VOLUME_S3_ENDPOINT=https://s3.test.invalid
PT_VOLUME_S3_REGION=test-region
PT_VOLUME_S3_BUCKET=shared-test
PT_VOLUME_S3_PREFIX=dev
PT_VOLUME_S3_ACCESS_KEY=access-test
PT_VOLUME_S3_SECRET_KEY=fixture-value-with=equals
EOF
chmod 600 "$carrier"
cat > "$target" <<'EOF'
CONTROL_PLANE_URL=https://api-dev.platinum.dev
PT_S3_BUCKET=cas-test
PT_S3_PREFIX=cas
PT_SHARED_VOLUME_WRITE_GATEWAY_ADVERTISE_V1=0
UNRELATED_SETTING=preserve-me
PT_VOLUME_S3_BUCKET=stale
EOF

"$APPLY" "$carrier" "$target" >/dev/null
[ "$(stat -c '%a' "$target" 2>/dev/null || stat -f '%Lp' "$target")" = 600 ]
[ "$(grep -c '^PT_VOLUME_S3_' "$target")" -eq 6 ]
grep -q '^UNRELATED_SETTING=preserve-me$' "$target"
grep -q '^PT_SHARED_VOLUME_WRITE_GATEWAY_ADVERTISE_V1=0$' "$target"
grep -q '^PT_VOLUME_S3_SECRET_KEY=fixture-value-with=equals$' "$target"
! grep -q '=stale$' "$target"

cp "$target" "$fixture/before"
"$APPLY" "$carrier" "$target" >/dev/null
cmp "$fixture/before" "$target"

cp "$carrier" "$fixture/partial"
sed -i.bak '/PT_VOLUME_S3_SECRET_KEY/d' "$fixture/partial"
! "$APPLY" "$fixture/partial" "$target" >/dev/null 2>&1
cmp "$fixture/before" "$target"

cp "$carrier" "$fixture/unknown"
echo 'ADMIN_TOKEN=must-not-merge' >> "$fixture/unknown"
! "$APPLY" "$fixture/unknown" "$target" >/dev/null 2>&1
cmp "$fixture/before" "$target"

cp "$carrier" "$fixture/world-readable"
chmod 644 "$fixture/world-readable"
! "$APPLY" --validate "$fixture/world-readable" >/dev/null 2>&1

for invalid_prefix in '/root' 'trailing/' 'a//b' 'a/../b' 'a/%2e%2e/b' 'a\b'; do
  sed "s#^PT_VOLUME_S3_PREFIX=.*#PT_VOLUME_S3_PREFIX=$invalid_prefix#" "$carrier" > "$fixture/invalid"
  ! "$APPLY" --validate "$fixture/invalid" >/dev/null 2>&1
done

cat > "$fixture/overlap-target" <<'EOF'
PT_S3_BUCKET=shared-test
PT_S3_PREFIX=dev/cas
EOF
! "$APPLY" "$carrier" "$fixture/overlap-target" >/dev/null 2>&1

printf 'apply-host-volume-env: pass\n'
