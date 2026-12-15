---
icon: Browser
title: Browsers
sidebarTitle: Overview
description: Cloud Chromium for AI agents. Drive it over CDP from Playwright, Puppeteer or any CDP client, keep it signed in, and watch or take over live.
---

A browser is a cloud Chromium for AI agents. Each browser runs in its own [sandbox](sandboxes.md), an isolated microVM, and you drive it over a CDP URL from Playwright, Puppeteer or any Chrome DevTools Protocol client. It keeps its profile on disk, so it stays signed in between runs.

Manage browsers in the **Browsers** tab of the [dashboard](https://www.platinum.dev/dashboard#browsers).

## Quickstart

Install the SDK and Playwright.

```ts
npm install @platinum-dev/sdk playwright
```
```python
pip install platinum-sdk playwright
```
```bash
npm install -g @platinum-dev/cli
```

Create a browser, load a page, and delete the browser. `create` returns when the browser accepts connections.

```ts
import { Platinum } from "@platinum-dev/sdk";
import { chromium } from "playwright";

const client = new Platinum({ url: process.env.PT_API_URL, token: process.env.PT_TOKEN });
const browser = await client.browsers.create({ name: "quickstart" });
// { id: "brw_01…", status: "running", headful: false, cdp_url: "wss://…", … }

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
```bash
# Prints only the CDP URL. Connect any CDP client to it.
CDP_URL=$(pt browser create --name quickstart)
pt browser list
pt browser rm brw_01...
```
```curl
curl -X POST "$PT_API_URL/v1/browsers" -H "Authorization: Bearer $PT_TOKEN" \
  -H "Content-Type: application/json" -d '{"name": "quickstart"}'
# The answer carries "id" and "cdp_url". Connect any CDP client to the cdp_url.
curl -X DELETE "$PT_API_URL/v1/browsers/$BROWSER_ID" -H "Authorization: Bearer $PT_TOKEN"
```

`pw.close()` only disconnects Playwright. The browser keeps running, and is billed, until you pause or delete it.

## What a browser gives you

| Capability | Page |
| --- | --- |
| Stay signed in: save cookies and storage to a profile, start later browsers from it | [Saved profiles](browsers-profiles.md) |
| Watch the screen live, take over the mouse and keyboard, hand off to a person | [Watch a browser](#watch-a-browser-in-the-dashboard), [Manage browsers](browsers-manage.md#share-a-live-view) |
| A consistent desktop fingerprint, your own proxy or a residential exit, signed requests | [Fingerprint & proxies](browsers-identity.md) |
| Get past CAPTCHAs, billed per solve that works | [Solve CAPTCHAs](browsers-captcha.md) |
| Let the browser pick its network and move when a site blocks it | [Auto mode](browsers-auto.md) |
| Record the agent's tab as an MP4 | [Record sessions](browsers-recordings.md) |
| Read downloads, put files in for an upload | [Downloads & uploads](browsers-files.md) |
| Load your own Chrome extensions | [Extensions](browsers-extensions.md) |
| Pause, resume, mint CDP URLs, follow events | [Manage browsers](browsers-manage.md) |

## Connect to a browser

Pass the browser's CDP URL to Playwright's `connectOverCDP`. Puppeteer's `connect({ browserWSEndpoint })` and every other CDP client work the same way.

```ts
const pw = await chromium.connectOverCDP(browser.cdp_url);
const context = pw.contexts()[0] ?? (await pw.newContext());
```
```python
pw = p.chromium.connect_over_cdp(browser["cdp_url"])
context = pw.contexts[0] if pw.contexts else pw.new_context()
```

- Reuse the first context to see the cookies and storage already in the profile. A new context starts empty.
- A CDP URL lasts one hour by default. Mint a new one with [`cdp-url`](browsers-manage.md#mint-a-fresh-cdp-url).
- A connection that already uses the URL stays open after the URL expires.

> **Warning:** A CDP URL gives full control of the browser, its cookies and its signed-in sessions included. Keep it out of logs and source control.

### A browser always has a page

A browser starts with one blank page (`about:blank`). It never opens a site by itself. When the last page closes, a new blank page opens about one second later, unless your client opens a page first.

- `context.pages()` can list the blank page beside your own pages.
- After you close the last page, `context.waitForEvent('page')` can return the blank page.
- To work in a fresh page, call `context.newPage()` instead of closing every page first.

## Create a browser

Create a browser and get back its CDP URL. Every option has a default.

1. In **Browsers**, click **New browser**.
2. Set a **Name**, a **Profile**, the **Display**, the **Network**, the **Extensions** and the **Idle timeout**.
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
# The CLI sends no Idempotency-Key.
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
| `idle_timeout_minutes` | your organization's default, else `0` (never) | Pause after this many idle minutes, at most 43200. See [Set an idle timeout](browsers-manage.md#set-an-idle-timeout). |
| `max_duration_minutes` | none | Pause the browser once it has run this long in one go, 1 to 10080. See [Cap how long a browser runs](browsers-manage.md#cap-how-long-a-browser-runs). |
| `on_expire` | `pause` | `delete` deletes the browser at `max_duration_minutes` instead. |
| `region` | the platform's choice | The [region](regions.md) to run in. |
| `headful` | `false` | Run a real Chromium window instead of headless. See [Choose headless or headful](#choose-headless-or-headful). |
| `viewport` | the fingerprint's | `{ "width", "height" }`: a headless browser's page viewport, in CSS pixels. See [Set the viewport](#set-the-viewport). |
| `start_url` | none | An http(s) URL the start tab opens before `create` returns. See [Open a page at create](#open-a-page-at-create). |
| `profile_id` | none | A [saved profile](browsers-profiles.md) to start from, already signed in. |
| `persist` | `false` | With `profile_id`: every stop the API makes saves the browser into the profile first. See [Keep a profile up to date](browsers-profiles.md#keep-a-profile-up-to-date). |
| `exclusive` | `false` | With `profile_id`: this browser holds the profile until it is deleted. Enabled per organization. See [Run one profile per user account](browsers-profiles.md#run-one-profile-per-user-account). |
| `cdp_access` | `full` | `restricted` keeps cookies and stored data out of reach of CDP clients. See [Restricted CDP](#restricted-cdp). |
| `console_events` | `false` | `true` sends the page's console calls and uncaught errors to your CDP client. See [Console events](#console-events). |
| `record` | `false` | `true` records the tab your agent is on as an MP4. See [Record sessions](browsers-recordings.md). |
| `extensions` | none | Up to 5 Chrome extensions from your organization's store. See [Extensions](browsers-extensions.md). |
| `fingerprint` | on | The desktop the browser presents. See [Set the fingerprint](browsers-identity.md#set-the-fingerprint). |
| `proxy` | none | Your own proxy, or `{ "type": "managed" }` for a residential exit. See [Fingerprint & proxies](browsers-identity.md#route-through-your-own-proxy). |
| `captcha` | none | Solve CAPTCHAs, `{ "solve": "auto" }`. Enabled per organization. See [Solve CAPTCHAs](browsers-captcha.md). |
| `solve_captchas` | `false` | `true` clicks Cloudflare Turnstile checkboxes, at no charge. See [Let the browser click Turnstile](browsers-identity.md#let-the-browser-click-turnstile). |
| `mode` | none | `auto` lets the browser pick its network. Enabled per organization. See [Auto mode](browsers-auto.md). |
| `web_bot_auth` | `false` | Sign every request. See [Sign requests with Web Bot Auth](browsers-identity.md#sign-requests-with-web-bot-auth). |
| `block_ads` | `false` | `true` never sends a request to a built-in list of ad, ad-measurement and analytics hosts. A page can tell those requests failed. |
| `credentials` | none | [Saved logins](browsers-profiles.md#sign-in-with-a-saved-login) the browser may sign in with. |
| `metadata` | none | String tags that reads return. See [Tag browsers and profiles](browsers-manage.md#tag-browsers-and-profiles). |
| `Idempotency-Key` header | none | 8 to 255 characters. A retry with the same key returns the same browser with a fresh CDP URL. |

A create can take a while when the browser image is cold or your organization is busy. If your client disconnects before `create` answers:

- Without an `Idempotency-Key`, the create stops and deletes the browser. No browser runs, or is billed, whose id you never got.
- With an `Idempotency-Key`, the create keeps going. Send it again with the same key to get the browser.

Use a key when your client's timeout is shorter than a create can take.

### Choose headless or headful

A browser runs headless unless you ask for headful. Both have the same size and price. Pick headful when a site checks for a real display.

| | Headless (default) | Headful |
| --- | --- | --- |
| Window | None | A real Chromium window, maximized on a virtual 1920x1080 screen |
| What a page sees | The fingerprint's screen size, or the [viewport](#set-the-viewport) you set | A 1920x1080 screen |
| Live view | The page, as screencast frames | The whole window, streamed from its display |
| Create with | Nothing | `headful: true`, or **Headful** in **New browser** |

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

A person can watch and drive a headful browser's whole window, so its Chromium keeps its own UI closed. These rules apply to CDP clients too:

- `file://`, `chrome://`, `devtools://` and `view-source:` pages and typed `javascript:` URLs are blocked with `net::ERR_BLOCKED_BY_ADMINISTRATOR`.
- The password manager, extensions you did not attach, incognito windows, guest mode and printing are off. `window.print()` returns at once. `Page.printToPDF` still works.
- Page zoom resets at each Chromium start, so `devicePixelRatio` starts at 1.
- A page's popup keeps the size it asks for. Only the browser's own window is maximized.

### Set the viewport

Set the viewport that a headless browser's pages read (`window.innerWidth` x `innerHeight`), in CSS pixels. The width is 500 to 1920 and the height 300 to 1080. In the dashboard, enter **Viewport width** and **Viewport height** under **Display**.

```ts
const browser = await client.browsers.create({ viewport: { width: 1280, height: 720 } });
```
```python
browser = client.browsers.create(viewport={"width": 1280, "height": 720})
```
```bash
pt browser create --viewport 1280x720
```
```curl
curl -X POST "$PT_API_URL/v1/browsers" -H "Authorization: Bearer $PT_TOKEN" \
  -H "Content-Type: application/json" -d '{"viewport": {"width": 1280, "height": 720}}'
```

- Platinum sizes the window around the viewport. Nothing is emulated, so every tab and every new browser context opens at that size.
- The screen the [fingerprint](browsers-identity.md#set-the-fingerprint) reports always holds the window.
- `viewport` with `headful: true` answers `400`: a headful window fills its 1920x1080 display.
- `get` and `list` return the `viewport` you asked for, or `null`.

A client that sets its own viewport overrides this one with emulation, which a page can detect. Playwright's `newContext()` sets 1280x720 by default: pass `viewport: null` to keep the browser's.

### Open a page at create

Pass `start_url` to get the browser back already on a page. Use it before you hand the browser to an agent or a person, for example a sign-in page behind a [live link](browsers-manage.md#share-a-live-view).

```ts
const browser = await client.browsers.create({
  profile_id: "bpf_01...",
  start_url: "https://accounts.example.com/login",
});
```
```python
browser = client.browsers.create(profile_id="bpf_01...", start_url="https://accounts.example.com/login")
```
```bash
pt browser create --browser-profile bpf_01... --start-url https://accounts.example.com/login
```
```curl
curl -X POST "$PT_API_URL/v1/browsers" -H "Authorization: Bearer $PT_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"profile_id": "bpf_01...", "start_url": "https://accounts.example.com/login"}'
```

- `create` returns once the navigation has **committed**: the response headers arrived and the start tab holds the document. The page can still be loading.
- The URL opens last, after the proxy, the profile's cookies and request signing are in place.
- The start tab is the browser's first page. A 404 or 500 page commits like any page.
- `start_url` takes `http` and `https` URLs of up to 4096 characters. With `cdp_access: "restricted"`, public web addresses only.
- A navigation that fails, or does not commit within 30 seconds, fails the create with `422 start_url_failed` and Chromium's reason, such as `net::ERR_NAME_NOT_RESOLVED`. No browser is left behind.

## Watch a browser in the dashboard

Open a browser in the dashboard to watch its page live and take over the mouse and keyboard. It opens in a tab of its own, with tabs, an address bar, back, forward and reload.

1. In **Browsers**, click **Open in a new tab** on the browser's row. **Launch & open** in **New browser** creates a browser and opens it this way.
2. Click **Follow agent** (the crosshair beside the address bar) to show the tab your code uses.
3. Click the page, or **Take control**, to send your mouse and keyboard to it. The agent's input is held until you press **Release** or `Esc`.
4. Type an address or a search in the address bar, and press Enter. Click **+** for a new tab.

Use **Take control** to sign in by hand, then [save the login to a profile](browsers-profiles.md).

- A headful browser's view shows the whole window. A headless browser's view shows the page.
- The view drives the browser over a `drive` [live link](browsers-manage.md#share-a-live-view). If the API refuses that mode, the view says so and does not connect.
- To show the screen in your own app, or to hand the browser to a person, mint a [live link](browsers-manage.md#share-a-live-view) or start a [handoff](browsers-manage.md#hand-off-to-a-person).

## Give an AI agent the browser

Give the agent the CDP URL and nothing else. The agent's framework connects to it like any CDP client.

- [browser-use](frameworks/browser-use.md): use the Python SDK's `platinum.browser_use` adapter.
- [agent-browser](browsers-agent-browser.md): attach the CLI with `agent-browser connect "$CDP_URL"`.
- Any other framework that takes a CDP URL: pass `cdp_url` as is.

Create the browser with restricted CDP first, so the agent can drive pages but cannot export the signed-in session.

### Restricted CDP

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

The mode is set at create and cannot change. It applies to every CDP URL of the browser, the dashboard's live view included. A browser from a [sealed profile](browsers-profiles.md#seal-a-profile) is always restricted: `"full"` fails with `400 sealed_profile_requires_restricted_cdp`.

| A restricted browser refuses | What it means for your client |
| --- | --- |
| Reading cookies, such as `Network.getAllCookies` | Playwright's `context.cookies()` and `storageState()` fail. |
| `Cookie`, `Set-Cookie` and `Authorization` headers, and request bodies, in network events | Network events arrive without them. |
| Stored site data in bulk: `DOMStorage`, `IndexedDB`, `CacheStorage` | Read storage from the page's own script instead. |
| The browser's own files, file uploads by path, `file://` pages | A page can still take [files you uploaded](browsers-files.md#upload-a-file-to-a-page). |
| `localhost`, private addresses, Chromium's own pages and its DevTools port | Test against a public URL. A public name that resolves to `127.0.0.1` loads nothing. |
| A browser context with its own proxy | `newContext({ proxy })` and Puppeteer's `createBrowserContext({ proxyServer })` fail. Without a proxy they work. |
| Turning certificate checks off, and getting past a certificate warning page | Turn off Playwright `ignoreHTTPSErrors`, Puppeteer `acceptInsecureCerts`, crawl4ai `ignore_https_errors` (crawl4ai turns it on by default). |
| An intercepted `https` request sent on as `http` | `route.continue({ url })` works within one scheme. |
| Request interception for the whole browser (`Fetch.enable` on the browser target) | Intercept per page, as Playwright's and Puppeteer's routes do. |
| The tab a [saved login](browsers-profiles.md#sign-in-with-a-saved-login) signs in with | A client never sees it. |
| Saved passwords, autofill data and the File System Access API | The browser saves and fills none, and no site reads its files. |

A refused call answers a CDP error that names the method. The connection stays open, and Playwright and Puppeteer drive pages as usual. A restricted browser takes only [extensions](browsers-extensions.md#restricted-cdp-and-sealed-profiles) that read no cookie or stored data.

Restricted CDP does not stop a page's own script: `document.cookie` still returns the cookies that are not httpOnly. While the agent holds the URL, it acts as the signed-in user.

A restricted browser created under earlier rules is brought up to date the next time it resumes or gets a new CDP URL. Chromium restarts once, without its open tabs. See `browser_cdp_restrict_stale` in [the errors](browsers-manage.md#errors).

### Console events

Console events are off by default, so pages cannot tell that a CDP client is attached. Your client then does not get the page's console calls or uncaught errors. In Playwright and Puppeteer, `page.on("pageerror")` never fires, and `page.on("console")` hears only Chrome's own log entries. Navigation, clicks, typing, `evaluate`, frames, popups, workers and exposed functions work as usual.

Create the browser with `console_events: true` when you need the console, for example to debug a page. Pages can then tell that a client is attached. See [Hide the CDP client](browsers-identity.md#hide-the-cdp-client) for what else changes.

```ts
const browser = await client.browsers.create({ console_events: true });
```
```python
browser = client.browsers.create(console_events=True)
```
```bash
pt browser create --console-events
```
```curl
curl -X POST "$PT_API_URL/v1/browsers" -H "Authorization: Bearer $PT_TOKEN" \
  -H "Content-Type: application/json" -d '{"console_events": true}'
```

The setting is fixed at create, kept across pause and resume, and applies to every CDP client of the browser. In the dashboard's **New browser**, turn on **Console events**.

## Recover from a crash

A browser whose Chromium exits or stops answering restarts it. Its status is `unresponsive` while it restarts. Open tabs may be lost, and the profile on disk is kept. Reconnect when the status is `running` again.

### When a browser runs out of memory

A browser short of memory closes its tabs one at a time, heaviest first, until it has room again. CDP reports each closed tab as crashed (`Target.targetCrashed`). The other tabs and the connections stay. While memory is short, the status can show `unresponsive`. In our tests it showed `running` again within 40 seconds.

## Limits

| Limit | Value |
| --- | --- |
| Size of a browser | 2 vCPU, 2048 MB memory, 10 GB disk |
| Chromium per browser | One, with one profile. Create more browsers to work in parallel. |
| CDP URL lifetime | 60 to 86400 seconds, default 3600 |
| Live link lifetime | 60 to 86400 seconds, default 3600 |
| Maximum run time | 1 to 10080 minutes in one go, or none |
| Idle timeout | 0 (never) to 43200 minutes |
| Viewport | 500 to 1920 wide, 300 to 1080 high, headless only |
| Name | 1 to 64 characters |
| `start_url` | 4096 characters, committed within 30 seconds |
| Page size for `list` | 1 to 200, default 50 |
| Profiles, files, extensions, recordings, metadata | See [Saved profiles](browsers-profiles.md#limits), [Downloads & uploads](browsers-files.md#limits), [Extensions](browsers-extensions.md), [Record sessions](browsers-recordings.md#limits), [Tag browsers](browsers-manage.md#tag-browsers-and-profiles) |

A browser is a sandbox, so it counts against your organization's sandbox limits. Those depend on your [tier](billing.md#sandbox-limits).

### Errors

| Code | Status | Meaning |
| --- | --- | --- |
| `bad_request` | 400 | Fix the field the message names. |
| `idempotency_key_invalid` | 400 | Use a key of 8 to 255 characters. |
| `in_progress` | 409 | A create with this `Idempotency-Key` is still running. Retry shortly. |
| `start_url_failed` | 422 | The start tab could not open `start_url`. The message names Chromium's reason. No browser is left behind. |
| `solve_captchas_rate_limited` | 429 | Your organization reached its hourly limit of browsers with `solve_captchas`. Retry after the `Retry-After` seconds, or create one without it. |
| `browser_init_failed` | 500 | The browser did not become ready. Create it again. A failed create leaves no browser behind. |
| `browser_cdp_restrict_failed` | 500 | Restricted CDP could not be set up in the new browser. Create it again. No browser is left behind. |
| `browser_recording_failed` | 500 | `record: true`, and the recorder did not start. Create it again. No browser is left behind. |
| `browser_recording_unavailable` | 503 | `record: true`, and the region cannot reach the object storage that recordings are kept in. |
| `browser_not_ready` | 503 | Chromium is restarting. Retry after the `Retry-After` seconds. From `create`: the browser started, but its CDP URL could not be issued. Retry with the same `Idempotency-Key`, or [mint a CDP URL](browsers-manage.md#mint-a-fresh-cdp-url) for the id in the message. |
| `browser_template_unavailable` | 503 | The browser image is being built, or its build failed and is retried. Retry after the `Retry-After` seconds. |

Errors for proxies, profiles, extensions and CAPTCHAs are on their own pages. Quota and credit errors are the same as for [sandboxes](sandboxes.md).

## Billing

A browser is billed as a sandbox of its size, from the moment its create hands it out. A create that fails costs nothing.

- Compute and memory are billed while it runs.
- Its disk is billed until you delete it, so a paused browser bills only its disk.
- The managed residential proxy is billed per GiB on top.
- [CAPTCHA solves](browsers-captcha.md#what-it-costs) are billed per success.
- Stored [recordings](browsers-recordings.md#billing) are metered as storage, at $0 for now.

See [Billing](billing.md) for rates.
