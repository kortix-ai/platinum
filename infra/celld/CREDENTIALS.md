# Scoping a cell's storage credential

**The blocker, stated once:** a cell runner needs S3 credentials to replicate its
SQLite to object storage. Today `pt-celld.spec.json` takes them as plain
`envVars`, and those credentials work on the whole bucket. One org's cell can
read and overwrite every other org's cells. That is the single thing standing
between this runtime and `status: 'available'`.

This file records what was **measured** about the available options, on
2026-08-28, against the real Scaleway account Platinum runs on.

## Three options, two of them closed by measurement

### 1. Per-org Scaleway IAM application, scoped by bucket policy — CLOSED

Platinum's Scaleway token cannot do it:

```
GET /iam/v1alpha1/applications?organization_id=…   403
GET /iam/v1alpha1/permission-sets                  400
```

The credential the platform holds is scoped to instance provisioning
(`infra/scripts/providers/scaleway.sh`). Minting an IAM application per org
would mean giving the **control plane org-wide IAM write** — a credential that
can create principals and attach policies across the entire Scaleway
organisation, held by the service that also runs tenant code. That is a much
larger grant than the problem needs, and it is a new blast radius rather than a
smaller one.

Not impossible, but it is a deliberate privilege escalation of the CP, and it
should be a decision taken on purpose rather than as a side effect of shipping a
runtime.

### 2. Short-lived, prefix-scoped credentials via STS — CLOSED

Scaleway has no STS endpoint:

```
sts.fr-par.scw.cloud    no connection
sts.scw.cloud           no connection
s3.fr-par.scw.cloud     200          <- the same probe, working
```

So there is no `AssumeRole`/session-policy path to a credential that expires on
its own and carries a prefix restriction. (Even if there were, celld reads
`AWS_*` from the environment once at startup, so a rotating credential would
need a refresh mechanism it does not have.)

### 3. The credential never enters the guest — OPEN

The existing org-secrets datapath cannot help here, and it is worth saying why
rather than leaving it as an assumption: that path is **transform-only** — the
host's egress proxy substitutes a `pt_secret_…` placeholder into an outbound
request, and v2 removed env delivery entirely. An S3 request is **SigV4-signed**,
and the secret key is the *signing key*, not a header value. There is nothing to
substitute after the fact. A signed request cannot be re-secreted downstream; it
can only be **re-signed**.

So the gateway re-signs: the client holds a locally-minted identity; the host
holds the real key; the gateway re-signs and forwards.

## The decision — BUILT

Shipped 2026-08-28 as `hosts/host-agent/cmd/host-agent/cell_s3_gateway.go`
(identity + prefix fence) and `cell_s3_forward.go` (forwarding, listener),
with 30 tests. What follows is why this shape was chosen.

## The recommendation

**Point `CELLD_ENDPOINT` at a host-side gateway and give the guest a
locally-minted SigV4 identity.** The org's prefix stops being a convention the
guest is trusted to honour and becomes a fence the gateway enforces on every
key, in the one place the guest cannot reach.

Two properties this buys that the other options do not:

- **No credential in the guest at all**, rather than a narrower one. A cell that
  is fully compromised has nothing to steal — the identity it holds is valid
  only against a loopback listener that rewrites every request.
- **No new privilege for the control plane.** Options 1 and 2 both required the
  CP to gain a capability it does not have today.

### What it costs — both halves now measured

The added cost is one network hop plus the gateway's own work, and they were
measured separately because only one of them varies by host.

| | | |
|---|---:|---|
| guest → host hop | **0.57 ms** | measured on the dev host during the spike |
| gateway itself | **0.03 ms** | 200 × 64 KiB PUT, local upstream, p50 delta |
| **total added** | **~0.6 ms** | |
| Scaleway durable commit | **~90 ms** | fixed per PUT, decomposed below |
| **overhead** | **~0.67%** | |

The provider's 90 ms is not network (0.17 ms RTT), not TLS (8 ms) and not
transfer (1 B and 64 KiB cost the same) — it is a fixed durable-commit cost, so
the overhead fraction does not improve with smaller writes or worsen with larger
ones.

