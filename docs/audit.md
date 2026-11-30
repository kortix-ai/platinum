---
icon: ScrollText
title: Audit log
description: See who did what in your organization, and when.
---

The audit log records management actions in your organization: who acted, what they did, to what, and when. Read it in the dashboard [Audit tab](https://www.platinum.dev/dashboard#audit), with `pt audit`, or over the API.

## Query the log

```ts
const page = await client.request("GET", "/v1/audit?action=sandbox.&status=denied&limit=100");
```
```python
page = client.request("GET", "/v1/audit", query={"action": "sandbox.", "status": "denied", "limit": 100})
```
```bash
pt audit list --action sandbox. --status denied --limit 100
```
```curl
curl "$PT_API_URL/v1/audit?action=sandbox.&status=denied&limit=100" -H "Authorization: Bearer $PT_TOKEN"
```

Only org owners and admins can read the log. Others get `403`, and so does a key with no user behind it. A key needs the `*` scope.

| Filter | Meaning |
|---|---|
| `action` | Action prefix, such as `sandbox.` or `org.member` |
| `q` | Text in the action or resource id, up to 100 characters |
| `actor` | A user id |
| `status` | `ok`, `denied` or `error` |
| `since` · `until` | ISO 8601 time bounds |
| `limit` · `offset` | Page size 1 to 200, default 50 |

The answer is `{ rows, total, offset, limit, has_more }`, newest first.

## Read an event

| Field | Meaning |
|---|---|
| `action` | What happened, such as `sandbox.create` |
| `resourceType` · `resourceId` | What it happened to |
| `actorUserId` · `actorEmail` · `actorName` | Who did it (`null` when it wasn't a user) |
| `actorType` | `user`, `api_key`, `admin_token` or `system` |
| `apiKeyId` | The key that made the call, if any |
| `status` | `ok`, `denied` or `error` |
| `source` | `web`, `sdk`, `cli` or `mcp`, when known |
| `ip` | Client IP |
| `metadata` | Details for that action |
| `createdAt` | When it happened |

## What gets recorded

| Prefix | Examples |
|---|---|
| `auth.` | `sign_in`, `sign_in_failed`, `sign_out` |
| `org.` | `member_invited`, `member_removed`, `member_role_updated` |
| `apikey.` | `created`, `revoked` |
| `secret.` | `create`, `rotate`, `update`, `delete`, `bind`, `unbind` |
| `sandbox.` | `create`, `exec`, `run_code`, `stop`, `start`, `fork`, `expose`, `delete` |
| `volume.` | `create`, `delete`, `restore`, `fork`, `file.write` |
| `template.` | `create`, `build`, `delete` |
| `app.` · `browser.` · `webhook.` · `billing.` | Lifecycle and settings changes |
| `admin.` | Platform staff acting on your org |

Any other call that changes something lands as `unaudited_mutation`, with its method, path and status.

File reads and writes inside a sandbox, process output and network traffic are not recorded. For those, use [exec](exec.md), the [filesystem](filesystem.md) watch API or [webhooks](webhooks.md).

## Retention

By default each org keeps its most recent 10,000 events, for up to 90 days. Older and excess events are removed automatically.

## See also

- **[API keys](api-keys.md)**: what `apiKeyId` points to.
- **[Webhooks](webhooks.md)**: get sandbox events pushed to you as they happen.
