---
icon: CreditCard
title: Billing
description: "Prepaid credits, the rate for every meter, spend limits and alerts, tiers, and what stops a charge."
---

Platinum billing is prepaid: you buy credits, and metered usage draws down your organization's balance. This page is the one place that lists every rate.

Manage billing in the **Billing** tab of the [dashboard](https://www.platinum.dev/dashboard#billing). Billing routes are account routes, so an API key needs the `*` scope.

## What is billed

Every meter below draws from the organization balance. A month is 730 hours.

| Meter | Price | What Platinum measures |
|---|---|---|
| vCPU | $0.0324 per vCPU-hour | The vCPUs of a `running` sandbox, per second |
| RAM | $0.0108 per GiB-hour | The RAM of a `running` sandbox, per second |
| Disk | $0.000072 per GB-hour ($0.0526 per GB-month) | The `disk_gb` of a `running` or `stopped` sandbox |
| Archived disk | $0.000036 per GB-hour ($0.0263 per GB-month) | The `disk_gb` of an `archived` sandbox |
| Snapshots | $0.000072 per GiB-hour ($0.0526 per GiB-month) | The data each snapshot you take holds on disk |
| Volumes | $0.000082 per GiB-hour ($0.0599 per GiB-month) | The compressed unique data each volume stores |
| Egress | $0.04 per GiB | The data a sandbox sends to the internet |
| Residential proxy | $8 per GiB | The traffic through the residential proxy, both directions |
| Template builds | $0.0018 per build-minute | The run time of each template build, per second |
| AI Gateway | per model | The tokens of each request. See [AI Gateway](inference.md). |
| Scratch disks | $0.000036 per GiB-hour ($0.0263 per GiB-month) | The bytes a scratch disk holds on its host. Proposed rate: scratch disks are not generally available. |
| Worker storage | $0.000082 per GiB-hour ($0.0599 per GiB-month) | The bytes in each Worker's storage folder. Recorded at $0 until Platinum announces the charge. |
| Legacy volume snapshots | $0.000055 per GiB-hour ($0.0402 per GiB-month) | Snapshots of the retired volume engines. None bill today. |

GPU attachments are not charged. Requests that the sandbox proxy serves are metered at $0.

### Sandboxes

Platinum samples sandbox usage every 60 seconds.

| Sandbox state | vCPU | RAM | Disk |
|---|---|---|---|
| `running` | billed | billed | billed |
| `stopped` | — | — | billed |
| `archived` | — | — | billed at the archived rate |
| `deleted` | — | — | — |

Disk bills the size you set in `disk_gb`, not the bytes in use. Archive a stopped sandbox to halve its disk rate. Set `auto_stop_minutes` ([Sandboxes](sandboxes.md)) to stop idle sandboxes.

### Snapshots and volumes

Only the snapshots you take are billed. A snapshot bills the blocks it holds on disk, from creation until you delete it or its sandbox.

A volume bills the compressed size of the unique data in its history. Platinum measures that size once a day. A volume's history includes what its mount images hold: a sandbox that mounts a `sub_path` boots from an image that keeps its commit for 7 days after its last use.

### Worker storage

Workers are not generally available. Platinum records Worker storage at $0, and nothing is debited, until it announces the start date of the charge.

### Network

Egress is the data a sandbox sends to public internet addresses. Data a sandbox receives does not count. Preview URL traffic, traffic between sandboxes, and volume traffic do not count either.

[Residential proxy](residential-proxy.md) traffic bills in both directions, on top of egress.

### Template builds

A build bills the run time of its last attempt. Time in the queue does not bill. A build bills when it ends `ready`, fails in your own step, or you cancel it. A build that fails from a platform fault does not bill.

### Stop a charge

| Charge | Stops when |
|---|---|
| vCPU and RAM | The sandbox stops, pauses, or is deleted |
| Disk | The sandbox is deleted. Archive it to halve the rate. |
| Snapshot | You delete the snapshot or its sandbox |
| Volume | You delete the volume |
| Egress, residential proxy, AI Gateway | Nothing is sent |

## Add credits

A new org starts at $0. Add credits before you create a sandbox. A promotion code adds credit too.

Only owners and admins can buy credits.

1. Open **Billing** in the [dashboard](https://www.platinum.dev/dashboard#billing).
2. Pick a credit pack of $10, $50, or $200, or enter a custom amount from $5 to $1,000.
3. Complete the checkout.

Or run `pt billing buy --pack starter` or `pt billing buy --amount 25`, and pay on the page it links to. Each run makes another link, and only the links that are paid are charged.

The balance updates once the payment clears. A payment can be held for a check first.

To see where a checkout stands, run `pt billing checkout <id>` with the id that `pt billing buy` prints. It exits 0 for every known state, also when nothing was paid. A script must look for `"state": "granted"` with `-o json`: only then was the credit added.

Promotion credit lasts as long as its campaign says, counted from the claim. Usage spends it first. When it ends, Platinum removes what is left of it within 20 minutes. Credit you paid for is never removed.

### Turn on auto top-up

Turn on auto top-up by setting a threshold and a target balance. Platinum checks the balance regularly. When a check finds it below the threshold, it charges the card set for auto top-up enough to reach the target, within the limits below. That card can differ from your default card; `pt billing auto-topup` shows it. Only owners and admins can turn it on.

```ts
await client.request("POST", "/v1/billing/auto-topup", {
  enabled: true,
  threshold_usd: 10,
  target_usd: 50,
});
```
```python
client.request("POST", "/v1/billing/auto-topup", json={"enabled": True, "threshold_usd": 10, "target_usd": 50})
```
```bash
pt billing auto-topup --threshold 10 --target 50   # asks first; --yes in a script
```
```curl
curl -X POST "$PT_API_URL/v1/billing/auto-topup" -H "Authorization: Bearer $PT_TOKEN" \
  -H "Content-Type: application/json" -d '{"enabled": true, "threshold_usd": 10, "target_usd": 50}'
```

| Rule | Value |
|---|---|
| Threshold | More than $0 |
| Target | At least $10 above the threshold |
| One charge | $5 to $2,000 |
| Charges started in the last 24 hours | At most 6 attempts and $2,000, checked before a new one starts. A delayed charge can be taken later |
| Between attempts | At least 15 minutes |

Auto top-up needs a saved card under **Payment methods**. Send `{"enabled": false}`, or run `pt billing auto-topup --off`, to turn auto top-up off.

## Zero balance

Usage can take the balance below $0. At a balance of $0 or less:

| Surface | What happens |
|---|---|
| New compute: create, start, resume, restore, clone, fork | `402 insufficient_credits` |
| New volume data: create, fork, write, upload, copy | `402 insufficient_credits`. Reads and deletes still work. |
| Running sandboxes | A 60-minute grace period starts when the balance goes below $0. Then they are stopped, never deleted. |
| Stopped sandboxes | They keep their disk. Credits alone do not restart them: call `/start` or `/resume`. |

Platinum emails the organization once when the balance reaches $0, and sends the `billing.credits_exhausted` [webhook](webhooks.md#choose-events).

Platinum never deletes data because a balance ran out. A stopped sandbox keeps its disk, and after 7 days it is archived at the lower rate. Disks, snapshots, and volumes keep billing, so the balance can stay below $0. An `auto_delete_days` timer that you set still applies.

## Sandbox limits

Your organization's tier caps the size of one sandbox, the pool its running sandboxes share, and how many templates it keeps. A create past a cap is refused with the cap it hit.

Tiers rise automatically as the organization pays. No request is needed and no card has to be saved. "Paid" counts payments for credit since October 30, 2026, net of refunds; promotional credit does not count.

| Tier | Reached with | Pool | Per sandbox | Templates |
|---|---|---|---|---|
| free | A new organization | 4 vCPU, 8 GiB RAM, 40 GB disk | 2 vCPU, 2 GiB RAM, 10 GB disk | 10 |
| t1 | Verified email and $5 paid | 10 vCPU, 10 GiB RAM, 100 GB disk | 4 vCPU, 4 GiB RAM, 20 GB disk | 20 |
| t2 | Verified email and $25 paid | 64 vCPU, 128 GiB RAM, 1,000 GB disk | 8 vCPU, 16 GiB RAM, 50 GB disk | 50 |
| t3 | Verified email and $100 paid | 128 vCPU, 256 GiB RAM, 2,000 GB disk | 16 vCPU, 32 GiB RAM, 100 GB disk | 200 |
| t4 | Verified email and $500 paid | 256 vCPU, 512 GiB RAM, 4,000 GB disk | 16 vCPU, 32 GiB RAM, 100 GB disk | 500 |
| t5 | Verified email and $2,000 paid in the last 30 days | 512 vCPU, 1 TiB RAM, 8,000 GB disk | 16 vCPU, 32 GiB RAM, 100 GB disk | 500 |

The pool is the total vCPU, RAM, and disk that the organization's running sandboxes may hold. A stopped or archived sandbox frees its share. A refund that takes the amount paid below a threshold lowers the tier again. Read your tier, caps, and current use:

```ts
const quota = await client.request("GET", "/v1/auth/orgs/quota");
// { tier, perSandbox: { maxCpu, maxRamMb, maxDiskGb, maxRootDiskGb }, pool: { cpu: { used, cap }, … },
//   sandboxes, inflight, templates: { used, cap }, suspended }
```
```python
quota = client.request("GET", "/v1/auth/orgs/quota")
```
```bash
pt api GET /v1/auth/orgs/quota
```
```curl
curl -H "Authorization: Bearer $PT_TOKEN" "$PT_API_URL/v1/auth/orgs/quota"
```

For larger shapes or pools, [contact us](https://www.platinum.dev/contact).

## Set spend limits

Set a spend limit to block new spend past an amount, and an alert to be told first. Limits count spend in the calendar month (UTC) and reset on the first day of the next month. A limit works even when credits remain.

| Setting | Applies to | Tells you at | Blocks at |
|---|---|---|---|
| `usage_alert_usd` | The organization | The amount you set: email and `org.usage_alert` webhook | Never |
| `usage_limit_usd` | The organization | 50, 80, 90, and 100%: email and `org.usage_limit_reached` webhook | 100% |
| `limit_usd` | One member | 50, 80, 90, and 100%: email to that member | 100% |

Past a limit, `POST`, `PUT`, and `PATCH` calls are refused. These stay open, so you can watch usage, cut cost, or raise the limit:

- reads and deletes;
- `/v1/billing/*`, `/v1/auth/*`, and `/v1/referrals/*`;
- stop, pause, and archive a sandbox, pause a browser, and cancel a template build.

> **Warning:** A limit stops new spend. It does not stop what already runs: running sandboxes keep running and keep billing. Stop or delete them to cut that cost.

### Read current limits

Any member can read the organization's limit, alert, and month-to-date spend, plus their own cap and spend.

```ts
const limits = await client.request("GET", "/v1/billing/limits");
// { usage_limit_usd: null, usage_alert_usd: null, period_spend_usd: 0.0025,
//   period_start: "2026-12-01T00:00:00.000Z", my_limit_usd: null, my_period_spend_usd: 0.0025 }
```
```python
limits = client.request("GET", "/v1/billing/limits")
```
```bash
pt billing limits
```
```curl
curl -H "Authorization: Bearer $PT_TOKEN" "$PT_API_URL/v1/billing/limits"
```

### Set the organization limit

Set the limit and the alert by their dollar amounts. Only owners and admins can set them. `null` clears a value, and a field you leave out stays as it is.

```ts
await client.request("PUT", "/v1/billing/limits", { usage_limit_usd: 200, usage_alert_usd: 150 });
```
```python
client.request("PUT", "/v1/billing/limits", json={"usage_limit_usd": 200, "usage_alert_usd": 150})
```
```bash
pt billing limits --limit 200 --alert 150
```
```curl
curl -X PUT "$PT_API_URL/v1/billing/limits" -H "Authorization: Bearer $PT_TOKEN" \
  -H "Content-Type: application/json" -d '{"usage_limit_usd": 200, "usage_alert_usd": 150}'
```

| Rule | Value |
|---|---|
| `usage_limit_usd` | More than $0 |
| `usage_alert_usd` | Below the limit. If you lower only the limit, a stored alert at or above it moves to 90% of the new limit. |
| Member caps | The limit cannot drop below the sum of member caps |

### Cap a member

Cap a member by their user id and a dollar amount. `limit_usd: null` clears the cap.

```ts
await client.request("PUT", `/v1/billing/user-limits/${userId}`, { limit_usd: 50 });
```
```python
client.request("PUT", f"/v1/billing/user-limits/{user_id}", json={"limit_usd": 50})
```
```bash
pt api PUT "/v1/billing/user-limits/$USER_ID" -d '{"limit_usd": 50}'
```
```curl
curl -X PUT "$PT_API_URL/v1/billing/user-limits/$USER_ID" -H "Authorization: Bearer $PT_TOKEN" \
  -H "Content-Type: application/json" -d '{"limit_usd": 50}'
```

An owner cannot be capped. A cap of `0` is refused. When the organization has a limit, member caps together cannot pass it. A member's spend includes the volumes that member created.

### Cap one sandbox

Cap one sandbox with `max_cost_usd`. Use it when an agent starts sandboxes for itself and must not spend the organization's budget.

```ts
// no typed option on create; client.request() sends the raw body
const sbx = await client.request("POST", "/v1/sandboxes", { template: "pt-base", max_cost_usd: 5 });
```
```python
# no typed option on create; client.request() sends the raw body
sbx = client.request("POST", "/v1/sandboxes", json={"template": "pt-base", "max_cost_usd": 5})
```
```bash
# no dedicated flag; pt api sends the raw request
pt api POST /v1/sandboxes -d '{"template": "pt-base", "max_cost_usd": 5}'
```
```curl
curl -X POST "$PT_API_URL/v1/sandboxes" -H "Authorization: Bearer $PT_TOKEN" \
  -H "Content-Type: application/json" -d '{"template": "pt-base", "max_cost_usd": 5}'
curl -X PATCH "$PT_API_URL/v1/sandboxes/$SBX" -H "Authorization: Bearer $PT_TOKEN" \
  -H "Content-Type: application/json" -d '{"max_cost_usd": 10}'     # raise it; null removes it
```

The cap covers the sandbox's own usage over its life. It also covers every sandbox created under it with `parent_id`, including everything a [sandbox-scoped key](api-keys.md#scope-a-key-to-one-sandbox) creates. A child can have its own cap for its own subtree.

When the tree's spend reaches the cap:

- every running sandbox in the tree is stopped;
- start, resume, and new children under it are refused.

Usage is metered about once a minute, so a sandbox can run about two minutes past its cap. A fork or clone gets the same cap for its own spend and starts at zero.

## Query usage

Read metered usage for the organization or for one sandbox. It covers the last 30 days by default.

```ts
const usage = await client.request("GET", "/v1/billing/usage?group=sandbox");
const one = await sbx.usage();   // one sandbox
```
```python
usage = client.request("GET", "/v1/billing/usage", query={"group": "sandbox"})
one = sbx.usage()  # one sandbox
```
```bash
pt api /v1/billing/usage --query "group=sandbox"
pt api "/v1/sandboxes/$SBX/usage"
```
```curl
curl -H "Authorization: Bearer $PT_TOKEN" "$PT_API_URL/v1/billing/usage?group=sandbox"
curl -H "Authorization: Bearer $PT_TOKEN" "$PT_API_URL/v1/sandboxes/$SBX/usage"
```

| Parameter | Effect |
|---|---|
| `since_ms` | Window start, epoch milliseconds |
| `group=sandbox` | One row per sandbox, highest spend first. A row's spend is its compute, disk, requests and residential proxy. Egress counts only in the organization total. |
| `series` | `hour` or `day` buckets. `hour` covers the last 24 hours by default. |

### Stored resources

`GET /v1/billing/volume-usage` reports volumes and other stored resources from their daily receipts. It covers the last 30 days by default.

| Parameter | Effect |
|---|---|
| `since_ms`, `until_ms` | Window, epoch milliseconds |
| `limit` | Resources listed, 1 to 1000, default 200. The totals always cover the whole window. |

`total_metered_micros` is what the meter computed. `total_debited_micros` is what left the balance, and `total_pending_micros` is charged but not taken yet.

## Read every charge

Read every settled charge, oldest first, with `GET /v1/billing/events`. Use it to bill your own customers again. Store the `cursor` of the last event you processed, and pass it back as `?cursor=`. `next_cursor` is `null` when you have read everything.

On platinum.dev the feed does not carry compute and disk time (`sandbox.uptime`): they settle as usage periods, not as events. Read them per sandbox with `GET /v1/billing/usage?group=sandbox`, which lists deleted sandboxes too.

```bash
curl "$PT_API_URL/v1/billing/events?event_type=sandbox.residential_proxy&limit=500" \
  -H "Authorization: Bearer $PT_TOKEN"
# {"events":[{"id":"bill_…","cursor":"…","sandbox_id":"sbx_…","event_type":"sandbox.residential_proxy",
#   "size_class":"residential_bytes","quantity":52428800,"unit_price_micros":8000000,"amount_micros":390625,"ts":"…"}],
#  "next_cursor":null}
```

| Parameter | Effect |
|---|---|
| `event_type` | Only this type, such as `sandbox.residential_proxy` or `volume.storage` |
| `limit` | 1 to 500, default 100 |
| `cursor` | Start after this event |
| `include` | `browser`: each charge of a browser's sandbox carries `browser`, with its `id`, `metadata` and the saved profile it started from (`profile_id`, or `null`); `null` on other charges. Enabled per organization with [browser profile accounts](browsers-profiles.md#run-one-profile-per-user-account) |

Each `id` is stable, so use it as your idempotency key. A charge appears 2 minutes after it settles.

Stored resources appear as `volume.storage` events, one per resource per UTC day. `size_class` names the kind (`volume`, `scratch`, `worker_storage`, `volume_snapshot`), `quantity` is GiB-hours, and `unit_price_micros` is µ$ per GiB-hour. `resource` names what was billed. The events of one resource and day add up to that day's receipt in `/v1/billing/volume-usage`.

## Errors

| Status | `code` | Cause |
|---|---|---|
| `400` | `spec_over_tier_cap` | One sandbox asks for more than the tier's per-sandbox cap |
| `402` | `insufficient_credits` | The balance is $0 or less |
| `402` | `usage_limit_exceeded` | The organization reached its spend limit this month |
| `402` | `user_usage_limit_exceeded` | The member reached their cap this month |
| `402` | `sandbox_budget_exhausted` | The sandbox tree reached its `max_cost_usd`. `budget_sandbox_id` names the capped sandbox. |
| `409` | | Auto top-up was turned on without a saved card |
| `429` | `pool_exceeded` | Starting the sandbox would pass the organization's pool |
| `429` | `org_template_quota_exceeded` | The organization already has its tier's number of ready and building templates. Delete one. |
