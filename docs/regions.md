---
icon: Map
title: Regions
description: Run sandboxes close to your users or your data.
---

A region is where a sandbox runs. Pick one at create, or let Platinum choose. Keys and dashboard are the same everywhere.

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
curl "$PT_API_URL/v1/regions" -H "Authorization: Bearer $PT_TOKEN"
```

| Field | Meaning |
|---|---|
| `region` | The key you pass as `region`, like `eu-west`. |
| `label` | Display name. |
| `gpuAvailable` | The region has GPUs. |

You see regions that have room right now and are enabled for your organization. Extra regions are enabled per organization by support. A scoped [API key](api-keys.md) needs `sandboxes:read`.

## Select a region at create

```ts
const sbx = await client.sandboxes.create({ template: "pt-base", region: "eu-west" });
```
```python
sbx = client.sandboxes.create(template="pt-base", region="eu-west")
```
```bash
pt sandbox create -t pt-base --region eu-west
```
```curl
curl -X POST "$PT_API_URL/v1/sandboxes" -H "Authorization: Bearer $PT_TOKEN" \
  -H "Content-Type: application/json" -d '{"template": "pt-base", "region": "eu-west"}'
```

Without `region`, the sandbox goes where its template lives, or else where the API that served you runs. The sandbox's `region` field says where it landed. You can't move it to another region later.

- A template must be available in the region you pick.
- A [volume](volumes.md) you mount decides the region when you don't name one.
- For build-context uploads, pass the same `region` to `/v1/templates/from-build/presign` and `/v1/templates/from-build`.

## One client for every region

The SDKs follow each sandbox's `api_url` on their own. A raw WebSocket client, like the [terminal](terminal.md), must connect to it. With several regions, the sandbox list merges them, and `x-pt-unavailable-regions` names any that didn't answer.

## Errors

| Status | `code` | Meaning |
|---|---|---|
| `400` | | Unknown region. The body lists `valid_regions`. |
| `403` | `region_not_enabled` | Your organization can't use that region yet. |
| `503` | `capacity` | No room for this size. Try a smaller shape or another region. |

## See also

- **[Sandboxes](sandboxes.md)**: every create option.
- **[API reference](/docs/api)**: full schemas.
