#!/usr/bin/env bash
# infra/compose/install.sh: one command takes a fresh machine to a running control
# plane with a bucket, an account, an API key and a host enrollment command, and a
# re-run keeps all of it without printing a kept secret again. Docker, the API and
# the object store are stubs; git, setup.sh and jq are real.
set -u
HERE=$(cd "$(dirname "$0")/.." && pwd); T=$(mktemp -d); trap 'rm -rf "$T"' EXIT
PASS=0; FAIL=0; pass() { printf '  \033[32mPASS\033[0m %s\n' "$1"; PASS=$((PASS+1)); }; fail() { printf '  \033[31mFAIL\033[0m %s\n' "$1"; FAIL=$((FAIL+1)); }
command -v jq >/dev/null || { echo "compose-install.test: needs jq"; exit 1; }

# The repository the installer fetches: this checkout's compose files, tagged v1.2.3.
SRC="$T/src"; mkdir -p "$SRC/infra/compose"
cp "$HERE/compose/setup.sh" "$HERE/compose/docker-compose.yml" "$SRC/infra/compose/"
git -C "$SRC" init -q && git -C "$SRC" add -A \
  && git -C "$SRC" -c user.email=t@t -c user.name=t commit -qm init && git -C "$SRC" tag v1.2.3 \
  && git -C "$SRC" branch -qM main && echo "# after the release" >> "$SRC/infra/compose/docker-compose.yml" \
  && git -C "$SRC" -c user.email=t@t -c user.name=t commit -qam later || { echo "could not build the source repo"; exit 1; }

BIN="$T/bin"; ST="$T/state"; mkdir -p "$BIN" "$ST"
stub() { printf '#!/usr/bin/env bash\n%s\n' "$2" > "$BIN/$1"; chmod +x "$BIN/$1"; }
stub uname 'case "${1:-}" in -m) echo x86_64 ;; *) echo Linux ;; esac'
stub id 'case "${1:-}" in -u|-g) echo 0 ;; *) /usr/bin/id "$@" ;; esac'
stub getent 'exit 0'
stub curl 'for a in "$@"; do case "$a" in *api.github.com*) echo "[{\"tag_name\":\"cli-v9.9.9\",\"draft\":false,\"prerelease\":false},{\"tag_name\":\"v2.0.0\",\"draft\":false,\"prerelease\":true},{\"tag_name\":\"v1.2.3\",\"draft\":false,\"prerelease\":false}]"; exit 0 ;; *get.docker.com*) exit 1 ;; esac; done; exit 0'
# docker: the API answers from inside the "server" container, the store from "s3".
cat > "$BIN/docker" <<EOF
#!/usr/bin/env bash
ST="$ST"
echo "\$*" >> "\$ST/docker.log"
case "\$1" in info|--version) echo "Docker version 27"; exit 0 ;; esac
[ "\$1" = compose ] || exit 0; shift
case "\$1" in version) echo "Docker Compose version v2.30"; exit 0 ;; exec) ;; *) exit 0 ;; esac
svc="\$3"; in="\$(cat)"
if [ "\$svc" = s3 ]; then
  n=\$(( \$(cat "\$ST/weed.n" 2>/dev/null || echo 0) + 1 )); echo "\$n" > "\$ST/weed.n"
  # The store refuses the shell for its first few calls after start.
  [ "\$n" -gt 3 ] || { echo "error: dial tcp 127.0.0.1:9333: connection refused"; exit 1; }
  case "\$in" in
    # As SeaweedFS 3.80 answers: the master line, then the prompt before each answer line.
    s3.bucket.list*) echo ".master: localhost:9333 filers: [172.18.0.2:8888]"
      [ -f "\$ST/bucket" ] && printf '>   %s\tsize:0\tchunk:0\n' "\$(cat "\$ST/bucket")"; echo "> "; exit 0 ;;
    "s3.bucket.create -name "*) echo "\${in#s3.bucket.create -name }" > "\$ST/bucket"; echo "> created bucket \$(cat "\$ST/bucket")"; exit 0 ;;
  esac
  exit 1
