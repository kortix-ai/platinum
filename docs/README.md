# Platinum docs

Hardware-isolated sandboxes for AI agents — one microVM per sandbox.

This directory is the source of truth for the public docs site (`apps/web` syncs it into
`content/docs/` at build; `apps/web/docs-site-exclude.txt` lists the internal files that
never publish — this README included). Sidebar order lives in `meta.json`.

## Published pages

- **[Quickstart](quickstart.md)** — product intro + first sandbox
- **Sandboxes** — [sandboxes](sandboxes.md) · [templates](templates.md) · [declarative-builder](declarative-builder.md) · [snapshots](snapshots.md) · [regions](regions.md) · [networking](networking.md)
- **Work inside** — [exec](exec.md) · [processes](processes.md) · [filesystem](filesystem.md) · [terminal](terminal.md)
- **Platform** — [volumes](volumes.md) · [webhooks](webhooks.md) · [billing](billing.md) · [audit](audit.md) · [secrets](secrets.md) · [api-keys](api-keys.md)
- **Clients** — [sdk/typescript](sdk/typescript.md) · [sdk/python](sdk/python.md) · [cli](cli.md) · [agents](agents.md)
- **API reference** — generated at `/docs/api` from the live [OpenAPI spec](https://api.platinum.dev/openapi.json)

## Internal (excluded from the site)

`FEATURES.md`, `LIMITATIONS.md`, `POSITIONING.md`, `PERFORMANCE-PLAN.md`, `git.md`,
`host-disk-layout.md`, `observability-rollout.md`, `prod-*.md`, `rename-to-pt.md`,
`SCALEWAY-INTEGRATION.md`, `stateful-fork-snapshots.md`, this README.

## Self-host & operate

- **[Deploy](https://github.com/kortix-ai/platinum/blob/main/DEPLOY.md)** — bare-metal setup, split-box topology, mTLS, Caddy
- **[Security model](https://github.com/kortix-ai/platinum/blob/main/SECURITY.md)** — threat model + defence-in-depth posture

For LLM/agent context: **[GET /llms.txt](https://api.platinum.dev/llms.txt)** — single-file API summary tuned for LLM ingestion.
