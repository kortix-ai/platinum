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

# The rollout gate may expose only this non-secret SHA-256, never the bucket,
# endpoint, prefix, or credential values. It must match the control-plane/agent
# length-framed canonical vector and remain unchanged by credential rotation.
fingerprint="$("$APPLY" --fingerprint "$carrier")"
[ "$fingerprint" = "4a34d14f6a8b54110f09cb564a4c37a453ed725cff862baf15a6f9afb1dfcba3" ]
cp "$carrier" "$fixture/rotated"
sed -i.bak 's/^PT_VOLUME_S3_ACCESS_KEY=.*/PT_VOLUME_S3_ACCESS_KEY=rotated-access/' "$fixture/rotated"
sed -i.bak 's/^PT_VOLUME_S3_SECRET_KEY=.*/PT_VOLUME_S3_SECRET_KEY=rotated-secret/' "$fixture/rotated"
[ "$("$APPLY" --fingerprint "$fixture/rotated")" = "$fingerprint" ]

# urllib.parse splits a final path segment's RFC 3986 path parameters into
# u.params; Go net/url and WHATWG URL retain them in the escaped path. The CI
# fingerprint must retain them too or a valid endpoint can never match the
# host-agent/control-plane fingerprint.
sed 's#^PT_VOLUME_S3_ENDPOINT=.*#PT_VOLUME_S3_ENDPOINT=https://s3.test.invalid/api;v=1#' "$carrier" > "$fixture/path-params"
chmod 600 "$fixture/path-params"
params_fingerprint="$("$APPLY" --fingerprint "$fixture/path-params")"
[ "$params_fingerprint" = "a8362dc202a687a00d773597da7c2724ba48222f6cb69d827970892e6d7bbf3e" ]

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

for invalid_bucket in 'bad/name' 'BadBucket' '_hidden' 'ab' 'a..b' '127.0.0.1' '999.999.999.999'; do
  sed "s#^PT_VOLUME_S3_BUCKET=.*#PT_VOLUME_S3_BUCKET=$invalid_bucket#" "$carrier" > "$fixture/invalid"
  ! "$APPLY" --validate "$fixture/invalid" >/dev/null 2>&1
done

cat > "$fixture/overlap-target" <<'EOF'
PT_S3_BUCKET=shared-test
PT_S3_PREFIX=dev/cas
EOF
! "$APPLY" "$carrier" "$fixture/overlap-target" >/dev/null 2>&1

# Explicit disable retracts only Shared Volume credentials. Normal host rolls
# use preserve mode and never reach this mutation path.
clear_target="$fixture/clear-target"
cat > "$clear_target" <<'EOF'
CONTROL_PLANE_URL=https://api-dev.example
PT_S3_BUCKET=cas-bucket
PT_S3_PREFIX=local
PT_S3_SECRET_KEY=cas-secret

# Shared Volume object storage — managed by the canonical host rollout.
PT_VOLUME_S3_ENDPOINT=https://s3.example
PT_VOLUME_S3_REGION=fr-par
PT_VOLUME_S3_BUCKET=vol-bucket
PT_VOLUME_S3_PREFIX=shared
PT_VOLUME_S3_ACCESS_KEY=vol-access
PT_VOLUME_S3_SECRET_KEY=vol-secret
EOF
chmod 600 "$clear_target"
"$APPLY" --clear "$clear_target" >/dev/null
[ "$(grep -c '^PT_VOLUME_S3_' "$clear_target" || true)" -eq 0 ]
[ "$(grep -c '^PT_S3_' "$clear_target")" -eq 3 ]
grep -q '^CONTROL_PLANE_URL=' "$clear_target"
[ "$(stat -c '%a' "$clear_target" 2>/dev/null || stat -f '%Lp' "$clear_target")" = 600 ]
"$APPLY" --clear "$clear_target" | grep -Fq 'no Shared Volume keys to retract'
ln -s "$clear_target" "$fixture/clear-link"
! "$APPLY" --clear "$fixture/clear-link" >/dev/null 2>&1

# A process can outlive or temporarily hide its mount; that is still active
# state and credentials must remain installed.
live_root="$fixture/live-data"
mkdir -p "$live_root/shared-volumes/attachments/a/mount" "$fixture/bin"
live_target="$fixture/live-target"
cat > "$live_target" <<EOF
DATA_ROOT=$live_root
PT_VOLUME_S3_ENDPOINT=https://s3.example
PT_VOLUME_S3_REGION=fr-par
PT_VOLUME_S3_BUCKET=vol-bucket
PT_VOLUME_S3_PREFIX=shared
PT_VOLUME_S3_ACCESS_KEY=vol-access
PT_VOLUME_S3_SECRET_KEY=vol-secret
EOF
chmod 600 "$live_target"
cat > "$fixture/bin/ps" <<EOF
#!/usr/bin/env bash
echo 'rclone mount remote: $live_root/shared-volumes/attachments/a/mount'
EOF
chmod +x "$fixture/bin/ps"
! PATH="$fixture/bin:$PATH" "$APPLY" --clear "$live_target" >/dev/null 2>&1
[ "$(grep -c '^PT_VOLUME_S3_' "$live_target")" -eq 6 ]

printf 'apply-host-volume-env: pass\n'
