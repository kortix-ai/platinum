---
icon: CreditCard
title: Billing
description: Prepaid credits, per-second metering, and spend limits for orgs and members.
---

Platinum billing is prepaid. You buy credits, and metered usage draws down the org balance. Manage billing in the [dashboard](https://platinum.dev/dashboard#billing) or with the [`/v1/billing/*` endpoints](/docs/api).

## What is billed

Platinum samples usage every 60 seconds. It prices **vCPU-seconds** and **GiB-seconds of RAM**. When storage billing is enabled for the deployment, it also prices **GiB-hours of sandbox disk**, and an archived sandbox's disk at the lower archived-storage rate. **Volumes** are priced per GiB-hour of data they store. External requests the sandbox proxy serves are metered whenever billing metering is enabled; their configured per-request price may be zero. Snapshots and GPU attachments are free. Traffic through the [residential proxy](networking.md#exit-through-a-residential-ip) is priced per GiB, in both directions.

| Sandbox state | CPU | RAM | Disk |
|---|---|---|---|
| `running` | billed | billed | billed when storage billing is enabled |
| `stopped` | — | — | billed when storage billing is enabled |
| `archived` | — | — | billed at the archived rate when storage billing is enabled |
| `deleted` | — | — | — |

Compute charges stop when a sandbox stops. With storage billing enabled, a stopped sandbox costs at most its disk. Set `auto_stop_minutes` ([Sandboxes](sandboxes.md)) to control idle cost.

## Zero balance

Usage debits the org balance. At **balance ≤ 0**:

| Surface | What happens |
|---|---|
| New compute — create, start, resume, restore, restore-from-backup, clone, fork | `402 insufficient_credits` |
| New volume data — create, fork, write, upload, copy | `402 insufficient_credits`; reading and deleting volumes still work |
| New sandbox copies — memory snapshot, backup | `402 insufficient_credits`; a sandbox that boots from a volume can still save its root disk with `/backup` |
| Running sandboxes | 60-minute grace period; then auto-**stopped** (never deleted) |
| Stopped sandboxes | Platinum keeps the disk. After the balance is positive, call `/start` or `/resume`. Credits alone do not restart them. |
| Preview URLs | Traffic to an exposed port does not restart a stopped sandbox |

## Add credits

New signups get a one-time **$10 trial credit** on the personal org. Later orgs start at $0.

Only owners and admins can buy credits. The API lets any member read the balance, ledger, limits, and usage; the dashboard shows members their own cap and spend rather than the organization-wide billing panels.

To add credits:

1. Open [dashboard → Billing](https://platinum.dev/dashboard#billing).
2. Pick a credit pack, or enter a custom amount.
3. Complete the Stripe-hosted checkout.

The balance updates when the payment clears, usually seconds after checkout. The dashboard uses `POST /v1/billing/checkout`; there is no dedicated CLI billing command.

## Set spend limits

Only owners and admins can set limits. Limits reset on the first day of each calendar month (UTC). A limit is independent of the balance: it blocks spend even when credits remain.

An **alert** only warns. A **limit** blocks. After you hit a limit, spend-increasing calls (`POST`/`PUT`/`PATCH`) return `402`. Reads, deletes, `/v1/billing/*`, and calls that only reduce cost (stop, pause, and archive a sandbox) stay open, so you can watch usage, shed cost, or raise the limit. A member's spend includes the volumes that member created.

| Setting | Applies to | Notifies at | Blocks at |
|---|---|---|---|
| `usage_alert_usd` | whole org | the amount you set — email + `org.usage_alert` webhook | never |
| `usage_limit_usd` | whole org | 50 / 80 / 90 / 100% — email + `org.usage_limit_reached` webhook | 100% → `402 usage_limit_exceeded` |
| `limit_usd` | one member | 50 / 80 / 90 / 100% — email to that member | 100% → `402 user_usage_limit_exceeded` |

Webhook payloads: [Webhooks](webhooks.md).

The SDKs have no typed billing helpers. Use `client.request()`.

### Read current limits

Any member can read `/v1/billing/limits`. It returns the org caps plus the caller's own cap and spend. `/v1/billing/user-limits` is owner/admin only. It lists each member's cap and spend.

```ts
const limits = await client.request("GET", "/v1/billing/limits");
const userLimits = await client.request("GET", "/v1/billing/user-limits");
```

```python
limits = client.request("GET", "/v1/billing/limits")
user_limits = client.request("GET", "/v1/billing/user-limits")
```

```bash
pt api /v1/billing/limits
pt api /v1/billing/user-limits
```

```curl
curl -H "Authorization: Bearer $PT_TOKEN" "$PT_API_URL/v1/billing/limits"
curl -H "Authorization: Bearer $PT_TOKEN" "$PT_API_URL/v1/billing/user-limits"
```

### Set the org cap

The org limit cannot drop below the total already allocated to members.

```ts
await client.request("PUT", "/v1/billing/limits", {
  usage_limit_usd: 200,
  usage_alert_usd: 150,
});
```

```python
client.request("PUT", "/v1/billing/limits", {"usage_limit_usd": 200, "usage_alert_usd": 150})
```

```bash
pt api PUT /v1/billing/limits -d '{"usage_limit_usd":200,"usage_alert_usd":150}'
```

```curl
curl -X PUT "$PT_API_URL/v1/billing/limits" -H "Authorization: Bearer $PT_TOKEN" \
  -H "Content-Type: application/json" -d '{"usage_limit_usd":200,"usage_alert_usd":150}'
```

### Cap a member

You cannot cap an owner. Member caps cannot sum past the org limit; over-allocation returns `400`. `limit_usd: null` clears a cap. The API rejects the value `0`.

```ts
await client.request("PUT", `/v1/billing/user-limits/${userId}`, { limit_usd: 50 });
```

```python
client.request("PUT", f"/v1/billing/user-limits/{user_id}", {"limit_usd": 50})
```

```bash
pt api PUT /v1/billing/user-limits/$USER_ID -d '{"limit_usd":50}'
```

```curl
curl -X PUT "$PT_API_URL/v1/billing/user-limits/$USER_ID" -H "Authorization: Bearer $PT_TOKEN" \
  -H "Content-Type: application/json" -d '{"limit_usd":50}'
```

## Query usage

`GET /v1/billing/usage` rolls up the org's metered usage. The default window is the last 30 days. For one sandbox, use `GET /v1/sandboxes/:id/usage` (SDK: `sbx.usage()`).

```ts
const usage = await client.request("GET", "/v1/billing/usage?group=sandbox");
const one = await sbx.usage(); // one sandbox
```

```python
usage = client.request("GET", "/v1/billing/usage?group=sandbox")
one = sbx.usage()  # one sandbox
```

```bash
pt api /v1/billing/usage --query "group=sandbox"
pt api /v1/sandboxes/$SBX/usage
```

```curl
curl -H "Authorization: Bearer $PT_TOKEN" "$PT_API_URL/v1/billing/usage?group=sandbox"
curl -H "Authorization: Bearer $PT_TOKEN" "$PT_API_URL/v1/sandboxes/$SBX/usage"
```

| Param | Effect |
|---|---|
| `since_ms` | window start (epoch ms) |
| `group=sandbox` | per-sandbox breakdown, spend-ordered |
| `series` | `hour` or `day` — time-bucketed points; `hour` defaults to the last 24 h |

## Read every charge

`GET /v1/billing/events` lists the org's charges oldest first, one row per settlement. Use it to re-bill your own customers. Store the `cursor` of the last event you processed, and pass it back as `?cursor=` on the next call. `next_cursor` is `null` when you have read everything available. Filter with `?event_type=sandbox.residential_proxy`, and page with `?limit=` (1 to 500, default 100).

```bash
curl "$PT_API_URL/v1/billing/events?event_type=sandbox.residential_proxy&limit=500" \
  -H "Authorization: Bearer $PT_TOKEN"
# {"events":[{"id":"bill_…","cursor":"…","sandbox_id":"sbx_…","event_type":"sandbox.residential_proxy",
#   "size_class":"residential_bytes","quantity":52428800,"unit_price_micros":8000000,"amount_micros":390625,"ts":"…"}],
#  "next_cursor":null}
```

Each `id` is stable, so use it as your idempotency key. A charge appears 2 minutes after it settles.
