---
icon: Webhook
title: Webhooks
description: Get a signed HTTP call when a sandbox, template or balance changes.
---

Webhooks `POST` signed events to your endpoint, so you can react to sandbox, template and billing changes without polling.

## Create a webhook

```ts
const wh = await client.webhooks.create({
  url: "https://your.app/hooks/platinum",
  events: ["sandbox.created", "sandbox.deleted"],
});
const secret = wh.secret_returned_once;
```

```python
wh = client.webhooks.create(
    "https://your.app/hooks/platinum",
    events=["sandbox.created", "sandbox.deleted"],
)
secret = wh["secret_returned_once"]
```

```bash
pt webhook create --url https://your.app/hooks/platinum \
  --events sandbox.created,sandbox.deleted
```

Save `secret_returned_once` now. No later call returns it.

| Field | Rules |
|---|---|
| `url` | `http(s)`, resolving to a public address. |
| `events` | Exact names, or `["*"]` (default). No `sandbox.*` patterns. |
| `secret` | 16+ characters. Generated if omitted. |

Only owners and admins can create webhooks. For a local server, use a public tunnel.

## Events

| Event | Fires when | `data` |
|---|---|---|
| `sandbox.created` | Created | `sandbox_id, host_id, template, cpu, ram_mb, disk_gb, via` |
| `sandbox.state_updated` | State changed | `sandbox_id, state, internal_ip`; a stop adds `memory_saved` ([what a stop saved](sandboxes.md#check-what-came-back)) |
| `sandbox.deleted` | Deleted | `sandbox_id, host_id` |
| `sandbox.volume_mount_updated` | An optional mount changed state | `sandbox_id, mount` |
| `template.state_updated` | A build finished | `template_id, state` (`ready` or `failed`), `image` |
| `snapshot.created` | A snapshot or fork finished | `snapshot_id, sandbox_id, size_bytes, via` |
| `snapshot.removed` | It or its sandbox was deleted | `snapshot_id, sandbox_id, reason` |
| `org.usage_alert` | Spend passed your alert | `spend_micros, alert_micros` |
| `org.usage_limit_reached` | Spend passed 50/80/90/100% of the limit | `pct, spend_micros, limit_micros, blocked` |
| `billing.credits_low` | Balance is low | `balance_micros, balance_usd, threshold_usd` |
| `billing.credits_exhausted` | Balance went below $0 | the above, plus `grace_minutes, grace_deadline, action` |
| `billing.auto_topup_paused` | Auto top-up paused | `cause, reason, balance_usd, resumes_automatically` |

A stop is a `sandbox.state_updated`. `test` sends `ping`.

## Receive a delivery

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

`ts` is new on every attempt. `delivery_id` stays the same across retries. New fields may appear, so ignore ones you don't use.

## Verify the signature

`x-pt-signature` is `sha256=` plus the hex HMAC-SHA-256 of the raw body. Hash the raw bytes, not re-encoded JSON.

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

## Reject replays

A signature doesn't prove a request is new. After verifying, reject a body whose `ts` is over 5 minutes off, or whose `delivery_id` you've seen. Keep ids for 8 hours to cover every retry.

## Handle retries

Answer 2xx within 5 seconds. Anything else fails, redirects included.

| Attempt | 1 | 2 | 3 | 4 | 5 | 6 |
|---|---|---|---|---|---|---|
| Delay | immediate | 30 s | 2 min | 10 min | 1 h | 6 h |

After six failures the delivery is `dead_letter`. Retry a `failed` or `dead_letter` one yourself to start over:

```ts
await client.webhooks.deliveries(wh.id, { status: "failed" });
await client.webhooks.retryDelivery(wh.id, "whd_01K…");
```

```python
client.webhooks.deliveries(wh["id"], status="failed")
client.webhooks.retry_delivery(wh["id"], "whd_01K…")
```

```bash
pt webhook deliveries wh_01K… --status failed
pt webhook retry wh_01K… whd_01K…
```

## Manage webhooks

```ts
await client.webhooks.list();
await client.webhooks.update(wh.id, { enabled: false });
await client.webhooks.test(wh.id);
await client.webhooks.delete(wh.id);
```

```python
client.webhooks.list()
client.webhooks.update(wh["id"], enabled=False)
client.webhooks.test(wh["id"])
client.webhooks.delete(wh["id"])
```

```bash
pt webhook list
pt webhook update wh_01K… --disable
pt webhook test wh_01K…
pt webhook rm wh_01K…
```

`enabled: false` pauses a webhook; its pending retries go to `dead_letter`. `test` sends a real signed `ping`; check deliveries for the result.

## Limits

| | Limit |
|---|---|
| Webhooks per org | 20 |
| Secret length | 16 characters minimum |
| Response time | 5 seconds |
| Delivery attempts | 6 |

## See also

- **[Billing](billing.md)**: alerts and limits behind `org.*` and `billing.*`
- **[Sandboxes](sandboxes.md)**: the lifecycle behind `sandbox.*`
- **[Templates](templates.md)**: builds behind `template.state_updated`
- **[API reference](/docs/api)**: every `/v1/webhooks` route
