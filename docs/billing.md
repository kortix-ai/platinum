---
icon: CreditCard
title: Billing
description: Prepaid credits, per-second metering, and org/member spend limits.
---

Platinum is prepaid: buy credits, metered usage drains them. Manage everything in the [dashboard](https://platinum.dev/dashboard#billing) or under `/v1/billing/*` ([API reference](/docs/api)).

The SDKs have no billing porcelain yet — examples use raw `request` and `pt api`.

## See what's billed

Usage is sampled every 60 s and priced per **vCPU-second**, **GiB-second of RAM**, and **GiB-hour of disk**. Nothing else is metered — volumes, snapshots, and GPU attachments are currently free.

| Sandbox state | CPU | RAM | Disk |
|---|---|---|---|
| `running` | billed | billed | billed¹ |
| `stopped` | — | — | billed¹ |
| `archived` | — | — | — |
| deleted | — | — | — |

¹ Disk metering is a platform flag; while it is off, only CPU + RAM accrue.

- Compute stops accruing the moment a sandbox stops. Deleting a long-stopped sandbox bills nothing for the idle window.
- `auto_stop_minutes` ([Sandboxes](sandboxes.md)) is the main cost lever: a stopped box costs at most its disk.

## Run out of credits

Usage debits the org's balance.

| At **balance ≤ 0** | Behavior |
|---|---|
| New compute — create, start, resume, restore, restore-from-backup, clone, fork | `402` `insufficient_credits` |
| Running sandboxes | 60-minute grace; still negative after it → auto-**stopped**, never deleted |
| Reaper-stopped sandboxes | disk kept; `/start` / `/resume` work once the balance is positive — top-ups do not restart them |
| Preview-URL auto-resume | gated — inbound traffic on an exposed port cannot restart them |

## Add credits

New signups get a one-time **$10 trial credit** on the personal org created at signup; later orgs start at $0.

To add credits: [dashboard → Billing](https://platinum.dev/dashboard#billing) → pick a credit pack or enter a custom amount → Stripe-hosted checkout. The balance is credited when the payment webhook lands, normally seconds after the redirect back.

From the API:

```ts
const acct = await client.request("GET", "/v1/billing/account");

const { packs, custom } = await client.request("GET", "/v1/billing/credit-packs");
const { url } = await client.request("POST", "/v1/billing/checkout",
  { pack_id: packs[0].id });
```

```python
acct = client.request("GET", "/v1/billing/account")

pk = client.request("GET", "/v1/billing/credit-packs")
out = client.request("POST", "/v1/billing/checkout",
                     json={"pack_id": pk["packs"][0]["id"]})
```

```bash
pt api /v1/billing/account
pt api /v1/billing/credit-packs
pt api POST /v1/billing/checkout -d '{"pack_id":"starter"}'
```

- Purchases are **org owner/admin only**; any member can read balance, ledger, limits, and usage.
- Packs may carry a bonus — `credit_usd` in the packs response is what you receive. Custom amounts are credited 1:1, within `custom.min_usd`/`max_usd` from the same response.
- After a programmatic checkout, poll `GET /v1/billing/checkout-session/:id` until `state: "granted"`. Other states: `processing` (paid, credit landing), `pending_async`, `open` (unfinished — includes a `resume_url` for owners/admins), `expired`, `unknown`.
- Auto-topup settings: `POST /v1/billing/auto-topup` with `{ enabled, threshold_usd, amount_usd }` (owner/admin; `null` clears a value), surfaced as `auto_topup` in `GET /account`.

The automatic off-session recharge is not live yet — settings are kept for when it ships.

## Set spend limits

Owners and admins set these. They reset on the 1st of each calendar month (UTC) and are independent of the wallet — a limit blocks spend even with credits to spare.

An **alert** only warns. A **limit** blocks: once hit, spend-increasing calls (`POST`/`PUT`/`PATCH`) return `402`. Reads and deletes stay open so you can watch usage and shed cost, and `/v1/billing/*` stays open so you can raise the limit or buy credits.

| Setting | Applies to | Notifies at | Blocks at |
|---|---|---|---|
| `usage_alert_usd` | whole org | the amount you set — email + `org.usage_alert` webhook | never |
| `usage_limit_usd` | whole org | 50 / 80 / 90 / 100% — email + `org.usage_limit_reached` webhook | 100% → `402 usage_limit_exceeded` |
| `limit_usd` | one member | 50 / 80 / 90 / 100% — email to that member | 100% → `402 user_usage_limit_exceeded` |

Webhook payloads: [Webhooks](webhooks.md).

### Read current limits

```ts
const limits = await client.request("GET", "/v1/billing/limits");
const { members } = await client.request("GET", "/v1/billing/user-limits");
```

```python
limits = client.request("GET", "/v1/billing/limits")
members = client.request("GET", "/v1/billing/user-limits")["members"]
```

```bash
pt api /v1/billing/limits
pt api /v1/billing/user-limits
```

Any member can read `GET /v1/billing/limits` — the org caps, their own cap (`my_limit_usd`, `my_period_spend_usd`), and `period_spend_usd` against `period_start`. `GET /v1/billing/user-limits` is owner/admin only and lists every member's cap and spend, plus `org_limit_usd` and `total_allocated_usd`.

### Set the org cap

```ts
await client.request("PUT", "/v1/billing/limits",
  { usage_limit_usd: 200, usage_alert_usd: 150 });
```

```python
client.request("PUT", "/v1/billing/limits",
               json={"usage_limit_usd": 200, "usage_alert_usd": 150})
```

```bash
pt api PUT /v1/billing/limits -d '{"usage_limit_usd":200,"usage_alert_usd":150}'
```

An omitted field is unchanged; `null` clears it.

### Cap a member

```ts
await client.request("PUT", `/v1/billing/user-limits/${userId}`,
  { limit_usd: 50 });
```

```python
client.request("PUT", f"/v1/billing/user-limits/{user_id}",
               json={"limit_usd": 50})
```

```bash
pt api PUT /v1/billing/user-limits/$USER_ID -d '{"limit_usd":50}'
```

- Owners cannot be capped. `limit_usd: null` clears a cap; `0` is rejected.
- Member caps can't sum past the org limit — over-allocation returns `400`, and the org limit can't drop below what's already allocated.

## Query usage

`GET /v1/billing/usage` rolls up the org's metered usage (default window: last 30 days):

```ts
const usage = await client.request("GET", "/v1/billing/usage",
  undefined, { query: { group: "sandbox" } });

const one = await client.request("GET", `/v1/sandboxes/${sbx.id}/usage`);
```

```python
usage = client.request("GET", "/v1/billing/usage", query={"group": "sandbox"})

one = client.request("GET", f"/v1/sandboxes/{sbx.id}/usage")
```

```bash
pt api /v1/billing/usage --query "group=sandbox"
pt api /v1/sandboxes/$SBX/usage
```

| Param | Effect |
|---|---|
| `since_ms` | window start (epoch ms) |
| `group=sandbox` | per-sandbox breakdown, spend-ordered |
| `series` | `hour` or `day` — time-bucketed points for charting; hourly defaults to the last 24 h |