fi
if printf '%s' "\$in" | jq -e 'has("e")' >/dev/null; then   # mint_key
  e=\$(printf '%s' "\$in" | jq -r .e); p=\$(printf '%s' "\$in" | jq -r .p); c=\$(printf '%s' "\$in" | jq -r .c)
  if [ "\$c" = true ]; then
    [ ! -f "\$ST/account" ] || { echo '{"status":422,"error":"USER_ALREADY_EXISTS"}'; exit 0; }
    echo "\$e \$p" > "\$ST/account"; echo signup >> "\$ST/signups"
  else
    [ "\$(cat "\$ST/account" 2>/dev/null)" = "\$e \$p" ] || { echo '{"status":401,"error":"INVALID_EMAIL_OR_PASSWORD"}'; exit 0; }
  fi
  k="pt_live_key\$(( \$(wc -l < "\$ST/keys" 2>/dev/null || echo 0) + 1 ))"; echo "\$k" >> "\$ST/keys"
  echo "{\"status\":200,\"key\":\"\$k\"}"; exit 0
fi
p=\$(printf '%s' "\$in" | jq -r .p); t=\$(printf '%s' "\$in" | jq -r .t)
case "\$p" in
  /health) printf '200\n{"ok":true}\n' ;;
  /v1/sandboxes*) if grep -qx "\$t" "\$ST/valid" 2>/dev/null || { [ ! -f "\$ST/revoked" ] && grep -qx "\$t" "\$ST/keys" 2>/dev/null; }; then printf '200\n[]\n'; else printf '401\n{}\n'; fi ;;
  /v1/admin/hosts/bootstrap-tokens)
    n=\$(( \$(cat "\$ST/htok.n" 2>/dev/null || echo 0) + 1 )); echo "\$n" > "\$ST/htok.n"
    printf '201\n{"install_command":"curl -fsSL -H '"'"'Authorization: Bearer htok_%s'"'"' https://api.test.example/install.sh | sudo bash -s -- htok_%s https://api.test.example eu-west eu-west","expires_at":"2030-01-01T00:00:00Z"}\n' "\$n" "\$n" ;;
  *) printf '404\n{}\n' ;;
esac
EOF
chmod +x "$BIN/docker"

D="$T/opt"
# The real repository URL, served from $SRC: the release lookup and the fetch both see it.
export GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0="url.file://$SRC.insteadOf" GIT_CONFIG_VALUE_0=https://github.com/kortix-ai/platinum.git
run() { PATH="$BIN:$PATH" bash "$HERE/compose/install.sh" --dir "$D" --yes "$@" </dev/null 2>&1; }
envv() { awk -F= -v k="$1" '$1 == k { print substr($0, length(k) + 2) }' "$2"; }
mode() { stat -c '%a' "$1" 2>/dev/null || stat -f '%Lp' "$1"; }

# ── First run ─────────────────────────────────────────────────────────────
OUT=$(run --domain api.test.example --email me@corp.test --private-ip 10.0.0.5); RC=$?
ENVF="$D/infra/compose/.env"; CREDS="$D/infra/compose/admin.env"
[ $RC -eq 0 ] && pass "a fresh install exits 0" || fail "exit $RC: $OUT"
[ "$(envv PLATINUM_VERSION "$ENVF")" = 1.2.3 ] && [ "$(git -C "$D" rev-parse HEAD)" = "$(git -C "$SRC" rev-parse v1.2.3)" ] \
  && pass "with no --version it installs the newest vX.Y.Z release (not another tag, not a prerelease): checkout v1.2.3, images 1.2.3" || fail "version $(envv PLATINUM_VERSION "$ENVF")"
[ "$(cat "$ST/bucket" 2>/dev/null)" = platinum ] && [ "$(cat "$ST/weed.n")" -gt 3 ] \
  && pass "the bucket is created in the bundled store, retrying while the store is still starting" || fail "bucket: $(cat "$ST/bucket" 2>/dev/null), weed calls $(cat "$ST/weed.n" 2>/dev/null)"
