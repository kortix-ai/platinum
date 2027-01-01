---
icon: GitFork
title: Branch a volume
sidebarTitle: Branches
description: Start a new volume from another volume's latest files or a saved version, without copying the data.
---

A branch is a new volume that starts with the files of another volume. It is ready at once, because no data is copied. Try a change, run an experiment or give each agent its own copy, and the original stays as it was.

The SDKs, the CLI and the API call this operation `fork`.

## Create a branch

Create a branch by giving the new volume a name. It starts from the latest files.

1. Open the **Volumes** tab of the [dashboard](https://www.platinum.dev/dashboard#volumes) and open the volume.
2. Open its **Branches** tab and click **New branch**.
3. Enter a **Branch name** and click **Create branch**.

```ts
const vol = await client.volumes.get("data");
const exp = await vol.fork("data-experiment");
await exp.files.write("/config.json", "{}"); // "data" does not change
```
```python
vol = client.volumes.get("data")
exp = vol.fork("data-experiment")
exp.files.write("/config.json", "{}")  # "data" does not change
```
```bash
pt vol fork data data-experiment
```
```curl
curl -X POST "$PT_API_URL/v1/volumes/data/fork" -H "Authorization: Bearer $PT_TOKEN" \
  -H "Content-Type: application/json" -d '{"name": "data-experiment"}'
```

A branch has the same type as its original: a Drive makes a Drive, and a Disk makes a Disk. On a Disk, [commit](volumes.md#commit-and-pull-a-disk) the mounts first. Changes a sandbox has not committed are not in the branch.

## Branch from a saved version

Branch from an earlier version by passing `at`: a commit id or a [tag](volumes-history.md#tag-a-version).

In the dashboard, open the **Branches** tab, click **Branch from a saved version**, and click **Branch** next to the version.

```ts
const exp = await vol.fork("data-before", { at: "before-migration" });
```
```python
exp = vol.fork("data-before", at="before-migration")
```
```bash
pt vol fork data data-before --at before-migration
```
```curl
curl -X POST "$PT_API_URL/v1/volumes/data/fork" -H "Authorization: Bearer $PT_TOKEN" \
  -H "Content-Type: application/json" -d '{"name": "data-before", "at": "before-migration"}'
```

Versions expire. [Tag a version](volumes-history.md#tag-a-version) you want to branch from later.

## Use a branch

A branch is an independent volume. [Mount it](volumes.md#mount-a-volume), read and write its [files](volumes-files.md), or reach it over the [S3 API](volumes-s3.md) like any other volume.

| | What a branch gets |
| --- | --- |
| Files | The original's files at the version you picked |
| Later changes | Its own. Changes never pass between a branch and its original, in either direction. |
| History and tags | Its own, starting at the branch. Read earlier versions on the original. |
| Mounts | None. Mount the branch where you need it. |
| S3 settings | None. CORS, lifecycle, upload limits and public read are not copied. |
| Connected bucket | None. [Connect one](volumes-buckets.md) if you need it. |
| `retention` (Disk) | The default policy |

### Bring changes back

You cannot merge a branch back into its original. To keep a change, copy the files you want. With [S3 credentials](volumes-s3.md#get-credentials), one command copies a folder between volumes:

```bash
aws s3 cp s3://data-experiment/results/ s3://data/results/ --recursive --endpoint-url "$S3_ENDPOINT"
```

To switch to the branch instead, mount it in place of the original.

## Branch a branch

Call `fork` on a branch to make a branch of it. A Drive's branches go up to 7 levels below the original. A Disk's branches have no depth limit.

Read a volume to see where it came from and how deep it is.

```ts
const exp = await client.volumes.get("data-experiment");
console.log(exp.forkedFrom); // { volume_id: "vol_…", commit_id: "…" }
```
```python
exp = client.volumes.get("data-experiment")
print(exp.data["forked_from"], exp.data.get("branch"))
```
```bash
pt api GET /v1/volumes/data-experiment
```
```curl
curl "$PT_API_URL/v1/volumes/data-experiment" -H "Authorization: Bearer $PT_TOKEN"
# {"name": "data-experiment", "forked_from": {"volume_id": "vol_…", "commit_id": "…"},
#  "branch": {"depth": 1, "max_depth": 7}, …}
```

`branch` is `null` on a Disk. The dashboard's **Branches** tab lists the whole family.

## Delete the original

Deleting the original does not change its branches. They keep every file, including the ones they share with it.

Delete a branch like any other volume. See [Delete a volume](volumes.md#delete-a-volume).

## Billing

Data that several volumes share is billed once, on the oldest of them. A branch bills only for the data it adds.

When you delete the original, the oldest branch that still uses the shared data starts to pay for it. Delete the branches too to stop paying. See [Billing](billing.md) for the rate.

## Limits

| Limit | Value |
| --- | --- |
| Branch levels below the original (Drive) | 7 |
| Branch levels below the original (Disk) | No limit |
| Volumes per organization | Each branch counts as one volume. See [Volumes](volumes.md#limits). |
| API keys scoped to specific volumes | Cannot create a branch |

### Errors

| `code` | Status | Meaning |
| --- | --- | --- |
| `bad_request` | 400 | The name is missing or not a valid volume name. |
| `insufficient_credits` | 402 | The organization has no credits left. |
| `quota_exceeded` | 403 | The organization is at its volume limit (`limit: "volumes"`). |
| `volume_out_of_scope` | 403 | The API key is scoped to specific volumes. Use one that is not. |
| `volume_not_found` | 404 | No volume has that name in this organization. |
| `commit_not_found` | 404 | No commit or tag of that name on this volume. |
| `volume_exists` | 409 | The name is taken. |
| `read_point_gone` | 409 | The version of the Drive has expired. |
| `version_redacted` | 410 | The version of the Disk was [redacted](volumes-history.md#redact-versions). |
| `fork_refused` | 422 | The branch would be more than 7 levels deep, or the version is older than the branch you named. Branch from a volume higher up. |
| `unavailable` | 503 | The branch could not be created now. Retry. |

A Drive that was [converted from a Disk](volumes.md#convert-between-a-disk-and-a-drive) cannot branch from a version saved while it was a Disk. Restore that version first, then branch. The restore changes the files on the original.

## See also

- [Volumes](volumes.md): create, mount and share volumes
- [Volume history](volumes-history.md): browse versions, tag and restore
- [S3 API](volumes-s3.md): use a volume as a bucket
