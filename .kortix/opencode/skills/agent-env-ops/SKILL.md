---
name: agent-env-ops
description: "Operate the agent1 lane — deploy agent-env/main to agent1-cp, manage the .env.agent1 profile, run smoke checks, read logs/metrics/alerts, provision or repair agent1 hosts. Load for any deploy, env, DNS, host, or observability operation on the agent-env lane."
---

# agent-env-ops — operating the agent1 lane

The agent1 lane is a full production-parallel Platinum cell: control plane
`agent1-cp` (`api-agent1.platinum.dev`), sandbox hosts under
`*.sbx-agent1.platinum.dev`, own Postgres, own S3 namespace, own Scaleway
project, own dotenvx keypair. You hold credentials for THIS lane only.

## Deploy

Branch `agent-env/main` deploys to the lane (same machinery as the other
lanes — blue-green, health-gated, auto-rollback):

```sh
infra/deploy-bundle.sh agent1-cp          # full: build binaries + render env + swap
PT_NO_BUILD=1 infra/deploy-bundle.sh agent1-cp   # CP-only redeploy
```

After any deploy, prove it: `/health`, `x-platinum-version` == the SHA you
shipped, then `bun agentenv/run-verify.ts --lane agent1 --suite smoke`.

## Env profile

`apps/api/.env.agent1` is dotenvx ciphertext, committed. Never plaintext.

```sh
cd apps/api
bun run env:check                    # all profiles decrypt, isolation holds
bash ../infra/env.sh ls agent1       # key names
bash ../infra/env.sh set agent1 KEY VALUE   # then commit ciphertext + redeploy
bash ../infra/env.sh diff agent1     # profile vs live box (names only)
```

The private key `DOTENV_PRIVATE_KEY_AGENT1` reaches you via the Kortix
Secrets Manager — never write it to disk outside `apps/api/.env.keys`,
never print it.

## Observe

- `curl -fsS https://api-agent1.platinum.dev/health` — liveness
- `/metrics` (admin-gated) — Prometheus text: capacity, rate-limit denials
- `ssh agent1-cp 'journalctl -u platinum-control-plane@* -n 200'` — CP logs
- `ssh agent1-cp 'systemctl status platinum-alert-cron.timer'` + alert-cron
  output — stuck_provisioning / host_silent / queue_backlog / failed_commands
- `bun apps/api/scripts/stability-report.ts` on the CP — SLI classification
- Sandbox host: `ssh <agent1-host> 'journalctl -u platinum-host-agent -n 200'`

## Provision / repair hosts

New sandbox host into the lane (Scaleway creds are lane-scoped):

```sh
infra/scripts/providers/scaleway.sh   # provider contract: JSON on last stdout line
# then the printed host-install one-liner (fetched through the agent1 CP)
```

Repair: `infra/restart-edge-proxy.sh`, `infra/cleanup-orphans.sh`, host
re-register via `host-install.sh` — all pointed at agent1 hosts only.

## Hard rules

- SSH config in the harness sandbox knows ONLY `agent1-cp` and agent1
  hosts. If a command wants `pt-cp`, `dev-cp`, `staging-cp`, `pt-h1` — stop:
  wrong lane; parameterize the script instead.
- Migrations on the lane follow the same expand-only contract as prod
  (`docs/env-management.md`, `apps/api/src/db/migrate.ts`); the lane exists
  to prove migrations safe, not to skip the rules.
- Promotion of lane-proven fixes to `main` happens by humans from your
  cycle-log proposals; the lane itself only ever consumes `agent-env/main`.
