#!/usr/bin/env bash
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
APPLY="$ROOT/infra/scripts/apply-host-cas-env.sh"
DEPLOY="$ROOT/infra/deploy-hosts.sh"
CODEC="$ROOT/hosts/host-agent/internal/cas/codec.go"

bash -n "$APPLY"
bash -n "$DEPLOY"

TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
ENVF="$TMP/host.env"

seed() {
  cat > "$ENVF" <<'SEED'
CONTROL_PLANE_URL=https://api.example.test
PT_S3_BUCKET=platinum-local-storage
PT_S3_SECRET_KEY=shhh
SEED
  chmod 0600 "$ENVF"
}

# --- the flag must be written explicitly, and must survive a re-apply --------
seed
bash "$APPLY" zstd "$ENVF" >/dev/null
grep -qx 'PT_CAS_COMPRESS=zstd' "$ENVF" || { echo 'zstd was not written' >&2; exit 1; }
bash "$APPLY" zstd "$ENVF" >/dev/null
if [ "$(grep -c '^PT_CAS_COMPRESS=' "$ENVF")" -ne 1 ]; then
  echo 'a re-apply duplicated PT_CAS_COMPRESS; the last one wins silently and the file grows' >&2
  exit 1
fi
bash "$APPLY" raw "$ENVF" >/dev/null
grep -qx 'PT_CAS_COMPRESS=raw' "$ENVF" || { echo 'raw did not replace zstd' >&2; exit 1; }

# Other keys, and the file mode, must be untouched: this file carries S3 creds.
grep -qx 'PT_S3_BUCKET=platinum-local-storage' "$ENVF" || { echo 'unrelated key lost' >&2; exit 1; }
grep -qx 'PT_S3_SECRET_KEY=shhh' "$ENVF" || { echo 'credential lost' >&2; exit 1; }
[ "$(stat -c '%a' "$ENVF" 2>/dev/null || stat -f '%Lp' "$ENVF")" = "600" ] || {
  echo 'host.env mode was loosened' >&2; exit 1; }

# --- the footgun this script exists for -------------------------------------
# codec.go does not recognise "v2-zstd"; setting it would leave producers on raw
# while the operator believes compression is on. It must be refused, not written.
for bad in v2-zstd v1-raw off false 0 yes ''; do
  if bash "$APPLY" "$bad" "$ENVF" >/dev/null 2>&1; then
    echo "apply accepted '$bad'; anything codec.go does not recognise is a silent no-op" >&2
    exit 1
  fi
done
grep -qx 'PT_CAS_COMPRESS=raw' "$ENVF" || { echo 'a refused apply still mutated the file' >&2; exit 1; }

# --- anti-drift: the token we write must be one the codec actually accepts ---
# codec.go: case "zstd", "1", "true", "on":
accepted="$(grep -A 3 'v := strings.ToLower(strings.TrimSpace(os.Getenv("PT_CAS_COMPRESS")))' "$CODEC" \
  | grep -m1 '^\s*case ' | tr -d '\t "' | sed 's/^case//; s/:$//')"
[ -n "$accepted" ] || { echo 'could not read the accepted codec tokens from codec.go' >&2; exit 1; }
case ",$accepted," in
  *,zstd,*) ;;
  *) echo "codec.go no longer accepts 'zstd' (accepts: $accepted); apply-host-cas-env.sh writes a dead value" >&2
     exit 1 ;;
esac
case ",$accepted," in
  *,raw,*) echo "codec.go now accepts 'raw' as ENABLED; apply-host-cas-env.sh uses it to mean disabled" >&2
           exit 1 ;;
esac

# --- the rollout must actually apply and gate on it -------------------------
grep -Fq 'apply-host-cas-env.sh' "$DEPLOY" || {
  echo 'deploy-hosts does not apply the CAS codec; it would drift back to unset' >&2; exit 1; }
grep -Fq 'PT_CAS_CODEC' "$DEPLOY" || { echo 'no per-lane codec selector in deploy-hosts' >&2; exit 1; }
grep -Fq "cas_codec='\${PT_CAS_CODEC:-zstd}'" "$DEPLOY" || {
  echo 'deploy-hosts no longer defaults to zstd; a roll without the lane variable writes raw' >&2; exit 1; }
grep -Fq 'GATE FAIL: PT_CAS_COMPRESS' "$DEPLOY" || {
  echo 'deploy-hosts applies the codec without gating that it landed' >&2; exit 1; }

# The rollout only runs when a path filter says the change is relevant. The
# volume helper and its test are both listed; a codec helper that is not would
# be edited and never rolled, which is the same silent-no-op failure this whole
# script exists to prevent.
WF="$ROOT/.github/workflows/deploy-hosts.yml"
grep -Fq 'PT_CAS_CODEC: ${{ vars.PT_CAS_CODEC }}' "$WF" || {
  echo 'deploy-hosts.yml does not forward the lane codec; the per-lane override is dead' >&2; exit 1; }
for p in 'infra/scripts/apply-host-cas-env.sh' 'infra/test/deploy-hosts-cas-env.test.sh'; do
  grep -Fq "$p" "$WF" || {
    echo "deploy-hosts.yml does not watch $p; changing it alone would never roll" >&2
    exit 1
  }
done

echo 'deploy-hosts CAS codec env: pass'
