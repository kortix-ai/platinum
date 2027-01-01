---
icon: Sliders
title: Manage browsers
description: List, tag, pause, resume and delete browsers, mint fresh CDP URLs, share a live view, and follow browser events.
---

A browser runs until you pause or delete it. Use the calls on this page to find browsers, pause and resume them, hand out CDP URLs and live links, give control to a person, and delete them. To create one, see [Browsers](browsers.md).

## List and get browsers

List your browsers, or read one by id. Neither returns a CDP URL.

```ts
const { rows, total } = await client.browsers.list({ limit: 20 });
const one = await client.browsers.get(browser.id);
console.log(total, one.status); // 1 running
```
```python
result = client.browsers.list(limit=20)
one = client.browsers.get(browser["id"])
print(result["total"], one["status"])  # 1 running
```
```bash
pt browser list
pt browser get brw_01...
```
```curl
curl "$PT_API_URL/v1/browsers?limit=20" -H "Authorization: Bearer $PT_TOKEN"
curl "$PT_API_URL/v1/browsers/$BROWSER_ID" -H "Authorization: Bearer $PT_TOKEN"
```

`get` asks the browser whether Chromium answers. `list` does not. So a browser that `get` reports as `unresponsive` can show as `running` in `list`.

Each browser carries `started_in_ms`: how long its create took, from the request until it took CDP connections. It is `null` while the browser starts and for one that never became ready. The dashboard shows it for each browser, with the median above the list.

| Status | Meaning |
| --- | --- |
| `starting` | Being created, or created and Chromium has not answered yet. |
| `running` | Ready for connections. |
| `unresponsive` | Running, but Chromium does not answer. It restarts by itself within about a minute. |
| `pausing` | Pause in progress. |
| `paused` | Paused. Only its disk is billed. |
| `resuming` | Resume in progress, or waking after a connection. |
| `failed` | Could not start. See `last_error`. |
| `deleted` | Deleted. |

A create that fails leaves nothing behind. Its sandbox is deleted, and the browser is not in `list` or its `total`. `get` by id still reads it as `failed`, with `last_error`. If that cleanup itself fails, the `failed` browser stays in `list`. Delete it to finish the cleanup.

A create can return a browser before its Chromium answers. Until Chromium first answers, for up to 90 seconds, `get` shows `starting`. Connect anyway: `cdp-url` works, and a connection waits for Chromium. Once Chromium has answered, or after those 90 seconds, a browser that does not answer shows as `unresponsive`.

A browser whose sandbox is deleted through the sandbox API shows as `deleted`.

An organization that uses several [regions](regions.md) sees the browsers of all of them in one `list`, newest first. Calls by id reach a browser in any region through the same API address. If a region does not answer, `list` still returns, without that region's browsers, and names it in `regions.unavailable`.

## Tag browsers and profiles

Tag a browser or a [saved profile](browsers-profiles.md) with `metadata` to tie it to your own records, such as your user's id. Every read returns it, as `{}` when there is none.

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

A browser keeps the metadata it was created with. A profile's metadata changes with `profiles.update`, which replaces the whole map.

Filter either list by metadata. A row matches when it holds every pair you pass, each value exactly.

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

A key is 1 to 64 letters, digits, `_`, `.`, `:` or `-`. A value is 1 to 512 characters. A row holds at most 50 keys and 16 KiB in all, and a filter at most 5 pairs. Metadata is not secret: every key that can read the row sees it.

## Pause and resume a browser

Pause a browser while it is idle, and resume it when you need it. Pausing closes every open CDP connection. `resume` returns once the browser is ready, with a fresh `cdp_url`.

1. In **Browsers**, find the browser's row.
2. Click the pause icon. To wake it, click the resume icon.

