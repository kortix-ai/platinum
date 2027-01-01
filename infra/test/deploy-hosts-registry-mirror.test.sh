#!/usr/bin/env bash
# Every host roll installs the Docker Hub mirror, before the agent restart that
# opens its port to guests, and says afterwards whether it works. It never fails
# or stops the roll. This runs both blocks of the remote script deploy-hosts.sh
# sends, as the host would receive them.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
fixture="$(mktemp -d)"
trap 'rm -rf "$fixture"' EXIT
fail() { echo "FAIL: $*" >&2; exit 1; }
mkdir -p "$fixture/repo/infra" "$fixture/repo/dist" "$fixture/bin"
cp "$ROOT/infra/deploy-hosts.sh" "$fixture/repo/infra/deploy-hosts.sh"
touch "$fixture/repo/dist/host-agent" "$fixture/repo/dist/invm-agent"
chmod +x "$fixture/repo/dist/host-agent" "$fixture/repo/dist/invm-agent"
printf '%s\n' '#!/usr/bin/env bash' 'printf "%s\n" "ELF 64-bit LSB executable, x86-64"' > "$fixture/bin/file"
printf '%s\n' '#!/usr/bin/env bash' 'exit 0' > "$fixture/bin/rsync"
printf '%s\n' '#!/usr/bin/env bash' "for a in \"\$@\"; do :; done; case \"\$a\" in *'BEGIN docker-mirror'*) printf '%s' \"\$a\" > '$fixture/remote.sh';; esac; exit 0" > "$fixture/bin/ssh"
chmod +x "$fixture/bin/file" "$fixture/bin/rsync" "$fixture/bin/ssh"
PATH="$fixture/bin:$PATH" "$fixture/repo/infra/deploy-hosts.sh" test-host >/dev/null 2>&1 || true
remote="$fixture/remote.sh"
[ -s "$remote" ] || fail 'no remote script with the mirror was sent'

line() { grep -nF -- "$1" "$remote" | head -1 | cut -d: -f1; }
restart="$(line 'sudo systemctl restart platinum-host-agent')"
[ "$(line 'BEGIN docker-mirror (install)')" -lt "$restart" ] || fail 'installed after the restart that opens its port'
[ "$(line 'BEGIN docker-mirror (check)')" -gt "$restart" ] || fail 'checked before the restart'

# The host's commands. INSTALL_RC: how the installer ends; CODE: what the
# mirror answers; GUEST: the ports the new agent offers.
mkdir -p "$fixture/host"
cat > "$fixture/host/sudo" <<'SH'
#!/usr/bin/env bash
case "$*" in
  "timeout 300 bash /opt/platinum/infra/scripts/install-registry-mirror.sh") echo "install-registry-mirror: said something"; exit "${INSTALL_RC:-0}" ;;
  "nft list chain inet platinum_filter pt_guest_in") [ -n "${GUEST:-}" ] || exit 1; echo "tcp dport $GUEST accept" ;;
  *) echo "unexpected: sudo $*" >&2; exit 99 ;;
esac
SH
cat > "$fixture/host/curl" <<'SH'
#!/usr/bin/env bash
case "$*" in *http://10.42.0.1:5000/v2/*) printf '%s' "${CODE:-000}"; [ -n "${CODE:-}" ] ;; *) exit 99 ;; esac
SH
printf '%s\n' '#!/usr/bin/env bash' 'exit 0' > "$fixture/host/sleep"
chmod +x "$fixture/host/"*
block() { # $1: install | check; then what the roll goes on with
  { echo 'set -euo pipefail'; sed -n "/BEGIN docker-mirror ($1)/,/END docker-mirror ($1)/p" "$remote"; echo 'echo ROLLED ON'; } > "$fixture/block.sh"
  PATH="$fixture/host:$PATH" bash "$fixture/block.sh" 2>&1 || fail "the $1 block stopped the roll"
}

out="$(block install)"
grep -q '^    install-registry-mirror: said something$' <<<"$out" || fail "the installer's words are not in the roll's log: $out"
grep -q WARN <<<"$out" && fail "warned about an install that worked: $out"
for rc in 1 3 124; do
  out="$(INSTALL_RC=$rc block install)"
  grep -q 'WARN: Docker mirror not installed' <<<"$out" && grep -q 'ROLLED ON' <<<"$out" || fail "installer exit $rc: $out"
done

[ "$(CODE=200 GUEST='{ 5000, 7470 }' block check)" = '    docker mirror: answers on 10.42.0.1:5000, open to guests
ROLLED ON' ] || fail 'a working mirror is not one line'
# The whole output first: piped into grep -q, a block that writes on after the match would die of the closed pipe.
out="$(CODE=200 GUEST='{ 15000, 7470 }' block check)"
grep -q 'WARN: docker mirror: HTTP 200 .*open to guests: no' <<<"$out" || fail "a closed port is not said: $out"
out="$(CODE=503 GUEST=5000 block check)"
grep -q 'WARN: docker mirror: HTTP 503 .*open to guests: yes' <<<"$out" || fail "a mirror that answers 503 is not said: $out"
out="$(block check)"
grep -q 'WARN: docker mirror: HTTP 000 .*open to guests: no' <<<"$out" || fail "a mirror that is not there is not said: $out"

echo 'deploy-hosts registry mirror: ok'
