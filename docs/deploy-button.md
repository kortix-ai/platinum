---
icon: RocketLaunch
title: Deploy to Platinum button
sidebarTitle: Deploy button
description: "Add a button to a GitHub README that runs the repository in the visitor's own Platinum account: one click, their keys, a private link."
---

The Deploy to Platinum button runs a public GitHub repository in the visitor's own Platinum account. The repository describes what to run in a `platinum.json` file. The visitor clicks the button, signs in, adds their keys, and gets a private link to the running app.

[![Deploy to Platinum](https://platinum.dev/button.svg)](https://platinum.dev/deploy?repo=kubet/kap)

## Add the button

1. Push an image of your app to a public registry, and pin its tag, such as `ghcr.io/acme/app:1.4.2`.
2. Add `platinum.json` to the root of the repository.
3. Add the badge to your README:

```md
[![Deploy to Platinum](https://platinum.dev/button.svg)](https://platinum.dev/deploy?repo=OWNER/NAME)
```

Open the link once yourself. The page shows the plan, or what is wrong with `platinum.json`.

| Link parameter | Value |
| --- | --- |
| `repo` | `owner/name` of a public GitHub repository. Required. |
| `ref` | A branch or a tag. Default: the default branch. A commit is refused, because GitHub serves a fork's commits under the upstream name. |
| `dir` | The folder that holds `platinum.json`, for a monorepo. Default: the root. |

## Write platinum.json

```json
{
  "name": "kap",
  "description": "One seed in, a small wiki out where every sentence links to its source.",
  "image": "ghcr.io/kubet/kap:0.10.1",
  "port": 8080,
  "sleep_after_minutes": 10,
  "secrets": [
    { "env": "OPENAI_API_KEY", "hosts": ["api.openai.com"], "description": "Your OpenAI API key." }
  ]
}
```

| Field | Required | What it does |
| --- | --- | --- |
| `image` | Yes | The image to run, pinned to a version tag or an `@sha256` digest. No tag, `latest` and other moving tags such as `main` or `stable` are refused. |
| `port` | Yes | The port the app serves HTTP on. It gets a private link. |
| `name` | No | The sandbox's name, before a random suffix. Default: the repository's name. |
| `description` | No | One line the deploy page shows, marked as the repository's words. |
| `command` | No | One line run at boot instead of the image's own command. |
| `cpu`, `ram_mb`, `disk_gb` | No | The sandbox size. Default: 1 vCPU, 1024 MiB, 4 GB. |
| `sleep_after_minutes` | No | Stop after this many minutes with no requests. `0` never stops. Default: 10. |
| `env` | No | Plain environment variables, `{"NAME": "value"}`. Never put a key here. |
| `secrets` | No | The keys the visitor adds. See [Ask for keys](#ask-for-keys). |
| `residential_proxy` | No | `country` and `bypass` hosts for a [residential IP](residential-proxy.md). It needs bought credit; without it, the app starts on a datacenter address. |

An unknown field is refused, so a typo shows up on the deploy page.

## Ask for keys

Each entry in `secrets` names an environment variable and the only hosts its value may reach.

| Key field | What it does |
| --- | --- |
| `env` | The variable name, at most 28 characters. Names the platform or the runtime depends on are refused: `PATH`, `HOME`, proxy and CA bundle variables, `PT_*` and `LD_*`. |
| `hosts` | Exact hostnames that receive the key. Wildcards are refused. |
| `description` | One line shown next to the field. |
| `optional` | `true` lets the visitor leave it blank. |

The key is stored as a [secret in placeholder mode](secrets.md#use-placeholder-mode). The app's variable holds a placeholder, and the egress proxy adds the real key only to requests to `hosts`. The real key never enters the sandbox.

## Deploy from the page

1. The page shows the repository, the commit, the image, the size, the cost, and each key with its hosts.
2. Sign in or create an account. The page returns after sign-in.
3. Paste each key and click **Deploy**.
4. Open the private link. Anyone who has it can open the app, so keep it private.

The first deploy of an image builds it in your account, in 1 to 3 minutes. Later deploys of the same image start in seconds. The sandbox sleeps after `sleep_after_minutes`, and opening the link wakes it.

## Deploy from a terminal or an agent

`pt deploy` reads the same plan, asks for each key without showing it, and asks before it starts anything.

```ts
// No SDK method for a deploy: run `pt deploy`, or read the plan and send its requests.
const plan = await (await fetch("https://api.platinum.dev/v1/deploy/plan?repo=kubet/kap")).json();
console.log(plan.sandbox, plan.secrets);
```
```python
# No SDK method for a deploy: run `pt deploy`, or read the plan and send its requests.
import requests
plan = requests.get("https://api.platinum.dev/v1/deploy/plan", params={"repo": "kubet/kap"}).json()
print(plan["sandbox"], plan["secrets"])
```
```bash
pt deploy kubet/kap
# Without a terminal: name each key that pt deploy may read from the environment.
OPENAI_API_KEY=sk-… pt deploy kubet/kap --key OPENAI_API_KEY --yes
```
```curl
curl "https://api.platinum.dev/v1/deploy/plan?repo=kubet/kap"
```

`pt deploy` reads only the variables you name with `--key`. It never reads one because `platinum.json` names it.

For an agent, the deploy page has a **Copy** button with one sentence: "Set this up for me:" and the link. The page tells the agent to show you each key's hosts, the size and the cost, and to ask you for each key.

## Read the plan

`GET /v1/deploy/plan` needs no API key. It reads `platinum.json` at the commit the ref points to, and answers what a deploy sends.

| Plan field | What it holds |
| --- | --- |
| `commit` | The commit the plan was read at. |
| `sandbox` | The body of `POST /v1/sandboxes`, without `name` and `secrets`. |
| `secrets` | Each key: `env`, `hosts`, `description`, `optional`. |
| `expose` | The body of `POST /v1/sandboxes/{id}/expose`: the port, private, for one year. |
| `estimate` | `running_usd_per_hour` and `asleep_usd_per_month`, at list prices. |

| Error code | Status | Fix |
| --- | --- | --- |
| `invalid_repo` | 400 | Use `owner/name`, and a branch or a tag. |
| `repo_not_found` | 400 | The repository is private or does not exist. |
| `ref_not_found` | 400 | No branch or tag of that name. |
| `manifest_missing` | 404 | Add `platinum.json`, or pass `dir`. |
| `manifest_invalid` | 422 | Fix what `issues` lists. |
| `rate_limited` | 429 | Wait a minute. Reads of GitHub are limited per address. |
| `github_unreachable` | 502 | GitHub did not answer. Try again. |
| `busy` | 503 | Too many plans are being read at once. Try again in a few seconds. |

## Limits

- The repository must be public, and the image must be in a public registry.
- The repository must publish an image. A build from its Dockerfile is not supported yet.
- Each account builds its own copy of the image on its first deploy.
