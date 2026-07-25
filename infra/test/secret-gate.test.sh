#!/usr/bin/env bash
# Behaviour tests for the secret gate — the thing that was missing when
# apps/api/.env.uitest (30 plaintext values, incl. a live cloud credential and a
# real Google OAuth secret) reached main on 2026-07-25.
#
# Every case here is a FLOW, run against a throwaway repo with the real hook
# installed: we assert what git actually did, not what a function returned.
# Hand-running these once proves nothing a month from now; CI runs this file.
#
#   bash infra/test/secret-gate.test.sh
#
# Cases whose tool is absent SKIP loudly rather than silently passing.
set -uo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT
pass=0; fail=0; skip=0

ok()   { echo "  ✓ $1"; pass=$((pass+1)); }
bad()  { echo "  ✗ $1"; fail=$((fail+1)); }
skip() { echo "  · SKIP $1"; skip=$((skip+1)); }

DOTENVX="$ROOT/apps/api/node_modules/.bin/dotenvx"
# Fall back to the PINNED package so CI covers the round trip too — an
# unpinned `bunx dotenvx` resolves a different release whose flags differ.
if [ ! -x "$DOTENVX" ] && command -v bunx >/dev/null 2>&1; then
  DOTENVX="$WORK/dotenvx-shim"
  printf '#!/usr/bin/env bash\nexec bunx @dotenvx/dotenvx@2.18.0 "$@"\n' > "$DOTENVX"
  chmod +x "$DOTENVX"
elif [ ! -x "$DOTENVX" ]; then
  DOTENVX=""
fi