One thing that number does NOT include, because it uses a local upstream: TLS.
The gateway's client originally had no Transport, so it inherited Go's default
`MaxIdleConnsPerHost = 2` — active connections unbounded, but only two kept for
reuse. Measured locally, **96 requests at concurrency 8 opened 34 connections**.
Against Scaleway each extra one pays the 8 ms handshake above, so most requests
would have re-established a connection the process had just dropped. The
transport is now sized to the concurrency the gateway admits, and the same
measurement gives **8 connections for 96 requests**.

That connection count is measured; the latency saving it implies is inferred
from the 8 ms handshake figure rather than measured end to end, because a
laptop-to-Paris measurement cannot resolve it (see below).

The gateway's own 0.03 ms is deliberately measured against a LOCAL upstream. An
end-to-end measurement including a real Scaleway PUT read +16.7 ms p50 from a
laptop — but the direct p90 moved 281 ms in the same run, so that number
describes the link, not the gateway. Isolating it gives a figure that transfers
to any host. `TestGatewayOverheadIsSmallEnoughToIgnore` keeps it honest: it
fails if the gateway ever adds more than 5 ms to a loopback PUT, which is what
buffering a body or recomputing a hash would cost.

And none of it touches the fast path: the 5.09 ms cross-VM fleet-acked write
never reaches S3. Only LTX segment upload does.


## The prefix fence, precisely

Every request the gateway forwards must have its key rewritten and then checked:

```
guest asks for   workers/<worker>/<anything>       (CELLD_BUCKET = s3://<bucket>/workers/<worker>)
gateway forwards orgs/<org_id>/workers/<worker>/<anything>   after normalising . and ..
gateway refuses  any key outside workers/<worker>/ after normalisation —
                 the org root, a sibling Worker's folder, and any escape
```

