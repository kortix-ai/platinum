#!/usr/bin/env bash

set -euo pipefail

repo_root="$(cd "$(dirname "$0")/../.." && pwd)"
test_root="$(mktemp -d)"
trap 'rm -rf "$test_root"' EXIT

mkdir -p "$test_root/bin" "$test_root/install"
printf '0\n' > "$test_root/curl-count"

cat > "$test_root/bin/curl" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
count_file="${PT_TEST_CURL_COUNT:?}"
count="$(cat "$count_file")"
printf '%s\n' "$((count + 1))" > "$count_file"
output=''
while [ "$#" -gt 0 ]; do
  if [ "$1" = '-o' ]; then output="$2"; shift 2; else shift; fi
done
: > "$output"
EOF

cat > "$test_root/bin/unzip" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
destination=''
while [ "$#" -gt 0 ]; do
  if [ "$1" = '-d' ]; then destination="$2"; shift 2; else shift; fi
done
mkdir -p "$destination/bun-linux-x64-baseline"
cat > "$destination/bun-linux-x64-baseline/bun" <<'BUN'
#!/usr/bin/env bash
printf '1.3.14\n'
BUN
chmod +x "$destination/bun-linux-x64-baseline/bun"
EOF

cat > "$test_root/bin/sha256sum" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
read -r expected archive
test "$archive" = "${archive## }"
test ! -s "$archive"
test "$expected" = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855'
EOF

chmod +x "$test_root/bin/curl" "$test_root/bin/unzip" "$test_root/bin/sha256sum"

export PATH="$test_root/bin:$PATH"
export PT_TEST_CURL_COUNT="$test_root/curl-count"
export PT_HOST_BUN_BIN="$test_root/install/bun"
export PT_HOST_BUN_MARKER="$test_root/install/bun-baseline"
export PT_HOST_ARCH=x86_64

export PT_HOST_BUN_SHA256=0000000000000000000000000000000000000000000000000000000000000000
set +e
bash "$repo_root/infra/scripts/install-host-bun.sh" >/dev/null 2>&1
status=$?
set -e
test "$status" = '3'
test ! -e "$PT_HOST_BUN_BIN"
test "$(cat "$PT_TEST_CURL_COUNT")" = '1'

# The curl fixture writes an empty archive; use its real digest to exercise the
# successful verified-download path before the unzip fixture materializes Bun.
export PT_HOST_BUN_SHA256=e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855
bash "$repo_root/infra/scripts/install-host-bun.sh" >/dev/null
test "$($PT_HOST_BUN_BIN --version)" = '1.3.14'
test "$(cat "$PT_TEST_CURL_COUNT")" = '2'

bash "$repo_root/infra/scripts/install-host-bun.sh" >/dev/null
test "$(cat "$PT_TEST_CURL_COUNT")" = '2'

echo 'install-host-bun: pass'
