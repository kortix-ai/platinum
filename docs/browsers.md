---
icon: Browser
title: Browsers
description: Headless Chromium you drive with Playwright over a CDP URL, with a profile that keeps its logins.
---

A browser is a headless Chromium that runs in its own isolated [sandbox](sandboxes.md) and keeps its profile on disk. You connect with Playwright, or any Chrome DevTools Protocol (CDP) client, through a private URL. Use browsers to give agents and scripts a real browser that stays signed in between runs.

Manage browsers with the calls below or in the **Browsers** tab of the [dashboard](https://www.platinum.dev/dashboard#browsers). If every `/v1/browsers` call returns `404 not_found`, Browsers are not enabled for your organization or deployment.

## Quickstart

Install the SDK and Playwright.

```ts
npm install @platinum-dev/sdk playwright
```
```python
pip install platinum-sdk playwright
```

Create a browser, connect, load a page, and clean up. `create` returns when the browser is ready to accept connections.

```ts
import { Platinum } from "@platinum-dev/sdk";
import { chromium } from "playwright";

const client = new Platinum({ url: process.env.PT_API_URL, token: process.env.PT_TOKEN });
const browser = await client.browsers.create({ name: "quickstart" });

const pw = await chromium.connectOverCDP(browser.cdp_url);
const context = pw.contexts()[0] ?? (await pw.newContext());
const page = await context.newPage();
await page.goto("https://example.com");
console.log(await page.title());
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
    print(page.title())
    pw.close()

client.browsers.delete(browser["id"])
```

`pw.close()` only disconnects Playwright. The browser keeps running, and keeps being billed, until you pause or delete it.

## Create a browser

The response is the browser plus a ready `cdp_url` and its `cdp_url_expires_at`.

```ts
const browser = await client.browsers.create({
  name: "checkout-bot",
  idle_timeout_minutes: 15,
  idempotencyKey: "checkout-bot-2026-11-11",
});
```
```python
browser = client.browsers.create(
    name="checkout-bot",
    idle_timeout_minutes=15,
    idempotency_key="checkout-bot-2026-11-11",
)
```
```bash
# Prints only the CDP URL, so you can pipe it.
pt browser create --name checkout-bot --idle-timeout 15
```
```curl
curl -X POST "$PT_API_URL/v1/browsers" -H "Authorization: Bearer $PT_TOKEN" \
  -H "Idempotency-Key: checkout-bot-2026-11-11" \
  -H "Content-Type: application/json" \
  -d '{"name": "checkout-bot", "idle_timeout_minutes": 15}'
```

| Option | Meaning |
|---|---|
| `name` | Optional label, 1 to 64 characters. |
| `idle_timeout_minutes` | Pause after this many idle minutes. `0` (the default) never pauses. At most 43200. |
| `region` | Optional [region](regions.md) to run in. |
| `max_duration_minutes` | Pause the browser once it has run this long in one go, 1 to 10080. See [Cost and limits](#cost-and-limits). CLI: `--max-duration`. |
| `on_expire` | `pause` (the default) or `delete`, at `expires_at`. Needs `max_duration_minutes`. CLI: `--on-expire`. |
| `profile_id` | A [saved profile](#saved-profiles) to start from, already signed in. |
| `cdp_access` | `restricted` lets CDP clients drive pages but not read cookies. See [Restricted CDP](#restricted-cdp). Default `full`. CLI: `--cdp-access`. |
| `console_events` | `true` sends the page's console calls and uncaught errors to your CDP client, and lets pages tell a client is attached. Default `false`. See [Console events](#console-events). CLI: `--console-events`. |
| `fingerprint` | The desktop the browser presents. See [Fingerprint](#fingerprint). `false` turns it off. |
| `proxy` | Route the browser through a [proxy](#use-a-proxy): your own, or the managed residential proxy. |
| `headful` | `true` runs Chromium [headful](#headful-browsers) instead of headless. Default `false`. CLI: `--headful`. |
| `web_bot_auth: { key_id }` | Signs under one of your organization's own keys instead. See [Web Bot Auth](#web-bot-auth). |
| `web_bot_auth` | `true` signs every http(s) request the browser sends (Web Bot Auth, RFC 9421) under the platform's key. Keys are published at `/.well-known/http-message-signatures-directory`. `400 web_bot_auth_unavailable` when the installation has no key. |
| `metadata` | String tags that reads return, such as your own user's id. See [Tag browsers and profiles](#tag-browsers-and-profiles). CLI: `--metadata key=value`, repeatable. |
| `Idempotency-Key` header | 8 to 255 characters. A retry with the same key returns the same browser with a fresh CDP URL. The CLI has no flag for it. |

### Headful browsers

With `headful: true`, Chromium runs as a desktop browser does: a real window, maximized on a virtual 1920x1080 screen below a 32-pixel top bar, with a desktop font set and WebGL (software rendered). A page sees a 1920x1080 screen with 1048 pixels of it available, a user agent without `HeadlessChrome`, and scrollbars. You drive it over CDP exactly like a headless browser. It has the same size and price, and starts the same way: from a memory image of a booted browser, not a cold boot. The display uses about 80 MB of its memory. `get` and `list` show `headful: true`. It combines with `fingerprint` (the screen is the display's 1920x1080 and its top bar; the rest of the fingerprint applies) and with `proxy`.

```ts
const browser = await client.browsers.create({ headful: true });
```
```python
browser = client.browsers.create(headful=True)
```
```bash
pt browser create --headful
```

### Browser images

Every browser starts from a prebuilt image that all organizations share, one per kind: headless and headful. You never build or set one up. Platinum builds both images by itself in its home region when a release starts, and checks them every 10 minutes. Every region uses those images.

While an image is built for the first time, a create of that kind answers `503 browser_template_unavailable` with `Retry-After: 60`. Retry after that delay. After a release that changes an image, creates keep starting on the previous image until the new one is ready. A create with `proxy` or `web_bot_auth` needs the new image, so it gets the same `503` until then. If a build fails, the `503` says so, and the build is retried automatically, waiting longer after each failure.

On a self-hosted deployment, an operator can start a build at once with `POST /v1/browsers/template` on the home region (admin only; send `{"headful": true}` for the headful image). This is optional.

## Connect

Pass the CDP URL to Playwright's `connectOverCDP`. No other setup is needed.

```ts
const pw = await chromium.connectOverCDP(browser.cdp_url);
const context = pw.contexts()[0] ?? (await pw.newContext());
```
```python
pw = p.chromium.connect_over_cdp(browser["cdp_url"])
context = pw.contexts[0] if pw.contexts else pw.new_context()
```

Reuse the first context to see the cookies and storage already in the profile. A new context starts empty.

To run a [browser-use](sdk/browser-use.md) agent on a browser, the Python SDK's `platinum.browser_use` adapter creates it, connects browser-use, and deletes or pauses it when the run ends.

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

The create's answer says `"console_events": true`.

## Drive a browser from an AI agent

The [MCP server](agents.md#drive-a-browser) has browser tools. An agent can create a browser, open pages, read them, click, type, and take screenshots without writing CDP or Playwright code. The server keeps the CDP URL to itself and never puts it in a tool result.

## Restricted CDP

A CDP URL normally gives full control, cookies included. One call such as `Network.getAllCookies` returns every cookie, httpOnly session cookies too. Create the browser with `cdp_access: "restricted"` before you hand its CDP URL to an AI agent. The agent can still drive every page. It cannot export the browser's session cookies or stored data through CDP.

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

The create's answer says `"cdp_access": "restricted"`. The mode is fixed at create and applies to every CDP URL of the browser, the dashboard's live view included. A browser's mode cannot be changed later.

What a restricted browser refuses:

- Reading cookies: `Network.getCookies`, `Network.getAllCookies` and `Storage.getCookies`. Playwright's `context.cookies()` and `storageState()` fail with a protocol error.
- Cookie and auth headers in network events. `Cookie`, `Set-Cookie`, `Authorization` and `Proxy-Authorization` are removed, with the cookie lists of the `ExtraInfo` events.
- Request bodies: `postData` is removed from network events, and `Network.getRequestPostData` is refused. A login form's password stays out of network logs.
- Stored site data in bulk: `DOMStorage`, `IndexedDB` and `CacheStorage`.
- The browser's files: file uploads by path (`DOM.setFileInputFiles`) and navigation to `file://`.
- The browser's own machine. Navigation, new tabs and rewritten requests cannot go to `localhost`, loopback, private or link-local addresses.
- Chromium's DevTools port, on any host, and Chromium's own pages, such as `chrome://` settings. A restricted browser starts on `about:blank`.
- Response bodies of anything but the public web, and sessions on a page that moved off it.
- Downloads outside one fixed folder. A client's `downloadPath` is replaced.
- History steps to entries the client has not listed. Playwright's and Puppeteer's `goBack` list them first and work.
- Any other channel past the filter, such as `Target.exposeDevToolsProtocol`.

Two layers enforce this. A Chromium policy keeps every page off `file://`, Chromium's own pages and its DevTools port, however the page got there. The CDP filter allows listed methods only and strips cookie data from events. The filter answers no client until it has proven the policy in force; otherwise every connection gets a 503. On its own, the filter cannot stop a page's own script or a redirect from moving it. It checks addresses by name, so a public name that points at the browser's machine passes.

The filter lists the methods it allows, not the ones it blocks. A method Chromium adds later is refused until Platinum lists it. A refused call answers a CDP error that names the method. The connection stays open.

What it cannot stop:

- A page script reads what the page itself can. `document.cookie` returns the cookies that are not httpOnly. `localStorage` and tokens kept in the page are readable too.
- While it holds the URL, the agent acts as the signed-in user. It can browse, buy and send as them.
- A site that shows its own session cookie in a page gives it away.
- An API key with access to the browser's sandbox controls it fully. Keep API keys away from the agent; give it the CDP URL only.

A restricted browser cannot open `localhost` or a private address, so test it against a public URL.

So the guarantee is narrow: httpOnly cookies and stored credentials cannot be exported through CDP. Restricted CDP does not stop an agent from misusing a session it is driving.

Playwright and Puppeteer work as usual. Navigate, click, type, fill forms, take screenshots, print PDFs, intercept requests and open new pages and contexts. Raw CDP sessions work too, within the same rules.

## List and get browsers

`list` returns one page as `{ rows, total, has_more }`. Neither `list` nor `get` returns a CDP URL.

```ts
const { rows, total } = await client.browsers.list({ limit: 20 });
const one = await client.browsers.get(browser.id);
console.log(total, one.status);
```
```python
result = client.browsers.list(limit=20)
one = client.browsers.get(browser["id"])
print(result["total"], one["status"])
```
```bash
pt browser list
pt browser get brw_01...
```
```curl
curl "$PT_API_URL/v1/browsers?limit=20" -H "Authorization: Bearer $PT_TOKEN"
curl "$PT_API_URL/v1/browsers/$BROWSER_ID" -H "Authorization: Bearer $PT_TOKEN"
```

`get` checks that the browser answers right now. `list` does not, so a browser that `get` reports as `unresponsive` can show as `running` in `list`.

Each browser carries `started_in_ms`: how long its create took, from the request to taking CDP connections. It is `null` while the browser starts and for one that never became ready. The dashboard shows it for each browser and the median above the list.

An organization enabled for several [regions](regions.md) sees the browsers of all of them in one `list`, newest first, and can `get`, `pause`, `resume`, `delete` or mint a CDP URL for any of them through the same API entry point. If a region does not answer, `list` still returns, without that region's browsers, and names it in `regions.unavailable`. Calls by id still reach browsers in the regions that answer.

### Browser statuses

| Status | Meaning |
|---|---|
| `starting` | Being created. |
| `running` | Ready for connections. |
| `unresponsive` | Running but not answering. It restarts on its own within about a minute. |
| `pausing` | Pause in progress. |
| `paused` | Paused. Only its disk is billed. |
| `resuming` | Resume in progress, or waking after a connection. |
| `failed` | Could not start. See `last_error`. |
| `deleted` | Deleted. |

`last_error` is set when the status is `failed` or `unresponsive`.

A browser whose sandbox is deleted through the sandbox API shows as `deleted`. About 10 minutes later it leaves `list` and its `total`. `get` still returns it by id, with `last_error` naming the cause.

### When a browser runs out of memory

A browser whose Chromium exits restarts it within a few seconds; one that stops answering is restarted within about a minute. Open tabs are lost. The profile on disk is kept. While it restarts, `get` shows `unresponsive`, and `cdp-url` returns `503 browser_not_ready` with a `Retry-After` header. Reconnect when the status is `running` again.

## Pause and resume

Pause a browser you are not using. Pausing closes every open CDP connection. `resume` returns once the browser is ready, with a fresh `cdp_url`.

```ts
await client.browsers.pause(browser.id);
const resumed = await client.browsers.resume(browser.id);
const pw2 = await chromium.connectOverCDP(resumed.cdp_url);
```
```python
client.browsers.pause(browser["id"])
resumed = client.browsers.resume(browser["id"])
pw2 = p.chromium.connect_over_cdp(resumed["cdp_url"])
```
```bash
pt browser pause brw_01...
pt browser resume brw_01...
```
```curl
curl -X POST "$PT_API_URL/v1/browsers/$BROWSER_ID/pause" -H "Authorization: Bearer $PT_TOKEN"
curl -X POST "$PT_API_URL/v1/browsers/$BROWSER_ID/resume" -H "Authorization: Bearer $PT_TOKEN"
```

You can also skip `resume`. Connecting with a valid CDP URL wakes a paused browser.

### Set an idle timeout

By default a browser never pauses by itself. Set `idle_timeout_minutes` to pause it after that many idle minutes.

The idle timer counts new connections, HTTP requests, and every message your client sends on an open CDP connection. Events the browser sends to your client do not count. A script that only listens, sending nothing for the whole timeout, still gets paused. Reconnect with a CDP URL to wake the browser.

### What a pause keeps

The profile on disk always survives a pause. Anything the browser wrote to it before the pause is there after the resume.

Memory may not survive. Plan for these to be lost:

- open pages and tabs
- session cookies not yet written to the profile
- live network connections
- logins that depend on any of the above

Write your code to reconnect, and to sign in again when a login is gone. To keep a login reliably, [save it to a profile](#saved-profiles).

## Cost and limits

A running browser bills compute until it is paused or deleted. A paused browser still bills its 10 GB disk, about $0.53 a month. These four tools keep a forgotten one from running up a bill.

### See what a browser has cost

`get` returns `usage`: what the browser has used since it was created, and an estimated cost.

```ts
const one = await client.browsers.get(browser.id);
console.log(one.usage?.running_seconds, one.usage?.estimated_cost_usd);
```
```python
one = client.browsers.get(browser["id"])
print(one["usage"]["running_seconds"], one["usage"]["estimated_cost_usd"])
```
```bash
# Prints the browser, then its usage and expiry on stderr.
pt browser get brw_01...
```
```curl
curl "$PT_API_URL/v1/browsers/$BROWSER_ID" -H "Authorization: Bearer $PT_TOKEN"
```

| Field | Meaning |
|---|---|
| `running_seconds` | Billed running time. |
| `egress_bytes` | Bytes the browser sent to the internet. |
| `residential_bytes` | Bytes through the managed proxy, both directions. |
| `estimated_cost_usd` | The sum of `breakdown_usd`: `compute`, `storage`, `requests`, `egress` and `residential`. |

The numbers are an estimate, not your bill. Running time and compute are the billed usage, as on the sandbox's `/usage`. Bytes are priced at the current per-GiB prices. Usage is metered about once a minute, so the last minute or two is missing. A `list` row has no `usage`.

`usage` is `null` when the usage read fails, or when another region forwarded the request. The rest of the browser is still returned.

### Cap how long a browser runs

Set `max_duration_minutes` on create, from 1 to 10080 (seven days). The browser is paused once it has run that long in one go. Reads show `expires_at`, when that happens.

```ts
const capped = await client.browsers.create({ max_duration_minutes: 60 });
console.log(capped.expires_at);
```
```python
capped = client.browsers.create(max_duration_minutes=60)
print(capped["expires_at"])
```
```bash
pt browser create --max-duration 60
```
```curl
curl -X POST "$PT_API_URL/v1/browsers" -H "Authorization: Bearer $PT_TOKEN" \
  -H "Content-Type: application/json" -d '{"max_duration_minutes": 60}'
```

The clock starts when the browser is ready. It starts again when you resume it, or when a client connects to it while paused. Nothing else restarts it: not a host move, a restart, a crash recovery or a failed pause. A paused browser has no `expires_at`. The pause comes within a minute of `expires_at`, and it keeps the profile, as any pause does.

Set `on_expire` to `delete` to delete the browser instead. A deleted browser's `last_error` says why. A browser whose sandbox has a live child sandbox is paused instead, and deleted once the child is gone. Resuming it cancels the pending delete. While the delete runs, a resume answers `409 sandbox_deleting`.

### Your organization's idle timeout

A create without `idle_timeout_minutes` gets your organization's default. It is `0` (never) unless your operator sets one. An operator sets it per organization, per plan, or for everyone. A create that names its own timeout keeps it.

The idle timer counts messages your client sends over CDP, so a script that is working is not paused.

### Running browsers and your limit

`list` sends an `X-Total-Running` header: how many of your browsers are running now. `limits` returns that count against how many browsers your resource pool fits.

```ts
const limits = await client.browsers.limits();
console.log(`${limits.running} running, ${limits.available} more fit`);
```
```python
limits = client.browsers.limits()
print(limits["running"], limits["available"])
```
```bash
pt api /v1/browsers/limits
```
```curl
curl "$PT_API_URL/v1/browsers/limits" -H "Authorization: Bearer $PT_TOKEN"
```

| Field | Meaning |
|---|---|
| `running` | Browsers running now. |
| `max_running` | Browsers your pool fits with nothing else running. |
| `available` | Browsers that fit now, beside your other sandboxes. |
| `pool` | `used` and `cap` of vCPU, memory and disk. |
| `default_idle_timeout_minutes` | What a create without `idle_timeout_minutes` gets. |
| `prices` | Dollars, as billed now: `running_hour_usd` for one running browser for an hour (vCPU and memory, plus disk while disk storage is billed; billed per second), and per GiB, `residential_gib_usd` through the managed proxy (both directions) on top of `egress_gib_usd` for bytes sent. |

A browser is a sandbox of 2 vCPU, 2048 MB and 10 GB. Your sandboxes share the same pool. Both counts are for the region that answers.

## Get a fresh CDP URL

A CDP URL expires: after that it opens no new connection, while a connection already open with it stays open. Mint a new one with `cdp-url`. This works while the browser is paused.

```ts
const { cdp_url, expires_at } = await client.browsers.cdpUrl(browser.id, { ttlSeconds: 600 });
```
```python
r = client.browsers.cdp_url(browser["id"], ttl_seconds=600)
print(r["cdp_url"], r["expires_at"])
```
```bash
pt browser cdp-url brw_01... --ttl 600
```
```curl
curl -X POST "$PT_API_URL/v1/browsers/$BROWSER_ID/cdp-url" \
  -H "Authorization: Bearer $PT_TOKEN" -H "Content-Type: application/json" \
  -d '{"ttl_seconds": 600}'
```

`ttl_seconds` accepts 60 to 86400. The default is 3600, which is also the lifetime of the URL that `create` and `resume` return.

### Rotate CDP URLs

Rotating invalidates every earlier CDP URL for the browser and returns a new one. The browser must be `running`.

```ts
const fresh = await client.browsers.cdpUrl(browser.id, { rotate: true });
```
```python
fresh = client.browsers.cdp_url(browser["id"], rotate=True)
```
```bash
pt browser cdp-url brw_01... --rotate
```
```curl
curl -X POST "$PT_API_URL/v1/browsers/$BROWSER_ID/cdp-url" \
  -H "Authorization: Bearer $PT_TOKEN" -H "Content-Type: application/json" \
  -d '{"rotate": true}'
```

## Live view

A live link shows a browser's screen to someone who must not hold its CDP URL. Embed it in your app, or send it to a person.

The control plane checks every command on the link against its mode. The page's own controls are not the boundary. A link holds no credential for the browser's CDP port, so it cannot become a full CDP connection.

| Mode | The person can | The person cannot |
|---|---|---|
| `view` | Watch every tab, follow the agent's tab, take a still. | Click, type, run script, read cookies or network traffic, or navigate. |
| `control` | Also click, type, scroll, reload, and answer dialogs. Clicks follow the page's own links, back links included. | Run script, read cookies, storage or network traffic, open a URL or a history entry by itself, or act on a tab that has moved to one of Chromium's own pages, a `file://` page or Chromium's DevTools port. |
| `drive` | Also open and close tabs, go to an address, step back or forward, and stop a load. | Run script in the browser's existing pages, or read cookies, storage or network traffic. Name anything but the public web, `data:` or `about:blank` as an address. Step to a history entry it was not shown, or close anything but a tab. Watch or act in a tab whose address names a loopback or private host, or Chromium's DevTools port. |

A `drive` link judges every address by its name, as written. A public page can still redirect a tab to a private address. The link then shows that tab no frames and no stills, and sends it no input. It also holds that tab's frames and stills for 300 ms after the tab was last there. Its stills then wait for the tab's next frame, for up to one more second. A public name that resolves to a private address is not caught: the link shows and drives that tab. This hiding is best effort, because it relies on Chromium reporting each move of a tab. A `data:` page that a `drive` link opens runs its own script.

The dashboard's own viewer uses a `drive` link, so its tab strip and address bar work while you hold a handoff. It uses no other link: if the API refuses the `drive` mode, the viewer says so and does not connect. The viewer opens in a browser tab of its own. A blank page with no title shows as an empty New Tab, with the address bar ready. An address typed there opens in that tab. An older browser starts on Chromium's New Tab page instead. No live link acts on that page, so an address typed there opens in a new tab.

A `control` or `drive` link acts from the browser's place on the network. A click on a page's link reaches whatever the browser can reach, including private networks beyond its host. A `drive` link browses as the browser's profile: it opens any public page signed in, an OAuth consent screen included. Mint `control` and `drive` links only for people you would let use the browser.

### Create a live link

```ts
const link = await client.browsers.liveUrl(browser.id, { mode: "view", ttlSeconds: 600 });
console.log(link.url);
```
```python
link = client.browsers.live_url(browser["id"], mode="view", ttl_seconds=600)
print(link["url"])
```
```bash
pt browser live-url brw_01... --mode view --ttl 600
```
```curl
curl -X POST "$PT_API_URL/v1/browsers/$BROWSER_ID/live-url" \
  -H "Authorization: Bearer $PT_TOKEN" -H "Content-Type: application/json" \
  -d '{"mode": "view", "ttl_seconds": 600}'
```

The answer has four fields you use:

- `url` is the page to show or embed.
- `cdp_url` is the same link as a CDP WebSocket URL, for a viewer of your own.
- `expires_at` ends new connections. A connection already open stays open.
- `id` names the link, so you can revoke it.

`mode` defaults to `view`; it also accepts `control` and `drive`. `ttl_seconds` accepts 60 to 86400, and the default is 3600. Mint one link per viewer.

### Embed the live page

```html
<iframe
  src="https://platinum.dev/live#wss://3000-01kx....sbx.platinum.dev/?t=lv1...."
  style="width: 100%; aspect-ratio: 16 / 10; border: 0"
  allow="clipboard-read; clipboard-write"></iframe>
```

Use the `url` from the answer as `src`. The page shows the browser's tabs and follows the tab the agent uses. A `view` link shows "View only" and sends no input. A `control` link sends your mouse and keyboard after you press "Take control".

Any site may frame the page. The link rides in the URL fragment, which no server receives. Whoever holds the URL has the link, so treat it as a secret.

The page posts messages to its parent window. Each is `{ type: "platinum.live", event }`, where `event` is `connected`, `disconnected` or `handoff_ended`. A `handoff_ended` message also carries `status`.

### Hand off to a person

A handoff gives a person control of the browser while the agent waits. Use it when a page needs a 2FA code, a login or a CAPTCHA.

```ts
const h = await client.browsers.handoff.start(browser.id, {
  instructions: "Enter the code we texted you, then press Done.",
  timeoutSeconds: 600,
});
// Show h.url to the person.
```
```python
h = client.browsers.handoff.start(browser["id"],
                                  instructions="Enter the code we texted you, then press Done.",
                                  timeout_seconds=600)
# Show h["url"] to the person.
```
```bash
pt browser handoff start brw_01... --instructions "Enter the code we texted you, then press Done." --timeout 600
```
```curl
curl -X POST "$PT_API_URL/v1/browsers/$BROWSER_ID/handoff" \
  -H "Authorization: Bearer $PT_TOKEN" -H "Content-Type: application/json" \
  -d '{"instructions": "Enter the code we texted you, then press Done.", "timeout_seconds": 600}'
```

The answer is a `control` link plus `handoff`. The page shows the instructions with a Done and a "Can't do it" button. A browser has one active handoff at a time. A second start answers 409 `handoff_active`.

While the handoff is active, connections made with the browser's CDP URL (the agent's) lose what would race the person:

- `block: "input"`, the default, keeps the agent's hands off. It refuses `Input` commands, `Page.navigate`, `reload`, history navigation and `stopLoading`, and opening, closing and switching tabs. It refuses dialogs and file inputs too, and the two ways to send a command the lock cannot read: `Target.sendMessageToTarget` and `Target.exposeDevToolsProtocol`. Every other command passes, script included. `Runtime.evaluate` and `Runtime.callFunctionOn` can still click, navigate or change the page, and read what the person types into it.
- `block: "all"` keeps the agent's hands and eyes off. It refuses every command except what keeps the browser responsive: `Runtime.runIfWaitingForDebugger`, target discovery and attach, `Page.screencastFrameAck`, and `Fetch.continueRequest`, `continueResponse` and `continueWithAuth`. Those three go on without overrides, so a paused request continues as the browser made it, and an auth challenge falls to the browser. Use `all` when the person types a password or a code.
  The agent's connection receives no page content either. No screencast frames reach it, so a screencast or a video it started before the handoff skips the handoff and resumes after it. The control plane acks the frames for it. Console messages, binding calls, exceptions, log entries, dialog text, and `DOM` and `Accessibility` events do not reach it either. It still receives target, frame, execution-context and load events, and the blanked `Network` and `Fetch` events, so its view of the page is current when the handoff ends. In those, every URL loses its query and fragment, in URL fields and in the headers that carry one (`Referer`, `Location`, `Origin`, and any URL inside `Link` or `Refresh`), and every tab title is blank. An answer to a command it sent before the handoff, such as a `Runtime.evaluate` waiting on a promise, is withheld: the agent gets a CDP error and can send the command again once the handoff ends. Until it does, Playwright's `page.url()` can show the URL without its query.

In both modes the agent's `Network`, `Fetch`, `Audits` and `DOMStorage` events lose request and response bodies, cookies, raw header lines, WebSocket and EventSource payloads, and storage values. `Network` events lose every header. `Fetch` events lose `Cookie`, `Set-Cookie` and `Authorization`, so the agent can still answer a paused request. Messages tunnelled to a non-flat session are dropped. Under `input` the agent still sees every other page event and every answer. What it set up before the handoff keeps running, such as an init script or a request handler.

Each refused command answers a CDP error that names the handoff. The connection stays open, and the agent can retry after the handoff ends.

Live links are not held. The handoff's own link acts during the handoff, and so does every other `control` or `drive` link, including the dashboard's viewer. The exception is a handoff's first moments. Each control-plane process learns of a new handoff on its next read, about a second later, and an agent connected through one that has not yet is not held. So the input of a `control` or `drive` link waits until every process has confirmed that it read the handoff, usually about a second, then goes on in order. The link's commands sent after it wait behind it. It waits until the handoff's `input_at` at most, 8.5 seconds after the handoff starts. By then a process that has not read the handoff holds every agent connection it has. If the person's control-plane process cannot reach the database, the input waits up to 5 seconds longer, 13.5 seconds after the start. The screencast is not held. A `view` link never acts. An agent that drives through a `control` link of its own is not held either, so give an agent the CDP URL, never a control link.

The lock holds connections that reach the browser through the control plane. A host's edge serves its port 80 to anyone unless its peer gate is enforced, and a CDP URL's token sent straight to the host's address would skip the lock. On a self-hosted installation, [gate each host's edge proxy](self-hosting/hardening.md#gate-each-hosts-edge-proxy) (`EDGE_PEER_GATE=enforce`).

A handoff ends in one of three ways. The person presses Done or "Can't do it", you complete it, or its timeout passes. `timeout_seconds` accepts 30 to 3600, and the default is 600. The handoff's link stops working when the handoff ends.

```ts
await client.browsers.handoff.complete(browser.id, { result: "done" });
const { handoff } = await client.browsers.handoff.get(browser.id);
```
```python
client.browsers.handoff.complete(browser["id"], result="done")
handoff = client.browsers.handoff.get(browser["id"])["handoff"]
```
```bash
pt browser handoff complete brw_01...
pt browser handoff status brw_01...
```
```curl
curl -X POST "$PT_API_URL/v1/browsers/$BROWSER_ID/handoff/complete" \
  -H "Authorization: Bearer $PT_TOKEN" -H "Content-Type: application/json" -d '{"result": "done"}'
curl "$PT_API_URL/v1/browsers/$BROWSER_ID" -H "Authorization: Bearer $PT_TOKEN"
```

The `handoff` field of `GET /v1/browsers/{id}` holds the active handoff, or the last one to end. Its `status` is `active`, `done`, `failed` or `timeout`. Poll it to learn when the agent may go on. Completing a handoff that is not active answers 409 `no_active_handoff`. To end only the handoff you started, pass its id as `handoff_id`. Another person's handoff then stays active, and the call answers 409.

### Revoke a live link

Revoking a link refuses new connections and closes open ones.

```ts
await client.browsers.revokeLiveUrl(browser.id, link.id);
```
```python
client.browsers.revoke_live_url(browser["id"], link["id"])
```
```bash
pt browser revoke-live-url brw_01... lvl_01...
```
```curl
curl -X DELETE "$PT_API_URL/v1/browsers/$BROWSER_ID/live-url/$LINK_ID" -H "Authorization: Bearer $PT_TOKEN"
```

[Rotating the CDP URL](#rotate-cdp-urls) revokes every live link of the browser.

### Build your own viewer

Connect any CDP client to `cdp_url`. Both modes accept discovery and screencast commands:

- `Target.setDiscoverTargets`, which the control plane answers itself and never sends on, and `getTargets`, `getTargetInfo`, `attachToTarget` with `flatten: true`, and `detachFromTarget`.
- `Page.startScreencast`, `stopScreencast`, `screencastFrameAck`, `captureScreenshot` and `getLayoutMetrics`.
- `Browser.getVersion`, and `Runtime.evaluate` of `performance.timeOrigin` only, with `returnByValue: true`.

A `control` link also accepts `Input.dispatchMouseEvent`, `dispatchKeyEvent`, `insertText`, `imeSetComposition`, `dispatchTouchEvent` and `dispatchDragEvent`. It accepts `Page.bringToFront`, `reload`, `getNavigationHistory` and `handleJavaScriptDialog` too. Any other command answers a CDP error, and the connection stays open.

A `control` link never steps through history: it refuses `Page.navigateToHistoryEntry`, and a mouse event whose `button` is `back` or `forward`. A tab that started on the new tab page keeps it in its history, and that page runs with powers no website has.

A session on one of Chromium's own pages (`chrome://`, the new tab page), a `file://` page or Chromium's DevTools port takes no command. A tab is judged by where it is now. The control plane turns on target discovery on every link's connection itself, so it learns of each move, whether by a page script, a redirect or a history step, whether or not your viewer asks. Your viewer receives discovery events only after it calls `Target.setDiscoverTargets`, which the control plane answers itself, without applying its `filter`. Pages on any host count as web pages, `localhost` included, so a link can show an app the agent runs in its sandbox. On a [restricted browser](#restricted-cdp) the browser's own rules apply underneath, so its tabs on `localhost` or a private address take no command either. A link to a restricted browser connects only once the browser has proven its policy in force, as any client does. Until then the connection waits, and if the proof fails it gets a 503.

Two more methods are answered by Platinum, not Chromium. `Platinum.getLiveInfo` returns the link's mode, expiry and active handoff. `Platinum.completeHandoff` with `{"result": "done"}` ends the handoff from its own link. The link also receives `Platinum.handoffStarted` and `Platinum.handoffEnded` events.

The live view uses CDP screencast frames, so it shows page content only. Native pickers, permission prompts and file choosers do not appear.

## Delete a browser

Deleting a browser deletes its disk and the profile on it, permanently. It never deletes a [saved profile](#saved-profiles). To keep the browser's logins, save them to a profile first.

```ts
await client.browsers.delete(browser.id);
```
```python
client.browsers.delete(browser["id"])
```
```bash
pt browser rm brw_01...
```
```curl
curl -X DELETE "$PT_API_URL/v1/browsers/$BROWSER_ID" -H "Authorization: Bearer $PT_TOKEN"
```

## Saved profiles

A saved profile stores a browser's login state under a name. Sign in once, save the profile, and start later browsers already signed in.

A profile holds the browser's cookies, including `httpOnly` and session cookies, and the `localStorage` of each site. It uses Playwright's [`storageState`](https://playwright.dev/docs/auth) format. A file Playwright wrote uploads as is, and a downloaded state works with `browser.newContext({ storageState })`.

### Save a login to a profile

Create an empty profile, sign in through a running browser, then save the browser into the profile.

```ts
const profile = await client.browsers.profiles.create("work");
// ... sign in through the browser's CDP URL ...
const saved = await client.browsers.saveProfile(browser.id, profile.id);
console.log(saved.cookie_count, saved.origins);
```
```python
profile = client.browsers.profiles.create("work")
# ... sign in through the browser's CDP URL ...
saved = client.browsers.save_profile(browser["id"], profile["id"])
print(saved["cookie_count"], saved["origins"])
```
```bash
pt browser profile create work
pt browser save-profile brw_01... bpf_01...
```
```curl
curl -X POST "$PT_API_URL/v1/browsers/profiles" -H "Authorization: Bearer $PT_TOKEN" \
  -H "Content-Type: application/json" -d '{"name": "work"}'
curl -X POST "$PT_API_URL/v1/browsers/$BROWSER_ID/save-profile" -H "Authorization: Bearer $PT_TOKEN" \
  -H "Content-Type: application/json" -d '{"profile_id": "'$PROFILE_ID'"}'
```

Saving needs a `running` browser and replaces what the profile held. The response shows the cookie count and origins, never the values.

### Start a browser from a profile

Pass `profile_id` to `create`. The state is loaded before `create` returns, so the first page you open is signed in.

```ts
const signedIn = await client.browsers.create({ profile_id: profile.id });
```
```python
signed_in = client.browsers.create(profile_id=profile["id"])
```
```bash
pt browser create --browser-profile bpf_01...
```
```curl
curl -X POST "$PT_API_URL/v1/browsers" -H "Authorization: Bearer $PT_TOKEN" \
  -H "Content-Type: application/json" -d '{"profile_id": "'$PROFILE_ID'"}'
```

An unknown profile fails with `404` before any browser is made. If the state cannot be loaded, the create fails with `browser_profile_load_failed` and no browser is left behind. The state is loaded once at start. Later changes made by sites stay in that browser only.

### Upload or download a profile

```ts
import { readFile } from "node:fs/promises";

await client.browsers.profiles.upload(profile.id, JSON.parse(await readFile("state.json", "utf8")));
const state = await client.browsers.profiles.download(profile.id);
```
```python
import json

with open("state.json") as f:
    client.browsers.profiles.upload(profile["id"], json.load(f))
state = client.browsers.profiles.download(profile["id"])
```
```bash
pt browser profile upload bpf_01... state.json
pt browser profile download bpf_01... state.json
```
```curl
curl -X PUT "$PT_API_URL/v1/browsers/profiles/$PROFILE_ID/state" -H "Authorization: Bearer $PT_TOKEN" \
  -H "Content-Type: application/json" --data-binary @state.json
curl "$PT_API_URL/v1/browsers/profiles/$PROFILE_ID/state" -H "Authorization: Bearer $PT_TOKEN" -o state.json
```

Downloading needs an API key with `browsers:write`. The CLI writes the file with mode `0600`. No key can download a [sealed profile](#sealed-profiles).

### Manage profiles

List, get, and delete profiles with `profiles.list`, `profiles.get`, and `profiles.delete` (`pt browser profile list | get | rm`). Reads show the name, cookie count, origins, size, `saved_at`, `exportable`, and `metadata`, never the values. Deleting a profile does not change browsers already started from it.

| A profile holds | A profile does not hold |
|---|---|
| Cookies, including `httpOnly` and session cookies | Partitioned cookies |
| `localStorage` for each site that has any | `sessionStorage`, IndexedDB, service workers, cache, history |

### Sealed profiles

A sealed profile keeps its state inside Platinum. Browsers still start from it, and saves and uploads still replace it. No API key can download its state, an admin key included.

Seal a profile when you create it, or seal it later. Sealing is permanent.

```ts
const sealed = await client.browsers.profiles.create("user-123", { exportable: false });
await client.browsers.profiles.update(profile.id, { exportable: false });
```
```python
sealed = client.browsers.profiles.create("user-123", exportable=False)
client.browsers.profiles.update(profile["id"], exportable=False)
```
```bash
pt browser profile create user-123 --sealed
pt browser profile seal bpf_01...
```
```curl
curl -X POST "$PT_API_URL/v1/browsers/profiles" -H "Authorization: Bearer $PT_TOKEN" \
  -H "Content-Type: application/json" -d '{"name": "user-123", "exportable": false}'
curl -X PATCH "$PT_API_URL/v1/browsers/profiles/$PROFILE_ID" -H "Authorization: Bearer $PT_TOKEN" \
  -H "Content-Type: application/json" -d '{"exportable": false}'
```

Reads show a sealed profile with `exportable: false`.

| Call | On a sealed profile |
|---|---|
| `create` with `profile_id` | Loads the state, as for any profile. |
| `save-profile`, `upload` | Replace the state, as for any profile. |
| `download` | Fails with `403 profile_sealed` for every API key. The audit log records each refusal. |
| `update` with `exportable: true` | Fails with `409 profile_sealed`. A sealed profile stays sealed. |
| `delete` | Deletes the profile and its state. |

Sealing stops downloads through the API. Code that drives a browser started from the profile can still read its cookies over CDP. Give a browser's CDP URL only to code you trust with the account.

## Tag browsers and profiles

Tag a browser or a profile with `metadata` to tie it to your own records. A platform that runs all its users under one organization can tag each row with the user's id. Then it lists one user's browsers and profiles with a filter.

`metadata` maps string keys to string values. Pass it to `create`, for a browser or a profile. Every read returns it, as `{}` when there is none.

```ts
const browser = await client.browsers.create({ metadata: { user_id: "user-123" } });
const profile = await client.browsers.profiles.create("user-123-work", { metadata: { user_id: "user-123" } });
```
```python
browser = client.browsers.create(metadata={"user_id": "user-123"})
profile = client.browsers.profiles.create("user-123-work", metadata={"user_id": "user-123"})
```
```bash
pt browser create --metadata user_id=user-123
pt browser profile create user-123-work --metadata user_id=user-123
```
```curl
curl -X POST "$PT_API_URL/v1/browsers" -H "Authorization: Bearer $PT_TOKEN" \
  -H "Content-Type: application/json" -d '{"metadata": {"user_id": "user-123"}}'
curl -X POST "$PT_API_URL/v1/browsers/profiles" -H "Authorization: Bearer $PT_TOKEN" \
  -H "Content-Type: application/json" -d '{"name": "user-123-work", "metadata": {"user_id": "user-123"}}'
```

A browser keeps the metadata it was created with. To change a profile's metadata, pass a new map to `profiles.update`. It replaces the old map whole.

```ts
await client.browsers.profiles.update(profile.id, { metadata: { user_id: "user-456" } });
```
```python
client.browsers.profiles.update(profile["id"], metadata={"user_id": "user-456"})
```
```bash
pt api PATCH /v1/browsers/profiles/bpf_01... -d '{"metadata": {"user_id": "user-456"}}'
```
```curl
curl -X PATCH "$PT_API_URL/v1/browsers/profiles/$PROFILE_ID" -H "Authorization: Bearer $PT_TOKEN" \
  -H "Content-Type: application/json" -d '{"metadata": {"user_id": "user-456"}}'
```

### List one user's browsers and profiles

Filter either list with `metadata[key]=value`. A row matches when its metadata holds every pair you pass, each value exactly. `total` and `has_more` count matching rows only.

```ts
const { rows } = await client.browsers.list({ metadata: { user_id: "user-123" } });
const profiles = await client.browsers.profiles.list({ metadata: { user_id: "user-123" } });
```
```python
rows = client.browsers.list(metadata={"user_id": "user-123"})["rows"]
profiles = client.browsers.profiles.list(metadata={"user_id": "user-123"})
```
```bash
pt browser list --metadata user_id=user-123
pt browser profile list --metadata user_id=user-123
```
```curl
curl -g "$PT_API_URL/v1/browsers?metadata[user_id]=user-123" -H "Authorization: Bearer $PT_TOKEN"
curl -g "$PT_API_URL/v1/browsers/profiles?metadata[user_id]=user-123" -H "Authorization: Bearer $PT_TOKEN"
```

`curl -g` stops curl from reading the brackets as a pattern.

| Rule | Limit |
|---|---|
| Key | 1 to 64 characters: letters, digits, `_`, `.`, `:` and `-` |
| Value | 1 to 512 characters |
| Keys per browser or profile | 50, and 16 KiB of JSON in all |
| Keys per filter | 5 |

Metadata or a filter that breaks these rules fails with `400 bad_request`. The API never ignores a filter. Metadata is not secret: every key that can read the row sees it.

## Fingerprint

Every browser presents one consistent desktop Chrome. The user agent and client hints have no
`HeadlessChrome` and agree with the platform. The browser also reports a real screen and window
size, core and memory counts, a WebGL GPU, languages, locale, timezone, network figures and
speech voices. The same values hold in every page, frame and worker, whatever client library
you connect with. Only the network figures vary a little from site to site, as Chrome's do.

The fingerprint is drawn from the saved profile when you pass `profile_id`, and from the browser
otherwise. So every browser you start from one profile is the same machine.

| Field | Meaning |
|---|---|
| `country` | ISO 3166-1 alpha-2, such as `DE`. Picks the languages and the timezone. Give your proxy's exit country. One of `US`, `CA`, `GB`, `IE`, `AU`, `NZ`, `IN`, `SG`, `DE`, `AT`, `CH`, `FR`, `BE`, `NL`, `ES`, `PT`, `IT`, `PL`, `SE`, `NO`, `DK`, `FI`, `BR`, `MX`, `AR`, `JP`, `KR`, `TW`, `HK`, `ZA`, `AE`, `IL`, `TR`. Default: the proxy's `country` when you give one, else the country a lookup through the proxy finds. Either must be in this list; otherwise `US`. |
| `timezone` | IANA timezone, such as `Europe/Berlin`. Overrides the country's. |
| `locale` | BCP 47 locale, such as `de-DE`. Overrides the country's first language. |
| `platform` | `linux` (the default, the browser's real OS), `windows` or `mac`. With `windows` or `mac`, the fonts and text rendering are still Linux's, so fingerprint checkers that compare them with the OS flag the browser. Keep `linux` unless a site needs another OS. |

The fingerprint covers 200 countries. That is every ISO country of 100,000 people or more, and all
of the EU and EEA. Each country leads with its main language, then English. Its timezones are
weighted by population. The data comes from Unicode CLDR, the IANA tz database and GeoNames. A
`country` outside the list is a 400 whose message lists every supported code. Behind a proxy that
exits outside it, the fingerprint stays as drawn: a US desktop unless you named a place.

```bash
curl -X POST https://api.platinum.dev/v1/browsers \
  -H "Authorization: Bearer $PLATINUM_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{"profile_id": "'$PROFILE_ID'", "fingerprint": {"country": "DE"}}'
```

Pass `"fingerprint": false` if your client applies a fingerprint of its own.

With a [proxy](#use-a-proxy), the fingerprint's `country` defaults to the proxy's `country` when you give one. While the fingerprint is on, it alone sets the timezone and languages; with `"fingerprint": false` they follow the proxy's exit.

With [console events](#console-events) on and the fingerprint on, `console.table` reaches your
client as a `console.log` message. And while a page has its own `Error.prepareStackTrace`, an
`Error` it logs arrives as its `Name: message` text. The page sees no difference.

## CAPTCHAs

A site can still show a CAPTCHA. Detect it first. Then hand it to a person, or solve it where the site allows.

### Detect a challenge

The [MCP server](agents.md#drive-a-browser) tool `browser_captcha_detect` names each challenge on a tab. It finds Cloudflare Turnstile, the Cloudflare challenge page, reCAPTCHA, hCaptcha and GeeTest. Each one has a `kind`, a `state`, the origin of its frame, and its box on screen. The state is `unsolved`, `solved` or `unknown`. The tool clicks nothing and runs no script in the page. While a challenge is unsolved, the agent should stop clicking and typing on the page.

```json
{
  "found": true,
  "challenges": [
    { "kind": "turnstile", "state": "unsolved", "frame": "https://challenges.cloudflare.com",
      "box": { "x": 40, "y": 132, "width": 300, "height": 65 }, "text": "Verify you are human", "solvable": true }
  ]
}
```

### Hand it to a person

A person can solve the challenge in the browser's live view. Open the dashboard, select **Browsers**, then the browser. The person uses their own mouse and keyboard there. Afterwards the agent calls `browser_captcha_detect` again to confirm the challenge is gone.

### Solve it

`browser_captcha_solve` tries to pass a Turnstile widget or the Cloudflare challenge page. It first waits a few seconds for a pass without a click. Then it clicks the checkbox with human-like mouse movement, up to three times. It returns `ok`, `kind`, `ms` and `clicks`. It never returns the token.

```json
{ "ok": true, "kind": "cloudflare_challenge", "ms": 6272, "clicks": 1 }
```

- Solving is off by default. Grant the `solve` group to turn it on: `pt mcp start --permissions read,exec,write,solve`.
- On the hosted MCP endpoint, add `?permissions=read,exec,write,solve` to the `/mcp` URL.
- Use a [headful browser](#headful-browsers). The Cloudflare challenge page refuses headless Chromium, however it clicks.
- It does not solve reCAPTCHA, hCaptcha or GeeTest. Hand those to a person.
- `timeout_s` sets how long it tries, from 5 to 55 seconds. The default is 45.

### Web Bot Auth browsers never solve

A browser created with `web_bot_auth: true` tells every site it is an automated agent. Solving a CAPTCHA there would evade the site's choice to challenge agents. So `browser_captcha_solve` refuses such a browser. Hand its challenges to a person instead. Keep identified agents and solving in separate browsers.

### Site terms

Some sites' terms forbid automated CAPTCHA solving. For example, Amazon's Conditions of Use forbid circumventing CAPTCHAs. You are responsible for solving only where a site allows it.

## Use a proxy

Pass `proxy` to `create` to send the browser's traffic through a proxy. The browser then presents the proxy's country: its timezone, `navigator.language`, `Intl` formats, and `Accept-Language` follow it. That is the `country` you pass, else the exit country a lookup through the proxy finds. With the [fingerprint](#fingerprint) on, a country outside its list presents as `US`. WebRTC sends no UDP around the proxy, so a page cannot read the browser's real address from ICE candidates. HTTP/3 is off, because it is UDP.

Bring your own HTTP, HTTPS, or SOCKS5 proxy:

```ts
const browser = await client.browsers.create({
  proxy: { server: 'socks5://proxy.example.com:1080', username: 'me', password: process.env.PROXY_PASSWORD, country: 'DE' },
});
console.log(browser.proxy); // { type: 'custom', server: 'socks5://proxy.example.com:1080', authenticated: true, exit_ip: '…', country: 'DE', timezone: 'Europe/Berlin', locale: 'de-DE' }
```

```python
browser = client.browsers.create(proxy={"server": "http://proxy.example.com:8080", "username": "me", "password": os.environ["PROXY_PASSWORD"]})
```

Or use the managed residential proxy, the same one sandboxes use with [`network.residential_proxy`](networking.md):

```bash
curl -X POST https://api.platinum.dev/v1/browsers \
  -H "Authorization: Bearer $PLATINUM_API_KEY" -H "Content-Type: application/json" \
  -d '{"proxy": {"type": "managed", "country": "US"}}'
```

| Field | Meaning |
|---|---|
| `type` | `custom` (the default when `server` is given) or `managed`. |
| `server` | `http://`, `https://`, or `socks5://` with host and port. Credentials can go in it (`http://user:pass@host:port`) instead of `username` and `password`, not both. |
| `username`, `password` | At most 255 bytes each. |
| `country` | ISO 3166-1 alpha-2, such as `US`. The United Kingdom is `GB`; `UK` is refused. For your own proxy, it sets only the timezone and languages; your proxy picks the exit. Without it, they follow the country an exit-IP lookup through the proxy reports. For `managed`, it picks the exit country. |

Before `create` returns, the browser makes one HTTPS request through the proxy to learn the exit IP and its country. A proxy that refuses the credentials fails the create with `proxy_auth_failed`. A proxy that cannot be reached fails it with `proxy_unreachable`. Nothing is left behind either way.

With the managed proxy, a failed lookup alone does not fail the create. The browser then sends a second HTTPS request through the same exit, to `www.cloudflare.com`. If that request gets any answer, the exit works and the browser starts. Its `exit_ip` then reads `null`, and its timezone and languages follow the `country` you pass. If neither request gets an answer, the exit is down. The create then fails with `proxy_exit_unreachable` and leaves nothing behind. Create the browser again to get a new exit.

Notes:

- Reads show `proxy` without the username or password. Platinum stores them encrypted and never logs or returns them. Inside the browser's VM, they sit unencrypted in a file only the proxy's forwarding process can read.
- Your own proxy is reached from inside the browser's VM, so it must be reachable from the internet. Chromium resolves no hostnames itself; the proxy does.
- Chromium's own background requests also go through the proxy.
- The managed proxy is billed per GiB like [the residential proxy for sandboxes](billing.md), and needs an organization that has bought credits. As for sandboxes, it carries ports 80 and 443. Hosts in the residential proxy's default bypass list, such as `github.com` and `*.platinum.dev`, are reached directly.
- The proxy is set at create and cannot be changed. Create a new browser to use a different one.

### One exit IP per profile

With the managed proxy, browsers started from one [saved profile](#saved-profiles) share one residential exit IP. Sites then see the same machine arrive from the same address on every run.

- The browsers keep that exit while the provider keeps it.
- The provider can replace it, on average after days.
- Two browsers from one profile running at once share the IP.
- Each `country` gets its own exit, so one profile used with `US` and `DE` has two.
- A browser without a profile gets its own exit IP.
- Your own proxy chooses its exit IP itself; this changes nothing for it.

## Security

A CDP URL gives full control of the browser, including its cookies and signed-in sessions. Treat it like a password and keep it out of logs and source control. To hand one to an AI agent, create the browser with [restricted CDP](#restricted-cdp).

- Mint short-lived URLs with `ttl_seconds`.
- Rotate to cut off every URL you handed out earlier, and every connection already open with one (closed with code 1008).
- Revoking an [API key](api-keys.md) stops it from minting new URLs. URLs it already minted keep working until they expire or you rotate.
- A browser is never reachable without a valid URL.

A saved profile is a credential too. Its session cookies can sign in without a password or a second factor.

- Profiles are stored encrypted.
- Every save, upload, and download is recorded in the [audit log](audit.md).
- A `browsers:read` key sees profile metadata only. Downloading the state needs `browsers:write`.
- No key can download a [sealed profile](#sealed-profiles), an admin key included.
- Keep downloaded state files out of source control.

## Web Bot Auth

A browser can sign every http(s) request it sends. Sites whose bot manager verifies signed agents, such as Cloudflare, can then recognize your agent. The signature is an [HTTP Message Signature](https://www.rfc-editor.org/rfc/rfc9421) in the [Web Bot Auth](https://datatracker.ietf.org/doc/draft-ietf-webbotauth-httpsig-protocol/) profile.

- `web_bot_auth: true` signs under the platform's key.
- `web_bot_auth: { "key_id": "..." }` signs under one of your organization's own keys.

Use your own key to keep your own reputation. A shared key gives every customer one identity. Cloudflare can [revoke every bot an organization owns](https://developers.cloudflare.com/bots/concepts/bot/signed-agents/policy/) after repeated violations.

### Create a signing key

Platinum generates an Ed25519 key for you. The private key is stored encrypted and is never returned.

```ts
const key = await client.browsers.signingKeys.create({ name: "checkout-agent" });
console.log(key.id, key.signature_agent);
```
```python
key = client.browsers.signing_keys.create(name="checkout-agent")
print(key["id"], key["signature_agent"])
```
```bash
pt browser signing-key create --name checkout-agent
```
```curl
curl -X POST "$PT_API_URL/v1/browsers/signing-keys" -H "Authorization: Bearer $PT_TOKEN" \
  -H "Content-Type: application/json" -d '{"name": "checkout-agent"}'
```

To bring your own key, upload its private key as PKCS#8 PEM or as a JWK. Only Ed25519 keys are accepted. Any other type fails with `400 unsupported_key_type`.

```ts
import { readFile } from "node:fs/promises";

const own = await client.browsers.signingKeys.create({ private_key: await readFile("key.pem", "utf8") });
```
```python
with open("key.pem") as f:
    own = client.browsers.signing_keys.create(private_key=f.read())
```
```bash
# Make a key with: openssl genpkey -algorithm ed25519 -out key.pem
pt browser signing-key create --private-key-file key.pem
```
```curl
jq -n --rawfile k key.pem '{private_key: $k}' | curl -X POST "$PT_API_URL/v1/browsers/signing-keys" \
  -H "Authorization: Bearer $PT_TOKEN" -H "Content-Type: application/json" --data-binary @-
```

A key reads back with its public key only.

| Field | Meaning |
|---|---|
| `id` | The key's JWK thumbprint ([RFC 7638](https://www.rfc-editor.org/rfc/rfc7638)). Sites see it as `keyid`. |
| `public_key` | The public key as a JWK. |
| `source` | `generated` or `uploaded`. |
| `signature_agent` | The URL each signature names in its `Signature-Agent` header. |
| `directory_url` | Where Platinum serves this key's signed key directory. |
| `status` | `active`, then `retiring` after a rotation, then `retired` when the overlap ends. |
| `replaces`, `replaced_by`, `retires_at` | The rotation this key is part of. |

List keys with `signingKeys.list` and read one with `signingKeys.get` (`pt browser signing-key list | get`). Reads need `browsers:read`. Creating, rotating, and deleting need `browsers:write`. Each create, rotation, and delete is recorded in the [audit log](audit.md).

### Sign with your key

Pass the key's `id` as `web_bot_auth.key_id`. A key that is not your organization's fails with `404 signing_key_not_found`.

```ts
const browser = await client.browsers.create({ web_bot_auth: { key_id: key.id } });
```
```python
browser = client.browsers.create(web_bot_auth={"key_id": key["id"]})
```
```bash
pt browser create --web-bot-auth-key "$KEY_ID"
```
```curl
curl -X POST "$PT_API_URL/v1/browsers" -H "Authorization: Bearer $PT_TOKEN" \
  -H "Content-Type: application/json" -d '{"web_bot_auth": {"key_id": "'$KEY_ID'"}}'
```

`get` shows the key as `web_bot_auth_key_id`. The private key never enters the browser. The browser asks Platinum for one signature per site, good for one minute. If signing fails, that request goes out unsigned.

Each request carries three headers.

```http
Signature-Agent: "https://api.platinum.dev/v1/web-bot-auth/directories/wbd_..."
Signature-Input: sig1=("@authority" "signature-agent");created=1764700000;keyid="...";alg="ed25519";expires=1764700060;nonce="...";tag="web-bot-auth"
Signature: sig1=:...:
```

This is the form [Cloudflare's verifier](https://developers.cloudflare.com/bots/reference/bot-verification/web-bot-auth/) accepts.

- The key is Ed25519, the key type Cloudflare verifies.
- `Signature-Agent` is a quoted string. Cloudflare refuses the dictionary form of newer drafts.
- `keyid` is the key's JWK thumbprint, and `tag` is `web-bot-auth`.
- `expires` is one minute after `created`. Cloudflare keeps no nonce list, so a short life limits replay.

### Key directories

By default, a key names your organization's directory on Platinum, at `/v1/web-bot-auth/directories/<id>`. It is a JSON Web Key Set of your organization's keys, and no one else's. Its media type is `application/http-message-signatures-directory+json`. Each key signs the response, as the draft recommends. Verifiers that follow the draft fetch the directory from the `Signature-Agent` URL.

To use your own domain, pass `signature_agent` when you create the key. Then serve the directory at `/.well-known/http-message-signatures-directory` on that host. You can proxy that path to the key's `directory_url`. Pass the body and the `Content-Type`, `Content-Digest`, `Signature-Input`, and `Signature` headers through unchanged. Platinum signs that response for your host, so a key Platinum generated works too.

### Register with Cloudflare

Cloudflare verifies the agents in its [signed agents](https://developers.cloudflare.com/bots/concepts/bot/signed-agents/) program. It requires the key directory at `/.well-known/http-message-signatures-directory` on your host. So register a key that has your own `signature_agent`.

1. Create a key with `signature_agent` on your host, and serve its directory there.
2. In the Cloudflare dashboard, go to **Manage Account** > **Configurations** > **Bot Submission Form**.
3. For **Verification Method**, choose **Request Signature**.
4. For **Validation Instructions**, enter your key directory URL, then submit.
5. Follow the request under **BotBase** > **Submission history**.

[Cloudflare's Web Bot Auth guide](https://developers.cloudflare.com/bots/reference/bot-verification/web-bot-auth/) has the full steps. A signed agent must follow Cloudflare's [policy](https://developers.cloudflare.com/bots/concepts/bot/signed-agents/policy/).

### Rotate a key

Rotation adds a new key beside the old one, with the same `signature_agent`. Both stay published, and both sign, for `overlap_seconds`. The default is one day. A browser keeps signing with the key it was created with. When the overlap ends, the old key leaves the directory. Its browsers then sign with the newest key.

```ts
const next = await client.browsers.signingKeys.rotate(key.id, { overlap_seconds: 86400 });
```
```python
next_key = client.browsers.signing_keys.rotate(key["id"], overlap_seconds=86400)
```
```bash
pt browser signing-key rotate "$KEY_ID" --overlap 86400
```
```curl
curl -X POST "$PT_API_URL/v1/browsers/signing-keys/$KEY_ID/rotate" -H "Authorization: Bearer $PT_TOKEN" \
  -H "Content-Type: application/json" -d '{"overlap_seconds": 86400}'
```

Pass `private_key` to rotate to a key you bring. A key rotates once; rotate its newest successor next. After a leak, rotate with `overlap_seconds: 0`. Verifiers may then miss the new key until their cached directory expires.

### Delete a key

Deleting a key removes it and its stored private key. Within 30 seconds, its browsers move to the newest key of its rotation. With no key left, they send requests unsigned.

```ts
await client.browsers.signingKeys.delete(key.id);
```
```python
client.browsers.signing_keys.delete(key["id"])
```
```bash
pt browser signing-key rm "$KEY_ID"
```
```curl
curl -X DELETE "$PT_API_URL/v1/browsers/signing-keys/$KEY_ID" -H "Authorization: Bearer $PT_TOKEN"
```

## Errors

Errors use the standard `{ error, code }` shape.

| Code | Status | Meaning |
|---|---|---|
| `bad_request` | 400 | A field is invalid, or an uploaded state is not a valid `storageState`. |
| `idempotency_key_invalid` | 400 | The `Idempotency-Key` is not 8 to 255 characters. |
| `forbidden` | 403 | Downloading a profile's state needs `browsers:write`. |
| `profile_sealed` | 403 | The profile is sealed. No key can download its state. |
| `not_found` | 404 | No such browser or profile in your organization, or Browsers are not enabled. |
| `browser_not_running` | 409 | The call needs a `running` browser, such as pause, rotate, or save-profile. |
| `browser_not_paused` | 409 | `resume` needs a `paused` browser. |
| `in_progress` | 409 | A create with this `Idempotency-Key` is still running. Retry shortly. |
| `name_taken` | 409 | A profile with that name already exists in your organization. |
| `profile_sealed` | 409 | You cannot make a sealed profile exportable again. |
| `payload_too_large` | 413 | The profile state is over 4 MiB. |
| `proxy_invalid` | 400 | The `proxy` is not a valid server, or gives the credentials twice. |
| `proxy_auth_failed` | 400 | The proxy refused the username and password. Nothing is left behind. |
| `residential_proxy_unavailable` | 400 | The managed proxy is not available on this deployment. |
| `unsupported_key_type` | 400 | An uploaded signing key is not Ed25519. |
| `web_bot_auth_unavailable` | 400 | `web_bot_auth: true` on an installation with no platform key. |
| `signing_key_not_found` | 404 | No such signing key in your organization. |
| `signing_key_exists` | 409 | That key is already one of your organization's signing keys. |
| `signing_key_rotated` | 409 | The key was already rotated. Rotate its newest successor. |
| `signing_key_retired` | 409 | The key's overlap ended. Create the browser with its successor. |
| `signing_key_limit` | 409 | Your organization holds 20 signing keys. Delete a retired one first. |
| `residential_proxy_requires_payment` | 402 | The managed proxy needs an organization that has bought credits. |
| `residential_proxy_budget_exhausted` | 503 | The platform's managed proxy traffic for the month has reached its limit. Nothing is left behind. |
| `proxy_unreachable` | 502 | The proxy could not be reached, or refused the connection. Nothing is left behind. |
| `proxy_exit_unreachable` | 502 | The managed proxy's exit answers no request. The create leaves nothing behind. Create the browser again to get a new exit. |
| `browser_init_failed` | 502 | The browser did not become ready. Nothing is left behind; create again. |
| `browser_profile_load_failed` | 502 | The profile could not be loaded into the new browser. Nothing is left behind. |
| `browser_profile_save_failed` | 502 | The browser's state could not be read. The profile is unchanged. |
| `browser_cdp_restrict_failed` | 502 | Restricted CDP could not be set up or proven in the new browser. Nothing is left behind. |
| `browser_console_events_failed` | 500 | Console events could not be turned on in the new browser. Nothing is left behind. |
| `browser_not_ready` | 503 | The browser is not answering. Retry after `Retry-After` seconds. |
| `browser_not_ready` | 504 | `resume` finished but the browser was not ready in time. It stays running; call `get` and connect when it is `running`. |
| `browser_template_unavailable` | 503 | The [browser image](#browser-images) is still being built, which takes a few minutes, or its build failed and is being retried. Retry after `Retry-After` seconds. |

Quota and credit errors are the same as for [sandboxes](sandboxes.md).

## Limits

| Limit | Value |
|---|---|
| Size of a browser | 2 vCPU, 2048 MB memory, 10 GB disk |
| Chromium per browser | One, with one profile. Create more browsers to work in parallel. |
| CDP URL lifetime | 60 to 86400 seconds, default 3600 |
| Maximum run time | 1 to 10080 minutes in one go, or none |
| Idle timeout | 0 (never) to 43200 minutes |
| Signing keys per organization | 20, retired keys included |
| Saved profile size | 4 MiB of state JSON |
| Page size for `list` | 1 to 200, default 50 |
| Metadata per browser or profile | 50 keys of 1 to 64 characters, values of 1 to 512 characters, 16 KiB in all |
| Metadata filter keys per `list` | 5 |

A browser is billed as a sandbox of its size. See [billing](billing.md).
