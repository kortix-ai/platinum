---
icon: Browser
title: Browsers
sidebarTitle: Overview
description: Chromium in its own sandbox that you drive over a CDP URL, with a profile that keeps its logins.
---

A browser is a Chromium that runs in its own [sandbox](sandboxes.md) and keeps its profile on disk. Use it to give an agent or a script a real browser that stays signed in between runs.

Manage browsers in the **Browsers** tab of the [dashboard](https://www.platinum.dev/dashboard#browsers).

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
const browser = await client.browsers.create({ headful: true });
```
```python
browser = client.browsers.create(headful=True)
```
```bash
pt browser create --headful
```
```curl
curl -X POST "$PT_API_URL/v1/browsers" -H "Authorization: Bearer $PT_TOKEN" \
  -H "Content-Type: application/json" -d '{"headful": true}'
```

In the dashboard's **New browser**, turn on **Headful**.

## Create a browser

Create a browser and get back its CDP URL.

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
| `web_bot_auth` | `false` | Sign every request the browser sends. `true` signs under the platform's key, `{ key_id }` under one of your own. See [Fingerprint and proxies](browsers-identity.md#sign-requests-with-web-bot-auth). |
| `cdp_access` | `full` | `restricted` keeps cookies and stored data out of reach of CDP clients. See [Restricted CDP](#restricted-cdp). |
| `console_events` | `false` | `true` sends the page's console calls and uncaught errors to your CDP client, and lets pages tell a client is attached. See [Console events](#console-events). |
| `max_duration_minutes` | none | Pause the browser once it has run this long in one go, 1 to 10080. See [Manage browsers](browsers-manage.md#cap-how-long-a-browser-runs). |
| `on_expire` | `pause` | `delete` deletes the browser at `max_duration_minutes` instead. |
| `metadata` | none | String tags that reads return, such as your own user's id. See [Tag browsers and profiles](browsers-manage.md#tag-browsers-and-profiles). |
| `Idempotency-Key` header | none | 8 to 255 characters. A retry with the same key returns the same browser with a fresh CDP URL. |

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

To run a [browser-use](frameworks/browser-use.md) agent on a browser, use the Python SDK's `platinum.browser_use` adapter.

> **Warning:** A CDP URL gives full control of the browser, its cookies and its signed-in sessions included. Keep it out of logs and source control.

### A browser always has a page

A browser starts with one blank page (`about:blank`). It never starts on a New Tab page or loads a site by itself.

A browser always keeps at least one page open. When the last page closes, a new blank page opens about one second later. If your client opens its own page within that second, no blank page opens.

Plan for that page in your client:

- `context.pages()` can list the blank page beside your own pages.
- After you close the last page, `context.waitForEvent('page')` can return the blank page.
- To work in a fresh page, call `context.newPage()` instead of closing every page first.

### Console events

Console events are off by default. Pages then cannot tell that a CDP client is attached. What
differs for your client:

- It does not get the page's console calls (`console.log` and the like) or its uncaught errors. In
  Playwright and Puppeteer, `page.on("pageerror")` never fires, and `page.on("console")` hears only
  Chrome's own log entries, such as a resource that failed to load.
- A function you expose (`exposeFunction`, `exposeBinding`) is a JavaScript stand-in for the first
  moments of each new document, until the browser puts the real one in its place. Calls the page
  makes then, even from an inline script, are kept and reach your client right after, in order. A
  page that leaves the document within those moments loses the calls it made there.
- Execution contexts have no `uniqueId`.

Navigation, clicks, typing, `evaluate`, `setContent`, frames, popups, workers and exposed
functions work as before, with Playwright and Puppeteer.

The reason is a cost a page can measure. Playwright and Puppeteer turn on Chrome's Runtime domain
for every page, and Chrome then copies every console call's arguments for the client. A page that
logs a large object and times it sees the difference, and detection sites report "developer tools
open" or "CDP detected". The browser answers the Runtime domain for your client instead, so the
copying never happens.

Create the browser with `console_events: true` when you need the page's console calls or errors,
for example to debug a page. Pages can then tell that a client is attached. The setting is fixed at
create, kept across pause and resume, and applies to every CDP client of the browser, the
dashboard's live view included.

```ts
const browser = await client.browsers.create({ console_events: true });
```
```python
browser = client.browsers.create(console_events=True)
```
```bash
pt browser create --console-events
```

The create's answer says `"console_events": true`. In the dashboard's **New browser**, turn on **Console events**.

## Restricted CDP

Create a browser with `cdp_access: "restricted"` before you give its CDP URL to an AI agent. The agent can still drive every page. It cannot read the browser's cookies or stored data through CDP.

```ts
const browser = await client.browsers.create({ profile_id: profile.id, cdp_access: "restricted" });
// Give browser.cdp_url to the agent.
```
```python
browser = client.browsers.create(profile_id=profile["id"], cdp_access="restricted")
# Give browser["cdp_url"] to the agent.
```
```bash
pt browser create --browser-profile bpf_01... --cdp-access restricted
```
```curl
curl -X POST "$PT_API_URL/v1/browsers" -H "Authorization: Bearer $PT_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"profile_id": "bpf_01...", "cdp_access": "restricted"}'
```

The mode is set at create and cannot change. It applies to every CDP URL of the browser, the dashboard's live view included.

A restricted browser refuses:

- Reading cookies, such as `Network.getAllCookies`. Playwright's `context.cookies()` and `storageState()` fail.
- The `Cookie`, `Set-Cookie` and `Authorization` headers, and request bodies, in network events.
- Stored site data in bulk: `DOMStorage`, `IndexedDB` and `CacheStorage`.
- The browser's own files, file uploads by path, and `file://` pages.
- `localhost`, private addresses, Chromium's own pages and its DevTools port. Test a restricted browser against a public URL.

A refused call answers a CDP error that names the method. The connection stays open. Playwright and Puppeteer drive pages as usual.

Restricted CDP does not stop a page's own script. `document.cookie` still returns the cookies that are not httpOnly. And while the agent holds the URL, it acts as the signed-in user.

### When a browser runs out of memory

A browser whose Chromium exits or stops answering restarts it. Open tabs are lost. The profile on disk is kept. While it restarts, its status is `unresponsive`. Reconnect when it is `running` again.

## Watch a browser in the dashboard

Watch a browser by opening it in the dashboard. It opens in a browser tab of its own, like Chrome: tabs, an address bar, back, forward and reload. You see the page live, and you can take over the mouse and keyboard.

1. In **Browsers**, click **Open in a new tab** on the browser's row. **Launch & open** in **New browser** opens a new browser this way.
2. Click **Follow agent** to show whichever tab your code is using.
3. Click the page, or **Take control**, to send your mouse and keyboard to it. The agent's input is held until you press **Release** or `Esc`.
4. Type an address or a search in the address bar, and press Enter. Click **+** for a new tab.

A blank tab shows as an empty New Tab, with the address bar ready. A browser that starts on Chromium's New Tab page shows it the same way. No live link acts on that page, so an address typed there opens in a new tab.

The view drives the browser over a `drive` [live link](browsers-manage.md#share-a-live-view), so its tabs and address bar work while you hold control. If the API refuses the `drive` mode, the view says so and does not connect.

Use **Take control** to sign in by hand, then [save the login to a profile](browsers-profiles.md).

To show the screen in your own app, or to hand the browser to a person, mint a [live link](browsers-manage.md#share-a-live-view).

## Limits

| Limit | Value |
| --- | --- |
| Size of a browser | 2 vCPU, 2048 MB memory, 10 GB disk |
| Chromium per browser | One, with one profile. Create more browsers to work in parallel. |
| CDP URL lifetime | 60 to 86400 seconds, default 3600 |
| Live link lifetime | 60 to 86400 seconds, default 3600 |
| Maximum run time | 1 to 10080 minutes in one go, or none |
| Idle timeout | 0 (never) to 43200 minutes |
| Name | 1 to 64 characters |
| Saved profile state | 4 MiB of JSON |
| Page size for `list` | 1 to 200, default 50 |
| Metadata per browser or profile | 50 keys of 1 to 64 characters, values of 1 to 512 characters, 16 KiB in all |
| Signing keys per organization | 20, retired keys included |

A browser is a sandbox, so it counts against your organization's sandbox limits. Those depend on your [tier](billing.md#sandbox-limits).

### Errors

| Code | Status | Meaning |
| --- | --- | --- |
| `bad_request` | 400 | Fix the field the message names. |
| `idempotency_key_invalid` | 400 | Use a key of 8 to 255 characters. |
| `in_progress` | 409 | A create with this `Idempotency-Key` is still running. Retry shortly. |
| `browser_init_failed` | 502 | The browser did not become ready. Create it again. A failed create leaves no browser behind. |
| `browser_cdp_restrict_failed` | 502 | Restricted CDP could not be set up in the new browser. Create it again. No browser is left behind. |
| `browser_not_ready` | 503 | Chromium is restarting. Retry after the `Retry-After` seconds. |
| `browser_template_unavailable` | 503 | The browser image is still being built, or its build failed and is being retried. Retry after the `Retry-After` seconds. |

Quota and credit errors are the same as for [sandboxes](sandboxes.md).

## Billing

A browser is billed as a sandbox of its size. Compute and memory are billed while it runs. Its disk is billed until you delete it, so a paused browser bills only its disk. The managed residential proxy is billed per GiB on top. See [Billing](billing.md) for rates.
