---
icon: TreeView
title: Parent & child sandboxes
sidebarTitle: Parent & child
description: Create sandboxes as children of another sandbox, list a sandbox's children, and delete a tree.
---

A child sandbox belongs to a parent sandbox in the same organization. Use children to group the sandboxes an agent makes, and to list or delete them together.

## Quickstart

```ts
import { Platinum } from "@platinum-dev/sdk";

const client = new Platinum({ url: process.env.PT_API_URL!, token: process.env.PT_TOKEN! });

const parent = await client.sandboxes.create({ template: "pt-base" }, { waitForRunning: true });
const child = await client.sandboxes.create({ template: "pt-base", parent_id: parent.id });
const kids = await client.sandboxes.children(parent.id);
// [{ id: "sbx_…", parentId: "sbx_…", … }]

await child.delete();
await parent.delete();
```
```python
import os
from platinum import Platinum

client = Platinum(token=os.environ["PT_TOKEN"], api_url=os.environ["PT_API_URL"])

parent = client.sandboxes.create(template="pt-base", wait_for_running=True)
child = client.sandboxes.create(template="pt-base", parent_id=parent.id)
kids = client.sandboxes.children(parent.id)

child.delete()
parent.delete()
```

The child is a full sandbox of its own. Its `parentId` names the parent.

## Create a child sandbox

Create a child by passing `parent_id` at create. The parent can be in any state but `deleted`.

```ts
const child = await client.sandboxes.create({ template: "pt-base", parent_id: "sbx_01K…" });
```
```python
child = client.sandboxes.create(template="pt-base", parent_id="sbx_01K…")
```
```bash
pt sandbox create -t pt-base --parent sbx_01K…
```
```curl
curl -sS -X POST "$PT_API_URL/v1/sandboxes" \
  -H "Authorization: Bearer $PT_TOKEN" -H "Content-Type: application/json" \
  -d '{"template":"pt-base","parent_id":"sbx_01K…"}'
```

`parent_id` is fixed at create. You cannot move a sandbox to another parent.

## List a sandbox's children

List the direct children of one sandbox, or only the sandboxes that have no parent.

```ts
const kids = await client.sandboxes.children("sbx_01K…");
const same = await client.sandboxes.list({ parent_id: "sbx_01K…" });
const roots = await client.sandboxes.list({ rootsOnly: true });
```
```python
kids = client.sandboxes.children("sbx_01K…")
same = client.sandboxes.list(parent_id="sbx_01K…")["rows"]
roots = client.sandboxes.list(roots_only=True)["rows"]
```
```bash
pt sandbox children sbx_01K…
pt sandbox list --parent sbx_01K…
pt sandbox list --roots
```
```curl
curl -sS "$PT_API_URL/v1/sandboxes/sbx_01K…/children" -H "Authorization: Bearer $PT_TOKEN"
curl -sS "$PT_API_URL/v1/sandboxes?parent_id=sbx_01K…" -H "Authorization: Bearer $PT_TOKEN"
curl -sS "$PT_API_URL/v1/sandboxes?parent_id=none" -H "Authorization: Bearer $PT_TOKEN"
```

A list without `parent_id` returns every sandbox in the organization. `children` returns the newest 50. To read more, list with `parent_id` and page through it.

A fork is not a child. It names its source in `forkedFromId`.

## Delete a tree

Delete the children first, then the parent.

```ts
for (const kid of await client.sandboxes.children(parent.id)) await client.sandboxes.delete(kid.id);
await parent.delete();
```
```python
for kid in client.sandboxes.children(parent.id):
    client.sandboxes.delete(kid["id"])
parent.delete()
```
```bash
pt sandbox children $PARENT -o json | jq -r '.[].id' | xargs -n1 pt sandbox rm
pt sandbox rm $PARENT
```
```curl
curl -sS -X DELETE "$PT_API_URL/v1/sandboxes/$PARENT" -H "Authorization: Bearer $PT_TOKEN"
# {"error":"sandbox has children","code":"sandbox_has_children",
#  "detail":"1 live child sandbox(es) must be deleted first","children":["sbx_…"]}
```

A delete never removes children. While a parent has live children, its delete fails with `409 sandbox_has_children` and lists their ids.

## Confine an agent to its children

Give code inside a sandbox a key with the `sandbox:<id>` scope. The key acts only on that sandbox and its direct children. See [Scope a key to one sandbox](api-keys.md#scope-a-key-to-one-sandbox).

| Call with a `sandbox:<id>` key | Result |
|---|---|
| Create with no `parent_id` | The new sandbox becomes a child of the key's sandbox. |
| Create with another `parent_id` | `403 sandbox_out_of_scope`. |
| Fork or clone | The copy becomes a child of the key's sandbox. |
| List sandboxes | The key's sandbox and its children only. |
| Delete the key's own sandbox | `403 cannot_delete_scope_root`. The key deletes only its children. |

## Errors

| Status | `code` | Fix |
|---|---|---|
| `403` | `sandbox_out_of_scope` | With a `sandbox:<id>` key, omit `parent_id` or pass the key's sandbox. |
| `404` | `parent_not_found` | Use a live sandbox of your organization as `parent_id`. |
| `409` | `sandbox_has_children` | Delete the children first. |
