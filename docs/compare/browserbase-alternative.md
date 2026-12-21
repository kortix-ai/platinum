---
title: "Browserbase alternative for agent browsers"
sidebarTitle: vs Browserbase
description: "Compare Browserbase and Platinum cloud browsers for AI agents: isolation, session length, saved logins, live takeover, self-hosting and list prices."
---

Platinum is a Browserbase alternative for AI agents that drive a cloud Chromium over CDP. Each Platinum browser runs in its own microVM, stays up after your client disconnects, and has no session limit unless you set one.

Browserbase suits you if you drive browsers from Selenium or Stagehand. Pick by the client you run and by how long a task lasts.

## Compare Platinum and Browserbase

Browserbase facts come from Browserbase's own pages, checked December 2026. Platinum facts link the Platinum page that states them.

| | Platinum | Browserbase |
|---|---|---|
| What runs | A cloud Chromium in its own [microVM](/docs/browsers) | A dedicated VM per browser on its own subnet, destroyed after the session ([browsers](https://www.browserbase.com/browsers), checked December 2026) |
| Connect | Playwright, Puppeteer or any [CDP client](/docs/browsers#connect-to-a-browser) | Stagehand, Playwright, Puppeteer, Selenium or any CDP client ([browsers](https://www.browserbase.com/browsers), checked December 2026) |
| Longest session | None by default; an optional [cap of 1 to 10080 minutes](/docs/browsers-manage#cap-how-long-a-browser-runs) | Up to 6 hours ([browsers](https://www.browserbase.com/browsers)); 15 minutes on Free ([pricing](https://www.browserbase.com/pricing)) (checked December 2026) |
| After a disconnect | The browser [keeps running](/docs/browsers#quickstart) until you pause or delete it | Keep Alive keeps a session available ([browsers](https://www.browserbase.com/browsers), checked December 2026) |
| Stay signed in | [Profiles](/docs/browsers-profiles): storage state or the whole profile directory, with versions you can roll back | Contexts keep the Chromium user data directory, encrypted at rest ([contexts](https://docs.browserbase.com/features/contexts), checked December 2026) |
| Watch and step in | [Live links](/docs/browsers-manage#share-a-live-view) in `view`, `control` or `drive` mode, and a [handoff](/docs/browsers-manage#hand-off-to-a-person) to a person | Live View on every session ([browsers](https://www.browserbase.com/browsers), checked December 2026) |
| Recordings | The agent's tab as an [MP4](/docs/browsers-recordings) | Replay of up to 10 tabs as HLS or MP4, and a CDP logs API ([browsers](https://www.browserbase.com/browsers), checked December 2026) |
| Regions | [EU West, and US East](/docs/regions) when enabled for your organization | US West, US East, EU Central and Asia Pacific ([browsers](https://www.browserbase.com/browsers), checked December 2026) |
| Self-host | The [whole platform](/docs/self-hosting) on KVM machines you control | Not documented on its [browsers page](https://www.browserbase.com/browsers) (checked December 2026) |

## Compare list prices

Prices are USD list rates. Browserbase charges a plan fee and includes browser hours in it.

| Meter | Platinum | Browserbase Developer | Browserbase Startup |
|---|---|---|---|
| Plan fee | None; [prepaid credit](/docs/billing#add-credits) from $5 | $20 a month with 100 browser hours ([pricing](https://www.browserbase.com/pricing), checked December 2026) | $99 a month with 500 browser hours ([pricing](https://www.browserbase.com/pricing), checked December 2026) |
| Browser time | $0.0864 per running hour for [2 vCPU and 2 GiB](/docs/browsers#limits), plus disk | $0.12 per hour after included hours ([pricing](https://www.browserbase.com/pricing), checked December 2026) | $0.10 per hour after included hours ([pricing](https://www.browserbase.com/pricing), checked December 2026) |
| Residential proxy | [$8 per GiB](/docs/billing), both directions | 1 GB included, then $12 per GB ([pricing](https://www.browserbase.com/pricing), checked December 2026) | 5 GB included, then $10 per GB ([pricing](https://www.browserbase.com/pricing), checked December 2026) |
| CAPTCHA solving | [$0.0008 to $0.003 per solve that works](/docs/browsers-captcha#what-it-costs), enabled per organization | Included, automatic ([pricing](https://www.browserbase.com/pricing), checked December 2026) | Included, automatic ([pricing](https://www.browserbase.com/pricing), checked December 2026) |

Browserbase's Free plan is $0 with 1 browser hour and 3 concurrent browsers ([pricing](https://www.browserbase.com/pricing), checked December 2026). Platinum's browser rate is its [sandbox rate](/docs/billing) for the browser's fixed size. A paused Platinum browser bills only its 10 GB disk.

## Pick Platinum for agents that run for days

A Platinum browser has no session deadline. Set an [idle timeout](/docs/browsers-manage#set-an-idle-timeout) to pause it when no client talks to it, and connect again to wake it. Its profile and [downloads](/docs/browsers-files) survive a pause. Open tabs may not, so [save logins to a profile](/docs/browsers-profiles).

Hand the agent a browser with [restricted CDP](/docs/browsers#restricted-cdp). The agent drives every page but cannot export cookies or stored data. A [sealed profile](/docs/browsers-profiles#seal-a-profile) makes that rule permanent for every browser started from it.

Browsers, [sandboxes](/docs/sandboxes) and [volumes](/docs/volumes) share one API and one bill. Run the same platform on your own machines with [self-hosting](/docs/self-hosting).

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

Platinum speaks CDP only. A Selenium script needs a port to Playwright or Puppeteer first.

## When to pick Browserbase

Pick Browserbase when your automation runs on Selenium or on Stagehand. Its [browsers page](https://www.browserbase.com/browsers) lists both beside Playwright and Puppeteer (checked December 2026).

Pick Browserbase when you need a browser region in US West or Asia Pacific. It lists four regions ([browsers](https://www.browserbase.com/browsers), checked December 2026). Platinum runs in EU West and US East.

Pick Browserbase when you want web search and page fetch APIs from the same vendor. Its [home page](https://www.browserbase.com/) lists a Search API, a Fetch API and Functions for deployed agents (checked December 2026). Its replay also covers up to 10 tabs, where a Platinum recording follows the agent's one tab.

## Related reading

- [Cloud browsers for AI agents compared](/docs/compare/agent-browsers): Browserbase beside Hyperbrowser, Kernel and Steel.
- [Manage browsers](/docs/browsers-manage): pause, resume, live links and handoffs.
- [browser-use](/docs/frameworks/browser-use): run a browser-use agent on a Platinum browser.
