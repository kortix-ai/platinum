---
icon: ScrollText
title: Audit log
description: Who did what in your organization, and when.
---

The audit log records every control-plane action in your org — who did it, what it touched, and when. Read it in the dashboard's [Audit tab](https://platinum.dev/dashboard#audit) or via `GET /v1/audit`.

Only **org owners and admins** can read the log — it exposes member emails, IPs, and admin actions. Everyone else gets `403`. Audit is an account-level route: an API key works only if an owner/admin minted it **and** it has full `*` scope. Resource-scoped and userless keys are denied. See [API keys](api-keys.md).

## What is recorded

| Prefix | Events |
|---|---|
| `auth.*` | `sign_up`, `sign_in`, `sign_in_failed`, `sign_out`, `password_changed`, `session_revoked`, `admin_token_used` |
| `org.*` | `create`, `delete`, `member_invited`, `invite_accepted`, `invite_revoked`, `member_removed`, `member_role_updated`, `gpu_enabled_set`, `internal_set` |
| `apikey.*` | `created`, `revoked` |
| `sandbox.*` | `create`, `create.no_capacity`, `create.rate_limited`, `exec`, `run_code`, `rename`, `stop`, `start`, `pause`, `resume`, `snapshot`, `restore`, `clone`, `fork`, `archive`, `backup`, `restore_from_backup`, `resize`, `migrate`, `migrate.failed`, `expose`, `unexpose`, `revoke_token`, `egress_policy`, `sweep_failed`, `delete` |
| `host.*` | Async command completions written by the data plane: `host.sandbox.<op>.done` / `.failed` (actorType `system`; `metadata.hostId` / `commandId` / `errorMessage`) |
| `snapshot.*` | `delete` |
| `volume.*` | `create`, `attach`, `detach`, `delete` |
| `app.*` | `create`, `update`, `delete`, `deploy`, `rollback`, `stop`, `start`, `restart` |
| `git_connection.*` | `create`, `delete` |
| `user.*` | `account_deleted` |
| `billing.*` | `credits_exhausted_stop` — a sandbox was auto-stopped on exhausted credits |
| `admin.*` | Platform-staff actions on your org: `org_created`, `invite_resent`, `invite_revoked`. Impersonation and ban events are org-less (super-admin view only, like failed sign-ins) — but actions performed *while* impersonating land in your org trail with `metadata.impersonated_by`. |
| `unaudited_mutation` | Safety net: any other mutating API call (e.g. template or webhook changes) — records method, path, and HTTP status |

Auditing covers control-plane actions only. `exec` / `run_code` are logged as events, but per-file operations and traffic inside the sandbox are not. Failed sign-ins carry no org, so they don't appear in the org view.

## Query the log

No SDK or CLI method wraps audit — use the raw-request escape hatch.

```ts
import { Platinum } from "@platinum-dev/sdk";

const client = new Platinum({ url: process.env.PT_API_URL!, token: process.env.PT_TOKEN! });

const page = await client.request("GET", "/v1/audit", undefined, {
  query: { action: "sandbox.", status: "denied", limit: 100, offset: 0 },
});
```

```python
import os
from platinum import Platinum

client = Platinum(token=os.environ["PT_TOKEN"], api_url=os.environ["PT_API_URL"])

page = client.request("GET", "/v1/audit",
                  query={"action": "sandbox.", "status": "denied", "limit": 100})
```

```bash
curl -s "$PT_API_URL/v1/audit?action=sandbox.&status=denied&limit=100" \
  -H "Authorization: Bearer $PT_TOKEN"
```

Response:

```jsonc
// 200 — offset pagination envelope
{
  "rows": [
    {
      "id": "aud_01K…",
      "action": "sandbox.create",
      "resourceType": "sandbox",
      "resourceId": "sbx_01K…",
      "actorUserId": "usr_01K…",
      "actorEmail": "dev@acme.com",
      "actorName": "Ada Dev",
      "actorType": "user",
      "status": "ok",
      "source": "web",
      "apiKeyId": null,
      "ip": "203.0.113.7",
      "metadata": {},
      "createdAt": "2026-07-07T09:30:00.000Z"
    }
  ],
  "total": 1234, "offset": 0, "limit": 100, "has_more": true
}
```

### Event fields

| Field | Meaning |
|---|---|
| `action` | Dot-namespaced event name (prefix-filterable) |
| `resourceType` / `resourceId` | What was acted on (`sandbox`, `org`, `apikey`, …) |
| `actorUserId` / `actorEmail` / `actorName` | Who did it (`null` for non-user actors) |
| `actorType` | `user` \| `api_key` \| `admin_token` \| `system` |
| `status` | `ok` \| `denied` \| `error` |
| `source` | `web` \| `sdk` \| `cli` (`null` when unknown) |
| `apiKeyId` | The key used, when a key authenticated the request |
| `ip` | Client IP |
| `metadata` | Action-specific detail (JSON) |
| `createdAt` | Event time |

Rows written by system producers (billing webhooks, for example) or predating actor attribution have `null` `actorType` / `status` / `source`. Treat `null` status as `ok` — the `status=ok` filter matches them too.

### Filters

| Param | Meaning |
|---|---|
| `q` | Substring match on action / resource id |
| `action` | Action **prefix** match (`sandbox.`, `org.member`) |
| `actor` | Exact `actorUserId` |
| `status` | `ok` \| `denied` \| `error` |
| `since` / `until` | Timestamp bounds (ISO-8601) |
| `limit` / `offset` | Pagination — `limit` 1–200, default 50 |

There is no export endpoint; page with `limit` / `offset`. Full schema: [API reference](/docs/api).

## Retention

Each org keeps its most-recent **10,000** rows for up to **90 days** (platform defaults; per-org overrides exist). Older or excess rows are purged by a background sweep. Platform-forensics rows (org-less `admin.*` / security events) are exempt.

Looking for sandbox logs? There is no log-streaming endpoint. Capture process output via [exec](exec.md) (`stdout`/`stderr` on completion), watch file changes with [filesystem watch](filesystem.md), get lifecycle events pushed via [webhooks](webhooks.md), or attach an interactive [terminal](terminal.md).