PW=$(envv PT_ADMIN_PASSWORD "$CREDS"); K1=$(envv PT_TOKEN "$CREDS")
[ -n "$PW" ] && printf '%s' "$OUT" | grep -q "Password    $PW" && printf '%s' "$OUT" | grep -qx "  export PT_TOKEN=$K1" \
  && pass "the new password and API key are printed once and saved" || fail "no password/key handed over: $OUT"
[ "$(mode "$CREDS")" = 600 ] && [ "$(mode "$ENVF")" = 600 ] && pass "admin.env and .env are mode 600" || fail "modes $(mode "$CREDS") $(mode "$ENVF")"
printf '%s' "$OUT" | grep -q "sudo bash -s -- htok_1 https://api.test.example eu-west" \
  && pass "it prints the host enrollment command" || fail "no host command"
[ "$(envv COMPOSE_PROFILES "$ENVF")" = s3,drives ] && [ -n "$(envv PT_SHAREDFS_FILES_TOKEN "$ENVF")" ] \
  && pass "Drives come with the bundled store" || fail "profiles $(envv COMPOSE_PROFILES "$ENVF")"
leak=""
for k in POSTGRES_PASSWORD ADMIN_TOKEN EDGE_HMAC_SECRET PT_BAUTH_SECRET PT_SECRETS_KEY PT_S3_SECRET_KEY PT_VSOCK_PROXY_TOKEN PT_SHAREDFS_FILES_TOKEN; do
  v=$(envv "$k" "$ENVF"); [ -n "$v" ] && printf '%s' "$OUT" | grep -qF "$v" && leak="$leak $k"
done
[ -z "$leak" ] && pass "no .env secret appears in the output" || fail "printed:$leak"
SUMF="$T/platinum-install-summary.txt"
[ "$(mode "$SUMF")" = 600 ] && grep -q "sudo bash -s -- htok_1" "$SUMF" && grep -q "API       https://api.test.example" "$SUMF" \
  && ! grep -qF "$PW" "$SUMF" && ! grep -qF "$K1" "$SUMF" && printf '%s' "$OUT" | grep -qF "Saved this summary to $SUMF (root only)" \
  && pass "the summary is saved root-only with the host command and URLs, no password or key" || fail "summary: $(cat "$SUMF" 2>/dev/null)"
grep -q "compose up -d --remove-orphans" "$ST/docker.log" && pass "the stack is started" || fail "no compose up"
grep -qx "compose pull -q" "$ST/docker.log" && ! grep -q "compose build" "$ST/docker.log" \
  && pass "it pulls the published images and builds nothing" || fail "docker calls: $(tr '\n' '|' < "$ST/docker.log")"

# ── Re-run, nothing passed ────────────────────────────────────────────────
ADMIN1=$(envv ADMIN_TOKEN "$ENVF"); PG1=$(envv POSTGRES_PASSWORD "$ENVF")
OUT=$(run); RC=$?
[ $RC -eq 0 ] && pass "a re-run with no flags exits 0" || fail "exit $RC: $OUT"
[ "$(envv ADMIN_TOKEN "$ENVF")" = "$ADMIN1" ] && [ "$(envv POSTGRES_PASSWORD "$ENVF")" = "$PG1" ] && [ "$(envv PLATINUM_VERSION "$ENVF")" = 1.2.3 ] \
  && pass "it keeps every secret and the installed version" || fail "settings changed"
[ "$(wc -l < "$ST/signups")" -eq 1 ] && [ "$(envv PT_TOKEN "$CREDS")" = "$K1" ] \
  && pass "it keeps the account and the working API key" || fail "signups $(wc -l < "$ST/signups"), key $(envv PT_TOKEN "$CREDS")"
! printf '%s' "$OUT" | grep -qF "$PW" && ! printf '%s' "$OUT" | grep -qF "$K1" && printf '%s' "$OUT" | grep -q "saved in $CREDS" \
  && pass "a kept password or key is never printed again" || fail "re-run printed a kept secret: $OUT"
