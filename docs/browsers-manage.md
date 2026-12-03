---
icon: Sliders
title: Manage browsers
description: List, pause, resume and delete browsers, and mint fresh CDP URLs.
---

A browser runs until you pause or delete it. This page shows how to find your browsers, pause them when idle, hand out CDP URLs, and delete them. To create one, see [Browsers](browsers.md).

## List and get browsers

List browsers with `list`, and read one with `get`. `list` returns one page as `{ rows, total, has_more }`. Neither returns a CDP URL.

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

A browser whose sandbox is deleted through the sandbox API shows as `deleted`. Within about 10 minutes it leaves `list` and its `total`. `get` still returns it by id, with `last_error` naming the cause.

## Pause and resume a browser

Pause a browser with `pause`, and wake it with `resume`. Pausing closes every open CDP connection. `resume` returns once the browser is ready, with a fresh `cdp_url`.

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

### When a pause or resume fails

| Code | Status | Meaning |
| --- | --- | --- |
| `browser_not_running` | 409 | `pause` needs a `running` browser. |
| `browser_not_paused` | 409 | `resume` needs a `paused` browser. |
| `browser_not_ready` | 504 | `resume` finished, but Chromium was not ready in time. The browser stays running. Call `get`, and connect when it is `running`. |

## Mint a fresh CDP URL

Mint a CDP URL with `cdp-url`. An expired URL opens no new connection, but a connection already open with it stays open. Minting works while the browser is paused.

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

Rotate with `rotate: true`. Every earlier CDP URL of the browser stops working, and so does every connection already open with one. The browser must be `running`.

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

### When minting fails

| Code | Status | Meaning |
| --- | --- | --- |
| `browser_not_running` | 409 | The browser is `starting`, `failed` or `deleted`, or a rotate found it not `running`. |
| `browser_not_ready` | 503 | Chromium is not answering. Retry after the `Retry-After` seconds. |

## Keep CDP URLs safe

A CDP URL is a credential. Treat it like a password.

- Mint short-lived URLs with `ttl_seconds`.
- Rotate to cut off every URL you handed out earlier.
- Revoking an [API key](api-keys.md) stops it from minting new URLs. URLs it already minted keep working until they expire or you rotate.
- Every mint and every rotation is recorded in the [audit log](audit.md).

## Delete a browser

Delete a browser with `delete`. This deletes its disk and the profile on it, permanently. It never deletes a [saved profile](browsers-profiles.md), so save the logins you want to keep first.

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

Deleting an already deleted browser succeeds again. It removes any sandbox the first delete left behind.
