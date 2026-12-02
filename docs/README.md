# Platinum docs

Hardware-isolated sandboxes for AI agents — one microVM per sandbox.

This directory is the source of truth for the public docs site (`apps/web` syncs it into
`content/docs/` at build; `apps/web/docs-site-exclude.txt` lists the internal files that
never publish — this README included). Sidebar order lives in `meta.json`.

## Published pages

- **[Quickstart](quickstart.md)** — product intro + first sandbox
- **Sandboxes** — [sandboxes](sandboxes.md) · [snapshots](snapshots.md) · [regions](regions.md) · [networking](networking.md)
- **Inside a sandbox** — [exec](exec.md) · [processes](processes.md) · [filesystem](filesystem.md) · [terminal](terminal.md)
- **Templates & volumes** — [templates](templates.md) · [declarative-builder](declarative-builder.md) · [volumes](volumes.md)
- **Guides** — [code-interpreter](code-interpreter.md) · [docker](docker.md) · [claude-code](claude-code.md) · [codex](codex.md) · [dev-sandbox](dev-sandbox.md)
- **SDKs & tools** — [sdk/typescript](sdk/typescript.md) · [sdk/python](sdk/python.md) · [cli](cli.md) · [agents](agents.md)
- **Agent frameworks** — [sdk/adk](sdk/adk.md) · [sdk/deepagents](sdk/deepagents.md) · [sdk/mastra](sdk/mastra.md) · [sdk/openai-agents](sdk/openai-agents.md) · [sdk/pydantic-ai](sdk/pydantic-ai.md)
- **Organization** — [api-keys](api-keys.md) · [secrets](secrets.md) · [webhooks](webhooks.md) · [audit](audit.md) · [billing](billing.md) · [referrals](referrals.md)
- **More products** — [browsers](browsers.md) · [inference](inference.md)
- **Migrate** — [sdk/daytona](sdk/daytona.md) · [migrate-from-e2b](migrate-from-e2b.md) · [migrate-from-modal](migrate-from-modal.md)
- **Compare** — [compare/](compare/)
- **API reference** — generated at `/docs/api` from the live [OpenAPI spec](https://api.platinum.dev/openapi.json)

## Internal (excluded from the site)

`FEATURES.md`, `LIMITATIONS.md`, `POSITIONING.md`, `PERFORMANCE-PLAN.md`, `git.md`,
`host-disk-layout.md`, `observability-rollout.md`, `prod-*.md`, `rename-to-pt.md`,
`SCALEWAY-INTEGRATION.md`, `stateful-fork-snapshots.md`, this README.

## Self-host & operate

- **[Deploy](https://github.com/kortix-ai/platinum/blob/main/DEPLOY.md)** — bare-metal setup, split-box topology, mTLS, Caddy
- **[Security model](https://github.com/kortix-ai/platinum/blob/main/SECURITY.md)** — threat model + defence-in-depth posture

For LLM/agent context: **[GET /llms.txt](https://api.platinum.dev/llms.txt)** — single-file API summary tuned for LLM ingestion.
