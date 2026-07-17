---
icon: Map
title: Regions
description: Where your sandbox's host runs — list available regions and pick one at create.
---

A region decides where your sandbox runs. Each region (e.g. `eu-west`) pools one or more datacenters.

## List regions

`GET /v1/regions` returns the regions that can place a sandbox right now.

```ts
const regions = await client.regions.list();
```

```python
regions = client.regions.list()
```

```bash
curl -s https://api.platinum.dev/v1/regions \
  -H "Authorization: Bearer $PT_TOKEN"
```

The list only includes regions with free capacity for a new sandbox.

| Field | Type | Meaning |
|---|---|---|
| `region` | string | Key to pass as `region` at create |
| `label` | string | Display name |
| `gpuAvailable` | boolean | Region has GPU capacity |

## Pick a region at create

Pass `region` on [sandbox create](sandboxes.md).

```ts
const sbx = await client.sandboxes.create({ template: "pt-base", region: "eu-west" });
```

```python
sbx = client.sandboxes.create(template="pt-base", region="eu-west")
```

```bash
pt sandbox create -t pt-base --region eu-west
```

| You pass | Placement |
|---|---|
| A known region | Any datacenter in that region with capacity |
| Nothing | The template's region if it has one, else any region |
| A legacy datacenter code | Normalized up to its public region |
| Anything else | `400` — `{"error": "unknown region 'xx'", "valid_regions": ["eu-west"]}` |

If the region has no capacity for the requested shape, create fails with `503 {"error": "no capacity", "region": "eu-west", ...}`.

**Volumes pin placement.** Attaching a [volume](volumes.md) ties the sandbox to that volume's location. Volumes in different locations can't be combined (`409`).

## Check where it landed

A region is fixed at create — the sandbox stays there for its whole life. The sandbox object carries the assigned `region` (the public region) and `datacenter` (the physical location within it).

Full endpoint schemas: [API reference](/docs/api).