printf '%s' "$OUT" | grep -q "htok_2" && pass "a re-run mints a fresh host enrollment command" || fail "no fresh host command"

# ── The saved key stops working: sign in and mint a new one ────────────────
touch "$ST/revoked"; echo pt_live_key2 > "$ST/valid"
OUT=$(run); RC=$?
[ $RC -eq 0 ] && [ "$(envv PT_TOKEN "$CREDS")" = pt_live_key2 ] && printf '%s' "$OUT" | grep -qx "  export PT_TOKEN=pt_live_key2" \
  && ! printf '%s' "$OUT" | grep -qF "$PW" && [ "$(wc -l < "$ST/signups")" -eq 1 ] \
  && pass "a revoked key is replaced by signing in with the saved password, which stays unprinted" || fail "exit $RC: $OUT"

# ── Build from source ─────────────────────────────────────────────────────
BD="$T/build"; BENV="$BD/infra/compose/.env"; : > "$ST/docker.log"
brun() { PATH="$BIN:$PATH" bash "$HERE/compose/install.sh" --dir "$BD" --yes "$@" </dev/null 2>&1; }
OUT=$(brun --build --version edge --domain api.test.example --email me@corp.test --private-ip 10.0.0.5); RC=$?
MAIN12=$(git -C "$SRC" rev-parse --short=12 main)
[ $RC -eq 0 ] && grep -qx "compose build" "$ST/docker.log" && ! grep -q "compose pull" "$ST/docker.log" \
  && pass "--build builds the images instead of pulling them" || fail "exit $RC, docker calls: $(tr '\n' '|' < "$ST/docker.log") $OUT"
[ "$(envv PLATINUM_VERSION "$BENV")" = local ] && [ "$(envv COMPOSE_FILE "$BENV")" = docker-compose.yml:docker-compose.build.yml ] \
  && [ "$(envv PT_VERSION "$BENV")" = "git:$MAIN12" ] && [ "$(git -C "$BD" rev-parse --short=12 HEAD)" = "$MAIN12" ] \
  && pass "--build --version edge checks out main and stamps the images with its commit" || fail "env: $(cat "$BENV")"
printf '%s' "$OUT" | grep -q "control plane git:$MAIN12 is running" && pass "the summary names the commit it built" || fail "summary: $OUT"
: > "$ST/docker.log"
OUT=$(brun); RC=$?
[ $RC -eq 0 ] && ! grep -qx "compose build" "$ST/docker.log" && printf '%s' "$OUT" | grep -q "skipping the build" \
  && pass "a re-run with nothing changed does not rebuild the images" || fail "exit $RC, docker calls: $(tr '\n' '|' < "$ST/docker.log") $OUT"
echo "# a local change" >> "$BD/infra/compose/docker-compose.yml"; : > "$ST/docker.log"
OUT=$(brun); RC=$?
[ $RC -eq 0 ] && grep -qx "compose build" "$ST/docker.log" && [ "$(envv PLATINUM_VERSION "$BENV")" = local ] \
  && [ "$(git -C "$BD" rev-parse --short=12 HEAD)" = "$MAIN12" ] && tail -n1 "$BD/infra/compose/docker-compose.yml" | grep -q "a local change" \
  && pass "a re-run of a build install, no flags, rebuilds the checkout as it is, local changes included" || fail "exit $RC: $OUT"
REL12=$(git -C "$SRC" rev-parse --short=12 v1.2.3)
git -C "$BD" checkout -q -- infra/compose/docker-compose.yml
OUT=$(brun --version 1.2.3 --source-version "git:abcdef012345"); RC=$?
[ $RC -eq 0 ] && [ "$(git -C "$BD" rev-parse --short=12 HEAD)" = "$REL12" ] && [ "$(envv PT_VERSION "$BENV")" = git:abcdef012345 ] \
  && [ "$(envv PLATINUM_VERSION "$BENV")" = local ] \
  && pass "on a build install --version picks the commit to build and --source-version the stamp" || fail "exit $RC: $OUT"
