---
icon: Webhook
title: Webhooks
description: "Signed HTTP events for sandbox, browser, snapshot, template, spend, and balance changes."
---

A webhook sends your organization's events to your endpoint as signed HTTP `POST` requests. Use webhooks to react to [sandbox](sandboxes.md) and [browser](browsers-manage.md#follow-browser-events) changes, [template](templates.md) builds, and [billing](billing.md) alerts without polling.

Manage webhooks in the **Webhooks** tab of the [dashboard](https://www.platinum.dev/dashboard#webhooks). Webhook routes are account routes: an API key needs the `*` scope, and only owners and admins can change a webhook.

## Quickstart

Subscribe an endpoint, send it a test event, read the result, then delete the webhook.

```ts
import { Platinum } from "@platinum-dev/sdk";

const client = new Platinum({ url: process.env.PT_API_URL, token: process.env.PT_TOKEN });
const wh = await client.webhooks.create({
  url: "https://your.app/hooks/platinum",
  events: ["sandbox.created", "sandbox.deleted"],
});
const secret = wh.secret_returned_once;   // store it now: no later call returns it

await client.webhooks.test(wh.id);        // { delivery_id: "whd_01M8…", status: "sent — poll deliveries for the result" }
const { rows } = await client.webhooks.deliveries(wh.id);
// rows[0]: { event: "ping", status: "success" | "failed", response_code: 200, … }

await client.webhooks.delete(wh.id);
```
```python
import os
from platinum import Platinum

client = Platinum(token=os.environ["PT_TOKEN"], api_url=os.environ["PT_API_URL"])
wh = client.webhooks.create(
    "https://your.app/hooks/platinum",
    events=["sandbox.created", "sandbox.deleted"],
)
secret = wh["secret_returned_once"]       # store it now: no later call returns it

client.webhooks.test(wh["id"])
rows = client.webhooks.deliveries(wh["id"])["rows"]

client.webhooks.delete(wh["id"])
```

The test sends a `ping` event through the real delivery path, with the same signing and retries.

## Choose events

A webhook gets every event (`["*"]`) unless you name events. Name them exactly: a pattern such as `"sandbox.*"` is refused.

| Event | Fires when | `data` fields |
|---|---|---|
| `sandbox.created` | A sandbox create succeeds | `sandbox_id, host_id, template, cpu, ram_mb, disk_gb, via` (`"restore"` or `"cold-boot"`) |
| `sandbox.state_updated` | A sandbox changes state | `sandbox_id, state, internal_ip`. A stop the host confirms adds `memory_saved`. See [Sandboxes](sandboxes.md). |
| `sandbox.deleted` | A sandbox is deleted | `sandbox_id, host_id` |
| `sandbox.volume_mount_updated` | A mount with `required: false` is held, fails, attaches again, or mounts. Also a required one that waits after a [conversion](volumes.md#convert-between-a-disk-and-a-drive) because another sandbox took the volume for itself. | `sandbox_id, mount` |
| `snapshot.created` | A snapshot you take, or a fork's snapshot, is recorded. Once per snapshot. | `snapshot_id, sandbox_id, size_bytes, via` (`"api"` or `"fork"`) |
| `snapshot.removed` | A snapshot is deleted, alone or with its sandbox. Once per snapshot. | `snapshot_id, sandbox_id, reason` (`"deleted"` or `"sandbox_deleted"`) |
| `template.state_updated` | An async template build ends | `template_id, state` (`ready` or `failed`), `image` |
| `org.usage_alert` | Month-to-date spend crosses the alert amount | `spend_micros, alert_micros` |
| `org.usage_limit_reached` | Spend crosses 50, 80, 90, or 100% of the spend limit. Once per step per month. | `pct, spend_micros, limit_micros, blocked` (`true` at 100%) |
| `billing.credits_low` | The balance drops below the low-balance threshold. Again only after it recovers. | `balance_micros, balance_usd, threshold_usd` |
| `billing.credits_exhausted` | The balance goes below zero | `balance_micros, balance_usd, threshold_usd, negative_since, grace_minutes, grace_deadline, action` |
| `billing.auto_topup_paused` | Auto top-up stops charging the saved card. Once per pause. | `cause, reason, balance_micros, balance_usd, resumes_automatically` |
| `app.deploy_succeeded` | A deploy of an app went live. Once per deploy, also for a rollback and for a preview of a pull request. Not when the app is started again on the release it runs. | `app_id, app_name, preview_of` (the app, when this is a preview of it), `url` (`null` for an app without an address), `deployment_id, seq, trigger` (`create`, `manual`, `push`, `env`, `rollback`, or `hook`), `commit` (`sha` and `branch`, or `null`), `started_at, finished_at, error` (`null`) |
| `app.deploy_failed` | A deploy of an app failed. Once per deploy. Not sent for one that you cancelled, or that a newer deploy replaced while it waited. | The same, with `error`: `code, step, message, hint` |
| `app.alert_fired` | An app is in trouble: one of its alerts fired. Once per alert. | `app_id, app_name, alert_id, kind` (`app_down`, `deploy_failed`, `cpu`, `memory`, or `disk`), `ref` (the failed deployment), `value` and `limit` (percent, for `cpu`, `memory` and `disk`; when a VM reported nothing, `value` is the least it can be and `detail` says so), `detail, fired_at, resolved_at, resolution` |
| `app.alert_resolved` | That alert is over. Sent for every alert this webhook got as `app.alert_fired`. | The same, with `resolved_at` set and `resolution`: `recovered` (it is up again, back under the limit, or a newer deploy is live), `asleep` (the app went to sleep), `stopped` (you stopped it), `off` (you turned the alert off), or `deleted` (you deleted the app) |
| `browser.created` | A browser create has made its sandbox | One [browser event](#order-browser-events) |
| `browser.ready` | A browser's Chromium answers and its create returns | One browser event |
| `browser.failed` | A browser create failed | One browser event, with `reason` |
| `browser.paused` | `POST /v1/browsers/:id/pause` returned | One browser event |
| `browser.resumed` | `POST /v1/browsers/:id/resume` returned and Chromium answers | One browser event |
| `browser.deleted` | A browser is deleted | One browser event |

The `ping` event comes only from `test`. Spend limits and alerts are set on [Billing](billing.md#set-spend-limits).

A webhook on `["*"]` also gets event types added later. Ignore the types you do not handle.

### Order browser events

A `browser.*` delivery's `data` is one item of the [browser events](browsers-manage.md#follow-browser-events) list.

```json
{
  "event":       "browser.ready",
  "org_id":      "org_01K…",
  "ts":          "2026-12-02T10:00:03.120Z",
  "delivery_id": "whd_01K…",
  "data": {
    "id": "bev_01K…", "type": "browser.ready", "browser_id": "brw_01K…", "org_id": "org_01K…",
    "status": "running", "sandbox_id": "sbx_01K…", "region": "eu-west", "seq": 2,
    "occurred_at": "2026-12-02T10:00:03.105Z"
  }
}
```

Deliveries run in parallel and retry on their own schedule, so they can arrive out of order. Order a browser's events by `data.seq`, which counts 1, 2, 3 for each browser. A gap in `seq` means a missed or late delivery: read the browser's events from the list to catch up. Dedupe on `data.id`, which is the same in the delivery and in the list.

## Create a webhook

Create a webhook by its URL and its events. The response holds the signing secret once.

In the dashboard:

1. Open **Webhooks**.
2. Click **New webhook**.
3. Enter the **Endpoint URL**, then pick **All events** or a list.
4. Click **Add webhook**, then copy the **Secret**.

```ts
const wh = await client.webhooks.create({
  url: "https://your.app/hooks/platinum",
  events: ["sandbox.created", "sandbox.deleted"],
});
// { id: "wh_01M8…", url: "https://your.app/hooks/platinum", events: [...], secret_returned_once: "…" }
```
```python
wh = client.webhooks.create(
    "https://your.app/hooks/platinum",
    events=["sandbox.created", "sandbox.deleted"],
)
```
```bash
pt webhook create --url https://your.app/hooks/platinum --events sandbox.created,sandbox.deleted
```
```curl
curl -X POST "$PT_API_URL/v1/webhooks" \
  -H "Authorization: Bearer $PT_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"url": "https://your.app/hooks/platinum", "events": ["sandbox.created", "sandbox.deleted"]}'
```

| Field | Rule |
|---|---|
| `url` | Required. A URL of at most 2048 characters that resolves to a public address. |
| `events` | Optional. Default `["*"]`. |
| `secret` | Optional. Your own signing secret, at least 16 characters. Generated when you leave it out. |

A URL that resolves to a loopback, link-local, or private address is refused. To test a local server, expose it through a public tunnel.

## Verify a delivery

Every delivery is a `POST` with a JSON body and these headers:

```http
POST /hooks/platinum HTTP/1.1
Content-Type:             application/json
x-pt-event:               sandbox.state_updated
x-pt-delivery-webhook-id: wh_01K…
x-pt-delivery-id:         whd_01K…
x-pt-signature:           sha256=<hex>

{
  "event":       "sandbox.state_updated",
  "org_id":      "org_01K…",
  "ts":          "2026-07-17T16:24:00.000Z",
  "delivery_id": "whd_01K…",
  "data":        { "sandbox_id": "sbx_01K…", "state": "running", "internal_ip": "10.42.1.7" }
}
```

`ts` is the time of this attempt, so each retry has a new `ts`. `delivery_id` is the same on every retry of one delivery. New fields can appear in the body: ignore fields you do not use.

### Check the signature

Check the signature by computing the HMAC over the raw request bytes. `x-pt-signature` is `sha256=` and the hex `HMAC-SHA-256(secret, raw_body)`. Parsed and re-encoded JSON does not match.

```ts
import crypto from "node:crypto";

function verify(sig: string, rawBody: string, secret: string): boolean {
  const expect = "sha256=" +
    crypto.createHmac("sha256", secret).update(rawBody).digest("hex");
  return sig.length === expect.length &&
    crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expect));
}
```
```python
import hmac, hashlib

def verify(sig: str, raw_body: bytes, secret: str) -> bool:
    expect = "sha256=" + hmac.new(secret.encode(), raw_body, hashlib.sha256).hexdigest()
    return hmac.compare_digest(sig, expect)
```

### Reject replays

A valid signature proves Platinum sent the body, not that the request is new. After the signature check, read `ts` and `delivery_id` from the body, which the signature covers:

1. Reject a delivery whose `ts` is more than 5 minutes from your clock.
2. Reject a `delivery_id` you already processed. Keep processed ids for at least 8 hours, which covers every retry.

```ts
const seen = new Map<string, number>(); // delivery_id -> processed at (use a shared store in production)

function accept(sig: string, rawBody: string, secret: string): boolean {
  if (!verify(sig, rawBody, secret)) return false;
  const { ts, delivery_id } = JSON.parse(rawBody);
  if (Math.abs(Date.now() - Date.parse(ts)) > 5 * 60_000) return false;
  if (seen.has(delivery_id)) return false;
  seen.set(delivery_id, Date.now());
  return true;
}
```
```python
import json, time
from datetime import datetime

seen: dict[str, float] = {}  # delivery_id -> processed at (use a shared store in production)

def accept(sig: str, raw_body: bytes, secret: str) -> bool:
    if not verify(sig, raw_body, secret):
        return False
    env = json.loads(raw_body)
    sent = datetime.fromisoformat(env["ts"].replace("Z", "+00:00")).timestamp()
    if abs(time.time() - sent) > 300:
        return False
    if env["delivery_id"] in seen:
        return False
    seen[env["delivery_id"]] = time.time()
    return True
```

## Handle retries

Answer with a `2xx` status within 5 seconds. Any other status, a timeout, or a connection error is a failure. Platinum does not follow redirects, so a `3xx` is a failure too.

| Attempt | 1 | 2 | 3 | 4 | 5 | 6 |
|---|---|---|---|---|---|---|
| After the previous failure | immediate | 30 s | 2 min | 10 min | 1 h | 6 h |

After the sixth failure the delivery is `dead_letter`. A delivery for a deleted or paused webhook goes to `dead_letter` at its next retry.

### Retry a delivery by hand

Retry a `failed` or `dead_letter` delivery by its id. The retry sends it again now and resets its attempt count.

```ts
const failed = await client.webhooks.deliveries(wh.id, { status: "failed" });
await client.webhooks.retryDelivery(wh.id, "whd_01K…");
```
```python
failed = client.webhooks.deliveries(wh["id"], status="failed")
client.webhooks.retry_delivery(wh["id"], "whd_01K…")
```
```bash
pt webhook deliveries "$WH" --status failed
pt webhook retry "$WH" whd_01K…
```
```curl
curl -H "Authorization: Bearer $PT_TOKEN" "$PT_API_URL/v1/webhooks/$WH/deliveries?status=failed"
curl -X POST -H "Authorization: Bearer $PT_TOKEN" "$PT_API_URL/v1/webhooks/$WH/deliveries/whd_01K…/retry"
```

Each delivery row has `event`, `status` (`pending`, `success`, `failed`, `dead_letter`), `attempt`, `response_code`, `error_message`, and `next_retry_at`. Platinum keeps delivery history for 30 days.

## Pause, change, and delete a webhook

Pause a webhook with `enabled: false`. It keeps its subscription and its secret.

```ts
await client.webhooks.list();
await client.webhooks.update(wh.id, { enabled: false });
await client.webhooks.delete(wh.id);
```
```python
client.webhooks.list()
client.webhooks.update(wh["id"], enabled=False)
client.webhooks.delete(wh["id"])
```
```bash
pt webhook list
pt webhook update "$WH" --disable
pt webhook rm "$WH"
```
```curl
curl -H "Authorization: Bearer $PT_TOKEN" "$PT_API_URL/v1/webhooks"
curl -X PATCH "$PT_API_URL/v1/webhooks/$WH" -H "Authorization: Bearer $PT_TOKEN" \
  -H "Content-Type: application/json" -d '{"enabled": false}'
curl -X DELETE -H "Authorization: Bearer $PT_TOKEN" "$PT_API_URL/v1/webhooks/$WH"
```

`update` also takes a new `url` or `events`. A list never shows the signing secret.

## Limits

| Limit | Value |
|---|---|
| Webhooks per organization | 20 |
| URL length | 2048 characters |
| Signing secret | At least 16 characters |
| Response time | 5 seconds |
| Attempts per delivery | 6 |
| Test sends | 5 per webhook, then 1 every 10 s. 20 per organization, then 1 every 3 s |
| Manual retries | 10 per webhook, then 1 every 10 s. 60 per organization, then 1 per second |
| `list` and `deliveries` page size | Default 50, at most 200 |

## Errors

| Status | `code` | Cause |
|---|---|---|
| `400` | `bad_request` | An event pattern such as `sandbox.*`, or a URL that resolves to a private address. |
| `409` | | The organization has 20 webhooks. |
| `429` | `rate_limited` | Over the test or manual retry rate. |

## Billing

Webhooks are not billed.
