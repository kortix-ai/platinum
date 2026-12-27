---
icon: GearFine
title: Optional features
description: Turn on browsers, runners, GPUs, apps and agents on your own install, and see what each one needs.
---

A new install runs sandboxes, templates, snapshots, volumes and preview URLs. This page lists what is off until you set it up, and how to turn it on.

## See what each feature needs

| Feature | Out of the box | What it needs |
|---|---|---|
| [Browsers](../browsers.md) | Off | [One setting](#turn-on-browsers) |
| CAPTCHA solving in browsers | Off | Your own solver account, and a grant per organization |
| [Residential proxy](../residential-proxy.md) | Off | Your own proxy provider account |
| [Runners](../runners.md) | Off | [Your own GitHub App](#connect-runners-to-github) and the runner images |
| GPU sandboxes | Off | [A host with a GPU](#add-a-gpu-host), and a grant per organization |
| Apps | Off, experimental | [A setting and a grant](#turn-on-apps-and-agents) |
| [Agents](../agents.md) | Off, experimental | [A setting](#turn-on-apps-and-agents) |
| [Inference](../inference.md) | No model is connected | An OpenAI-compatible server of your own |
| Email | Logged, not sent | [A provider](configuration.md#send-email) |

The commands below run on the control plane. Set these first:

```bash
# in /opt/platinum-control-plane/infra/compose
ADMIN_TOKEN=$(sudo grep '^ADMIN_TOKEN=' .env | cut -d= -f2)
API=https://api.example.com
```

Some features are granted to one organization at a time. List the ids, then set `ORG_ID`:

```bash
curl -s -H "Authorization: Bearer $ADMIN_TOKEN" $API/internal/admin/orgs/search | jq -r '.[] | .id + "  " + .name'
```

## Turn on browsers

Turn browsers on for every organization:

```bash
curl -s -X PUT $API/internal/admin/config/flags.browsers_enabled \
  -H "Authorization: Bearer $ADMIN_TOKEN" -H 'content-type: application/json' -d '{"value":true}'
```

The control plane then builds the browser template on one of your hosts. Creates work once that build is done.

To solve CAPTCHAs, set `PT_CAPTCHA_SOLVER_KEY` and `PT_CAPTCHA_SOLVER_URL` in `.env`, run `docker compose up -d`, and grant the organization `captchaSolving`:

```bash
curl -s -X PATCH $API/internal/admin/org-overrides/$ORG_ID \
  -H "Authorization: Bearer $ADMIN_TOKEN" -H 'content-type: application/json' \
  -d '{"set":{"captchaSolving":true}}'
```

## Connect runners to GitHub

Runners need a GitHub App that you create, because GitHub sends job events to its webhook. Set the webhook URL to `https://api.example.com/v1/runners/webhook/github`. Then set the App's values in `.env` and run `docker compose up -d`:

| Setting | Value |
|---|---|
| `RUNNERS_GITHUB_APP_ID` | The App's id |
| `RUNNERS_GITHUB_APP_SLUG` | The name in `github.com/apps/<slug>` |
| `RUNNERS_GITHUB_APP_PRIVATE_KEY` | The App's private key, in PEM |
| `RUNNERS_GITHUB_APP_CLIENT_ID`, `RUNNERS_GITHUB_APP_CLIENT_SECRET` | The App's OAuth client |
| `RUNNERS_GITHUB_APP_WEBHOOK_SECRET` | The webhook secret you chose |

Build the runner images once, from a checkout of the repository with [Bun](https://bun.sh) installed:

```bash
cd apps/api && bun install
PT_API_URL=$API PT_ADMIN_TOKEN=$ADMIN_TOKEN bun scripts/runner-images.ts
```

## Add a GPU host

Mint the host's install command with `gpu` set, then run it on the machine as [Sandbox hosts](sandbox-hosts.md#run-the-installer) describes:

```bash
curl -s -X POST $API/v1/admin/hosts/bootstrap-tokens \
  -H "Authorization: Bearer $ADMIN_TOKEN" -H 'content-type: application/json' \
  -d '{"label":"gpu-1","region":"eu-west","gpu":true}'
```

The installer hands the GPUs to sandboxes, so the host itself can no longer use them. Then grant the organization:

```bash
curl -s -X POST $API/internal/admin/orgs/$ORG_ID/gpu-enabled \
  -H "Authorization: Bearer $ADMIN_TOKEN" -H 'content-type: application/json' -d '{"enabled":true}'
```

## Turn on apps and agents

Both are experimental. Agents need one setting:

```bash
curl -s -X PUT $API/internal/admin/config/flags.agents_enabled \
  -H "Authorization: Bearer $ADMIN_TOKEN" -H 'content-type: application/json' -d '{"value":true}'
```

Apps need `flags.apps_enabled`, set the same way, and a grant for each organization:

```bash
curl -s -X PATCH $API/internal/admin/org-overrides/$ORG_ID \
  -H "Authorization: Bearer $ADMIN_TOKEN" -H 'content-type: application/json' -d '{"set":{"apps":true}}'
```

## Connect a model server

Set `PT_INFERENCE_UPSTREAM_URL` to an OpenAI-compatible server, and `PT_INFERENCE_UPSTREAM_TOKEN` to its key, in `.env`. Run `docker compose up -d`. Requests to `/v1/inference` that name no built-in model go to that server.