**The fence is the FLEET, not the org** (since 2026-11-13). It used to be
`orgs/<org_id>/`, with the Worker folder only a convention the guest was told
through `CELLD_BUCKET` — so every cell held the credential to every other
Worker in its org. celld's own security model names exactly what that is
(`docs/security.md` at v0.6.2): "One fleet runs one application", and "the
fleet bucket is the root of authority. It stores the deployments, the cell
state, the ownership and node leases, and the shared peer-authentication
secret. A holder of the bucket credentials controls the fleet. Give each
credential access to one fleet bucket only." Concretely, a cell of Worker A
could read Worker B's Durable Objects, overwrite B's `deploy/current.json`
(code execution in B's fleet on its next boot), and read B's
`fleet/peer-auth.json`.

A LIST prefix may stop mid-segment, and that is how a prefix fence leaks:
`workers/pi` matches `workers/pi-agent/` as well as `workers/pi/`. A prefix
that is an ancestor of the folder is answered from the folder; one that
diverges from it is refused. Embedded keys (an error's `<Resource>`, a
`Location` header) are unscoped by replacing the whole fence, never the org
root alone, so a sibling's key still carries `orgs/` and trips the backstop.

A cell with no Worker gets no identity: the only prefix left would be the org
root, which contains every Worker's folder.

`ListObjectsV2` needs the same treatment in both directions: prefix in, prefix
stripped out, so a cell cannot enumerate its neighbours and cannot see that a
neighbour exists.

The org id and the Worker come from the sandbox row, not from the guest. This is the same
split the peer allowlist uses (`src/peerGroups.ts`): the control plane decides
identity, the host enforces it, the guest is never asked.

## And a second property the same prefix buys

An earlier version of this section said, citing PEERING.md, that "a celld bucket
prefix carries ensemble history, and once a formation fails there, later nodes
evict each other on it". **PEERING.md has since retracted that**, and this was
still quoting it — so the citation outlived the claim.

The measured mechanism is narrower: the fleet ack tier degrades when an ensemble
member's ADVERTISED ADDRESS cannot be reached. A stale prefix is one cause,
because it holds a dead node's address, but so is a node advertising `127.0.0.1`
to a peer in another microVM, and so is a missing allowlist entry. All three
produce the same `gray follower evicted` line.

Per-org prefixes still buy the second property, for the corrected reason: one
org's abandoned node addresses cannot end up in another org's fleet registry.
A gateway that mints the prefix from the sandbox row gets isolation and that
containment from one mechanism.


### The fence had a gap in the middle

The prefix fence stops one org READING another's data. Admission is what stops
one org EXHAUSTING the gateway for another, and it had two scopes — per-sandbox
(128) and per-host (256) — with nothing between them. Two sandboxes reach the
host ceiling exactly, and nothing required those two to belong to different
tenants: one org running the smallest ensemble the peer allowlist authorises
took every slot on the host, and the next org was refused its first request.

That is the same tenant-isolation failure as a cross-tenant read, wearing
different clothes, and it needs no malice at all — a cell in a hot loop is
enough. The cost lands on a tenant that did nothing: a cell refused storage
cannot upload LTX segments, so a neighbour's hot loop becomes this tenant's
DURABILITY problem.

A per-ORG cap of 160 closes it — the host ceiling minus a 96-slot reserve no
single org can touch. It clears measured demand (46 concurrent per sandbox,
2-3 sandboxes in a realistic ensemble) while guaranteeing a neighbour always
has somewhere to land.

## What was built

```
guest                     host gateway                     provider
  |  minted identity        |  verifies the guest's SigV4     |
  |  GET /bkt/log/1.ltx --> |  scopes -> orgs/<org>/log/1.ltx |
  |                         |  re-signs as the host        -->|
  |  <-- keys unscoped      |  <-- translates the response    |
```

- **Identity is per sandbox**, minted at spawn, revoked at teardown AND AT STOP
  — guest addresses are recycled, so anything keyed to one has to die with it.
  Bound to the address the CP assigned, which anti-spoof already guarantees a
  guest cannot forge, so a leaked key only works from the guest it leaked from.

  "And at stop" was missing, and its absence broke the sentence before it. A
  stop releases the sandbox's address back into the allocator — `allocIP` can
  hand `10.42.X.Y` to a brand-new sandbox while the old one sits stopped — but
  the identity stayed registered with `GuestIP` still naming that address.
  Whoever inherited the address inherited the binding, so a leaked credential
  kept working, from a different sandbox in a different org.

  It takes a prior leak to exploit, which is exactly the situation the source
  binding exists to contain: the defence lapsed at the moment it was meant to
  hold. Released on a SUCCESSFUL stop, and deliberately not before one — this is
  the opposite call from `zeroizeSandbox`, which fires early because a box that
  fails to stop regains its lease on the next reconcile tick. There is no such
  backstop here: `prepareCellStorage` re-mints on `sandbox.start` and nowhere
  else, so releasing ahead of a stop that then failed would strand a RUNNING
  cell with no storage identity at all.
- **Every rejection is byte-identical** — no-such-key, bad-signature and
  wrong-source all answer the same, or the gateway becomes an oracle for which
  sandboxes exist.
- **The fence refuses rather than resolves.** `a/../../b` is refused, not
  normalised: an S3 key may legally contain `..`, celld never emits one, and
  "resolve then check" is where every traversal bug lives.
- **Both directions are translated.** A key the provider returns that is not
  under the prefix aborts the response rather than reaching the guest.
  That was written before it was true in both directions. The rewriter only
  ever looked at XML BODIES, and only at an enumerated list of elements, so the
  scoped prefix still reached the guest three other ways — the `Location`
  header on any redirect, `<Resource>` in every S3 error (which names the object
  a second time, alongside the `<Key>` that WAS listed), and any metadata header
  echoed back. None leaks another tenant's data; all of them hand the guest the
  MAP — `orgs/<its own id>/` tells it the shape, hence that `orgs/<someone
  else>/` is the target, for a runtime whose entire storage isolation is that
  prefix.

  Fixed, and then made unable to recur: `cellS3LeaksScopedPrefix` is a BACKSTOP
  run over everything bound for the guest, headers and body alike, after all
  translation. Anything still carrying `orgs/` aborts the response. The element
  list is now an optimisation rather than the security boundary — a new S3
  response shape that names keys somewhere nobody predicted fails closed
  instead of leaking.
- **A LIST with no `prefix` gets one filled in.** The absent parameter is the
  dangerous case — it means "the whole bucket".
- **`If-Match` / `If-None-Match` survive**, because that is how celld's
  bucket-as-coordinator elects a leader. `x-amz-request-id` does not; it
  identifies our account's request, not the guest's.
- **Bodies stream.** Only XML is buffered, because only XML carries keys — and
  only PROTOCOL XML, which is a distinction the first version missed. It asked
  whether the Content-Type contained "xml", and S3 echoes back the type an
  object was STORED with, so a guest that stored an XML document could not read
  it back: the rewriter found a `<Key>` outside the prefix (the guest's own
  text, not a key at all) and refused the whole response as an untranslatable
  listing. The question is now asked of the REQUEST, which the gateway issued
  and therefore knows the meaning of, rather than of a content type the guest
  controls. A gateway may translate the protocol; it may not touch the tenant's
  data, and it may not fail a read of it either.
- **A key can hide in a HEADER, and the path fence cannot see it.** The worst
  case is a full cross-tenant read and it needs no traversal at all:

  ```
  PUT /bkt/mine
  x-amz-copy-source: /bkt/orgs/OTHER_ORG/secret
  ```

  The destination is scoped into the caller's own prefix and passes every check.
  The source names a SECOND key, in a header, and the gateway forwarded every
  header it did not explicitly strip — re-signed with the provider credential,
  so the store copies another org's object into the caller's namespace, where
  the caller reads it through a perfectly in-bounds path. `x-amz-copy-source` is
  now REFUSED, along with `x-amz-acl` and the five `x-amz-grant-*` headers,
  which reach a different thing: who may read an object in a bucket the
  platform shares between orgs.

  Refused rather than scoped: scoping it means parsing a bucket-and-key out of a
  header with its own encoding rules, which is a second fence in a second
  dialect, and celld emits none of these (at 0.3.0 or 0.6.2).

  Batch `DeleteObjects` used to be refused for the same reason — its keys are
  in the BODY — until celld 0.6 made it unavoidable: R2 `delete()` (one key or
  many), KV blob sweeps, facet deletes and LTX/node-log GC all send it, and
  every native R2 delete threw "removed 0 of N keys" (dev, 2026-10-19). It is
  now forwarded through `scopeCellS3DeleteBody`: every `<Delete><Object><Key>`
  is fenced by `cellS3ScopeKey`, the same function as the path, so a key that a
  DELETE in the path would refuse is refused in the body too; an element
  outside the DeleteObjects vocabulary, a second root, a DOCTYPE or an empty
  key aborts the request whole; `Content-MD5` is recomputed over the rewritten
  body and the guest's checksums are dropped (they describe a body that no
  longer exists). The `<DeleteResult>` comes back through the same response
  rewriter as a listing.

  This one is worth dwelling on because of HOW it was found. The path fence had
  tests for `..`, for absolute keys, for encoded separators, for the query
  string, for both directions of XML. Every one of them asked the same question
  — *can a key escape the prefix?* — and every one of them looked in the place
  keys were known to live. The hole was in a place no test had thought to look,
  and no amount of thoroughness WITHIN the path would ever have reached it. What
  found it was changing the question from "is the fence tight" to "where else
  can a key be", which is the question this file should be re-asked with
  whenever this gateway learns a new request shape.

