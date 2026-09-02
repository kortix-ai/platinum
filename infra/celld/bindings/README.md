# Platinum Workers bindings

celld gives us self-hosted Durable Objects. It does not give us the rest of the
Cloudflare surface, and it does not pretend to: `celld deploy` **refuses**
`kv_namespaces`, `r2_buckets` and `queues` outright rather than accepting them
and doing nothing.

This is what closes that gap, built on the primitive celld already has.

## What celld actually provides

Measured against a probe Worker deployed to a real node, not taken from docs:

| | |
|---|---|
| Durable Objects | `get`, `getByName`, `idFromName`, `idFromString`, `jurisdiction`, `newUniqueId` |
| D1 | `batch`, `dump`, `exec`, `prepare`, `withSession` |
| Service bindings | yes |
| Vars and secrets | yes |
| Static assets | yes |
| Globals | `WebSocketPair`, `crypto.subtle`, `TransformStream`, `scheduler`, `navigator` |

Absent: **KV**, **R2**, **Queues**, `caches`, `HTMLRewriter`, and route config.

The two lists are the whole design brief. Durable Objects with SQLite are the
hard part of the Cloudflare platform, and celld has them at full fidelity —
which means the missing bindings are not blocked on celld. KV and Queues are
both *storage with an access pattern*, and a Durable Object is exactly that.

## KV

`kvNamespace(DO_BINDING, "name")` returns a `KVNamespace` with Cloudflare's API:
`get`, `getWithMetadata`, `put`, `delete`, `list`, including the bulk forms.

The point of 1:1 is that code written against Cloudflare runs unchanged, and
what breaks a port is never the happy path. It is that a bulk `get` returns a
**Map** and not an object, that a missing key is `null` rather than a throw,
that `expirationTtl` is in **seconds with a 60-second floor** that is *rejected*
rather than rounded, that `list` reports `list_complete` with an underscore and
**omits** the cursor on the last page, and that `expiration` in a listing is
seconds since the epoch and not milliseconds. Each of those is a claim, and each
fails on its own when mutated.

Cloudflare's limits are enforced here rather than discovered in production:
512-byte keys, 25 MB values, 1024-byte metadata, 100-key bulk gets, 1000-key
pages.

**One Durable Object per namespace**, deliberately. Sharding by key hash scales
further, but `list` must return keys in order across the whole namespace, and
merging ordered pages from N shards on every call costs more than it buys at the
sizes a self-hosted fleet sees.

Two differences from Cloudflare, both in the caller's favour and both worth
knowing: this is **strongly consistent** where Cloudflare's KV is eventually
consistent, and it has **no edge cache** — reads are correct rather than
fast-everywhere.