# A repo that looks enough like ours: the real hook, the real ignore rules.
new_repo() {
  local d="$WORK/r$RANDOM"
  mkdir -p "$d/apps/api/src" && cd "$d"
  git init -q . && git config user.email t@t && git config user.name t
  cp -r "$ROOT/.githooks" . && cp "$ROOT/.gitignore" .
  git config core.hooksPath .githooks && chmod +x .githooks/*
  echo "seed" > README.md && git add -A && git commit -qm seed
  echo "$d"
}

# Did a commit actually happen? The only assertion that matters for a hook.
commits_after() {
  local before="$1" msg="$2"
  git commit -q -m "$msg" >/dev/null 2>&1
  [ "$(git rev-parse HEAD)" != "$before" ]
}

echo "── env-file policy"

# 1. The exact shape of the 2026-07-25 leak: a plaintext env file, force-added
#    past gitignore (which is how it beat `dotenvx precommit`).
d=$(new_repo); cd "$d"
printf 'DATABASE_URL=postgres://u:p@h/db\nADMIN_TOKEN=%s\n' "$(printf 'a%.0s' {1..64})" > apps/api/.env.uitest
git add -f apps/api/.env.uitest
b=$(git rev-parse HEAD)
if commits_after "$b" "leak"; then bad "plaintext env file force-added → SHOULD BE BLOCKED"; else ok "plaintext env file force-added → blocked"; fi

# 2. The next accident after the first is fixed: decrypt a real profile for a
#    debug session, forget, commit. The filename is allow-listed, so only a
#    content check catches it.
d=$(new_repo); cd "$d"
printf 'DOTENV_PUBLIC_KEY_PROD="02ab"\nDATABASE_URL=postgres://real:secret@prod/db\n' > apps/api/.env.prod
git add -f apps/api/.env.prod
b=$(git rev-parse HEAD)
if commits_after "$b" "decrypted profile"; then bad "decrypted .env.prod → SHOULD BE BLOCKED"; else ok "decrypted .env.prod → blocked"; fi

# 3. The allow-listed profile in its CORRECT (ciphertext) form must commit, or
#    the gate blocks the very workflow it exists to protect.
d=$(new_repo); cd "$d"
printf 'DOTENV_PUBLIC_KEY_PROD="02ab"\nDATABASE_URL=encrypted:BOp3nNTP4LtJcFFXd442\nADMIN_TOKEN="encrypted:BAcyc8PsZ7kYJeWx"\n' > apps/api/.env.prod
git add -f apps/api/.env.prod
b=$(git rev-parse HEAD)
if commits_after "$b" "ciphertext profile"; then ok "ciphertext .env.prod → allowed"; else bad "ciphertext .env.prod → SHOULD BE ALLOWED"; fi

# 4. Editing the documented key list must never be blocked.
d=$(new_repo); cd "$d"
printf 'DATABASE_URL=<postgres connection string>\n' > apps/api/.env.example
git add -f apps/api/.env.example
b=$(git rev-parse HEAD)
if commits_after "$b" "example"; then ok ".env.example → allowed"; else bad ".env.example → SHOULD BE ALLOWED"; fi

# 5. A brand-new env filename nobody thought of must be denied by DEFAULT —
#    the whole point, since `.env.uitest` matched no rule at the time.
d=$(new_repo); cd "$d"
printf 'SECRET=abc123\n' > apps/api/.env.brandnew
if git check-ignore -q apps/api/.env.brandnew; then ok "unknown .env name → gitignored by default"; else bad "unknown .env name → NOT ignored"; fi

echo "── ordinary work is not disturbed"
d=$(new_repo); cd "$d"
echo 'export const x = 1;' > apps/api/src/fine.ts && git add -A
b=$(git rev-parse HEAD)
if commits_after "$b" "ordinary"; then ok "ordinary code commit → allowed"; else bad "ordinary code commit → SHOULD BE ALLOWED"; fi

echo "── credential patterns outside env files"
if command -v gitleaks >/dev/null 2>&1; then
  d=$(new_repo); cd "$d"
  printf 'export const k = "sk_live_%s";\n' "$(LC_ALL=C tr -dc 'a-zA-Z0-9' </dev/urandom | head -c 32)" > apps/api/src/leak.ts
  git add -A; b=$(git rev-parse HEAD)
  if commits_after "$b" "key in ts"; then bad "sk_live key in a .ts file → SHOULD BE BLOCKED"; else ok "sk_live key in a .ts file → blocked"; fi
else
  skip "gitleaks not installed — credential-pattern case (CI covers it)"
fi

echo "── dotenvx actually encrypts (round trip)"
if [ -n "$DOTENVX" ]; then
  d="$WORK/dx$RANDOM"; mkdir -p "$d" && cd "$d"
  printf 'API_TOKEN=super-secret-value-123\nPLAIN=hello\n' > .env.rt
  "$DOTENVX" encrypt --no-armor --no-native -f .env.rt >/dev/null 2>&1
  enc=$(grep -cE '^[A-Z_]+="?encrypted:' .env.rt)
  pub=$(grep -c '^DOTENV_PUBLIC_KEY' .env.rt)
  if [ "$enc" -eq 2 ] && [ "$pub" -eq 1 ]; then ok "encrypt: both values became ciphertext under a public key"
  else bad "encrypt: expected 2 ciphertext values + 1 public key, got $enc/$pub"; fi
  if grep -q 'super-secret-value-123' .env.rt; then bad "encrypt: the plaintext SURVIVED in the file"; else ok "encrypt: plaintext is gone from the file"; fi
  back=$("$DOTENVX" get API_TOKEN --no-armor --no-native -fk .env.keys -f .env.rt 2>/dev/null)
  if [ "$back" = "super-secret-value-123" ]; then ok "decrypt: round-trips to the original value"
  else bad "decrypt: got '$back'"; fi
  # The key file is the one thing that must never be committable.
  cd "$ROOT"
  if git check-ignore -q apps/api/.env.keys; then ok ".env.keys is gitignored"; else bad ".env.keys is NOT gitignored"; fi
else
  skip "dotenvx not installed (cd apps/api && bun install) — round-trip case"
fi

echo
echo "secret-gate: $pass passed, $fail failed, $skip skipped"
[ "$fail" -eq 0 ]
