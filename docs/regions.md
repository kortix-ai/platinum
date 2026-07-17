---
icon: Map
title: Regions
description: Where your sandbox's host runs — list available regions and pick one at create.
---

A region decides where your sandbox's host machine runs. Each public region (e.g. `eu-west`) pools one or more datacenters.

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

| Field | Type | Meaning |
|---|---|---|
| `region` | string | Key to pass as `region` at create |
| `label` | string | Display name |
| `gpuAvailable` | boolean | Region has GPU capacity |

"Right now" means at least one host has free capacity for a minimal sandbox. No default flag, no host or datacenter counts.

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

Templates built with `pt template build --region` carry a region, and sandboxes inherit it. If the region has no capacity for the requested shape, create fails with `503 {"error": "no capacity", "region": "eu-west", ...}`. A known region missing from the list still passes validation but fails with the same `503`.

## Watch for host pins

Some resources are host-local, and a host pin beats the region request.

| Pin | Effect |
|---|---|
| [Volumes](volumes.md) — attach via `volume_ids` | Pins the sandbox to the volume's host. Volumes on different hosts can't be combined (`409`). |
| Host-local templates — rootfs exists on a single host | Pins creation to that host. A volume pin to a different host is incompatible (`503 no capacity`). |

## Check where it landed

Region is fixed at create — the sandbox stays in its region. If the original host is unavailable on resume or unarchive, it may be transparently migrated to another host there (`state` shows `migrating`). The sandbox object carries the assigned `region` (the public region) and `datacenter` (the physical location within it).

Full endpoint schemas: [API reference](/docs/api).