```ts
await client.browsers.pause(browser.id);
const resumed = await client.browsers.resume(browser.id);
const pw = await chromium.connectOverCDP(resumed.cdp_url);
```
```python
client.browsers.pause(browser["id"])
resumed = client.browsers.resume(browser["id"])
pw = p.chromium.connect_over_cdp(resumed["cdp_url"])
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

A client that reconnects by itself when its connection closes wakes the browser again, so it undoes every pause, an idle one included. If the browser should stay paused, do not reconnect on close.

The profile on disk survives a pause, and so do the browser's [downloads and uploads](browsers-files.md). Memory may not. Plan to lose open tabs, session cookies not yet written to disk, and live network connections. To keep a login reliably, [save it to a profile](browsers-profiles.md).

### Set an idle timeout

By default a browser never pauses by itself. Set `idle_timeout_minutes` on create to pause it after that many idle minutes.

```ts
const browser = await client.browsers.create({ idle_timeout_minutes: 15 });
```
```python
browser = client.browsers.create(idle_timeout_minutes=15)
```
```bash
pt browser create --idle-timeout 15
```
```curl
curl -X POST "$PT_API_URL/v1/browsers" -H "Authorization: Bearer $PT_TOKEN" \
  -H "Content-Type: application/json" -d '{"idle_timeout_minutes": 15}'
```

These reset the idle timer: a new connection, an HTTP request, and every message your client sends on an open CDP connection. Events the browser sends to your client do not count. So a script that only listens still gets paused.

### Cap how long a browser runs

Set `max_duration_minutes` on create, from 1 to 10080 (seven days). The browser is paused once it has run that long in one go. Reads show when, as `expires_at`.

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

The clock starts when the browser is ready, and starts again when you resume it. A paused browser has no `expires_at`. The pause comes within a minute of `expires_at` and keeps the profile, as any pause does.

Set `on_expire` to `delete` to delete the browser instead (`--on-expire delete`). Its `last_error` then says why.

## Mint a fresh CDP URL

Mint a new CDP URL when the old one expires. An expired URL opens no new connection, but a connection already open with it stays open. Minting works while the browser is paused.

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

A URL lasts one hour unless you set `ttl_seconds`.

### Rotate CDP URLs

Rotate to cut off every URL you handed out. Every earlier CDP URL of the browser stops working, and so does every connection already open with one. The browser must be `running`.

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

## Share a live view

A live link shows a browser's screen to someone who must not hold its CDP URL. Embed it in your app, or send it to a person.

| Mode | The person can | The person cannot |
| --- | --- | --- |
| `view` | Watch every tab, follow the agent's tab, take a still. | Click, type, run script, read cookies or network traffic, or navigate. |
| `control` | Also click, type, scroll, reload, and answer dialogs. | Run script, read cookies, storage or network traffic, or open a URL by itself. |
| `drive` | Also open and close tabs, go to an address, step back or forward, and stop a load. | Run script in the browser's pages, read cookies, storage or network traffic, or open anything but the public web, `data:` or `about:blank`. |

The control plane checks every command against the link's mode. A link holds no credential for the browser's CDP port. A `control` or `drive` link acts from the browser's place on the network, so a click on a page's link reaches whatever the browser can reach. A `drive` link also browses as the browser's profile, signed in. Mint `control` and `drive` links only for people you would let use the browser.

A `drive` link judges an address by its name, as written. A public page can still send a tab to a private address. The link then shows that tab no frames and sends it no input. A public name that resolves to a private address is not caught. A `data:` page that a `drive` link opens runs its own script.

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

| Field | Meaning |
| --- | --- |
| `url` | The page to show or embed. |
| `cdp_url` | The same link as a CDP WebSocket URL, for a viewer of your own. |
| `screen_url` | A headful browser's [display stream](#stream-a-headful-browsers-display) for the same link. `null` for a headless browser, for a `drive` link or a [limited link](#limit-a-link-to-origins), and while display streaming is off for your organization. |
| `expires_at` | After this, the link opens no new connection. A connection already open stays open. |
| `id` | The link's id, to revoke it. |

`mode` defaults to `view`. The other modes are `control` and `drive`. `ttl_seconds` is 60 to 86400, default 3600. Mint one link per viewer.

### Limit a link to origins

A `control` or `drive` link can be limited to the sites a person needs, for example the sign-in page of one account. Pass `allowed_origins`. While the link is connected, every top-level page in the browser stays on those origins.

```ts
const link = await client.browsers.liveUrl(browser.id, {
  mode: "drive",
  allowedOrigins: ["https://www.linkedin.com"],
  allowSubdomains: true,
});
```
```python
link = client.browsers.live_url(browser["id"], mode="drive",
                                allowed_origins=["https://www.linkedin.com"], allow_subdomains=True)