Still to wire: minting on the spawn path and releasing on teardown, and bringing
the listener up from the agent's boot sequence.


## Proven against real celld, 2026-08-28

Real celld v0.3.0, through the real gateway, against the real bucket, on a
virgin prefix.

```
celld output:
  INFO object_store::aws::builder: Using Static credential provider
  Error: read s3://daytonah/deploy/current.json: no such key
PASS: celld's conditional-write storage probe succeeded THROUGH the gateway
```

`no such key` on `deploy/current.json` is the success signal: storage validated,
credentials resolved, and the only thing missing is an application the probe
never deploys.

### The assumption that needed measuring

Whether celld's S3 client signs with `STREAMING-AWS4-HMAC-SHA256-PAYLOAD`. If it
did, every body would arrive chunk-framed and the gateway would have to de-frame
it before forwarding. Recorded from a live node:

```
GET    /bkt?list-type=2      sha256=e3b0c442…  (empty-body hash)
PUT    /bkt/probe/cas-…      sha256=35712e46…  signed: host;if-none-match;…
PUT    /bkt/probe/cas-…      sha256=4d614af2…  signed: host;if-none-match;…
DELETE /bkt/probe/cas-…      sha256=e3b0c442…
```

**A real hex SHA-256 per request, never a streaming marker.** That is exactly
what the gateway's `isHexSHA256` check already accepts, and it also confirms
`Using Static credential provider` — celld reads the credential once from the
environment and never refreshes it, which is why an expiring credential (had
Scaleway offered one) would not have worked anyway.

