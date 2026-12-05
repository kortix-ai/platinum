---
icon: Sliders
title: Manage browsers
description: List, tag, pause, resume and delete browsers, mint fresh CDP URLs, and share a live view.
---

A browser runs until you pause or delete it. This page shows how to find your browsers, pause them when idle, hand out CDP URLs and live links, and delete them. To create one, see [Browsers](browsers.md).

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
| `starting` | Being created. |
| `running` | Ready for connections. |
| `unresponsive` | Running, but Chromium does not answer. It restarts by itself within about a minute. |
| `pausing` | Pause in progress. |
| `paused` | Paused. Only its disk is billed. |
| `resuming` | Resume in progress, or waking after a connection. |
| `failed` | Could not start. See `last_error`. |
| `deleted` | Deleted. |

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

A key is 1 to 64 letters, digits, `_`, `.`, `:` or `-`. A value is 1 to 512 characters. A row holds at most 50 keys, and a filter at most 5. Metadata is not secret: every key that can read the row sees it.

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

The profile on disk survives a pause. Memory may not. Plan to lose open tabs, session cookies not yet written to disk, and live network connections. To keep a login reliably, [save it to a profile](browsers-profiles.md).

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
# Send "max_duration_minutes" in the body of POST /v1/browsers (see the curl tab).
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
| `expires_at` | After this, the link opens no new connection. A connection already open stays open. |
| `id` | The link's id, to revoke it. |

`mode` defaults to `view`. The other modes are `control` and `drive`. `ttl_seconds` is 60 to 86400, default 3600. Mint one link per viewer.

### Embed the live page

Use the `url` as an iframe's `src`. Any site may frame it.

```html
<iframe
  src="https://platinum.dev/live#wss://3000-01kx....sbx.platinum.dev/?t=lv1...."
  style="width: 100%; aspect-ratio: 16 / 10; border: 0"
  allow="clipboard-read; clipboard-write"></iframe>
```

The page shows the browser's tabs and follows the tab the agent uses. A `control` link sends your mouse and keyboard after you press **Take control**. The link rides in the URL fragment, which no server receives. Whoever holds the URL holds the link, so treat it as a secret.

The page posts `{ type: "platinum.live", event }` to its parent window. `event` is `connected`, `disconnected` or `handoff_ended`.

The live view shows page content only. Native pickers, permission prompts and file choosers do not appear.

### Build your own viewer

Connect any CDP client to the link's `cdp_url`. Both modes accept target discovery and screencast commands, such as `Page.startScreencast` and `Page.captureScreenshot`. A `control` link also accepts `Input` commands, `Page.reload` and `Page.handleJavaScriptDialog`. A `drive` link also accepts `Target.createTarget`, `Target.closeTarget`, `Page.navigate`, `Page.navigateToHistoryEntry` and `Page.stopLoading`. Any other command answers a CDP error, and the connection stays open.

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

While the handoff is active, connections made with the browser's CDP URL (the agent's) are held back:

- `block: "input"`, the default, refuses input, navigation, and opening, closing or switching tabs. Other commands pass, script included, so script can still change the page.
- `block: "all"` refuses every command except what keeps the browser responsive, and sends the agent no page content. Use it when the person types a password or a code.

In both modes, the agent's network and storage events lose cookies, headers, bodies and stored values. A refused command answers a CDP error that names the handoff. The connection stays open, and the agent can retry after the handoff ends.

Live links are not held: every `control` or `drive` link can act during a handoff. So give an agent the CDP URL, never a control link.

A handoff's first moments are the exception. Each control-plane process reads a new handoff within about a second. Until every process has read it, the input of a `control` or `drive` link waits, then goes on in order. The wait is usually about a second. It ends at the handoff's `input_at` at most, 8.5 seconds after the start. If the person's control-plane process cannot reach the database, it waits up to 13.5 seconds. The screencast is not held.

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

## Errors

| Code | Status | Meaning |
| --- | --- | --- |
| `browser_not_running` | 409 | `pause` and rotate need a `running` browser. Minting fails on a `starting`, `failed` or `deleted` browser. |
| `browser_not_paused` | 409 | `resume` needs a `paused` browser. |
| `handoff_active` | 409 | The browser already has an active handoff. |
| `no_active_handoff` | 409 | There is no active handoff to complete. |
| `sandbox_deleting` | 409 | The browser is being deleted at the end of its `max_duration_minutes`. |
| `browser_not_ready` | 503 | Chromium is not answering. Retry after the `Retry-After` seconds. |
| `browser_not_ready` | 504 | `resume` finished, but Chromium was not ready in time. The browser stays running. Connect when it is `running`. |
