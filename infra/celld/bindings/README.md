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
Everything on that list except route config is provided here.

The two lists are the whole design brief. Durable Objects with SQLite are the
hard part of the Cloudflare platform, and celld has them at full fidelity —
which means the missing bindings are not blocked on celld. KV and Queues are
both *storage with an access pattern*, and a Durable Object is exactly that.

## The point: your wrangler.jsonc, unchanged

```
node build.mjs ./my-worker            # writes ./my-worker/.platinum-build
celld deploy ./my-worker/.platinum-build --bucket s3://…
```

The config a developer already deploys to Cloudflare deploys here — the same
file, comments and trailing commas included. The build reads it, translates the
keys celld refuses, generates an entry module that installs the bindings the
config declared, and writes a **self-contained** directory. A build that reached
back out with `../../..` would stop resolving the moment it was copied into a
container, and fail at bundle time with a path nobody recognises.

What the translation does:

| in the config | what happens |
|---|---|
| `kv_namespaces` | one named Durable Object per namespace, plus a manifest entry |
| `queues` | a Durable Object per queue, **plus a service binding back to the Worker** |
| `r2_buckets` | the platform's S3 credentials; the Worker never sees a key |
| everything else | passed through untouched |
| `routes`, `ai`, `vectorize`, … | removed **and warned about** |

The queue's service binding is the one nobody would guess: delivery runs in the
Durable Object and the consumer is the Worker's `queue()` handler, a different
isolate. Without that binding a send succeeds, the alarm fires, and the batch
goes nowhere — the queue looks healthy and consumes nothing.

A silent drop is the worst outcome available here, so anything that cannot be
carried across is a warning: otherwise the Worker deploys and then fails at the
first use of a binding nobody said was missing.

`test/e2e-wrangler.sh` proves the whole promise against a real node — a stock
Cloudflare project with KV, R2 and Queues, built, bundled by celld itself,
deployed, and every binding exercised in a real V8 isolate against real S3.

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

## Cache

`caches` is undefined in celld. The runtime installs it, and the interesting
part is the **refusals** — Cloudflare's `cache.put` throws for things that must
not be cached, and a version that quietly accepts them serves one user's
`Set-Cookie` to another. Non-GET, `206`, `Vary: *` and `Set-Cookie` are all
refused, the last one unless the response says
`Cache-Control: private=Set-Cookie`. A miss is `undefined`, not `null`. An
expired entry is a miss and is evicted on the way past; `s-maxage` wins over
`max-age` for a shared cache, which this is.

## Queues

`queueProducer(DO_BINDING, "name", config)` is the producer binding —
`send(body, {contentType, delaySeconds})` and `sendBatch`. On the consumer side,
`handleQueueDelivery(request, handler, env, ctx)` mounts in the Worker's fetch
and turns a delivery into a call to a `queue(batch, env, ctx)` handler with a
real `MessageBatch`: `ack`, `retry({delaySeconds})`, `ackAll`, `retryAll`,
`attempts`, and a `timestamp` that is a `Date`.

**Delivery is alarm-driven, not request-driven**, and that is the whole point. A
send commits a row and arms a wake-up; the batch that carries it out is a
separate, durable event. If the node dies between the two, the row is still
there and the next alarm picks it up. Request-driven delivery would make a send
a slower function call, not a queue.

The semantics worth stating are the failure ones, because they are the ones
nobody exercises by hand:

- a consumer that **returns normally** implicitly acks every message it did not
  explicitly retry — so a handler that forgets to ack does not loop forever
- a consumer that **throws** retries every message it did not explicitly ack —
  so a crash is not silent data loss

Backwards, either one is a data-loss or infinite-loop bug that appears only
under failure. Both directions are claims, and both mutants fail immediately.

`attempts` is incremented **before** delivery, so a consumer that never returns
still counts as an attempt — counting on success lets a message that kills the
consumer be retried forever. A message that exhausts `maxRetries` is **recorded
as dead** rather than dropped, so "where did my message go" has an answer.

One honest gap: Cloudflare's default `contentType` is `"v8"`, meaning structured
clone. There is no structured-clone wire format available here, so `"v8"` is
served by JSON. `"text"` and `"bytes"` are exact.

## R2

`r2Bucket({endpoint, bucket, accessKeyId, secretAccessKey, region})` returns an
`R2Bucket` with `head`, `get`, `put`, `delete` and `list`. R2 is object storage,
and object storage on Platinum is S3 — the same bucket celld writes its cells
to — so this is a real S3 client written for a Worker: **SigV4 with
`crypto.subtle`**, no SDK, no Node built-ins.

The R2 API is not the S3 API, and the differences are the job:

- **a missing object is `null`, not a thrown 404.** Every caller writes
  `const o = await bucket.get(k); if (!o) …`, and a throwing `get` breaks all of
  them
- `get()` returns a body, `head()` does not, and both carry the same metadata
- `uploaded` is a `Date`; `etag` is **unquoted** and `httpEtag` is **quoted** —
  both exist because both get used, and mixing them up breaks `If-None-Match`
- `list()` reports `truncated` and `delimitedPrefixes`, not S3's `IsTruncated`
  and `CommonPrefixes`, and omits the cursor when the listing is complete
