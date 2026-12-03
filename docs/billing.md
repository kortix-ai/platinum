---
icon: CreditCard
title: Billing
description: Prepaid credits, published rates, per-second metering, auto top-up, and spend limits for orgs and members.
---

Platinum billing is prepaid. You buy credits, and metered usage draws down the org balance. Manage billing in the [dashboard](https://www.platinum.dev/dashboard#billing) or with the [`/v1/billing/*` endpoints](/docs/api).

## What is billed

Platinum bills each meter below from the org balance. A month is 730 hours.

| Meter | Price | What Platinum measures |
|---|---|---|
| vCPU | $0.0324 per vCPU-hour | The vCPUs of a `running` sandbox, per second |
| RAM | $0.0108 per GiB-hour | The RAM of a `running` sandbox, per second |
| Disk | $0.000072 per GB-hour ($0.0526 per GB-month) | The `disk_gb` of a `running` or `stopped` sandbox |
| Archived disk | $0.000036 per GB-hour ($0.0263 per GB-month) | The `disk_gb` of an `archived` sandbox |
| Snapshots | $0.000072 per GiB-hour ($0.0526 per GiB-month) | The data that each snapshot you take holds on disk |
| Volumes | $0.000082 per GiB-hour ($0.0599 per GiB-month) | The compressed unique data that each volume stores |
| Scratch disks | $0.000036 per GiB-hour ($0.0263 per GiB-month) | The bytes a sandbox's scratch disk holds on its host. **Proposed rate, pending sign-off.** |
| Worker storage | $0.000082 per GiB-hour ($0.0599 per GiB-month) | The bytes in each Worker's object-storage folder. **New charge, not charged yet:** recorded at $0 until it is announced (see below). |
| Legacy volume snapshots | $0.000055 per GiB-hour ($0.0402 per GiB-month) | Snapshots of the retired volume engines. None bill today. |
| Egress | $0.04 per GiB | The data that a sandbox sends to the internet |
| Residential proxy | $8 per GiB | The traffic through the residential proxy, in both directions |
| ISP IPs | $5 per IP-month | Each static ISP IP a [browser profile](browsers.md#static-isp-ips) holds, per started hour, and each full hour it then rests after you release it, up to 14 days |
| ISP proxy traffic | $8.60 per GiB | The traffic through a static ISP IP, in both directions |
| Template builds | $0.0018 per build-minute | The run time of each template build, per second |
| Inference | per model | The tokens of each request. See [Inference](inference.md). |

GPU attachments are free. Requests that the sandbox proxy serves are metered at $0.

### Sandboxes

Platinum samples sandbox usage every 60 seconds.

| Sandbox state | CPU | RAM | Disk |
|---|---|---|---|
| `running` | billed | billed | billed |
| `stopped` | — | — | billed |
| `archived` | — | — | billed at the archived rate |
| `deleted` | — | — | — |

Compute charges stop when a sandbox stops. A stopped sandbox bills only its disk and its snapshots. Disk bills the size you set in `disk_gb`, not the bytes in use. Archive a stopped sandbox to halve its disk rate. Set `auto_stop_minutes` ([Sandboxes](sandboxes.md)) to control idle cost.

### Snapshots and volumes

Only the snapshots you take with `POST /v1/sandboxes/:id/snapshot` are billed. A snapshot bills the blocks it holds on disk, not the `disk_gb` of its sandbox. It bills from creation until you delete the snapshot or its sandbox.

A volume bills the compressed size of the unique data in its history. Platinum measures that size once a day. A deleted volume stops billing.

A volume's history includes what its mount images hold. A sandbox that mounts a `sub_path` of a volume boots from an image that Platinum derives from one commit. The image keeps that commit, and the data it reaches, for 7 days after its last use, even when the volume's retention would have expired it. `GET /v1/billing/volume-usage` reports this per volume in `mount_image_pins`: the images, their stored size, the commits they keep past retention, and when the last pin lapses.

### Scratch disks

A scratch disk bills the bytes its sparse file holds on the host (`st_blocks`), not its `scratch_gb`. It bills while its host holds it, running or stopped, until it is evicted or its sandbox is deleted. The rate is a proposal pending sign-off and can change before scratch disks are generally available.

### Worker storage

**Worker storage is a new charge, and it is not charged yet.** Platinum measures and records it, but at $0: until the charge is announced, each Worker storage receipt and `volume.storage` event shows the GiB-hours with `unit_price_micros` 0, `amount_micros` 0 and nothing debited. Platinum announces the start date before it turns the charge on. Billing then starts at that moment; hours recorded before it stay at $0.

Worker storage bills the bytes in each Worker's folder, at the volume rate. That folder holds the deployed bundles and everything the Worker's cells keep in object storage, and the parts of any unfinished multipart upload in it. Platinum lists the folder every 6 hours, and each measurement bills from its own time on. An unfinished upload is aborted seven days after it starts. A folder with nothing in it stops billing. A `PUT` through `/v1/worker-storage` is also recorded as a `worker.storage` event at $0 per GiB written; the stored bytes are the charge.

### Legacy volume snapshots

The legacy volume snapshot rate applies only to snapshots of the volume engines Platinum retired. No current API creates one, and they have billed nothing since the retirement. A volume's own history is billed as part of the volume.

### Network

Egress is the data that a sandbox sends to public internet addresses. Data that a sandbox receives does not count. Preview URL traffic, sandbox-to-sandbox traffic, and volume traffic do not count either.

[Residential proxy](networking.md#exit-through-a-residential-ip) traffic bills in both directions, on top of egress.

### Template builds

A template build bills the run time of its final attempt. Time in the build queue does not bill. A build bills when it ends `ready`, fails in your own step, or you cancel it. A build that fails from a platform fault does not bill. A build whose host stops reporting is a platform fault: it does not bill, unless the build log already shows your own step failed.

## Zero balance

Usage debits the org balance, and the balance can go below $0. At **balance ≤ 0**:

| Surface | What happens |
|---|---|
| New compute — create, start, resume, restore, restore-from-backup, clone, fork | `402 insufficient_credits` |
| New volume data — create, fork, write, upload, copy | `402 insufficient_credits`; reading and deleting volumes still work |
| New sandbox copies — memory snapshot, backup | `402 insufficient_credits`; a sandbox that boots from a volume can still save its root disk with `/backup` |
| Running sandboxes | A 60-minute grace period starts when the balance goes below $0. Then they are auto-**stopped** (never deleted) |
| Stopped sandboxes | Platinum keeps the disk. After the balance is positive, call `/start` or `/resume`. Credits alone do not restart them. |
| Preview URLs | Traffic to an exposed port does not restart a stopped sandbox |

Platinum emails the org once when the balance reaches $0.

### Your data at zero

Platinum never deletes data because a balance ran out.

- A stopped sandbox keeps its disk. After 7 days it is archived, at the lower archived rate, unless you set `auto_archive_days`.
- Disks, snapshots and volumes keep billing, so the balance can stay below $0.
- Add enough credit to bring the balance above $0, then call `/start` or `/resume`.
- An `auto_delete_days` timer you set still applies: it deletes an archived sandbox even at a negative balance. See [Sandboxes](sandboxes.md).

### Promo credit

Promo credit lasts as long as its campaign says, counted from the claim. Usage spends it first. When it ends, Platinum removes what is left of it, up to 20 minutes later. Credit you paid for is never removed. If the balance is then $0, this section applies.

## Add credits

A new org starts at $0. Add credits before you create a sandbox. A promo code adds credit too.

Only owners and admins can buy credits. The API lets any member read the balance, ledger, limits, and usage; the dashboard shows members their own cap and spend rather than the organization-wide billing panels.

To add credits:

1. Open [dashboard → Billing](https://www.platinum.dev/dashboard#billing).
2. Pick a credit pack of $10, $50, or $200, or enter a custom amount from $5 to $1,000.
3. Complete the Stripe-hosted checkout.

The balance updates when the payment clears, usually seconds after checkout. The dashboard uses `POST /v1/billing/checkout`; there is no dedicated CLI billing command.

### Turn on auto top-up

Auto top-up charges your saved card when the balance drops below your threshold. The charge brings the balance back up to your target. Only owners and admins can turn it on. Add a card under **Payment methods** first; without one, the call returns `409`.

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

Send `{"enabled": false}` to turn auto top-up off.

## Sandbox limits

Limits cap the size of one sandbox and the total an org runs at once. They rise automatically as the org verifies and pays. Larger shapes and pools are available by arrangement: [contact us](https://www.platinum.dev/contact).

| Tier | Reached by | Per sandbox | Org total, running at once | Templates |
|---|---|---|---|---|
| free | a new org | 2 vCPU, 2 GiB RAM, 10 GB disk | 4 vCPU, 8 GiB, 40 GB | 10 |
| t1 | a verified email and $5 paid | 4 vCPU, 4 GiB, 20 GB | 10 vCPU, 10 GiB, 100 GB | 20 |
| t2 | a verified email, a saved card and $25 paid | 8 vCPU, 16 GiB, 50 GB | 128 vCPU, 256 GiB, 2,000 GB | 50 |
| t3 | $500 paid in total | 16 vCPU, 32 GiB, 100 GB | 256 vCPU, 512 GiB, 4,000 GB | 200 |
| t4 | $2,000 paid in the last 30 days | 16 vCPU, 32 GiB, 100 GB | 512 vCPU, 1,024 GiB, 8,000 GB | 500 |

Only running sandboxes count toward the org total: a stopped or archived sandbox frees its share. A create that would pass a limit is refused with the limit it hit. A refund that drops the org below a rung takes the tier back.

Templates counts the org's ready and building templates, image builds included. A build past it answers `429 org_template_quota_exceeded`. Delete a template you no longer use to free a place.

Read the org's tier, its caps and what it uses now:

```ts
// no SDK method: use the REST call in the cURL tab
```

```python
# no SDK method: use the REST call in the cURL tab
```

```bash
pt api GET /v1/auth/orgs/quota
```

```curl
curl -H "Authorization: Bearer $PT_TOKEN" $PT_API_URL/v1/auth/orgs/quota
```

Owners and admins also see the next rung and what it still needs with `GET /v1/billing/tier`.

## Set spend limits

Only owners and admins can set limits. Limits reset on the first day of each calendar month (UTC). A limit is independent of the balance: it blocks spend even when credits remain.

An **alert** only warns. A **limit** blocks. After you hit a limit, spend-increasing calls (`POST`/`PUT`/`PATCH`) return `402`. Reads, deletes, `/v1/billing/*`, and calls that only reduce cost (stop, pause, and archive a sandbox) stay open, so you can watch usage, shed cost, or raise the limit. A member's spend includes the volumes that member created. A limit stops new spend through the API, Worker storage uploads included; it does not stop what is already running. Running sandboxes and Worker cells keep running, and a running cell keeps saving its own state. Stop or delete them to shed that cost.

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
client.request("PUT", "/v1/billing/limits", json={"usage_limit_usd": 200, "usage_alert_usd": 150})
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
client.request("PUT", f"/v1/billing/user-limits/{user_id}", json={"limit_usd": 50})
```

```bash
pt api PUT /v1/billing/user-limits/$USER_ID -d '{"limit_usd":50}'
```

```curl
curl -X PUT "$PT_API_URL/v1/billing/user-limits/$USER_ID" -H "Authorization: Bearer $PT_TOKEN" \
  -H "Content-Type: application/json" -d '{"limit_usd":50}'
```

### Cap one sandbox

`max_cost_usd` caps what one sandbox's own usage may cost over its life: compute, storage and requests, the same figure `GET /v1/sandboxes/:id/usage` reports from its creation on. Use it when an agent starts sandboxes for itself and one must not spend the org's budget.

When the usage reaches the cap, the sandbox is stopped. The stop keeps memory and disk like any other. `start` and `resume` then answer `402 sandbox_budget_exhausted` with `max_cost_usd` and `spent_usd`, preview requests included, until you raise or clear the cap. Usage is metered about once a minute, so a sandbox can run up to about two minutes past its cap.

A fork or clone gets the same cap for its own spend and starts with nothing spent.

A cap also covers the sandbox's children, and theirs: every sandbox created with `parent_id` pointing into the tree, which includes everything a [sandbox-scoped key](sandboxes.md#parent-and-child-sandboxes) creates. An agent that starts sub-agents in child sandboxes cannot spend past its own cap through them. When the tree's spend reaches the cap:

- every running sandbox in the tree is stopped;
- starting any of them answers `402 sandbox_budget_exhausted` with `budget_sandbox_id`, the sandbox whose cap was reached;
- creating a new child under it answers the same 402.

A child can also have a cap of its own, which covers its own subtree. Every capped ancestor applies, nearest first.

```curl
curl -X POST "$PT_API_URL/v1/sandboxes" -H "Authorization: Bearer $PT_TOKEN" \
  -H "Content-Type: application/json" -d '{"template": "pt-base", "max_cost_usd": 5}'
curl -X PATCH "$PT_API_URL/v1/sandboxes/$SBX" -H "Authorization: Bearer $PT_TOKEN" \
  -H "Content-Type: application/json" -d '{"max_cost_usd": 10}'     # raise it; null removes it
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

### Stored resources

`GET /v1/billing/volume-usage` reports volumes, scratch disks and Worker storage from their daily receipts. The default window is the last 30 days.

| Param | Effect |
|---|---|
| `since_ms` | window start (epoch ms) |
| `until_ms` | window end (epoch ms) |
| `limit` | resources listed, 1 to 1000 (default 200); the totals always cover the whole window |

The volume stored-bytes limits (`GET /v1/volumes/limits`) count the same bytes the bill does: each volume's last measured unique bytes, plus every byte its commits uploaded since that measurement, a mount's commits included, plus open writes and uploads.

`total_metered_micros` is what the meter computed. `total_debited_micros` is what left the balance, and `total_pending_micros` is charged but not yet taken. Each `resources` row is one resource; a volume's row carries `mount_image_pins`.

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

Volumes, scratch disks and Worker storage appear as `volume.storage` events, one per resource per UTC day. A day splits into more events when the resource's size or the rate changes, and the last event ends when the resource is deleted. An event appears once its span is complete: after midnight UTC, or after the change that ends it. `size_class` is the resource kind (`volume`, `scratch`, `worker_storage`, `volume_snapshot`), `quantity` is GiB-hours and `unit_price_micros` is µ$ per GiB-hour. `resource` names what was billed; it is `null` on every other event. The events of one resource and day add up to that day's receipt in `/v1/billing/volume-usage`.

```bash
curl "$PT_API_URL/v1/billing/events?event_type=volume.storage" -H "Authorization: Bearer $PT_TOKEN"
# {"events":[{"id":"vbe_…","cursor":"…","sandbox_id":null,"event_type":"volume.storage","size_class":"volume",
#   "quantity":48,"unit_price_micros":82,"amount_micros":3936,"ts":"…",
#   "resource":{"kind":"volume","id":"vol_…","name":"data","region":"…","bytes":2147483648,
#     "started_at":"…T00:00:00.000Z","ended_at":"…T00:00:00.000Z","debited_micros":3936}}],
#  "next_cursor":null}
```
