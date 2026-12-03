---
icon: Browser
title: Browsers
sidebarTitle: Overview
description: Chromium in its own sandbox that you drive over a CDP URL, with a profile that keeps its logins.
---

A browser is a Chromium that runs in its own [sandbox](sandboxes.md) and keeps its profile on disk. Use it to give an agent or a script a real browser that stays signed in between runs.

Manage browsers in the **Browsers** tab of the [dashboard](https://www.platinum.dev/dashboard#browsers). If every `/v1/browsers` call returns `404 not_found`, Browsers are switched off for your organization.

## Quickstart

Install the SDK and Playwright.

```ts
npm install @platinum-dev/sdk playwright
```
```python
pip install platinum-sdk playwright
```

Create a browser, load a page, and delete the browser. `create` returns when the browser accepts connections.

```ts
import { Platinum } from "@platinum-dev/sdk";
import { chromium } from "playwright";

const client = new Platinum({ url: process.env.PT_API_URL, token: process.env.PT_TOKEN });
const browser = await client.browsers.create({ name: "quickstart" });
// { id: "brw_01…", status: "running", headful: false, region: "eu-west", cdp_url: "wss://…", … }

const pw = await chromium.connectOverCDP(browser.cdp_url);
const context = pw.contexts()[0] ?? (await pw.newContext());
const page = await context.newPage();
await page.goto("https://example.com");
console.log(await page.title()); // Example Domain
await pw.close();

await client.browsers.delete(browser.id); // { id: "brw_01…", status: "deleted" }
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
    print(page.title())  # Example Domain
    pw.close()

client.browsers.delete(browser["id"])  # {'id': 'brw_01…', 'status': 'deleted'}
```

Run the TypeScript example with Node.js. `pw.close()` only disconnects Playwright. The browser keeps running, and is billed, until you pause or delete it.

## Choose headless or headful

A browser runs headless unless you ask for headful. Both have the same size and price.

| | Headless (default) | Headful |
| --- | --- | --- |
| Window | None | A real Chromium window, maximized on a virtual 1920x1080 screen |
| Fonts | A small set | A desktop font set |
| What a page sees | The fingerprint's screen size | A 1920x1080 screen |
| Create with | Nothing | `headful: true` |

Pick headful when a site checks for a real display. Pick headless for everything else.

```ts
// Send "headful": true in the body of POST /v1/browsers (see the curl tab).
```
```python
# Send "headful": true in the body of POST /v1/browsers (see the curl tab).
```
```bash
pt api POST /v1/browsers -d '{"headful": true}'
```
```curl
curl -X POST "$PT_API_URL/v1/browsers" -H "Authorization: Bearer $PT_TOKEN" \
  -H "Content-Type: application/json" -d '{"headful": true}'
```

In the dashboard, pick **Headful** under **Display**.

## Create a browser

Create a browser by giving its options to `create`. The answer is the browser, a `cdp_url`, and its `cdp_url_expires_at`.

1. In **Browsers**, click **New browser**.
2. Set a **Name**, a **Profile**, the **Display**, the **Network** and the **Idle timeout**. Every option has a default.
3. Click **Create**.

```ts
const browser = await client.browsers.create({
  name: "checkout-bot",
  idle_timeout_minutes: 15,
  idempotencyKey: "checkout-bot-2026-12-03",
});
```
```python
browser = client.browsers.create(
    name="checkout-bot",
    idle_timeout_minutes=15,
    idempotency_key="checkout-bot-2026-12-03",
)
```
```bash
# Prints only the CDP URL, so you can pipe it.
pt browser create --name checkout-bot --idle-timeout 15
```
```curl
curl -X POST "$PT_API_URL/v1/browsers" -H "Authorization: Bearer $PT_TOKEN" \
  -H "Idempotency-Key: checkout-bot-2026-12-03" \
  -H "Content-Type: application/json" \
  -d '{"name": "checkout-bot", "idle_timeout_minutes": 15}'
```

| Option | Default | Meaning |
| --- | --- | --- |
| `name` | none | A label, 1 to 64 characters. |
| `idle_timeout_minutes` | `0` (never) | Pause after this many idle minutes, at most 43200. See [Manage browsers](browsers-manage.md#set-an-idle-timeout). |
| `headful` | `false` | Run a real Chromium window instead of headless. |
| `region` | the platform's choice | The [region](regions.md) to run in. |
| `profile_id` | none | A [saved profile](browsers-profiles.md) to start from, already signed in. |
| `fingerprint` | on | The desktop the browser presents. See [Fingerprint and proxies](browsers-identity.md). |
| `proxy` | none | A proxy for the browser's traffic. See [Fingerprint and proxies](browsers-identity.md#route-through-your-own-proxy). |
| `web_bot_auth` | `false` | Sign every request the browser sends. See [Fingerprint and proxies](browsers-identity.md#sign-requests-with-web-bot-auth). |
| `Idempotency-Key` header | none | 8 to 255 characters. A retry with the same key returns the same browser with a fresh CDP URL. |

### When the create fails

The create cleans up after itself. A failed create leaves no browser behind.

| Code | Status | What to do |
| --- | --- | --- |
| `bad_request` | 400 | Fix the field the message names. |
| `idempotency_key_invalid` | 400 | Use a key of 8 to 255 characters. |
| `in_progress` | 409 | A create with this `Idempotency-Key` is still running. Retry shortly. |
| `browser_init_failed` | 502 | The browser did not become ready. Create it again. |
| `browser_template_unavailable` | 503 | Browsers are being set up. Retry after the `Retry-After` seconds. |

Quota and credit errors are the same as for [sandboxes](sandboxes.md).

## Connect to a browser

Connect to a browser by passing its CDP URL to Playwright's `connectOverCDP`. Any Chrome DevTools Protocol client works the same way.

```ts
const pw = await chromium.connectOverCDP(browser.cdp_url);
const context = pw.contexts()[0] ?? (await pw.newContext());
```
```python
pw = p.chromium.connect_over_cdp(browser["cdp_url"])
context = pw.contexts[0] if pw.contexts else pw.new_context()
```

Reuse the first context to see the cookies and storage already in the profile. A new context starts empty. A CDP URL lasts one hour by default. Mint a new one with [`cdp-url`](browsers-manage.md#mint-a-fresh-cdp-url).

> **Warning:** A CDP URL gives full control of the browser, its cookies and its signed-in sessions included. Keep it out of logs and source control.

### When a browser runs out of memory

A browser whose Chromium exits or stops answering restarts it. Open tabs are lost. The profile on disk is kept. While it restarts, `get` shows `unresponsive`, and `cdp-url` returns `503 browser_not_ready` with a `Retry-After` header. Reconnect when the status is `running` again.

## Watch a browser in the dashboard

Watch a browser by opening it in the dashboard. You see the page live, and you can take over the mouse and keyboard.

1. In **Browsers**, click the browser's row.
2. Click the live view to enlarge it.
3. Click **Follow agent** to show whichever tab your code is using.
4. Click **Take control** to send your mouse and keyboard to the page. Press `Esc` to stop.

Use **Take control** to sign in by hand, then [save the login to a profile](browsers-profiles.md).

## Limits

| Limit | Value |
| --- | --- |
| Size of a browser | 2 vCPU, 2048 MB memory, 10 GB disk |
| Chromium per browser | One, with one profile. Create more browsers to work in parallel. |
| CDP URL lifetime | 60 to 86400 seconds, default 3600 |
| Idle timeout | 0 (never) to 43200 minutes |
| Name | 1 to 64 characters |
| Saved profile state | 4 MiB of JSON |
| Page size for `list` | 1 to 200, default 50 |

A browser is a sandbox, so it counts against your organization's sandbox limits. Those depend on your tier. Read yours with `GET /v1/auth/orgs/quota`.

## Billing

A browser is billed as a sandbox of its size. Compute and memory are billed while it runs. Its disk is billed until you delete it, so a paused browser bills only its disk. The managed residential proxy is billed per GiB on top. See [Billing](billing.md) for rates.
