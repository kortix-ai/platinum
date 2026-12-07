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
| Fonts | A desktop font set | The same |
| What a page sees | The fingerprint's screen size, or the [viewport](#set-the-viewport) you set | A 1920x1080 screen |
| Live view | The page, as screencast frames | The whole window, streamed from its display |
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

A person can watch and drive a headful browser's whole window, so its Chromium keeps its own UI closed. These rules apply to CDP clients too:

- `file://`, `chrome://`, `devtools://` and `view-source:` pages and typed `javascript:` URLs are blocked. A navigation to one fails with `net::ERR_BLOCKED_BY_ADMINISTRATOR`.
- The password manager, extensions, incognito windows, guest mode and printing are off. `window.print()` returns at once. `Page.printToPDF` still works.
- Page zoom resets at each Chromium start, so `devicePixelRatio` starts at 1.
- A page's popup keeps the size it asks for. Only the browser's own window is maximized.

### Set the viewport

Set the size a headless browser's pages read as their viewport (`window.innerWidth` x `innerHeight`), in CSS pixels. The width is 500 to 1920 and the height 300 to 1080. In the dashboard, enter **Viewport width** and **Viewport height** under **Display**.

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

Platinum sizes the browser's window around the viewport. Nothing is emulated, so the first tab, every new tab and every new browser context (Playwright's `newContext()`) open at that size. A page reads the same size from every API: `innerWidth`, the layout viewport and CSS media queries. The screen the [fingerprint](browsers-identity.md#set-the-fingerprint) reports always holds the window. It keeps its drawn screen when the window fits, and otherwise takes the smallest common screen that does.

A headful browser's window fills its 1920x1080 display, so `viewport` with `headful: true` answers `400`. `get` and `list` return the `viewport` you asked for, or `null`.

If your client sets a viewport itself, such as Playwright's default 1280x720 for `newContext()`, it overrides this one in that context with emulation, which a page can detect. Pass `viewport: null` to `newContext()` to keep the browser's.

## Create a browser

Create a browser and get back its CDP URL.

1. In **Browsers**, click **New browser**.
2. Set a **Name**, a **Profile**, the **Display**, the **Network**, the **Extensions** and the **Idle timeout**. Every option has a default.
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
| `viewport` | the fingerprint's | `{ "width", "height" }`: a headless browser's page viewport, in CSS pixels. See [Set the viewport](#set-the-viewport). |
| `start_url` | none | An http(s) URL the start tab opens before `create` returns. See [Open a page at create](#open-a-page-at-create). |
| `region` | the platform's choice | The [region](regions.md) to run in. |
| `profile_id` | none | A [saved profile](browsers-profiles.md) to start from, already signed in. |
| `persist` | `false` | With `profile_id`: every stop the API makes saves the browser into the profile first, and it holds the profile until it is deleted. See [Keep a profile up to date](browsers-profiles.md#keep-a-profile-up-to-date). |
| `exclusive` | `false` | With `profile_id`: this browser holds the profile until it is deleted, and any other create from it answers 409 `profile_in_use`. Enabled per organization. See [Run one profile per user account](browsers-profiles.md#run-one-profile-per-user-account). |
| `extensions` | none | Up to 5 Chrome extensions from your organization's store, loaded before `create` returns. See [Extensions](browsers-extensions.md). |
| `fingerprint` | on | The desktop the browser presents. See [Fingerprint and proxies](browsers-identity.md). |
| `proxy` | none | A proxy for the browser's traffic. See [Fingerprint and proxies](browsers-identity.md#route-through-your-own-proxy). |
| `web_bot_auth` | `false` | Sign every request the browser sends. `true` signs under the platform's key, `{ key_id }` under one of your own. See [Fingerprint and proxies](browsers-identity.md#sign-requests-with-web-bot-auth). |
| `cdp_access` | `full` | `restricted` keeps cookies and stored data out of reach of CDP clients. A browser from a [sealed profile](browsers-profiles.md#seal-a-profile) is always `restricted`. See [Restricted CDP](#restricted-cdp). |
| `console_events` | `false` | `true` sends the page's console calls and uncaught errors to your CDP client, and lets pages tell a client is attached. See [Console events](#console-events). |
| `block_ads` | `false` | `true` never sends a request to a built-in list of ad, ad-measurement and analytics hosts, with or without a proxy: pages load with fewer connections and bytes. A page can tell those requests failed, as it can for a person's ad blocker. |
| `solve_captchas` | `false` | `true` lets the browser click Cloudflare Turnstile checkboxes itself. See [Fingerprint and proxies](browsers-identity.md#let-the-browser-click-turnstile). |
| `max_duration_minutes` | none | Pause the browser once it has run this long in one go, 1 to 10080. See [Manage browsers](browsers-manage.md#cap-how-long-a-browser-runs). |
| `on_expire` | `pause` | `delete` deletes the browser at `max_duration_minutes` instead. |
| `record` | `false` | `true` records the tab your agent is on as an MP4 while the browser runs. See [Record sessions](browsers-recordings.md). |
| `metadata` | none | String tags that reads return, such as your own user's id. See [Tag browsers and profiles](browsers-manage.md#tag-browsers-and-profiles). |
| `Idempotency-Key` header | none | 8 to 255 characters. A retry with the same key returns the same browser with a fresh CDP URL. |

A create can take a while when the browser image is cold or your organization is busy. If your client disconnects before `create` answers:

- Without an `Idempotency-Key`, the create stops and deletes the browser. No browser runs, or is billed, whose id you never got.
- With an `Idempotency-Key`, the create keeps going. Send it again with the same key to get the browser. Use a key when your client's timeout is shorter than a create can take.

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

### Pages get Chrome's defaults (camouflage wave 3, per organization)

This is off by default. Platinum turns it on for one organization at a time. It then applies to
headless and headful browsers created after that; a browser keeps what it was created with.

With it on, a page sees what it would see in Chrome, so some things wait for a user gesture:

- A popup opens, and media plays with sound, only after a gesture. A click your client sends is one. So is an evaluate with `userGesture: true`, which Playwright and Puppeteer send with every `evaluate`. A raw `Runtime.evaluate` without it gets `null` from `window.open`.
- A headless page that scrolls shows a 15 px scrollbar, as a headful one does. Screenshots keep their size.
- A frame from another site stores its data apart, keyed by the site that embeds it. A [saved profile](browsers-profiles.md) keeps each site's own storage, not what a site stored inside another site's frame.
- A page can change its history at most 200 times in 10 seconds.
- Pages get the WebMCP interfaces (`ModelContext`, `WebMCPEvent`) only with Chrome's origin trial token. The `WebMCP` CDP domain still answers your client.

Some things stay the guest's own, whatever the [fingerprint](browsers-identity.md): `navigator.gpu.requestAdapter()` resolves `null`, and with a `windows` or `mac` fingerprint the CSS system colors are Linux's (`ActiveText` is red, where Windows uses its link color).

Camouflage wave 4 adds two more, also off by default and turned on per organization. It includes everything in wave 3.

- Code your client runs in a page carries none of its library's names. A page that reads a stack from inside your `evaluate` sees no `UtilityScript` (Playwright) and no `pptr:` script URL (Puppeteer). Your code runs as you sent it.
- With a `windows` or `mac` fingerprint, a page's `CompressionStream("gzip")` names that system in its header, as Chrome there does.

### Open a page at create

Pass `start_url` to `create` to get the browser back already on a page. You skip the `connectOverCDP` and `goto` you would run before handing the browser to an agent or a person, for example a sign-in page behind a [live link](browsers-manage.md#share-a-live-view).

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

- `create` returns once the navigation has **committed**: the site's response headers arrived and the start tab holds its document. The page can still be loading. Wait for `load` in your client if you need it.
- The URL opens last, after the proxy, the profile's cookies and request signing are set up. Its first request goes out like every later one.
- The start tab is the browser's first page, the one that was `about:blank`. A 404 or 500 page commits like any page.
- `start_url` takes `http` and `https` URLs of up to 4096 characters. With `cdp_access: "restricted"` it takes public web addresses only: not a loopback, private, link-local or `localhost` address, and not Chromium's DevTools port. Anything else is a 400 before any browser is made.
- A navigation that fails (a name that does not resolve, a refused connection, a TLS error, a download) or does not commit within 30 seconds fails the create with `start_url_failed` and Chromium's reason, such as `net::ERR_NAME_NOT_RESOLVED`. No browser is left behind.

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
for example to debug a page. Pages can then tell that a client is attached, and a page your client
opens with its URL in one step (CDP's `Target.createTarget` with a `url`, not `newPage()` then
`goto()`) can run its first document before the fingerprint is in place. Your client's commands
also reach the browser exactly as sent, so even with human-like input on a mouse event with no `force`
reads `pressure` 0 (see [Fingerprint and proxies](browsers-identity.md#set-the-fingerprint)). The setting is fixed at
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

The mode is set at create and cannot change. It applies to every CDP URL of the browser, the dashboard's live view included. A browser created from a [sealed profile](browsers-profiles.md#seal-a-profile) is restricted when you leave `cdp_access` out, and `"full"` fails with `400 sealed_profile_requires_restricted_cdp`.

A restricted browser refuses:

- Reading cookies, such as `Network.getAllCookies`. Playwright's `context.cookies()` and `storageState()` fail.
- The `Cookie`, `Set-Cookie` and `Authorization` headers, and request bodies, in network events.
- Stored site data in bulk: `DOMStorage`, `IndexedDB` and `CacheStorage`.
- The browser's own files, file uploads by path, and `file://` pages. A page can still take [files you uploaded](browsers-files.md#upload-a-file-to-a-page).
- `localhost`, private addresses, Chromium's own pages and its DevTools port. Test a restricted browser against a public URL. Chromium cannot open a connection to the browser's own loopback or address at all, so a public name that resolves to `127.0.0.1`, or a redirect to it, loads nothing.
- A browser context with a proxy or network access of its own. Playwright's `browser.newContext({ proxy })` and Puppeteer's `createBrowserContext({ proxyServer })` fail. Without a proxy they work. Local network access permissions are not granted.
- Turning certificate checks off, such as `Security.setIgnoreCertificateErrors`, and getting past a certificate warning page. A proxy or network between the browser and a site cannot read its HTTPS traffic or the cookies sent with it.
- An intercepted `https` request sent on as `http`. Playwright's `route.continue({ url })` works within one scheme.
- Intercepting requests for the whole browser (`Fetch.enable` on the browser target). Intercept per page, as Playwright's and Puppeteer's routes do.
- The tab a [saved login](browsers-profiles.md#sign-in-with-a-saved-login) signs in with. A client never sees it.
- Saved passwords and autofill data. The browser saves no password, address or card, and fills none that a [full profile](browsers-profiles.md#save-a-whole-profile-directory) holds into a page.
- The File System Access API. No site reads or writes the browser's files through it.

A refused call answers a CDP error that names the method. The connection stays open. Playwright and Puppeteer drive pages as usual.

A client set to ignore certificate errors fails on a restricted browser. Turn the setting off: Playwright `ignoreHTTPSErrors`, Puppeteer `acceptInsecureCerts`, crawl4ai `ignore_https_errors`. crawl4ai turns it on by default (0.9.6), so a crawl that opens its own browser context fails until you pass `ignore_https_errors=False`.

Restricted CDP does not stop a page's own script. `document.cookie` still returns the cookies that are not httpOnly. And while the agent holds the URL, it acts as the signed-in user.

A restricted browser created before an update to these rules is brought up to date the next time it is resumed, or a CDP URL or live link is made for it while it runs. Its CDP connections close and Chromium restarts once, without its open tabs. Until then its earlier URLs and live links do not work, and a connection does not wake it while it is paused: resume it, then ask for a CDP URL. A failed update answers 503: ask for a CDP URL again. After three failures within an hour it answers `browser_cdp_restrict_stale`: create a new browser from the same profile. See [the errors](browsers-manage.md#errors).
A restricted browser takes only [extensions](browsers-extensions.md#restricted-cdp-and-sealed-profiles) that read no cookie or stored data and run no code of their own inside a page.

### When a browser runs out of memory

A browser short of memory closes its tabs one at a time, heaviest first, until it has room again. CDP reports each closed tab as crashed (`Target.targetCrashed`). The other tabs and the connections stay. While memory is short, its status can show `unresponsive`. In our tests it showed `running` again within 40 seconds.

A browser whose Chromium exits or stops answering restarts it. Open tabs may be lost. The profile on disk is kept. While it restarts, its status is `unresponsive`. Reconnect when it is `running` again.

## Watch a browser in the dashboard

Watch a browser by opening it in the dashboard. It opens in a browser tab of its own, like Chrome: tabs, an address bar, back, forward and reload. You see the page live, and you can take over the mouse and keyboard.

1. In **Browsers**, click **Open in a new tab** on the browser's row. **Launch & open** in **New browser** opens a new browser this way.
2. Click **Follow agent** (the crosshair button beside the address bar) to show whichever tab your code is using.
3. Click the page, or **Take control**, to send your mouse and keyboard to it. The agent's input is held until you press **Release** or `Esc`.
4. Type an address or a search in the address bar, and press Enter. Click **+** for a new tab.

A blank tab shows as an empty New Tab, with the address bar ready and a search box in the page. A browser that starts on Chromium's New Tab page shows it the same way. No live link acts on that page, so an address typed there opens in a new tab.

The view drives the browser over a `drive` [live link](browsers-manage.md#share-a-live-view), so its tabs and address bar work while you hold control. If the API refuses the `drive` mode, the view says so and does not connect.

A headful browser's view shows the whole window, with its tabs and address bar, at the display's pace. A headless browser's view shows the page.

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
| Viewport | 500 to 1920 wide, 300 to 1080 high, headless only |
| Recordings | 240 minutes or 1 GiB each, kept 7 days, 100 GiB per organization. See [Record sessions](browsers-recordings.md#limits). |
| Name | 1 to 64 characters |
| `start_url` | 4096 characters, committed within 30 seconds |
| Saved profile state | 4 MiB of JSON |
| Full profile archive | 256 MiB compressed, 1 GiB unpacked, 200,000 files; 100 MiB per upload through `api.platinum.dev` |
| Full profile versions kept | 3, the current one included |
| Full profile uploads and saves at once | 2 per organization on each API node |
| [Downloads and uploads](browsers-files.md#limits) | Downloads 256 MiB a file, 1 GiB and 1000 files per browser. Uploads 100 MiB a file, 1 GiB per browser. |
| Extensions | 5 per browser, 50 per organization; 10 MiB each uploaded, 40 MiB and 3000 files unpacked |
| Sites with `localStorage` in a saved profile | 400 |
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
| `solve_captchas_rate_limited` | 429 | Your organization reached its hourly limit of browsers with `solve_captchas`. Retry after the `Retry-After` seconds, or create one without it. |
| `browser_init_failed` | 500 | The browser did not become ready. Create it again. A failed create leaves no browser behind. |
| `browser_cdp_restrict_failed` | 500 | Restricted CDP could not be set up in the new browser. Create it again. No browser is left behind. |
| `browser_recording_failed` | 500 | `record: true`, and the recorder did not start in the new browser. Create it again. No browser is left behind. |
| `browser_recording_unavailable` | 503 | `record: true`, and the region cannot reach the object storage that recordings are kept in. |
| `browser_not_ready` | 503 | Chromium is restarting. Retry after the `Retry-After` seconds. From `create`: the browser started, but its CDP URL could not be issued. The browser is kept. Retry with the same `Idempotency-Key`, or [mint a CDP URL](browsers-manage.md#mint-a-fresh-cdp-url) for the id in the message. |
| `browser_template_unavailable` | 503 | The browser image is still being built, or its build failed and is being retried. Retry after the `Retry-After` seconds. |
| `start_url_failed` | 422 | The start tab could not open `start_url`. The message names Chromium's reason. No browser is left behind. |

Quota and credit errors are the same as for [sandboxes](sandboxes.md).

## Billing

A browser is billed as a sandbox of its size, from the moment its create hands it out. A create that fails costs nothing. Compute and memory are billed while it runs. Its disk is billed until you delete it, so a paused browser bills only its disk. The managed residential proxy is billed per GiB on top. Stored [recordings](browsers-recordings.md#billing) are metered as storage, at $0 for now. See [Billing](billing.md) for rates.
