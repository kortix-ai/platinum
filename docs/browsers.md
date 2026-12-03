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
| `profile_id` | A [saved profile](#saved-profiles) to start from, already signed in. |
| `fingerprint` | The desktop the browser presents. See [Fingerprint](#fingerprint). `false` turns it off. |
| `proxy` | Route the browser through a [proxy](#use-a-proxy): your own, or the managed residential proxy. |
| `headful` | `true` runs Chromium [headful](#headful-browsers) instead of headless. Default `false`. CLI: `--headful`. |
| `web_bot_auth` | `true` signs every http(s) request the browser sends (Web Bot Auth, RFC 9421) under the platform's key. Keys are published at `/.well-known/http-message-signatures-directory`. `400 web_bot_auth_unavailable` when the installation has no key. |
| `metadata` | String tags that reads return, such as your own user's id. See [Tag browsers and profiles](#tag-browsers-and-profiles). CLI: `--metadata key=value`, repeatable. |
| `Idempotency-Key` header | 8 to 255 characters. A retry with the same key returns the same browser with a fresh CDP URL. The CLI has no flag for it. |

### Headful browsers

With `headful: true`, Chromium runs as a desktop browser does: a real window, maximized on a virtual 1920x1080 screen, with a desktop font set and WebGL (software rendered). A page sees a 1920x1080 screen, a user agent without `HeadlessChrome`, and scrollbars. You drive it over CDP exactly like a headless browser. It has the same size and price; the display uses about 80 MB of its memory. `get` and `list` show `headful: true`. It combines with `fingerprint` (the screen is the display's 1920x1080; the rest of the fingerprint applies) and with `proxy`.

```ts
const browser = await client.browsers.create({ headful: true });
```
```python
browser = client.browsers.create(headful=True)
```
```bash
pt browser create --headful
```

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

## Drive a browser from an AI agent

The [MCP server](agents.md#drive-a-browser) has browser tools. An agent can create a browser, open pages, read them, click, type, and take screenshots without writing CDP or Playwright code. The server keeps the CDP URL to itself and never puts it in a tool result.

## List and get browsers

`list` returns your live browsers, newest first, one page at a time. A page is `{ rows, has_more, next_cursor, total }`. Neither `list` nor `get` returns a CDP URL.

```ts
const page = await client.browsers.list({ limit: 20 });
console.log(page.total, page.rows.length);
for await (const b of client.browsers.list()) console.log(b.id, b.status);
const one = await client.browsers.get(browser.id);
```
```python
page = client.browsers.list(limit=20)
print(page["total"], len(page["rows"]))
for b in client.browsers.list():
    print(b["id"], b["status"])
one = client.browsers.get(browser["id"])
```
```bash
pt browser list
pt browser list --all
pt browser get brw_01...
```
```curl
curl "$PT_API_URL/v1/browsers?limit=20" -H "Authorization: Bearer $PT_TOKEN"
curl "$PT_API_URL/v1/browsers/$BROWSER_ID" -H "Authorization: Bearer $PT_TOKEN"
```

Iterating the result of `list` in the SDKs fetches page after page until the list ends. Python's async client uses `async for b in client.browsers.list()`. `pt browser list --all` does the same in the CLI.

`get` checks that the browser answers right now. `list` does not, so a browser that `get` reports as `unresponsive` can show as `running` in `list`.

### Page through a list

Pass a page's `next_cursor` as `cursor` to get the next page. Send the same filters with it. `next_cursor` is `null` on the last page.

```ts
const first = await client.browsers.list({ limit: 50 });
const second = await client.browsers.list({ limit: 50, cursor: first.next_cursor! });
```
```python
first = client.browsers.list(limit=50)
second = client.browsers.list(limit=50, cursor=first["next_cursor"])
```
```bash
pt browser list --limit 50
pt browser list --limit 50 --cursor "$NEXT_CURSOR"
```
```curl
curl "$PT_API_URL/v1/browsers?limit=50&cursor=$NEXT_CURSOR" -H "Authorization: Bearer $PT_TOKEN"
```

A cursor page never repeats a browser or skips one, even while browsers are being created. A browser created after the first page appears on a new first page. A cursor is valid for 3 days. A cursor that was changed, or sent with other filters, fails with `400 invalid_cursor`.

`limit` is 1 to 100, default 50. A larger value is served at 100. `offset` still works for older callers, but it can repeat rows while browsers are being created. Do not send `offset` and `cursor` together.

### Filter a list

| Parameter | Matches |
|---|---|
| `status` | `active` (default): every live status. `ended`: `failed` and `deleted`. `all`: both. Or statuses, comma separated, such as `running,paused`. |
| `profile_id` | Browsers started from that [saved profile](#saved-profiles). |
| `created_after` | Browsers created at or after this RFC 3339 time. |
| `created_before` | Browsers created before this RFC 3339 time. |
| `metadata[key]` | Browsers [tagged](#tag-browsers-and-profiles) with that value. |

```ts
const ended = await client.browsers.list({ status: "ended", created_after: "2026-12-01T00:00:00Z" });
```
```python
ended = client.browsers.list(status="ended", created_after="2026-12-01T00:00:00Z")
```
```bash
pt browser list --status ended
```
```curl
curl "$PT_API_URL/v1/browsers?status=ended&created_after=2026-12-01T00:00:00Z" -H "Authorization: Bearer $PT_TOKEN"
```

`total` counts every browser the filters match. A list of live browsers always has it. A list that includes ended browsers has it only with `include=total` (`include_total` in the SDKs). A `status` of `unresponsive` fails with `400 bad_request`, because `list` does not check Chromium.

An organization enabled for several [regions](regions.md) sees the browsers of all of them in one `list`, newest first, and can `get`, `pause`, `resume`, `delete` or mint a CDP URL for any of them through the same API entry point. If a region does not answer, `list` still returns, without that region's browsers, and names it in `regions.unavailable`.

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

`failed` and `deleted` are ended statuses. An ended browser has `ended_at` and `end_reason`:

| `end_reason` | Why the browser ended |
|---|---|
| `deleted` | You deleted it. |
| `failed` | Its create failed, or a restart of the API interrupted the create. |
| `orphaned` | Its sandbox was deleted through the sandbox API. |

Treat an `end_reason` you do not know as opaque. A browser that failed and was deleted later keeps `failed`.

`list` leaves ended browsers out unless `status` asks for them. `get` still returns an ended browser by id for 30 days after it ends. After that the browser is removed, and `get` fails with `404 not_found`.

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

## Delete a browser

Deleting a browser deletes its disk and the profile on it, permanently. It never deletes a [saved profile](#saved-profiles). To keep the browser's logins, save them to a profile first.

The deleted browser stays readable with `get`, and in `list` with `status=ended`, for 30 days. Its `end_reason` is `deleted`.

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

Filter either list with `metadata[key]=value`. A row matches when its metadata holds every pair you pass, each value exactly. `total` and `has_more` count matching rows only. The browser list also takes the other [filters](#filter-a-list).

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
you connect with.

The fingerprint is drawn from the saved profile when you pass `profile_id`, and from the browser
otherwise. So every browser you start from one profile is the same machine.

| Field | Meaning |
|---|---|
| `country` | ISO 3166-1 alpha-2, such as `DE`. Picks the languages and the timezone. Give your proxy's exit country. Default: the proxy's `country`, else `US`. |
| `timezone` | IANA timezone, such as `Europe/Berlin`. Overrides the country's. |
| `locale` | BCP 47 locale, such as `de-DE`. Overrides the country's first language. |
| `platform` | `linux` (the default, the browser's real OS), `windows` or `mac`. |

```bash
curl -X POST https://api.platinum.dev/v1/browsers \
  -H "Authorization: Bearer $PLATINUM_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{"profile_id": "'$PROFILE_ID'", "fingerprint": {"country": "DE"}}'
```

Pass `"fingerprint": false` if your client applies a fingerprint of its own.

With a [proxy](#use-a-proxy), the fingerprint's `country` defaults to the proxy's `country` when you give one. While the fingerprint is on, it alone sets the timezone and languages; with `"fingerprint": false` they follow the proxy's exit.

While the fingerprint is on, `console.table` reaches your client as a `console.log` message. And
while a page has its own `Error.prepareStackTrace`, an `Error` it logs arrives as its
`Name: message` text. The page sees no difference.

## Use a proxy

Pass `proxy` to `create` to send the browser's traffic through a proxy. The browser then presents the proxy's exit country: its timezone, `navigator.language`, `Intl` formats, and `Accept-Language` follow it. WebRTC sends no UDP around the proxy, so a page cannot read the browser's real address from ICE candidates. HTTP/3 is off, because it is UDP.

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
| `country` | ISO 3166-1 alpha-2, such as `US`. For your own proxy, it sets the timezone and languages; without it they follow the country an exit-IP lookup through the proxy reports. For `managed`, it picks the exit country. |

Before `create` returns, the browser makes one HTTPS request through the proxy to learn the exit IP and its country. A proxy that refuses the credentials fails the create with `proxy_auth_failed`. A proxy that cannot be reached fails it with `proxy_unreachable`. Nothing is left behind either way.

With the managed proxy, a failed lookup alone does not fail the create. The browser then sends a second HTTPS request through the same exit, to `www.cloudflare.com`. If that request gets any answer, the exit works and the browser starts. Its `exit_ip` then reads `null`, and its timezone and languages follow the `country` you pass. If neither request gets an answer, the exit is down. The create then fails with `proxy_exit_unreachable` and leaves nothing behind. Create the browser again to get a new exit.

Notes:

- Reads show `proxy` without the username or password. They are stored encrypted and never logged or returned.
- Your own proxy is reached from inside the browser's VM, so it must be reachable from the internet. Chromium resolves no hostnames itself; the proxy does.
- Chromium's own background requests also go through the proxy.
- The managed proxy is billed per GiB like [the residential proxy for sandboxes](billing.md), and needs an organization that has bought credits. As for sandboxes, it carries ports 80 and 443. Hosts in the residential proxy's default bypass list, such as `github.com` and `*.platinum.dev`, are reached directly.
- The proxy is set at create and cannot be changed. Create a new browser to use a different one.

## Security

A CDP URL gives full control of the browser, including its cookies and signed-in sessions. Treat it like a password and keep it out of logs and source control.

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

## Errors

Errors use the standard `{ error, code }` shape.

| Code | Status | Meaning |
|---|---|---|
| `bad_request` | 400 | A field is invalid, or an uploaded state is not a valid `storageState`. |
| `invalid_cursor` | 400 | The `cursor` was changed, has expired, or was sent with other filters than its page. Start again without it. |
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
| `residential_proxy_requires_payment` | 402 | The managed proxy needs an organization that has bought credits. |
| `proxy_unreachable` | 502 | The proxy could not be reached, or refused the connection. Nothing is left behind. |
| `proxy_exit_unreachable` | 502 | The managed proxy's exit answers no request. The create leaves nothing behind. Create the browser again to get a new exit. |
| `browser_init_failed` | 502 | The browser did not become ready. Nothing is left behind; create again. |
| `browser_profile_load_failed` | 502 | The profile could not be loaded into the new browser. Nothing is left behind. |
| `browser_profile_save_failed` | 502 | The browser's state could not be read. The profile is unchanged. |
| `browser_not_ready` | 503 | The browser is not answering. Retry after `Retry-After` seconds. |
| `browser_not_ready` | 504 | `resume` finished but the browser was not ready in time. It stays running; call `get` and connect when it is `running`. |
| `browser_template_unavailable` | 503 | Browsers are still being set up. Retry after `Retry-After` seconds. |

Quota and credit errors are the same as for [sandboxes](sandboxes.md).

## Limits

| Limit | Value |
|---|---|
| Size of a browser | 2 vCPU, 2048 MB memory, 10 GB disk |
| Chromium per browser | One, with one profile. Create more browsers to work in parallel. |
| CDP URL lifetime | 60 to 86400 seconds, default 3600 |
| Idle timeout | 0 (never) to 43200 minutes |
| Saved profile size | 4 MiB of state JSON |
| Page size for browser `list` | 1 to 100, default 50 |
| Page size for profile `list` | 1 to 200, default 50 |
| Cursor lifetime | 3 days |
| Ended browser kept | 30 days after it ends |
| Metadata per browser or profile | 50 keys of 1 to 64 characters, values of 1 to 512 characters, 16 KiB in all |
| Metadata filter keys per `list` | 5 |

A browser is billed as a sandbox of its size. See [billing](billing.md).