```
```bash
pt browser live-url brw_01... --mode drive --allowed-origins https://www.linkedin.com --allow-subdomains
```
```curl
curl -X POST "$PT_API_URL/v1/browsers/$BROWSER_ID/live-url" \
  -H "Authorization: Bearer $PT_TOKEN" -H "Content-Type: application/json" \
  -d '{"mode": "drive", "allowed_origins": ["https://www.linkedin.com"], "allow_subdomains": true}'
```

- `allowed_origins` takes 1 to 20 `http` or `https` origins on the public web, with no path, such as `https://www.linkedin.com`. Each one allows that scheme, host and port.
- `allow_subdomains: true` allows each origin's site and every host under it, with the same scheme and port. `https://www.linkedin.com` then allows `https://*.linkedin.com`. Use it for sign-ins that move between hosts of one site.
- A sign-in that sends the person to another site needs that site listed too, for example `https://accounts.google.com` for single sign-on with Google. Listing more origins widens what the person can open.
- The answer also carries `allowed_origins`, `allow_subdomains` and `origin_rules`. `origin_rules` is what the browser enforces.

What is stopped: a link click, a form post, every hop of a redirect, a script or `meta` refresh that changes the page, `window.open` and `target="_blank"` with or without an opener, a history step, and an address typed into the live page. The tab stays where it was, and the live page says the address was blocked. A new tab that a page opened only to go elsewhere is closed. A page that opens with no request to hold, such as one the allowed page had the browser prefetch or prerender, or a service worker's answer, is sent back as it opens, and the live page shows nothing of it.

What is not limited:

- Frames inside an allowed page, such as a captcha or a sign-in widget, and the requests an allowed page makes, including a prefetch of another site's page. A prefetch carries no cookies.
- A service worker that another origin installed earlier still checks that origin for its own update. That is a request, not a page.
- The agent's own page opens. A `Page.navigate`, a new tab with a URL, a reload or a history step sent on the agent's CDP connection goes anywhere, as Playwright's `goto` and `newPage` do. The limited link shows a tab that is off its origins no frames and sends it no input. It has no display stream either: its `screen_url` is `null`, because the display would show every tab and the address bar.

While a limited link is connected, a navigation that a page starts, such as a link click, a form or a script, is held to the link's origins whoever caused it, the agent's clicks included. The browser cannot tell which connection's input started it. Navigate the agent with `goto`, or close the link first.

The limit is enforced inside the browser, not by the live page. While a limited link is connected, the browser holds each top-level page request and lets only allowed ones through. `data:`, `blob:`, `javascript:`, `file:` and `chrome:` pages cannot be opened. A browser created before limited links existed cannot enforce one. Its link closes on connect, so create a new browser.

### Embed the live page

Use the `url` as an iframe's `src`. Any site may frame it.

```html
<iframe
  src="https://platinum.dev/live#wss://3000-01kx....sbx.platinum.dev/?t=lv1...."
  style="width: 100%; aspect-ratio: 16 / 10; border: 0"
  allow="clipboard-read; clipboard-write"></iframe>
```

The page shows the browser's tabs and follows the tab the agent uses. A `control` link sends your mouse and keyboard after you press **Take control**. A `drive` link also has an address bar. A [limited link](#limit-a-link-to-origins) names its origins and says when a page was blocked. The link rides in the URL fragment, which no server receives. Whoever holds the URL holds the link, so treat it as a secret.

The page posts `{ type: "platinum.live", event }` to its parent window. `event` is `connected`, `disconnected` or `handoff_ended`.

