#!/usr/bin/env bash
# Enable the repo's local secret gate. Run once per clone:
#
#   bash infra/install-git-hooks.sh
#
# Points core.hooksPath at the TRACKED .githooks/ directory, so the hook is
# versioned with the repo and everyone gets the same one — unlike .git/hooks,
# which git never shares and which is why "we have gitleaks" meant nothing on
# the laptop where apps/api/.env.uitest was committed on 2026-07-25.
#
# Idempotent. Undo with: git config --unset core.hooksPath
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

git config core.hooksPath .githooks
chmod +x .githooks/* 2>/dev/null || true
echo "✓ core.hooksPath = .githooks (pre-commit gate active)"

# Report what the gate can actually enforce on THIS machine, rather than
# implying full cover: the .env file policy needs dotenvx, the value-pattern
# scan needs gitleaks. Missing either degrades the hook, it does not disable it.
if [ -x "$ROOT/apps/api/node_modules/.bin/dotenvx" ] || command -v dotenvx >/dev/null 2>&1; then
  echo "✓ dotenvx found — unencrypted .env files will be BLOCKED"
else
  echo "· dotenvx missing — run: (cd apps/api && bun install)"
fi
if command -v gitleaks >/dev/null 2>&1; then
  echo "✓ gitleaks found — credential patterns in the staged diff will be BLOCKED"
else
  echo "· gitleaks missing — run: brew install gitleaks   (CI still scans; this is the local fast fail)"
fi
