---
icon: Globe
title: Browsers
description: Headless Chromium with a persistent profile, driven over the Chrome DevTools Protocol.
---

A browser is one headless Chromium with its own persistent profile, running inside its own [sandbox](sandboxes.md). You drive it with ordinary Playwright over a CDP URL.

Browsers are off until an operator turns on `flags.browsers_enabled` in the control plane config. While the flag is off, every `/v1/browsers` call returns `404 not_found` and the dashboard hides the tab.

## Create a browser

`create` returns after Chromium accepts connections. The response includes `cdp_url` and `cdp_url_expires_at`. Treat the CDP URL as a credential.

An `Idempotency-Key` header (8 to 255 characters) makes a retry safe. A replay returns the same browser with a fresh CDP URL.

```ts
import { Platinum } from "@platinum-dev/sdk";

const client = new Platinum({ url: process.env.PT_API_URL, token: process.env.PT_TOKEN });
const browser = await client.browsers.create({
  name: "checkout-bot",
  idempotencyKey: "checkout-bot-2026-11-11",
});
console.log(browser.id, browser.cdp_url);
```
```python
import os
from platinum import Platinum

client = Platinum(token=os.environ["PT_TOKEN"], api_url=os.environ["PT_API_URL"])
browser = client.browsers.create(
    name="checkout-bot",
    idempotency_key="checkout-bot-2026-11-11",
)
print(browser["id"], browser["cdp_url"])
```
```bash
# The CLI prints only the CDP URL. It has no idempotency flag.
pt browser create --name checkout-bot
```
```curl
curl -X POST "$PT_API_URL/v1/browsers" -H "Authorization: Bearer $PT_TOKEN" \
  -H "Idempotency-Key: checkout-bot-2026-11-11" \
  -H "Content-Type: application/json" \
  -d '{"name": "checkout-bot"}'
```

A browser has a fixed size: 2 vCPU, 2048 MB of memory, and 10 GB of disk.

### When the browser runs out of memory

A browser short of memory stops its largest process to stay usable. That can be Chromium or the browser server. The browser server restarts by itself within a few seconds and starts a new Chromium. The open tabs are lost. The profile on disk stays.

While Chromium is down, `get` shows the status `unresponsive` with a `last_error`. `cdp-url` fails with `503 browser_not_ready` and a `Retry-After` header. Reconnect when the status is `running` again.

## Connect with Playwright

Pass the CDP URL to `connectOverCDP`. Playwright and Platinum do not need any other setup.

```ts
import { chromium } from "playwright";

const pw = await chromium.connectOverCDP(browser.cdp_url);
const context = pw.contexts()[0] ?? (await pw.newContext());
const page = await context.newPage();
await page.goto("https://example.com");
console.log(await page.title());
await pw.close(); // disconnects; the browser keeps running
```
```python
from playwright.sync_api import sync_playwright

with sync_playwright() as p:
    pw = p.chromium.connect_over_cdp(browser["cdp_url"])
    context = pw.contexts[0] if pw.contexts else pw.new_context()
    page = context.new_page()
    page.goto("https://example.com")
    print(page.title())
    pw.close()  # disconnects; the browser keeps running
```

## Drive a browser from an AI agent

