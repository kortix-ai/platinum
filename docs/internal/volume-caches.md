# Volume caches (experimental)

A volume cache entry is a saved volume commit that a later sandbox starts from. A client saves a
prepared directory (dependencies and their store, a checkout, Docker's data root) once. Each later
session restores it into a new volume in about the time of a fork, instead of rebuilding it.

Status: experimental, granted per organization. The routes answer `404` for every other org and are
not in the public OpenAPI document. Code: `apps/api/src/volcache/`, `apps/api/src/api/caches.ts`.

## Model

- An **entry** is `(org, namespace, key)`. Its data is a hidden block volume (`volumes.kind = 'cache'`)
  whose head is a fork of the saved commit.
- A fork copies commit metadata and shares the commit's content-addressed blocks. A save uploads
  nothing. The object store holds only blocks that no other commit of the org already holds.
- A **restore** forks the entry again into an ordinary volume that the caller owns. The caller mounts
  it like any volume. The entry's own volume is never mounted, and the volume API cannot see it
  (`resolveVolume`, `listVolumes`). A restore therefore never changes what the next restore reads.
- Entries are regional, like volumes.

## API

| Call | Scope | Result |
|---|---|---|
| `POST /v1/caches` `{namespace, key, volume, ref?, ttl_seconds?, max_entries?, max_bytes?}` | `caches:write` + `volumes:read` | `201` entry, with `evicted` ids |
| `POST /v1/caches/restore` `{namespace, key?, restore_keys?, name, sync_mode?}` | `caches:read` + `volumes:write` | `201` `{hit, entry, volume}` |
| `GET /v1/caches?namespace=` | `caches:read` | entries, `used_bytes`, `max_bytes`, `entry_count` |
| `DELETE /v1/caches/{id}` | `caches:write` | `204` |

- `ref` is `head` (default), a commit id or a tag of the source volume. Commit the volume first.
- Restore order: the exact `key`, then the newest entry whose key starts with the first matching
  `restore_keys` prefix. Nothing matches: `hit: "miss"` and an empty block volume, so a client runs
  the same steps either way.
- A hit's volume keeps the saved volume's sync mode. A miss is made in `sync_mode` (default `drive`).
- Errors: `409 cache_key_exists` (keys are immutable), `413 cache_too_large`,
  `409 commit_expired`, `422 cache_unsupported_volume` (a shared volume), `404 volume_not_found`.
- Restored volumes count against `max_volumes`. Entry volumes do not.

## Limits and eviction

| Setting | Default | Bounds |
|---|---|---|
| Org budget | `limits.org_overrides[org].cacheMaxGiB`; absent or 0 = off | any positive number |
| Entry size | the org budget | at most 100 GiB |
| `max_entries` per namespace | 3 | 1 to 20 |
| `max_bytes` per namespace, for this save | omitted (no namespace byte cap); `null` also omits | integer 1 to 9,007,199,254,740,991 bytes |
| Live entries per org | 100 | fixed |
| `ttl_seconds` (idle) | 7 days | 60 s to 30 days |

The budget counts each entry at the file bytes of its saved commit. A save that exceeds the namespace
cap or the budget evicts entries in this order:

1. The namespace's least recently used entries past `max_entries`, then its least recently used remaining entries until its logical bytes fit `max_bytes` (when supplied).
2. Entries that are not the newest of their namespace, least recently used first.
3. The newest entries of other namespaces, least recently used first.

`max_bytes` counts the same logical file bytes as the org budget, not unique stored bytes. Equality
fits. The cap applies only to the namespace named by this save and is not persisted: every save that
needs a local cap must supply it. Omitting it preserves the existing eviction behavior. Both local
limits apply before org-wide eviction; the org budget and its eviction order are unchanged.

An entry larger than the minimum of `max_bytes` (when supplied), the org budget, and 100 GiB returns
`413 cache_too_large` before reserving a key, forking a volume, or evicting anything. Existing keys
remain immutable (`409 cache_key_exists` for a fitting duplicate); saving never replaces an entry.
Saves serialize their eviction decisions under the existing org lock. In-flight reservations count
toward bytes but are never evicted; each finishing save applies its own cap. If reservations alone
prevent fitting, finalization returns `409 cache_save_in_progress`, cleans up its own new entry and
volume, and evicts nothing. Retry after the other saves finish. This is a per-save
policy, not a persistent namespace quota against subsequent uncapped saves.

The new entry is never evicted. The leader's volume loop (`vol/gc.ts`, every 10 minutes) expires
idle entries, clears saves that crashed before their fork finished, and deletes evicted entries'
volumes. Blocks that a restored volume still uses stay, by the block sweep's reachability rule.

## Billing and usage

Entry volumes are ordinary volume storage of the org. The daily block sweep bills their unique bytes.
They appear in the Usage page with the other volume storage. `GET /v1/caches` shows `stored_bytes`
per entry: the bytes that only that entry holds, as the last sweep measured them.

## Grant an org

```bash
curl -X PATCH "$API/internal/admin/org-overrides/$ORG" -H "Authorization: Bearer $ADMIN" \
  -d '{"set": {"cacheMaxGiB": 20}}'
```

`{"unset": ["cacheMaxGiB"]}` turns it off. Existing entries then stop resolving and expire after
their idle TTL.

## Security

- Every lookup is by `(org, …)`. Another org's key is a miss and another org's id is a `404`.
- A namespace is not a security boundary inside an org.
- `caches:write` decides what every later restore starts from. Give it to a builder key only.
  A `sandbox:<id>` key gets no `caches` access. OAuth credentials get none, even with `*`.
- Never save secrets. The saved directory is restored for every session of the org.

## Tests

- `apps/api/src/volcache/volcache.int.test.ts`: routes on a real schema.
- `apps/api/src/volcache/service.test.ts`: the eviction plan, input rules and scope grading.
- `verify/giga/checks_volume_cache.py::volume.cache.save_restore`: end to end on a fleet.