On a headless browser the live view shows page content only: native pickers and permission prompts do not appear. On a headful browser it streams the whole window from its [display](#stream-a-headful-browsers-display).

### Build your own viewer

Connect any CDP client to the link's `cdp_url`. Both modes accept target discovery and screencast commands, such as `Page.startScreencast` and `Page.captureScreenshot`. A `control` link also accepts `Input` commands, `Page.reload` and `Page.handleJavaScriptDialog`. A `drive` link also accepts `Target.createTarget`, `Target.closeTarget`, `Page.navigate`, `Page.navigateToHistoryEntry` and `Page.stopLoading`. Any other command answers a CDP error, and the connection stays open.

A key the page does not handle would reach Chromium's own shortcuts, so a `control` link's keys are checked one event at a time:

- Without Ctrl, only the keys a person types with go on: letters, digits, punctuation, Space, Enter, Tab, Escape, the editing and navigation keys, the numpad, Shift, CapsLock, NumLock, and accent and IME keys. Shift+Escape is refused.
- With Ctrl held, only A, C, V, X, Y, Z, F and the editing keys go on. With Ctrl and Shift held, only Z, V and the editing keys but Delete.
- Alt and Meta are refused, and so is the wheel with Ctrl held, which zooms.

### Stream a headful browser's display

A headful browser's `screen_url` streams its whole display: the window, its tabs and its address bar. It is in early access: it is `null` until display streaming is on for your organization. When it goes off, open streams close. The live page uses it by itself, and falls back to screencast frames when it cannot connect. On a development region, a key took 31 ms to reach the screen, against 110 ms over screencast frames, at about 32 frames a second against 13.

The stream is RFB (the VNC protocol, version 3.8) inside a WebSocket with the subprotocol `binary`. Use noVNC or any RFB 3.8 client.

```ts
const link = await client.browsers.liveUrl(browser.id, { mode: "control" });
console.log(link.screen_url); // null for a headless browser
```
```python
link = client.browsers.live_url(browser["id"], mode="control")
print(link["screen_url"])  # None for a headless browser
```
```bash
pt browser live-url brw_01... --mode control --screen
```
```curl
curl -X POST "$PT_API_URL/v1/browsers/$BROWSER_ID/live-url" \
  -H "Authorization: Bearer $PT_TOKEN" -H "Content-Type: application/json" \
  -d '{"mode": "control"}'
```

```js
import RFB from "@novnc/novnc/core/rfb.js";
const rfb = new RFB(element, link.screen_url, { shared: true, wsProtocols: ["binary"] });
rfb.viewOnly = true; // a control link's input goes over cdp_url
rfb.scaleViewport = true;
```

The control plane reads every message of the stream, both ways:

- The stream carries the screen only for a `view` link and an unlimited `control` link. Keys and pointer events sent on it never reach the browser. A `control` link sends input over its `cdp_url`, under the rules above.
- A `drive` link and a [limited link](#limit-a-link-to-origins) have no stream: the `screen_url` is `null`, and the token is refused on the stream's path. A `drive` link can send a tab to a private address, and the link then shows that tab nothing. The display shows whatever tab is in front, so it would show that tab. To watch a headful browser that a person drives, mint a `view` link beside the `drive` link and draw its `screen_url`. The dashboard does that.
- A display stream shows the whole screen. Anyone with a `view` link sees every window. That includes a tab on a private address that a `drive` link's CDP view hides. Mint a `view` link only for people who may see everything the browser shows.
- The clipboard never crosses, either way. The screen size never changes.
- A message outside the protocol's allowed set closes the stream.
- A viewer that sends more than 2,000 messages or 256 KiB in a second closes the stream. So does one WebSocket message over 64 KiB. noVNC sends tens of messages a second.
- A browser takes three streams at a time. A fourth gets a 429.

The stream closes when its link is revoked or its handoff ends, as a CDP link does. The browser's CDP URL never opens it. On a browser started before the display stream shipped, it closes within 10 seconds.

The stream's path is as exposed as the CDP port. A preview token sent straight to a host's edge skips the control plane unless the edge peer gate is on (`EDGE_PEER_GATE=enforce`). On a [restricted browser](browsers.md#restricted-cdp), that also skips the restricted filter, which reads CDP only. Run the gate on a self-hosted deployment that hands out restricted headful browsers.

### Revoke a live link

Revoking a link refuses new connections on it and closes open ones.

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

## Hand off to a person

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

The answer is a `control` live link plus `handoff`. The page shows the instructions with a **Done** and a **Can't do it** button. A browser has one active handoff at a time.

A `control` link cannot go to an address or open a tab. To let the person use the browser like their own, start the handoff with `mode: "drive"` (`mode="drive"` in Python, `--mode drive` in the CLI). The link is then a [`drive` link](#share-a-live-view): the page has an address bar, a new tab button and a close button on each tab. A `drive` link does not show a tab on a private address, so keep `control` for an app on localhost or an intranet.

While the handoff is active, connections made with the browser's CDP URL (the agent's) are held back:

- `block: "input"`, the default, refuses input, navigation, and opening, closing or switching tabs. Other commands pass, script included, so script can still change the page.
- `block: "all"` refuses every command except what keeps the browser responsive, and sends the agent no page content. Use it when the person types a password or a code.

On a browser that [records](browsers-recordings.md), `block: "all"` also stops the recording until the handoff ends, so nothing the person types is recorded.

In both modes, the agent's network and storage events lose cookies, headers, bodies and stored values. A refused command answers an error that names the handoff and says when to retry, for example `Page.navigate is refused: a person has control of this browser (handoff hnd_…); retry once it ends`. The connection stays open, and the agent can retry after the handoff ends.

Playwright and Puppeteer agents read that message:

- `page.goto`, `page.evaluate`, `keyboard.type`, `locator.click` and `locator.fill` fail at once with it, instead of retrying until their timeout. A refused script call throws the message inside the script.
- Once the handoff ends, the agent's next `page.evaluate` or click works without a reconnect, also on a page the person opened during the handoff. An execution context named by a refused evaluation starts afresh and loses the handles taken in it.
- An action inside an out-of-process iframe still retries until its timeout.
- A worker evaluate refused during the handoff keeps failing until the worker restarts.

Live links are not held: every `control` or `drive` link can act during a handoff. So give an agent the CDP URL, never a control link.

A handoff's first moments are the exception. Each control-plane process reads a new handoff within about a second. Until every process has read it, the input of a `control` or `drive` link waits, then goes on in order. The wait is usually about a second. It ends at the handoff's `input_at` at most, 8.5 seconds after the start. If the person's control-plane process cannot reach the database, it waits up to 13.5 seconds. The screencast is not held.

A browser created with [`solve_captchas`](browsers-identity.md#let-the-browser-click-turnstile) clicks nothing during a handoff. Starting a handoff resumes such a browser first if it is paused. If the browser cannot stop its solver, the start answers `503 browser_not_ready`.

A handoff ends when the person presses a button, when you complete it, or when its timeout passes. `timeout_seconds` is 30 to 3600, default 600. The handoff's link stops working when it ends.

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

The browser's `handoff` field holds the active handoff, or the last one to end. Its `status` is `active`, `done`, `failed` or `timeout`. Poll it to learn when the agent may go on.

To complete only the handoff you started, send its id as `handoff_id`. If another handoff is active by then, it stays active, and the call answers 409 `no_active_handoff`.

## Keep CDP URLs safe

A CDP URL is a credential. Treat it like a password.

- Mint short-lived URLs with `ttl_seconds`.
- Rotate to cut off every URL you handed out earlier, and every live link.
- Revoking an [API key](api-keys.md) stops it from minting new URLs. URLs it already minted keep working until they expire or you rotate.
- Every mint and every rotation is recorded in the [audit log](audit.md).

## Delete a browser

Delete a browser, its disk and the profile on it, permanently. It never deletes a [saved profile](browsers-profiles.md), so save the logins you want to keep first.

1. In **Browsers**, find the browser's row.
2. Click the delete icon, then **Delete**.

```ts
await client.browsers.delete(browser.id); // { id: "brw_01…", status: "deleted" }
```
```python
client.browsers.delete(browser["id"])  # {'id': 'brw_01…', 'status': 'deleted'}
```
```bash
pt browser rm brw_01...
```
```curl
curl -X DELETE "$PT_API_URL/v1/browsers/$BROWSER_ID" -H "Authorization: Bearer $PT_TOKEN"
```

## Follow browser events

A browser records an event each time the browsers API changes its state. Read the events, or receive them as [webhooks](webhooks.md#order-browser-events).

| Event | When | `status` |
| --- | --- | --- |
| `browser.created` | The create has made the browser's sandbox. | `starting` |
| `browser.ready` | Chromium answers, and the create returns. | `running` |
| `browser.failed` | The create failed. A create not ready within 10 minutes fails, and so does one that stopped (in a deploy, say) and is still not ready after 15 minutes. `reason` says why. | `failed` |
| `browser.paused` | `pause` returned. | `paused`, or `pausing` while the stop finishes |
| `browser.resumed` | `resume` returned, and Chromium answers again. | `running` |
| `browser.deleted` | `delete` deleted the browser, or its sandbox was deleted through the sandbox API about 10 minutes earlier. A repeated `delete` adds no event. | `deleted` |

Each event is `{ id, type, browser_id, org_id, status, sandbox_id, region, seq, occurred_at }`. A `browser.failed` event adds `reason`. `status` is the browser's status when the event was recorded.

`seq` counts 1, 2, 3 for each browser. Sort a browser's events by `seq`. A gap in `seq` means you missed an event.

A create refused before its sandbox exists records no event. The create call returns the error instead.

```ts
const one = await client.browsers.events(browser.id);
const all = await client.browsers.allEvents({ since: "2026-12-01T00:00:00Z", limit: 100 });
```
```python
one = client.browsers.events(browser["id"])
every = client.browsers.all_events(since="2026-12-01T00:00:00Z", limit=100)
```
```bash
pt browser events brw_01...
pt browser events --since 2026-12-01T00:00:00Z --limit 100
```
```curl
curl "$PT_API_URL/v1/browsers/$BROWSER_ID/events" -H "Authorization: Bearer $PT_TOKEN"
curl "$PT_API_URL/v1/browsers/events?since=2026-12-01T00:00:00Z&limit=100" -H "Authorization: Bearer $PT_TOKEN"
```

The list holds the last 7 days, oldest first. A page holds 1 to 200 events, default 50. Pass `next_cursor` back as `cursor` for the next page. `next_cursor` is `null` on the last page. `since` starts the list at that time.

The list of every browser's events leaves out the last 5 seconds. An event can be stored a moment after a later one, and the delay lets it show first. To follow the list, read again with `since` set to the last `occurred_at` you saw, and dedupe on `id`. One browser's list shows each event at once.

An idle pause, a resume on connect, and a Chromium restart send no browser event. The browser's sandbox sends `sandbox.state_updated` for the first two.

## Errors

| Code | Status | Meaning |
| --- | --- | --- |
| `browser_not_running` | 409 | `pause` and rotate need a `running` browser. Minting fails on a `starting`, `failed` or `deleted` browser, and on a paused [restricted](browsers.md#restricted-cdp) browser created under earlier rules: resume it first. |
| `browser_not_paused` | 409 | `resume` needs a `paused` browser. |
| `handoff_active` | 409 | The browser already has an active handoff. |
| `bad_request` | 400 | For `allowed_origins`: a `view` link, a value that is not an `http` or `https` origin on the public web, more than 20, or `allow_subdomains` on a public suffix such as `github.io`. |
| `no_active_handoff` | 409 | There is no active handoff to complete. |
| `browser_recording_hold_failed` | 500 | A handoff with `block: "all"` on a [recorded](browsers-recordings.md) browser, and the recording could not be paused. The handoff was not started. |
| `sandbox_deleting` | 409 | The browser is being deleted at the end of its `max_duration_minutes`. |
| `browser_not_ready` | 503 | Chromium is not answering, bringing a restricted browser up to date failed, or a `solve_captchas` browser could not stop its solver for a handoff. Retry after the `Retry-After` seconds. After a `resume` that answers it, ask for a CDP URL: the browser is running. |
| `browser_cdp_restrict_stale` | 409 | A restricted browser created under earlier rules failed to come up to date three times within an hour. Its URLs no longer work. Create a new browser from the same profile. |
| `browser_restricted_stale` | 409 | The sandbox API's `/start`, `/resume` or `?resume=true` on a restricted browser created under earlier rules. Resume it through the browser instead: `POST /v1/browsers/{id}/resume`. A connection that would wake it is refused with 403 and this code. |
| `browser_not_ready` | 500 | `resume` finished, but Chromium was not ready in time. The browser stays running. Connect when it is `running`. |
| `browser_failed` | 500 | `resume` could not bring the browser back: it is `failed`. Delete it and create a new one. A saved profile keeps its logins. |