The [MCP server](agents.md#drive-a-browser) has browser tools. An agent can create a browser, open pages, read them, click, type, and take screenshots without writing CDP or Playwright code. The server keeps the CDP URL to itself and never puts it in a tool result.

## List and get browsers

`list` returns one page of `{ rows, total, has_more }`. Neither `list` nor `get` returns a CDP URL.

```ts
const page = await client.browsers.list({ limit: 20 });
const one = await client.browsers.get(browser.id);
console.log(page.total, one.status);
```
```python
page = client.browsers.list(limit=20)
one = client.browsers.get(browser["id"])
print(page["total"], one["status"])
```
```bash
pt browser list
pt browser get brw_01...
```
```curl
curl "$PT_API_URL/v1/browsers?limit=20" -H "Authorization: Bearer $PT_TOKEN"
curl "$PT_API_URL/v1/browsers/$BROWSER_ID" -H "Authorization: Bearer $PT_TOKEN"
```

A browser has one of these statuses: `starting`, `running`, `unresponsive`, `pausing`, `paused`, `resuming`, `failed`, or `deleted`. A `failed` or `unresponsive` browser carries `last_error`.

`get` asks Chromium whether it answers. `list` does not ask, so a browser that `get` shows as `unresponsive` is `running` in `list`.

## Pause and resume

Pause closes every CDP WebSocket. Reconnect after you resume. `resume` returns after CDP is ready and includes a fresh `cdp_url`.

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

### Idle timeout

A browser never pauses by itself by default. It runs, and its sandbox is billed, until you pause or delete it. Pause browsers you are not using.

`idle_timeout_minutes` above 0 pauses the browser after that many idle minutes. The idle timer counts new connections and HTTP requests only. Messages on a CDP connection that is already open do not reset it. A browser in active use over one long connection therefore still pauses when the timer ends, and the connection closes. Connect again with a CDP URL to wake it.

### What a pause keeps

The profile on disk is durable across pause and resume. Anything Chromium wrote to the profile before the pause is there after the resume.

Memory is best effort. Platinum saves it when the host can, but does not promise it. Do not rely on any of these surviving a pause:

- open pages and tabs
- session cookies that Chromium has not flushed to disk
- live network connections
- site logins that depend on the items above

Design your code to reconnect and, when a login is lost, sign in again.

## Get a fresh CDP URL

`cdp-url` mints a new URL for an existing browser. It works while the browser is paused. Connecting to a valid CDP URL wakes a paused browser.

An invalid or missing token never wakes a browser. The edge checks the token before it wakes anything.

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

`ttl_seconds` accepts 60 to 86400. The default is 3600.

### Rotate CDP URLs

Rotate invalidates every earlier CDP URL for the browser. The browser must be `running`. On any other status the call fails with `409 browser_not_running`.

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

## Delete a browser

Deleting a browser deletes its sandbox and its disk. Its Chromium profile is gone permanently. To keep its logins, [save them to a profile](#saved-profiles) first. Deleting a browser never deletes a saved profile.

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

A saved profile holds a browser's login state under a name: its cookies (including `httpOnly` and session cookies) and the `localStorage` of every site it visited. Start a new browser from a profile and it is already signed in.

The stored format is Playwright's [`storageState`](https://playwright.dev/docs/auth) JSON. A file Playwright wrote uploads as is, and a downloaded state works with `browser.newContext({ storageState })`.

Create a profile, sign in once in a browser, then save that browser into the profile:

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

Saving needs a `running` browser. It overwrites what the profile held, and answers with counts and origins, never values.

Start a browser from the profile with `profile_id`. The state is loaded after Chromium starts and before `create` returns, so the first page you open is signed in:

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

A missing profile is a `404` before any browser is made. If the state cannot be loaded, the create fails with `browser_profile_load_failed` and Platinum cleans up the browser. The state is written once: pages that change their `localStorage` afterwards keep their changes.

Upload or download a state directly:

```ts
await client.browsers.profiles.upload(profile.id, JSON.parse(await fs.readFile("state.json", "utf8")));
const state = await client.browsers.profiles.download(profile.id);
```
```python
client.browsers.profiles.upload(profile["id"], json.load(open("state.json")))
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

List, get and delete profiles with `profiles.list`, `profiles.get` and `profiles.delete` (`pt browser profile list | get | rm`). Reads show the name, cookie count, origins, size and `saved_at`, never the values. Deleting a profile does not touch browsers already started from it.

What a profile holds, and what it does not:

- Cookies, including `httpOnly` and session cookies. Partitioned cookies are not saved.
- `localStorage`, for each origin that has any.
- Not `sessionStorage`, IndexedDB, service workers, cache or history.
- At most 4 MiB of state JSON. A larger upload or save is refused with `413 payload_too_large`.

A profile is a credential. Its session cookies sign in without a password or a second factor. Platinum stores it encrypted, records every save, upload and download in the audit log, and lets only a key with `browsers:write` download it. A `browsers:read` key sees the metadata only. Keep downloaded state files out of source control.

## Security

A CDP URL grants full control of the browser, including its cookies and logged-in sessions. Keep it out of logs and source control.

- CDP URLs expire. Mint short-lived ones with `ttl_seconds`.
- Rotate to invalidate every earlier URL.
- Revoking an [API key](api-keys.md) stops that key from minting new CDP URLs. To cut off URLs already minted, rotate.
- Platinum never exposes the browser without a token.

## One profile, one writer

A browser has exactly one Chromium and one profile, so exactly one Chromium writes the profile. To work in parallel, create more browsers.

## Errors

Errors use the standard `{ error, code }` shape.

| Code | Status | Meaning |
|---|---|---|
| `not_found` | 404 | No such browser or profile, one in another organization, or browsers are off. |
| `browser_not_running` | 409 | The call needs a `running` browser (for example `rotate`). |
| `browser_not_paused` | 409 | The call needs a `paused` browser. |
| `browser_not_ready` | 503 | Chromium does not answer. The browser server restarts by itself; retry after `Retry-After` seconds. |
| `browser_init_failed` | 502 | Chromium did not become ready. Platinum cleaned up the browser. |
| `browser_profile_load_failed` | 502 | The profile's state could not be loaded into the new browser. Platinum cleaned up the browser. |
| `browser_profile_save_failed` | 502 | The running browser's state could not be read. The profile is unchanged. |
| `name_taken` | 409 | A profile with that name already exists in the organization. |
| `payload_too_large` | 413 | A profile state over 4 MiB. |
| `browser_template_unavailable` | 503 | The browser image is not ready yet. While it builds the response carries `Retry-After`; retry then. |

Quota and credit errors from the [sandbox](sandboxes.md) layer pass through unchanged.

## Limits of this version

- No managed proxies.
- No CAPTCHA solving.
- No session recordings.
- No compatibility with any other browser provider's API.

Billing and quotas are those of the underlying sandbox. See [billing](billing.md).
