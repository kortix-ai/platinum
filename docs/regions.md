---
icon: Map
title: Regions
description: List the regions your organization can use and pick one when you create a sandbox.
---

A region is the place where a sandbox runs. Pick one near your users or your data when you create a sandbox.

Platinum has two regions: `eu-west` (EU West) and `us-east` (US East). Every organization can use `eu-west`. `us-east` must be turned on for your organization.

## Quickstart

```ts
import { Platinum } from "@platinum-dev/sdk";

const client = new Platinum({ url: process.env.PT_API_URL!, token: process.env.PT_TOKEN! });

const regions = await client.regions.list();
// [{ region: "eu-west", label: "EU West", gpuAvailable: false, api_url: "https://…" }]
const sbx = await client.sandboxes.create({ template: "pt-base", region: "eu-west" });
```
```python
import os
from platinum import Platinum

client = Platinum(token=os.environ["PT_TOKEN"], api_url=os.environ["PT_API_URL"])

regions = client.regions.list()
sbx = client.sandboxes.create(template="pt-base", region="eu-west")
```

The list holds only the regions your organization can use and that have room now.

## List regions

```ts
const regions = await client.regions.list();
```
```python
regions = client.regions.list()
```
```bash
pt regions
```
```curl
curl -sS "$PT_API_URL/v1/regions" -H "Authorization: Bearer $PT_TOKEN"
# [{"region":"eu-west","label":"EU West","gpuAvailable":false,"api_url":"https://…"}]
```

| Field | Meaning |
|---|---|
| `region` | The key to pass as `region` at create. |
| `label` | The display name. |
| `gpuAvailable` | Whether the region has GPU capacity. |
| `api_url` | The API address that serves the region. The SDKs send calls for the region there. |

A scoped [API key](api-keys.md) needs read on `sandboxes`, `templates`, `apps` or `browsers` to list regions.

## Pick a region at create

Pick a region by passing `region` on [create](sandboxes.md#create-a-sandbox). Without it, the sandbox goes to the region of a volume it mounts, else its template's region, else the region of the API that serves the call.

```ts
const sbx = await client.sandboxes.create({ template: "pt-base", region: "us-east" });
```
```python
sbx = client.sandboxes.create(template="pt-base", region="us-east")
```
```bash
pt sandbox create -t pt-base --region us-east
```
```curl
curl -sS -X POST "$PT_API_URL/v1/sandboxes" \
  -H "Authorization: Bearer $PT_TOKEN" -H "Content-Type: application/json" \
  -d '{"template":"pt-base","region":"us-east"}'
```

The sandbox record names its `region`. A sandbox stays in its region for life: you cannot move it.

A template lives in the region where it was built. The first create in another region starts a copy and fails with `409 template_not_resident`. Send the same create again after `retry_after_s`. To copy ahead of time, see [Prepare a template in another region](templates.md#prepare-a-template-in-another-region). Platinum keeps its own browser templates in every region, so a [browser](browsers.md) can start in any region.

## Use one client for every region

Use the same API address, API key and dashboard for both regions. The create answers with the sandbox's `api_url`. The SDK handle sends later calls for that sandbox there. A raw HTTP or WebSocket client should do the same.

An organization that uses both regions sees one combined sandbox list and one combined browser list. The sandbox list pages up to 10,000 sandboxes deep.

## Errors

| Status | Body | Fix |
|---|---|---|
| `400` | `unknown region 'mars'`, with `valid_regions` | Pass a key from the list. |
| `400` | `code: "pagination_limit"` | `offset` plus `limit` passed 10,000. Filter the list instead. |
| `403` | `code: "region_not_enabled"` | Use `eu-west`, or ask support to turn the region on for your organization. |
| `403` | `code: "insufficient_scope"` | List regions with a key that can read `sandboxes`, `templates`, `apps` or `browsers`. |
| `409` | `code: "template_not_resident"` | The template is being copied to the region. Retry after `retry_after_s`. |