- a failed `onlyIf` precondition returns an object with no body rather than
  throwing a 412

The suite runs against the **real MinIO** the celld fleet already uses, which is
the only way the signing is actually tested: a canonical request that is wrong
by one character is a 403 with no explanation. Two claims use keys with a space,
a plus and non-ASCII characters for exactly that reason — the path is encoded
segment by segment with the slashes left alone, and mutating that to encode the
whole path at once fails them.

One honest limit: `put()` **buffers** a stream rather than streaming it. SigV4
hashes the payload, and a stream cannot be hashed without consuming it.
Streaming uploads need chunked signing, which is a different protocol —
pretending to stream while buffering underneath would be the dishonest version.
Multipart upload is not implemented.

## HTMLRewriter

`typeof HTMLRewriter === "undefined"` in celld. This provides it as a global —
no binding, no storage, no import in user code — with the streaming behaviour
that is the whole reason the API exists: a tokenizer that holds a partial tag
across chunk boundaries, so a 50 MB page is rewritten in constant memory.

Selectors are the subset Cloudflare documents: `*`, tag, `#id`, `.class`,
`[attr]` with all six operators, descendant and `>`. All six are claimed
individually — for a while the README said all six worked and only three were
exercised, which `npm run conditions` found by disabling each comparison and
watching nothing fail. Sibling combinators are
**refused where they are written** rather than silently matching nothing.

The behaviours that break ported code, each its own claim:

- **content is escaped unless you pass `{html: true}`.** Backwards, that is an
  XSS hole
- `remove()` takes the children; `removeAndKeepContent()` takes only the tags
- every matching handler runs, in registration order — not just the first
- inside `<script>` and `<style>`, `<` is not markup
- an element nothing touched is re-emitted from its **source**, so a document
  with no matching handler comes through byte-identical

That last one hid a real bug. A claim that only checked `if (a<b)` survived a
`<script>` passed even with `<script>` removed from the raw-text set, because
the untouched element round-tripped from source either way. The claim now puts a
`<p>` inside a JS string and asserts no handler matches it — which fails when
the mutation is applied, where the earlier version did not.

## Do the bindings survive eviction?

`e2e-wrangler.sh` writes and reads back immediately, so every binding claim in
it would hold even if the store lost everything the moment it left memory. And
an idle store leaving memory is not an edge case — on celld 0.3.0 that is the
normal way an idle cell exists.

`test/e2e-durability.sh` runs the same fixture on a node with a resident-cell
cap, forces the stores out of memory, and checks what came back. **KV keeps its
values and their metadata, a queued message is still delivered after its store
is evicted, and the cache answers hit-or-miss without erroring.**

Two things this cost, both worth recording:

**The first version of the KV claim was hollow.** It read `/session`, which
writes *and* reads in one request — so the value is always fresh and the claim
passed with KV held in memory instead of SQLite. It only became a claim once the
write and the read were separate requests with the eviction between them. The
mutation is what exposed it; nothing about the code looked wrong.

**A claim about `CapacityExhausted` was written and then removed.** At cap=1 a
two-store request failed once, which looked like a rule: "the cap must exceed
the stores one request touches". It does not reproduce — celld evicts one store
to make room for the next, so a request that touches them in sequence succeeds.
Kept as prose, not as a coin-toss claim.

Measured while getting there: delivery after an eviction lands in about **5
seconds**, and it does not need traffic to wake it — tested with total silence
for 20 s and with a request every 2 s, both delivered.

## Which guards cannot fail?

`npm run guards` removes every single-line `throw` in this package, one at a
time, and runs the suites. A guard whose removal breaks nothing is either
**untested** or **unreachable**, and both are worth knowing.

It was written because the same mistake had been found by hand three times: a
KV durability claim that wrote and read in one request, a parser matching
`statFile` that therefore also matched `statFileV2`, a result-size branch no
tool could reach. Each time the suites stayed green.

Its first run found three survivors, all invalid-value-type refusals Cloudflare
makes and nothing here checked — `KV.put({})`, a `"bytes"` message with a
non-buffer body, `R2.put({})`. Each silently stored something like
`[object Object]`. All three have claims now.

Two honest limits, printed by the tool rather than left implicit:

- **33 multi-line throws are skipped.** Deleting one line of a multi-line
  statement breaks the parse, and a mutation that fails to compile proves
  nothing — the suites would "fail" for the wrong reason.
- **`r2.js` and `sigv4.js` are marked UNAUDITED when no S3 is reachable**,
  because their suite cannot run. A suite that is not run cannot fail, so every
  guard it covers would be reported as a survivor. A tool that hunts guards
  which cannot fail must not have that defect itself.

## Which conditions cannot fail?

`npm run guards` audits `throw` statements; `npm run conditions` audits the rest.
Most of what a store decides is not a throw — an expired key skipped, an alarm
not pushed later than one already set, a page boundary, an attribute operator —
and none of it was audited until this existed.

First run: **201 conditions disabled, 87 survived**. The number is not a score to
drive to zero. Many survivors are branches whose absence is invisible by design
(a tokenizer's defensive bounds check), and the list is meant to be read: three
of them were the `~=`, `$=` and `|=` attribute operators, documented as
supported and never once exercised.
