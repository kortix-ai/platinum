---
title: "Hyperbrowser alternative for agent browsers"
sidebarTitle: vs Hyperbrowser
description: "Compare Hyperbrowser and Platinum cloud browsers for AI agents: session length, saved profiles, live takeover, self-hosting and list prices."
---

Platinum is a Hyperbrowser alternative for AI agents that drive a cloud Chromium over CDP. Each Platinum browser runs in its own microVM, keeps its profile on disk, and has no session limit unless you set one.

Hyperbrowser suits you if you want hosted agents and a web data API beside your browsers. Pick by how much of the agent you want the vendor to run.

## Compare Platinum and Hyperbrowser

Hyperbrowser facts come from Hyperbrowser's own pages, checked December 2026. Platinum facts link the Platinum page that states them.

| | Platinum | Hyperbrowser |
|---|---|---|
| What runs | A cloud Chromium in its own [microVM](/docs/browsers) | Isolated browser instances in the cloud ([sessions](https://www.hyperbrowser.ai/docs/sessions/overview), checked December 2026) |
| Connect | Playwright, Puppeteer or any [CDP client](/docs/browsers#connect-to-a-browser) | A WebSocket endpoint for Playwright, Puppeteer or any CDP tool ([sessions](https://www.hyperbrowser.ai/docs/sessions/overview), checked December 2026) |
| Longest session | None by default; an optional [cap of 1 to 10080 minutes](/docs/browsers-manage#cap-how-long-a-browser-runs) | A timeout of 1 to 720 minutes ([sessions](https://www.hyperbrowser.ai/docs/sessions/overview), checked December 2026) |
| Stay signed in | [Profiles](/docs/browsers-profiles) save on demand or on every stop; full profiles keep versions you can roll back | Profiles snapshot the user data directory and save with `persistChanges` ([profiles](https://www.hyperbrowser.ai/docs/sessions/profiles), checked December 2026) |
| Watch and step in | [Live links](/docs/browsers-manage#share-a-live-view) in `view`, `control` or `drive` mode, and a [handoff](/docs/browsers-manage#hand-off-to-a-person) to a person | A live URL for each session ([sessions](https://www.hyperbrowser.ai/docs/sessions/overview), checked December 2026) |
| Recordings | The agent's tab as an [MP4](/docs/browsers-recordings) | Session recordings to replay a run ([home](https://www.hyperbrowser.ai/), checked December 2026) |
| Hosted agents | Your agent runs in your process; [browser-use](/docs/frameworks/browser-use) and [agent-browser](/docs/browsers-agent-browser) connect to the browser | HyperAgent, Browser Use or computer-use models in a managed browser ([home](https://www.hyperbrowser.ai/), checked December 2026) |
| Self-host | The [whole platform](/docs/self-hosting) on KVM machines you control | Not documented on its [home page](https://www.hyperbrowser.ai/) (checked December 2026) |

## Compare list prices

Prices are USD list rates. Hyperbrowser sells monthly credit: $0 on Free, $30 on Startup and $100 on Scale ([pricing](https://www.hyperbrowser.ai/pricing), checked December 2026).

| Meter | Platinum | Hyperbrowser |
|---|---|---|
| Browser time | $0.0864 per running hour for [2 vCPU and 2 GiB](/docs/browsers#limits), plus disk | $0.10 per hour ([pricing](https://www.hyperbrowser.ai/pricing), checked December 2026) |
| Residential proxy | [$8 per GiB](/docs/billing), both directions | $10 per GB ([pricing](https://www.hyperbrowser.ai/pricing), checked December 2026) |
| CAPTCHA solving | [$0.0008 to $0.003 per solve that works](/docs/browsers-captcha#what-it-costs), enabled per organization | Automatic from Startup up ([pricing](https://www.hyperbrowser.ai/pricing), checked December 2026) |
| Concurrent browsers | Set by your [tier's sandbox pool](/docs/billing#sandbox-limits) | 1 on Free, 25 on Startup, 100 on Scale ([pricing](https://www.hyperbrowser.ai/pricing), checked December 2026) |
| To start | [Buy credit from $5](/docs/billing#add-credits) | 5,000 credits, worth $5 ([pricing](https://www.hyperbrowser.ai/pricing), checked December 2026) |

Platinum's browser rate is its [sandbox rate](/docs/billing) for the browser's fixed size. A paused browser bills only its 10 GB disk.

## Pick Platinum for long, supervised tasks

A Platinum browser keeps running until you pause or delete it. An agent can work in it for days without a new session. Set an [idle timeout](/docs/browsers-manage#set-an-idle-timeout) to pause it when no client talks to it. Its profile and [downloads](/docs/browsers-files) survive a pause; open tabs may not.

Give an agent the browser with [restricted CDP](/docs/browsers#restricted-cdp). The agent drives every page but cannot read cookies or stored data through CDP. When a page needs a 2FA code, start a [handoff](/docs/browsers-manage#hand-off-to-a-person) and let a person finish it.

Browsers, [sandboxes](/docs/sandboxes) and [volumes](/docs/volumes) share one API and one bill. You can run the same platform yourself with [self-hosting](/docs/self-hosting).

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

Reuse the first context to keep the profile's cookies. Hyperbrowser gives the same advice for its profiles ([profiles](https://www.hyperbrowser.ai/docs/sessions/profiles), checked December 2026).

## When to pick Hyperbrowser

Pick Hyperbrowser when you want the vendor to run the agent loop as well as the browser. Its [home page](https://www.hyperbrowser.ai/) lists HyperAgent, Browser Use and computer-use models in a managed browser (checked December 2026). On Platinum, the agent runs in your own process.

Pick Hyperbrowser when your agent also fetches, crawls or searches the web through an API. Its [web APIs](https://www.hyperbrowser.ai/web-apis) return Markdown, HTML, screenshots or JSON (checked December 2026). Platinum has no fetch or crawl endpoint.

Pick Hyperbrowser when a fixed monthly credit pack and one browser-hour rate suit your budget. Its plans bundle CAPTCHA solving and residential proxies from Startup up ([pricing](https://www.hyperbrowser.ai/pricing), checked December 2026).

## Related reading

- [Cloud browsers for AI agents compared](/docs/compare/agent-browsers): Hyperbrowser beside Browserbase, Kernel and Steel.
- [browser-use](/docs/frameworks/browser-use): run a browser-use agent on a Platinum browser.
- [Saved profiles](/docs/browsers-profiles): sign in once and start later browsers signed in.
