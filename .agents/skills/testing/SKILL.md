---
name: testing
description: "Select and run Platinum CI-equivalent tests with pinned Bun/Go, plus honest Development proof."
---

# Testing Platinum

Read the changed path end to end and its failing test before fixing it. Start targeted,
then run the commands for affected jobs in `.github/workflows/tests.yml` and `quality.yml`.
`python3 infra/ci/test_lanes.py diff --suite tests --base origin/main` shows path lanes
(for committed changes). Guards read the whole tree; do not assume docs skip them.

Current pins (re-read workflows and module files before each task):
- API/edge: Bun 1.4.2; API unit/integration lanes run via apps/api/scripts/test-files.sh,
  with migrated Postgres for integration. Copy the job's DB setup and environment.
- Guards, web and package tests: Bun 1.3.14. Managed harness:
  `BUN=$("$PDEV" bun 1.3.14)`; `"$BUN" test infra/ci` (use 1.4.2 for API/edge).
- TypeScript API/edge: in each touched app `bun install && bunx tsc --noEmit`;
  API typecheck uses `NODE_OPTIONS=--max-old-space-size=4096`.
- Web: `bun run lint && bun run typecheck`; tests use node:test, never bun:test.
  Run the web-unit job's actual build/test command.
- Go: `go test ./...` and `go vet ./...` in touched modules; `gofmt -l .` must be empty.
  Modules declare Go 1.26.0; host-agent, invm-agent and pt-ka pin toolchain go1.26.10.
  Use `go-version-file` as CI does, not a guessed system version. Follow the runbook's
  host-agent isolation and race-test rules; never stop a live host agent for tests.
- Shell under infra: `bash infra/test/<name>.test.sh`; guards discover all suites
  except secret-gate (separate secret-scan job). New shell: `bash -n` and shellcheck.
- Evidence: `python3 -m unittest discover -s evidence -p '*_test.py'` and
  `python3 evidence/check.py`; feature PRs also `--pr <pr> --git`.

Update journeys through existing `.opencode/skills/platinum-flow-testing/SKILL.md`;
read tests/README.md. Never create a competing cross-cutting test runner.
Schema migrations are offline-generated (CONTRIBUTING.md and repository instructions);
never hand-edit migration metadata, use db:migrate, never db:push.

For user-visible changes prove the flow on Dev (`https://api-dev.platinum.dev`) through
`$PDEV api`, then read back the result. Create only `pdev-<topic>-...` resources, cpu 1,
ram_mb 512 where possible. Delete only resources created in this run. Never stop/delete
social-* or oracle-backups. Keep request/response proof sanitized, record media via
create-pr. Report exact commands and observed output; skipped is not passed.
