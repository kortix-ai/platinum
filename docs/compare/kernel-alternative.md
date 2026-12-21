---
title: "Kernel alternative for agent browsers"
sidebarTitle: vs Kernel
description: "Compare Kernel and Platinum cloud browsers for AI agents: idle billing, saved profiles, live takeover, self-hosting and list prices."
---

Platinum is a Kernel alternative for AI agents that drive a cloud Chromium over CDP. Each Platinum browser runs in its own microVM at a fixed size and price, and keeps running until you pause or delete it.

Kernel suits you if your agent sits idle often and idle time must cost nothing. Pick by how your agent spends its time between pages.

## Compare Platinum and Kernel

Kernel facts come from Kernel's own pages, checked December 2026. Platinum facts link the Platinum page that states them.

| | Platinum | Kernel |
|---|---|---|
| What runs | A cloud Chromium in its own [microVM](/docs/browsers) | Sandboxed Chromium instances ([create a browser](https://www.kernel.sh/docs/browsers/create-a-browser), checked December 2026) |
| Connect | Playwright, Puppeteer or any [CDP client](/docs/browsers#connect-to-a-browser) | CDP or WebDriver BiDi, or Playwright code run inside the browser ([create a browser](https://www.kernel.sh/docs/browsers/create-a-browser), checked December 2026) |
| Size | [2 vCPU, 2048 MB, 10 GB disk](/docs/browsers#limits), headless or headful at the same price | Headful uses 8 or 16 GB of memory, headless 1 to 4 GB ([create a browser](https://www.kernel.sh/docs/browsers/create-a-browser), checked December 2026) |
| When no client is connected | Runs until you pause it, or until its [idle timeout](/docs/browsers-manage#set-an-idle-timeout) in minutes | Enters standby after ten seconds, at no usage cost ([standby](https://www.kernel.sh/docs/browsers/standby), checked December 2026) |
| Stay signed in | [Profiles](/docs/browsers-profiles) save on demand or on every stop; full profiles keep versions you can roll back | Profiles keep the user data directory, open tabs included, and save on delete or timeout ([profiles](https://www.kernel.sh/docs/browsers/profiles.md), checked December 2026) |
| Sign in without exposing a password | [Saved logins](/docs/browsers-profiles#sign-in-with-a-saved-login), enabled per organization | Managed Auth keeps credentials and MFA codes out of the agent's conversation ([home](https://www.kernel.sh/), checked December 2026) |
| Watch and step in | [Live links](/docs/browsers-manage#share-a-live-view) in `view`, `control` or `drive` mode, and a [handoff](/docs/browsers-manage#hand-off-to-a-person) to a person | A live view, included on the free plan ([home](https://www.kernel.sh/), checked December 2026) |
| Recordings | The agent's tab as an [MP4](/docs/browsers-recordings) | Session replays kept 1, 7 or 30 days by plan ([pricing](https://www.kernel.sh/pricing), checked December 2026) |
| Self-host | The [whole platform](/docs/self-hosting) on KVM machines you control | Browser images under Apache-2.0, in Docker or on Unikraft ([kernel-images](https://github.com/kernel/kernel-images), checked December 2026) |

## Compare list prices

Prices are USD list rates. Kernel adds a plan fee: $0 on Free, $30 a month on Hobbyist and $200 on Start-up ([pricing](https://www.kernel.sh/pricing), checked December 2026).

| Meter | Platinum | Kernel |
|---|---|---|
| Browser time | $0.0864 per running hour for [2 vCPU and 2 GiB](/docs/browsers#limits), plus disk | $0.0000166667 per GB-second of memory, with no charge for idle time ([pricing](https://www.kernel.sh/pricing), checked December 2026) |
| While idle | A paused browser bills only its [10 GB disk](/docs/billing) | Standby costs nothing ([standby](https://www.kernel.sh/docs/browsers/standby), checked December 2026) |
| Residential proxy | [$8 per GiB](/docs/billing), both directions | 5 GB included on Hobbyist and 20 GB on Start-up ([pricing](https://www.kernel.sh/pricing), checked December 2026) |
| CAPTCHA solving | [$0.0008 to $0.003 per solve that works](/docs/browsers-captcha#what-it-costs), enabled per organization | Part of stealth mode, from the free plan up ([pricing](https://www.kernel.sh/pricing), checked December 2026) |
| To start | [Buy credit from $5](/docs/billing#add-credits) | $5 of usage credit a month on Free ([pricing](https://www.kernel.sh/pricing), checked December 2026) |

Kernel bills memory by the second, so its hourly cost follows the memory size you run. Platinum's rate is its [sandbox rate](/docs/billing) for the browser's fixed size.

## Pick Platinum for long, supervised tasks

A Platinum browser does not stop when the agent goes quiet. A model call can take minutes, and the browser waits with its tabs open. Set an [idle timeout](/docs/browsers-manage#set-an-idle-timeout) to pause it after a quiet spell, and connect again to wake it. Memory may not survive a pause, so [save logins to a profile](/docs/browsers-profiles).

Give an agent the browser with [restricted CDP](/docs/browsers#restricted-cdp). It drives every page but cannot read cookies or stored data through CDP. When a page needs a person, start a [handoff](/docs/browsers-manage#hand-off-to-a-person) and wait for it to finish.

Browsers, [sandboxes](/docs/sandboxes) and [volumes](/docs/volumes) share one API and one bill. Self-hosting runs the control plane too, not only the browser image.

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

Platinum has no WebDriver BiDi endpoint and no in-browser code runner. Your client connects over CDP from its own process.

## When to pick Kernel

Pick Kernel when your agent connects in short bursts with long gaps. Its browsers enter standby ten seconds after the last client leaves, and standby costs nothing ([standby](https://www.kernel.sh/docs/browsers/standby), checked December 2026). The standby browser is deleted after a timeout, 60 seconds by default ([create a browser](https://www.kernel.sh/docs/browsers/create-a-browser), checked December 2026).

Pick Kernel when pages need GPU rendering, such as WebGL or video. Its [GPU acceleration](https://www.kernel.sh/docs/browsers/gpu-acceleration) trades away standby (checked December 2026). The Platinum browser docs offer no GPU option.

Pick Kernel when you want warm browsers ready to acquire, or WebDriver BiDi. Its [browser pools](https://www.kernel.sh/docs/browsers/pools.md) keep pre-booted browsers, and idle pooled browsers are not billed (checked December 2026).

## Related reading

- [Cloud browsers for AI agents compared](/docs/compare/agent-browsers): Kernel beside Browserbase, Hyperbrowser and Steel.
- [Manage browsers](/docs/browsers-manage): pause, resume, idle timeouts and live links.
- [Saved profiles](/docs/browsers-profiles): sign in once and start later browsers signed in.
