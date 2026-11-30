---
icon: CreditCard
title: Billing
description: Pay as you go from prepaid credits, metered by the second.
---

Billing is prepaid: you buy credits, and usage draws down your org's balance. Manage it in the [dashboard](https://www.platinum.dev/dashboard#billing) or through `/v1/billing/*`.

## What is billed

A month is 730 hours.

| Meter | Price | What counts |
|---|---|---|
| vCPU | $0.0324 per vCPU-hour | vCPUs of a `running` sandbox |
| RAM | $0.0108 per GiB-hour | RAM of a `running` sandbox |
| Disk | $0.000072 per GB-hour ($0.0526 per GB-month) | `disk_gb` of a `running` or `stopped` sandbox |
| Archived disk | $0.000036 per GB-hour ($0.0263 per GB-month) | `disk_gb` of an `archived` sandbox |
| Snapshots | $0.000072 per GiB-hour ($0.0526 per GiB-month) | Data each snapshot you take holds |
| Volumes | $0.000082 per GiB-hour ($0.0599 per GiB-month) | Compressed unique data each volume stores |
| Scratch disks | $0.000036 per GiB-hour ($0.0263 per GiB-month) | Bytes a scratch disk holds. **Proposed rate, pending sign-off.** |
| Worker storage | $0.000082 per GiB-hour ($0.0599 per GiB-month) | Bytes in each Worker's storage folder. **Not charged yet** (see below). |
| Legacy volume snapshots | $0.000055 per GiB-hour ($0.0402 per GiB-month) | Snapshots of retired volume engines. None bill today. |
| Egress | $0.04 per GiB | Data a sandbox sends to the internet |
| Residential proxy | $8 per GiB | [Residential proxy](networking.md#exit-through-a-residential-ip) traffic, both directions |
| Template builds | $0.0018 per build-minute | Run time of a build, not time in the queue |
| Inference | per model | See [Inference](inference.md) |

GPU attachments cost nothing.

### By sandbox state

| State | CPU and RAM | Disk |
|---|---|---|
| `running` | billed | billed |
| `stopped` | | billed |
| `archived` | | billed at the archived rate |
| `deleted` | | |

Disk bills the `disk_gb` you set, not the bytes in use. Archive a stopped sandbox to halve its disk rate, and set [`auto_stop_minutes`](sandboxes.md#retention) to cap idle cost. A template build that fails from a platform fault does not bill.

### Worker storage

Worker storage is **not charged yet**. Receipts and events show its usage at $0. We announce the start date before turning it on.

## Add credits

A new org starts at $0. Add credits before you create a sandbox. A promo code adds credit too.

1. Open [dashboard → Billing](https://www.platinum.dev/dashboard#billing).
2. Pick a credit pack of $10, $50, or $200, or enter a custom amount from $5 to $1,000.
3. Pay in the Stripe checkout.

Only owners and admins can buy credits.

### Turn on auto top-up

When the balance drops below your threshold, Platinum charges your saved card to bring it back up to your target. Add a card under **Payment methods** first, or the call returns `409`.

```ts
await client.request("POST", "/v1/billing/auto-topup", { enabled: true, threshold_usd: 10, target_usd: 50 });
```

```python
client.request("POST", "/v1/billing/auto-topup", json={"enabled": True, "threshold_usd": 10, "target_usd": 50})
```

```bash
pt api POST /v1/billing/auto-topup -d '{"enabled":true,"threshold_usd":10,"target_usd":50}'
```

```curl
curl -X POST "$PT_API_URL/v1/billing/auto-topup" -H "Authorization: Bearer $PT_TOKEN" \
  -H "Content-Type: application/json" -d '{"enabled":true,"threshold_usd":10,"target_usd":50}'
```

| Rule | Value |
|---|---|
| Threshold | More than $0 |
| Target | At least $10 above the threshold |
| One charge | $5 to $2,000 |
| Any 24 hours | At most 6 attempts and $2,000 charged |
| Between attempts | At least 15 minutes |

Send `{"enabled": false}` to turn it off.

## Zero balance

The balance can go below $0. Once it is at or below $0:

- New compute, volume writes, snapshots and backups get `402 insufficient_credits`.
- Running sandboxes get a 60-minute grace period, then they are **stopped**, never deleted.
- Stored data stays, and keeps billing.

Add credit, then call `start` or `resume`. Credit alone does not restart a sandbox.

## Spend limits

A limit blocks spend even when you have credits. Limits reset monthly (UTC), and only owners and admins set them.

| Setting | Applies to | Notifies at | Blocks at |
|---|---|---|---|
| `usage_alert_usd` | whole org | the amount you set (email + `org.usage_alert` webhook) | never |
| `usage_limit_usd` | whole org | 50 / 80 / 90 / 100% (email + `org.usage_limit_reached` webhook) | 100%: `402 usage_limit_exceeded` |
| `limit_usd` | one member | 50 / 80 / 90 / 100% (email to that member) | 100%: `402 user_usage_limit_exceeded` |

Past a limit, calls that add spend return `402`. Reads, deletes, billing calls, stop and archive still work. Running sandboxes keep running.

### Set the org cap

```ts
await client.request("PUT", "/v1/billing/limits", { usage_limit_usd: 200, usage_alert_usd: 150 });
```

```python
client.request("PUT", "/v1/billing/limits", json={"usage_limit_usd": 200, "usage_alert_usd": 150})
```

```bash
pt api PUT /v1/billing/limits -d '{"usage_limit_usd":200,"usage_alert_usd":150}'
```

```curl
curl -X PUT "$PT_API_URL/v1/billing/limits" -H "Authorization: Bearer $PT_TOKEN" \
  -H "Content-Type: application/json" -d '{"usage_limit_usd":200,"usage_alert_usd":150}'
```

Read them back. `limits` is open to any member and includes your own cap and spend. `user-limits` lists every member's, for owners and admins.

```ts
const limits = await client.request("GET", "/v1/billing/limits");
const members = await client.request("GET", "/v1/billing/user-limits");
```

```python
limits = client.request("GET", "/v1/billing/limits")
members = client.request("GET", "/v1/billing/user-limits")
```

```bash
pt api /v1/billing/limits
pt api /v1/billing/user-limits
```

```curl
curl -H "Authorization: Bearer $PT_TOKEN" "$PT_API_URL/v1/billing/limits"
curl -H "Authorization: Bearer $PT_TOKEN" "$PT_API_URL/v1/billing/user-limits"
```

### Cap a member

```ts
await client.request("PUT", `/v1/billing/user-limits/${userId}`, { limit_usd: 50 });
```

```python
client.request("PUT", f"/v1/billing/user-limits/{user_id}", json={"limit_usd": 50})
```

```bash
pt api PUT /v1/billing/user-limits/$USER_ID -d '{"limit_usd":50}'
```

```curl
curl -X PUT "$PT_API_URL/v1/billing/user-limits/$USER_ID" -H "Authorization: Bearer $PT_TOKEN" \
  -H "Content-Type: application/json" -d '{"limit_usd":50}'
```

- `null` clears a cap. `0` is rejected.
- Owners cannot be capped.
- Member caps cannot add up to more than the org limit.

### Cap one sandbox

```curl
curl -X POST "$PT_API_URL/v1/sandboxes" -H "Authorization: Bearer $PT_TOKEN" \
  -H "Content-Type: application/json" -d '{"template": "pt-base", "max_cost_usd": 5}'
```

`max_cost_usd` caps a sandbox's lifetime spend, children created with `parent_id` included. At the cap the tree stops, and `start`, `resume` or a new child get `402 sandbox_budget_exhausted`. Change it with `PATCH /v1/sandboxes/:id`.

## Sandbox limits

Your tier caps the size of one sandbox. It rises as your org verifies and pays.

| Tier | Reached by | Per sandbox | Templates |
|---|---|---|---|
| free | a new org | 2 vCPU, 2 GiB RAM, 10 GB disk | 10 |
| t1 | a verified email and $5 paid | 4 vCPU, 4 GiB, 20 GB | 20 |
| t2 | a verified email, a saved card and $25 paid | 8 vCPU, 16 GiB, 50 GB | 50 |
| t3 | $500 paid in total | 16 vCPU, 32 GiB, 100 GB | 200 |
| t4 | $2,000 paid in the last 30 days | 16 vCPU, 32 GiB, 100 GB | 500 |

Each tier also caps what the org runs at once. See your tier, caps and use with `pt api GET /v1/auth/orgs/quota`. Need more? [Contact us](https://www.platinum.dev/contact).

## Query usage

```ts
const usage = await client.request("GET", "/v1/billing/usage?group=sandbox");
const one = await sbx.usage();
```

```python
usage = client.request("GET", "/v1/billing/usage?group=sandbox")
one = sbx.usage()
```

```bash
pt api /v1/billing/usage --query "group=sandbox"
```

```curl
curl -H "Authorization: Bearer $PT_TOKEN" "$PT_API_URL/v1/billing/usage?group=sandbox"
```

| Param | Effect |
|---|---|
| `since_ms` | Window start (epoch ms). Default: last 30 days. |
| `group=sandbox` | Per-sandbox breakdown |
| `series` | `hour` or `day` buckets |

`GET /v1/billing/volume-usage` reports volumes, scratch disks and Worker storage.

## Read every charge

`GET /v1/billing/events` lists every charge, oldest first, so you can re-bill your own customers. Pass the last `cursor` you handled back as `?cursor=`. `next_cursor` is `null` when you are caught up.

```bash
curl "$PT_API_URL/v1/billing/events?event_type=sandbox.residential_proxy&limit=500" \
  -H "Authorization: Bearer $PT_TOKEN"
# {"events":[{"id":"bill_…","cursor":"…","sandbox_id":"sbx_…","event_type":"sandbox.residential_proxy",
#   "size_class":"residential_bytes","quantity":52428800,"unit_price_micros":8000000,"amount_micros":390625,"ts":"…"}],
#  "next_cursor":null}
```

- `id` is stable: use it as your idempotency key.
- A charge shows up 2 minutes after it settles.
- `limit` is 1 to 500 (default 100).
- Stored resources appear as daily `volume.storage` events.

## Errors

| Code | Status | Meaning |
|---|---|---|
| `insufficient_credits` | 402 | Balance is at or below $0. Add credits. |
| `usage_limit_exceeded` | 402 | The org hit its monthly limit. |
| `user_usage_limit_exceeded` | 402 | You hit your member cap. |
| `sandbox_budget_exhausted` | 402 | The sandbox tree hit its `max_cost_usd`. |
| `org_template_quota_exceeded` | 429 | Your tier's template count is used up. Delete one. |

## See also

- **[Webhooks](webhooks.md)**: balance and limit events
- **[Sandboxes](sandboxes.md)**: stop, archive and timers
- **[API reference](/docs/api)**: every `/v1/billing` route
