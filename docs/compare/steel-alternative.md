---
title: "Steel alternative for agent browsers"
sidebarTitle: vs Steel
description: "Compare Steel and Platinum cloud browsers for AI agents: session length, saved profiles, live handoff, self-hosting and list prices."
---

Platinum is a Steel alternative for AI agents that run long tasks in a cloud Chromium. Each Platinum browser runs in its own microVM, keeps its profile on disk, and has no session limit unless you set one.

Steel suits you if you want an Apache-2.0 browser runtime in one container. Pick by task length and by where the browser must run.

## Compare Platinum and Steel

Steel facts come from Steel's own pages, checked December 2026. Platinum facts link the Platinum page that states them.

| | Platinum | Steel |
|---|---|---|
| What runs | A cloud Chromium in its own [microVM](/docs/browsers) | Isolated cloud browser sessions ([home](https://steel.dev/), checked December 2026) |
| Connect | A CDP URL for Playwright, Puppeteer or any [CDP client](/docs/browsers#connect-to-a-browser) | Playwright and Puppeteer over the session's WebSocket URL ([Playwright guide](https://steel.dev/docs/integrations/playwright.md), checked December 2026) |
| Longest session | None by default; an optional [cap of 1 to 10080 minutes](/docs/browsers-manage#cap-how-long-a-browser-runs) | 15 minutes on Launch, 1 hour on Scale, up to 24 hours on Enterprise ([pricing](https://steel.dev/pricing), checked December 2026) |
| Stay signed in | [Profiles](/docs/browsers-profiles) save on demand or on every stop; full profiles keep versions you can roll back | A profile saves when the session is released; the last release wins ([profiles](https://steel.dev/docs/logins/stay-signed-in), checked December 2026) |
| Sign in without exposing a password | [Saved logins](/docs/browsers-profiles#sign-in-with-a-saved-login), enabled per organization | Credentials fill the form and are never returned to your code ([profiles](https://steel.dev/docs/logins/stay-signed-in), checked December 2026) |
| Watch and step in | [Live links](/docs/browsers-manage#share-a-live-view) in `view`, `control` or `drive` mode, and a [handoff](/docs/browsers-manage#hand-off-to-a-person) to a person | A live view you can embed, interactive or view-only ([embed guide](https://steel.dev/docs/observability/embed-a-live-browser), checked December 2026) |
| Recordings | The agent's tab as an [MP4](/docs/browsers-recordings) | Live view, recordings and agent traces ([home](https://steel.dev/), checked December 2026) |
| Self-host | The [whole platform](/docs/self-hosting) on KVM machines you control, under the Elastic License 2.0 | The browser runtime under Apache-2.0, run with Docker ([steel-browser](https://github.com/steel-dev/steel-browser), checked December 2026) |

## Compare list prices

Prices are USD list rates. Steel adds a plan fee of $0 on Launch and $250 a month on Scale ([pricing](https://steel.dev/pricing), checked December 2026).

| Meter | Platinum | Steel Launch | Steel Scale |
|---|---|---|---|
| Browser time | $0.0864 per running hour for [2 vCPU and 2 GiB](/docs/browsers#limits), plus disk | $0.10 per hour ([pricing](https://steel.dev/pricing), checked December 2026) | $0.08 per hour ([pricing](https://steel.dev/pricing), checked December 2026) |
| Residential proxy | [$8 per GiB](/docs/billing), both directions | $10 per GB ([pricing](https://steel.dev/pricing), checked December 2026) | $6 per GB ([pricing](https://steel.dev/pricing), checked December 2026) |
| CAPTCHA solves | [$0.80 to $3 per 1,000 that work](/docs/browsers-captcha#what-it-costs), by type | $3 per 1,000 ([pricing](https://steel.dev/pricing), checked December 2026) | $1 per 1,000 ([pricing](https://steel.dev/pricing), checked December 2026) |
| To start | [Buy credit from $5](/docs/billing#add-credits) | $30 of credit, once ([pricing](https://steel.dev/pricing), checked December 2026) | $100 of credit a month ([pricing](https://steel.dev/pricing), checked December 2026) |

Platinum's browser rate is its [sandbox rate](/docs/billing) for the browser's fixed size. A paused browser bills only its 10 GB disk. Platinum's CAPTCHA solving is enabled per organization, and a failed solve costs nothing.

## Pick Platinum for long, supervised tasks

A Platinum browser keeps running until you pause or delete it. Set an [idle timeout](/docs/browsers-manage#set-an-idle-timeout) to pause it when no client talks to it. Its profile and its [downloads](/docs/browsers-files) survive a pause. Open tabs may not.

Give an agent the browser with [restricted CDP](/docs/browsers#restricted-cdp). The agent drives every page but cannot read cookies or stored data through CDP. When a page needs a 2FA code, start a [handoff](/docs/browsers-manage#hand-off-to-a-person) and let a person finish it.

Platinum browsers share one API with [sandboxes](/docs/sandboxes) and [volumes](/docs/volumes). An agent can run code in a sandbox and browse in a browser under one API key.

## Keep your Playwright code

Your Playwright code stays the same after the connect call. Create a Platinum browser and connect to its `cdp_url`.

```ts
import { Platinum } from "@platinum-dev/sdk";
import { chromium } from "playwright";

const client = new Platinum({ url: process.env.PT_API_URL, token: process.env.PT_TOKEN });
const browser = await client.browsers.create({ name: "quickstart" });

const pw = await chromium.connectOverCDP(browser.cdp_url);
const context = pw.contexts()[0] ?? (await pw.newContext());
const page = await context.newPage();
await page.goto("https://example.com");
await pw.close();

await client.browsers.delete(browser.id);
```
```python
import os
from platinum import Platinum
from playwright.sync_api import sync_playwright

client = Platinum(token=os.environ["PT_TOKEN"], api_url=os.environ["PT_API_URL"])
browser = client.browsers.create(name="quickstart")

with sync_playwright() as p:
    pw = p.chromium.connect_over_cdp(browser["cdp_url"])
    context = pw.contexts[0] if pw.contexts else pw.new_context()
    page = context.new_page()
    page.goto("https://example.com")
    pw.close()

client.browsers.delete(browser["id"])
```
```bash
# Prints only the CDP URL. Connect any CDP client to it.
CDP_URL=$(pt browser create --name quickstart)
pt browser rm brw_01...
```
```curl
curl -X POST "$PT_API_URL/v1/browsers" -H "Authorization: Bearer $PT_TOKEN" \
  -H "Content-Type: application/json" -d '{"name": "quickstart"}'
# The answer carries "id" and "cdp_url". Connect any CDP client to the cdp_url.
curl -X DELETE "$PT_API_URL/v1/browsers/$BROWSER_ID" -H "Authorization: Bearer $PT_TOKEN"
```

Reuse the first context to keep the profile's cookies. `pw.close()` only disconnects, so delete or pause the browser to stop billing.

## When to pick Steel

Pick Steel when you want to run the browser runtime yourself under Apache-2.0. Its [steel-browser](https://github.com/steel-dev/steel-browser) image starts with one `docker run` and also deploys to Railway or Render (checked December 2026). Platinum self-hosts too, but it installs a control plane and KVM hosts.

Pick Steel when your agent also needs page scrapes as an API call. Steel lists a `/scrape` endpoint at $5 per 1,000 calls ([pricing](https://steel.dev/pricing), checked December 2026). Platinum has no scrape endpoint. Your code loads the page itself.

Steel's Scale plan lists a lower browser-hour rate and lower CAPTCHA price than its Launch plan, plus dedicated IPs at $5 each ([pricing](https://steel.dev/pricing), checked December 2026). Compare those against your monthly volume before you choose.

## Related reading

- [Cloud browsers for AI agents compared](/docs/compare/agent-browsers): Steel beside Browserbase, Hyperbrowser and Kernel.
- [Saved profiles](/docs/browsers-profiles): sign in once and start later browsers signed in.
- [Solve CAPTCHAs](/docs/browsers-captcha): what a solve costs and when it is skipped.