### celld's own storage probe is the strongest test here

celld refuses to start against a bucket that does not honour conditional writes:
it PUTs one key twice with `If-None-Match` and requires the second to fail.
Its refusal names the stake exactly — *"the store accepts If-Match / If-None-Match
and does not enforce it, so two nodes can own one cell."*

That probe runs **through the gateway**, so passing it is a direct test that the
conditional headers survive the re-sign. Nothing else in this design is as
load-bearing.

### And the bug it caught, which the unit tests could not

The first live run failed with:

```
Error: bucket unavailable or inaccessible: s3://daytonah
  Generic S3 error: Got invalid list response:
  error while parsing attribute: position 65: duplicated attribute,
  previous declaration at position 17
```

Which reads like a bucket fault and is not one. Real S3 sends
`<ListBucketResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/">`; Go's XML
decoder resolves that namespace into `Name.Space` **and** keeps the literal
`xmlns` attribute, so re-encoding the token declares it twice. Every fixture in
the unit tests had no `xmlns`, so every one of them passed.

Fixed by clearing `Name.Space` and keeping the attribute, which reproduces the
namespace exactly as it arrived — what a proxy owes its caller. There is now a
unit test using a real S3 response, asserting `xmlns` appears exactly once and
that the document still parses with its keys unscoped.

### One thing worth knowing for peering

A started node writes `fleet/peer-auth.json` under its prefix — celld's peers
authenticate to each other through a bucket-stored secret. Per-org prefixes
therefore also scope who can join whose ensemble, which is a second reason the
prefix is the right boundary.

## The same fence, for deploys: /v1/worker-storage

A Worker's deployment lands in the same folder its cells read
(`orgs/<org>/workers/<name>/`), written by stock `celld deploy` through an S3
endpoint on the control plane (`apps/api/src/workerStorage.ts`). It is a port
of this gateway rule for rule — the key normalisation in particular, because
the two write keys the other reads: if they disagreed about `a//b`, a deploy
would land where no node looks. Its credential is minted per WORKER, not per
sandbox (`POST /v1/workers/:name/storage-credentials`): stateless, short-lived,
naming its org, worker and expiry, and it dies with the API key that minted it.

Revocation is checked against PostgreSQL with a 30-second key-status cache;
credential expiry is checked on every signed request. Bucket names cannot select
another Worker, and a different organization's credential sees only its own
Worker root, even when the Worker name is identical.

Protocol XML (LIST, DeleteObjects and S3 errors) is decoded before namespace
translation, with the 8 MiB cap applied to decoded bytes. Unsupported or corrupt
compression fails closed. Translated XML carries a new Content-Length and no
Content-Encoding; ordinary stored objects still retain their exact encoded bytes
and metadata off the Cloudflare path.

The isolated `apps/api/src/workerStorage.load.int.test.ts` regression exercises
real bearer-authenticated credential minting and signed HTTP against owned
PostgreSQL/S3 fixtures. It overlaps 16 independent 256 KiB writes for two rounds,
checks exact HEAD/GET/range/LIST contracts, requires exactly one of eight
conditional creates to win, then verifies expiry, DB revocation and scoped
deletion without deleting an unrelated sentinel. Separate HTTP fault-injection
cases force identity/gzip XML, malformed/unsupported encodings, and a compressed
response exceeding the decoded 8 MiB limit, on direct and Cloudflare-marked
paths. These cases do not substitute for the real MinIO storage oracle. Run the
suite in its own Bun process (other storage suites intentionally replace the
key-status lookup):

```sh
cd apps/api
# DATABASE_URL and PT_INT_S3_* must name owned disposable fixtures with a
# pre-created authenticated bucket; apply both migration lanes first.
bun --no-env-file test src/workerStorage.load.int.test.ts
```

This is API/storage correctness coverage, not a latency comparison, live
`celld deploy`, guest execution or fleet qualification. Those require the
separate Development QA credentials and real guest/fleet fixtures.