OUT=$(brun --source-version nope); RC=$?
[ $RC -ne 0 ] && printf '%s' "$OUT" | grep -q -- "--source-version: must be git:<12 hex digits>" \
  && pass "a malformed --source-version is refused" || fail "exit $RC: $OUT"

# ── A source tree without .git (an extracted tarball) ────────────────────
NG="$T/nogit"; mkdir -p "$NG"; git -C "$SRC" archive main | tar -x -C "$NG"
OUT=$(PATH="$BIN:$PATH" bash "$HERE/compose/install.sh" --dir "$NG" --yes --build --source-version git:abcdef012345 --domain api.test.example --email me@corp.test --private-ip 10.0.0.5 </dev/null 2>&1); RC=$?
[ $RC -eq 0 ] && [ "$(envv PT_VERSION "$NG/infra/compose/.env")" = git:abcdef012345 ] \
  && pass "a non-git source tree is used as it is" || fail "exit $RC: $OUT"
NG2="$T/other"; mkdir -p "$NG2"; echo x > "$NG2/file"
OUT=$(PATH="$BIN:$PATH" bash "$HERE/compose/install.sh" --dir "$NG2" --yes --domain api.test.example --email me@corp.test </dev/null 2>&1); RC=$?
[ $RC -ne 0 ] && printf '%s' "$OUT" | grep -q "not a Platinum checkout or source tree" && pass "any other non-empty directory is refused" || fail "exit $RC: $OUT"

# ── Where it goes with no --dir ───────────────────────────────────────────
# /opt/platinum is a sandbox host's: a new control plane is beside it, an older one is found in it.
O="$T/none"; NEW="$O/platinum-control-plane"; OLD="$O/platinum"
orun() { PATH="$BIN:$PATH" PT_INSTALL_OPT="$O" bash "$HERE/compose/install.sh" --yes "$@" </dev/null 2>&1; }
first() { orun --domain api.test.example --email me@corp.test --private-ip 10.0.0.5; }
OUT=$(first); RC=$?
[ $RC -eq 0 ] && [ -f "$NEW/infra/compose/.env" ] && [ ! -e "$OLD" ] \
  && pass "a new control plane goes to platinum-control-plane, and /opt/platinum stays free" || fail "exit $RC: $OUT"
mkdir -p "$OLD/infra/scripts" "$OLD/bin"; SUM=$(cksum < "$NEW/infra/compose/.env")
OUT=$(orun); RC=$?
[ $RC -eq 0 ] && [ "$(cksum < "$NEW/infra/compose/.env")" = "$SUM" ] && [ ! -e "$OLD/infra/compose" ] \
  && pass "a re-run beside a sandbox host's files finds it there again" || fail "exit $RC: $OUT"
O="$T/older"; NEW="$O/platinum-control-plane"; OLD="$O/platinum"; mkdir -p "$O"
OUT=$(first); mv "$NEW" "$OLD"; cp "$OLD/infra/compose/.env" "$T/env.before"
OUT=$(orun --version edge); RC=$?
[ $RC -eq 0 ] && [ ! -e "$NEW" ] && [ "$(git -C "$OLD" rev-parse HEAD)" = "$(git -C "$SRC" rev-parse main)" ] && [ -n "$(envv ADMIN_TOKEN "$OLD/infra/compose/.env")" ] \
  && [ "$(sed '/^PLATINUM_VERSION=/d' "$OLD/infra/compose/.env" | cksum)" = "$(sed '/^PLATINUM_VERSION=/d' "$T/env.before" | cksum)" ] \
  && pass "a control plane in /opt/platinum is updated there, with every secret kept and no second one made" || fail "exit $RC: $OUT"

