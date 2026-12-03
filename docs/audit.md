---
icon: ScrollText
title: Audit log
description: "The record of who did what in your organization, and when."
---

The audit log records the management actions in your organization: who acted, what they did, to which resource, and when. Use it to answer who created a key, changed a limit, or deleted a sandbox.

Read the log in the **Audit log** tab of the [dashboard](https://www.platinum.dev/dashboard#audit). Only owners and admins can read it: a member gets `403 forbidden`. Over the API it is an account route, so a key needs the `*` scope.

## Quickstart

Read the last key events in your organization.

```ts
import { Platinum } from "@platinum-dev/sdk";

const client = new Platinum({ url: process.env.PT_API_URL, token: process.env.PT_TOKEN });
const page = await client.request<{ rows: any[] }>("GET", "/v1/audit?action=apikey.&limit=2");
// { rows: [{ action: "apikey.revoked", actorType: "api_key", status: "ok", resourceType: "apikey", … }],
//   total: 2, total_exact: true, offset: 0, limit: 2, has_more: false }
```
```python
import os
from platinum import Platinum

client = Platinum(token=os.environ["PT_TOKEN"], api_url=os.environ["PT_API_URL"])
page = client.request("GET", "/v1/audit", query={"action": "apikey.", "limit": 2})
print(page["rows"][0]["action"])   # apikey.revoked
```

The SDKs have no typed audit methods, so the examples use the generic request method.

## Query the log

Query the log by action prefix, actor, status, or time. Rows come newest first.

```ts
const denied = await client.request("GET", "/v1/audit?action=sandbox.&status=denied&limit=100");
```
```python
denied = client.request("GET", "/v1/audit", query={"action": "sandbox.", "status": "denied", "limit": 100})
```
```bash
pt audit list --action sandbox. --status denied --limit 100
```
```curl
curl -H "Authorization: Bearer $PT_TOKEN" "$PT_API_URL/v1/audit?action=sandbox.&status=denied&limit=100"
```

| Parameter | Meaning |
|---|---|
| `action` | Action prefix, such as `sandbox.` or `org.member` |
| `actor` | Exact user id of the actor |
| `status` | `ok`, `denied`, or `error` |
| `q` | Text in the action or the resource id, at most 100 characters |
| `since`, `until` | Time bounds, ISO 8601 |
| `limit`, `offset` | Page size 1 to 200, default 50 |

The answer is `{ rows, total, total_exact, offset, limit, has_more }`. For a large match `total` is a lower bound, and `total_exact` is `false`.

## Read an event

Each row describes one action.

| Field | Meaning |
|---|---|
| `action` | Dotted event name, such as `sandbox.create` |
| `resourceType`, `resourceId` | The target, such as `sandbox` and its id |
| `actorUserId`, `actorEmail`, `actorName` | The user who acted, or `null` |
| `actorType` | `user`, `api_key`, `admin_token`, or `system` |
| `apiKeyId` | The API key that made the request, if any |
| `status` | `ok`, `denied`, or `error` |
| `source` | `web`, `sdk`, `cli`, `mcp`, or `null` |
| `ip` | Client IP address |
| `metadata` | Detail for the action, as JSON |
| `createdAt` | When it happened |

Some system rows have `null` for `actorType`, `status`, or `source`. The filter `status=ok` matches a `null` status too.

## Know what the log records

The log records management actions through the API and the dashboard. It also records each command run with `exec` or `run_code`. It does not record file operations or network traffic inside a sandbox.

| Prefix | Examples |
|---|---|
| `auth.` | `sign_up`, `sign_out`, `sign_in_failed`, `org_switched` |
| `org.` | `create`, `member_invited`, `member_removed`, `member_role_updated` |
| `apikey.` | `created`, `revoked` |
| `sandbox.` | `create`, `exec`, `run_code`, `start`, `stop`, `fork`, `snapshot`, `resize`, `expose`, `env_update`, `delete` |
| `snapshot.` | `delete` |
| `template.` | `create`, `build`, `build_cancelled`, `delete` |
| `volume.` | `create`, `fork`, `restore`, `file.write`, `upload.commit`, `delete` |
| `sandbox.volume.` | `attach`, `detach`, `commit`, `pull` |
| `secret.` | `create`, `rotate`, `update`, `bind`, `unbind`, `delete` |
| `webhook.` | `created`, `updated`, `tested`, `delivery_retried`, `deleted` |
| `billing.` | `spend_limit_updated`, `member_cap_updated`, `auto_topup_changed`, `credits_exhausted_stop` |
| `browser.` | `create`, `pause`, `resume`, `delete` |
| `admin.` | Platform staff actions on your organization |
| `unaudited_mutation` | Any other write, with its method, path, and status |

A repeated `start`, `stop`, or `expose` that changes nothing is not recorded. An action by platform staff signed in as a member carries `metadata.impersonated_by`.

## Limits

| Limit | Value |
|---|---|
| Rows kept per organization | The newest 10,000 |
| Age of a row | At most 90 days |
| Page size | 1 to 200, default 50 |
| `q` length | 100 characters |

Platinum removes older and extra rows automatically.

## Capture what runs inside a sandbox

The audit log does not stream process output. Capture `stdout` and `stderr` with [exec](exec.md). Watch file changes with the [filesystem](filesystem.md) watch API. Get lifecycle events with [webhooks](webhooks.md).
