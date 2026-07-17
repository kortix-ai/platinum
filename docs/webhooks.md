---
icon: Webhook
title: Webhooks
description: HMAC-signed lifecycle events pushed to your endpoints.
---

Webhooks push org events to your endpoint as signed HTTP `POST`s — [sandbox](sandboxes.md) lifecycle, [template](templates.md) builds, and [billing](billing.md) alerts. Manage them in the [dashboard](https://platinum.dev/dashboard#webhooks) or with the API below.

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

`secret_returned_once` in the 201 response is the only place the signing secret ever appears. It is encrypted at rest and never echoed by any later endpoint.

## Receive a delivery

Deliveries are signed `POST`s:

```http
POST /hooks/platinum HTTP/1.1
Content-Type:             application/json
x-pt-event:               sandbox.state_updated
x-pt-delivery-webhook-id: wh_01K…
x-pt-signature:           sha256=<hex>

{
  "event":  "sandbox.state_updated",
  "org_id": "org_01K…",
  "ts":     "2026-07-17T16:24:00.000Z",
  "data":   { "sandbox_id": "sbx_01K…", "state": "running", "internal_ip": "10.42.1.7" }
}
```

The body is always `{ event, org_id, ts, data }`. There is no timestamp header — for replay defense, compare the signed `ts` field against your clock.

## Verify the signature

`x-pt-signature` is `sha256=` + hex `HMAC-SHA-256(secret, raw_body)`:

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

MAC the raw request bytes, not re-serialized JSON — re-encoding changes whitespace and breaks the HMAC.

## Handle retries

Respond **2xx within 5 seconds**. Anything else — non-2xx, timeout, connection error — is a failure. Redirects are never followed — a 3xx counts as failed.

| Attempt | 1 | 2 | 3 | 4 | 5 | 6 |
|---|---|---|---|---|---|---|
| Delay | immediate | 30 s | 2 min | 10 min | 1 h | 6 h |

The retry loop scans every 30 s, so delays quantize to that tick. After the 6th failure the delivery is marked `dead_letter`. Deliveries for a deleted or paused webhook dead-letter at their next scheduled retry.

### Inspect and retry deliveries

```ts
await client.webhooks.deliveries(wh.id, { status: "failed" });
await client.webhooks.retryDelivery(wh.id, "whd_01K…");
```

```python
client.webhooks.deliveries(wh["id"], status="failed")
client.webhooks.retry_delivery(wh["id"], "whd_01K…")
```

`GET /v1/webhooks/:id/deliveries` returns `{ rows, total, offset, limit, has_more }`. Each row includes `event`, `payload`, `status`, `attempt`, `response_code`, `response_body_sample` (first 500 chars), `error_message`, `next_retry_at`, `finished_at`. Manual retry resets the attempt counter and revives `dead_letter` rows. Only `failed`/`dead_letter` deliveries are retryable.

## List, update, test, delete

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
pt webhook test wh_01K…
pt webhook rm wh_01K…
```

`PATCH /v1/webhooks/:id` takes any of `enabled`, `url`, `events`. `enabled: false` pauses delivery without losing the subscription. There is no `GET /v1/webhooks/:id` — use the list.

`POST /v1/webhooks/:id/test` returns `202 { "delivery_id": "whd_…" }`. It delivers `x-pt-event: ping` with payload `{ "test": true, "webhook_id": "wh_…", "message": "Platinum webhook test event" }` — same HMAC, same retries. Poll deliveries for the result.

Full request/response shapes: [API reference](/docs/api).

## Choose events

Subscribe with exact names or `["*"]` (default — everything).

| Event | Fires when | `data` fields |
|---|---|---|
| `sandbox.created` | `POST /v1/sandboxes` succeeds | `sandbox_id, host_id, template, cpu, ram_mb, disk_gb, via` (`"restore"` \| `"cold-boot"`) |
| `sandbox.state_updated` | sandbox changes lifecycle state | `sandbox_id, state, internal_ip` |
| `sandbox.deleted` | sandbox deleted | `sandbox_id, host_id` |
| `template.state_updated` | async template build finishes | `template_id, state` (`ready` \| `failed`), `image` |
| `org.usage_alert` | org spend crosses a configured alert threshold | `spend_micros, alert_micros` |
| `org.usage_limit_reached` | org spend crosses 50 / 80 / 90 / 100% of its hard limit (once per threshold per period; `blocked` is `true` only at ≥100%) | `pct, spend_micros, limit_micros, blocked` |

Patterns like `"sandbox.*"` are rejected with 400. `snapshot.created` / `snapshot.removed` validate but are reserved — never emitted. `ping` is synthetic, sent only by the test endpoint.

## Configure a webhook

| Field | Rules |
|---|---|
| `url` | Required. `http(s)`; must resolve to a public address (see below). |
| `events` | Optional. Defaults to `["*"]`. |
| `secret` | Optional. Bring your own, ≥16 chars; generated if omitted. |

Cap: **20 webhooks per org** — the 21st create returns 409.

## Use a public URL

URLs resolving to loopback, link-local, private (10/8, 172.16/12, 192.168/16), or CGNAT (100.64/10 — includes Tailscale) addresses are rejected with 400. The check re-runs on every delivery attempt, with the vetted IP pinned. Test locally through a public tunnel URL. Self-hosters can set `PT_WEBHOOK_ALLOW_PRIVATE=1` on the control plane — never in multi-tenant deployments.