# ── A console on plain HTTP ──────────────────────────────────────────────
CS="$T/console"; mkdir -p "$CS"; cp "$HERE/compose/setup.sh" "$HERE/compose/docker-compose.yml" "$CS/"
con() { PATH="$BIN:$PATH" bash "$CS/setup.sh" --version edge --domain http://10.0.0.5 --private-ip 10.0.0.5 --console-domain "$1" </dev/null >"$T/con.out" 2>&1 || cat "$T/con.out"; printf '%s|%s' "$(envv PT_CONSOLE_DOMAIN "$CS/.env")" "$(envv PT_PUBLIC_APP_ORIGIN "$CS/.env")"; }
GOT=$(con http://app.corp.test/)
[ "$GOT" = "http://app.corp.test|http://app.corp.test" ] && pass "an http:// console writes its own origin" || fail "got $GOT"
GOT=$(con https://app.corp.test)
[ "$GOT" = "app.corp.test|" ] && pass "moving the console to https drops the http origin" || fail "got $GOT"
# ── The private address of an http:// install ─────────────────────────────
PI="$T/privip"; mkdir -p "$PI"; cp "$HERE/compose/setup.sh" "$HERE/compose/docker-compose.yml" "$PI/"
priv() { rm -f "$PI/.env"; ( ip() { echo "1.1.1.1 via 10.0.2.2 dev ens3 src 10.0.2.15 uid 0"; }; export -f ip; bash "$PI/setup.sh" --version edge "$@" </dev/null >/dev/null 2>&1 ); envv PT_PRIVATE_IP "$PI/.env"; }
[ "$(priv --domain http://10.77.0.1)" = 10.77.0.1 ] && pass "an address in --domain is the private address, not the default route's" || fail "got $(priv --domain http://10.77.0.1)"
[ "$(priv --domain api.corp.test)|$(priv --domain http://203.0.113.9)|$(priv --domain http://10.77.0.1 --private-ip 10.9.9.9)" = "10.0.2.15|10.0.2.15|10.9.9.9" ] && pass "a name or a public address falls back to the default route; --private-ip wins" || fail "fallback"
# ── Previews on plain HTTP ───────────────────────────────────────────────
HP="$T/httpprev"; mkdir -p "$HP"; cp "$HERE/compose/setup.sh" "$HERE/compose/docker-compose.yml" "$HP/"
sbx() { bash "$HP/setup.sh" --version edge --domain http://10.0.0.5 --private-ip 10.0.0.5 --sbx-domain "$1" </dev/null >"$T/sbx.out" 2>&1 || cat "$T/sbx.out"; printf '%s|%s|%s' "$(envv PT_SBX_DOMAIN "$HP/.env")" "$(envv PT_SBX_PUBLIC_PORT "$HP/.env")" "$(envv PT_SBX_HTTP_SITE "$HP/.env")"; }
GOT=$(sbx http://10.0.0.5.nip.io)
[ "$GOT" = "10.0.0.5.nip.io|80|http://*.10.0.0.5.nip.io" ] && pass "an http:// preview domain turns on the plain-HTTP site" || fail "got $GOT"
GOT=$(sbx sbx.corp.test)
[ "$GOT" = "sbx.corp.test||" ] && pass "moving previews to a real domain turns it off" || fail "got $GOT"

# ── Refusals ──────────────────────────────────────────────────────────────
OUT=$(PATH="$BIN:$PATH" bash "$HERE/compose/install.sh" --dir "$T/fresh" --yes --domain api.test.example </dev/null 2>&1); RC=$?
[ $RC -ne 0 ] && printf '%s' "$OUT" | grep -q -- "--email is required" && pass "a first run without --email is refused" || fail "exit $RC: $OUT"
echo "local edit" >> "$D/infra/compose/setup.sh"
OUT=$(run); RC=$?
[ $RC -ne 0 ] && printf '%s' "$OUT" | grep -q "local changes" && pass "a checkout with local edits is left alone" || fail "exit $RC: $OUT"

printf '\n%d passed, %d failed\n' "$PASS" "$FAIL"
[ "$FAIL" -eq 0 ]
