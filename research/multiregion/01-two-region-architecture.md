<!-- Produced 2026-08-03 by a 6-agent research pass against `main` @ a86ec99 and the LIVE prod
     control plane + hosts. Line numbers are `main` unless stated; the deployed `prod` branch has
     drifted (e.g. the spawn advisory lock is sandboxes.ts:1615 on main, :834 on prod).
     Claims marked "measured" were executed against prod; anything unverifiable is marked so. -->

# Two‑Region Platinum — Architecture

Status: design doc. Everything below is verified against `main` @ `a86ec99` and the live prod CP/hosts unless marked **unverified**. Line numbers are `main` unless stated; the deployed `prod` branch has drifted (e.g. the spawn advisory lock is `sandboxes.ts:1615` on main, `:834` on prod).

---

## 1. The architecture in one diagram

```
                         ┌───────────────────────────────────────────────┐
   clients               │  SDK (ts/py) · CLI · dashboard · curl · e2b    │
                         └───────────────┬───────────────────────────────┘
                                         │
              ┌──────────────────────────┴──────────────────────────────┐
              │  api.platinum.dev   — Cloudflare anycast (already true) │
              │  GLOBAL SURFACE, servable by ANY CP:                    │
              │    signup/auth/session, orgs, api-keys, templates list,  │
              │    billing, GET /v1/sandboxes, POST /v1/sandboxes        │
              │    (region is a create PARAMETER, sandboxes.ts:1557)     │
              │  Response carries per-sandbox  api_url + preview host.   │
              └───────┬──────────────────────────────────┬──────────────┘
                      │  SDK pins the handle to api_url  │
        ┌─────────────▼──────────────┐      ┌────────────▼───────────────┐
        │ eu-west.api.platinum.dev   │      │ us-east.api.platinum.dev   │
        │ ── CP worker (PT_REGION=   │◄────►│ ── CP worker (PT_REGION=   │
        │      eu-west) ──           │ CP↔CP│      us-east) ──           │
        │ regionLeader: reconciler,  │ proxy│ regionLeader: reconciler,  │
        │   hostHealth, seedBaker    │ (sig-│   hostHealth, seedBaker    │
        │ globalLeader (ONE of the   │ ned  │ globalLeader: idle here    │
        │   two): billing sampler,   │ auth │                            │
        │   status sampler, webhook  │ ctx) │ auth cache (30s/3s)        │
        │   retry, S3 CAS GC         │      │ + polled invalidation      │
        │ auth cache (30s/3s)        │      │                            │
        └───┬────────────────┬───────┘      └───┬───────────────┬────────┘
            │ :18048 vsock   │ :80 edge         │ :18048        │ :80
            │ (private net   │ (plaintext,      │ (US private   │
            │  172.16.4/22)  │  in-DC only)     │  172.16.8/22) │
        ┌───▼────────────────▼───┐          ┌───▼───────────────▼───┐
        │ EU hosts (Scaleway     │          │ US hosts (Hivelocity, │
        │  nl-ams / fr-par)      │          │  unverified provider) │
        │ CONTROL_PLANE_URL =    │          │ CONTROL_PLANE_URL =   │
        │  eu-west.api...        │          │  us-east.api...       │
        │ long-poll 20s ─────────┼──wake────┤ long-poll 20s         │
        │ PT_S3_BUCKET=          │  bus is  │ PT_S3_BUCKET=         │
        │  platinum-production   │  IN-PROC │  platinum-prod-us     │
        └────────┬───────────────┘          └────────┬──────────────┘
                 │                                    │
        ┌────────▼───────────┐              ┌─────────▼──────────┐
        │ S3 nl-ams          │  lazy pull   │ S3 us-*            │
        │ chunks/<sha>       │◄─────────────┤ chunks/<sha>       │
        │ templates/<id>/... │  + writeback │ (same keyspace,    │
        │ archives, backups  │              │  never collides)   │
        └────────────────────┘              └────────────────────┘

                 ──────────── ONE global Postgres ────────────
        ┌──────────────────────────────────────────────────────────┐
        │ PlanetScale PG, eu-central-1  (13.75ms EU CP, 89.6ms US) │
        │ GLOBAL, read-mostly, CACHED at each CP:                   │
        │   api_keys, bauth_*, templates, app_config, org limits,   │
        │   credit_accounts, billing_* (written only by globalLdr)  │
        │ REGION-SCOPED by regionScope() (regionSql.ts:15), written │
        │ only by the owning CP:                                    │
        │   hosts, host_commands, sandboxes, host_events, samples   │
        └──────────────────────────────────────────────────────────┘

  PREVIEW DATA PLANE (already regional):
   <port>-<shortid>.<region>.sbx.platinum.dev
      → per-region Cloudflare wildcard → that region's Caddy → that region's CP
      → forwardOverTcp(publicIp:80) → host edge → VM      (sandboxProxy.ts:44,524)
   flat <port>-<shortid>.sbx.platinum.dev still parses (first label only,
   sandboxProxy.ts:51) but routes to the apex CP = possibly the WRONG region.
```

The one-sentence version: **the region is a property of the sandbox, and it is published to the client three times — in the preview hostname, in the API hostname the client should use, and in the DB row — so that nothing ever has to guess and nothing ever has to cross the Atlantic on the hot path.**

---

## 2. What is already done

- **Two-scope leader election is live.** `globalLeader` / `regionLeader` (`leader.ts:165-166`), `regionLeader === globalLeader` when `PT_REGION` is unset. Prod has `PT_REGION=eu-west` set and both leases renewing (`leader_lease` shows `global` and `region:eu-west`, both held by the same pid, renewed 8s ago).
- **`regionScope()` exists and is a no-op until a second region appears** (`regionSql.ts:15-19`, returns `sql\`true\`` when `myDatacenters()` is null). Applied across the reconciler, hostHealth, seedBaker.
- **Region-in-DNS for previews is minted by the API today** (`sandboxes.ts:697-730`), correctly labelled with the *public* region rather than the datacenter, and additive — both host parsers read only the first label.
- **Public region ↔ datacenter translation is a single pair of functions** (`regions.ts:61,71`) already used on the read path (`withPublicRegion`, `sandboxes.ts:147-150`).
- **Per-object S3 buckets exist on sandbox rows** (`schema.ts:482,495,513`) — populated in prod, though mostly not yet *read*.
- **Host command delivery is long-poll, not busy-poll** (`commandWake.ts`), which is the single change that makes a distant CP viable at all — its own header does the US arithmetic.

Starting line, honestly stated: the *scaffolding* for regional workers is in place; the *routing*, the *storage addressing*, and the *auth cost model* are not.

---

## 3. Open architectural decisions

### D1. How does a request reach the CP that owns the sandbox?

**Options.** (a) 307/308 redirect from the apex to a regional hostname. (b) CP→CP same-request proxy, always. (c) GeoDNS / anycast steering on `api.platinum.dev`. (d) Region-prefixed hostnames the *server* hands back, with the SDK pinning the sandbox handle. (e) Client-configured region.

**Costs.** (a) is dead: a cross-origin 307 strips `Authorization` (measured by the routing researcher: `{"auth":null}` cross-origin vs `{"auth":"Bearer x"}` same-origin), and WebSocket clients refuse redirects entirely (close 1002). Both SDKs follow redirects by default, so this fails silently for every SDK user while *working in the browser*, because `PT_COOKIE_DOMAIN=.platinum.dev` survives a sibling-subdomain hop. (c) steers by *caller* geography, which is the wrong key — a EU developer driving a us-east sandbox is the normal case. A Cloudflare Worker variant needs a second source of truth for sandbox→region, and fails closed on a cache miss. (e) alone cannot cover `curl`, the e2b-compat surface, or already-deployed SDKs. (b) alone is correct but pays a transatlantic hop on every call forever.

**RECOMMENDATION: (d) + (e) driven by the server, with (b) as the correctness floor. Never a redirect.**

Concretely:

1. Keep `api.platinum.dev` as the single endpoint for everything region-agnostic (auth, orgs, templates, billing, list, and `POST /v1/sandboxes`).
2. Add `api_url` to every sandbox object emitted by `withPublicRegion` (`sandboxes.ts:147-150`), derived from the same `publicRegionForDatacenter` that already builds the preview hostname — so the API URL and the preview URL can never disagree. Put the hostname on `RegionDef` so it stays admin-editable like the rest of the region map.
3. The SDK/CLI **sandbox handle** pins to `api_url`; the client object keeps the global URL. This is exactly E2B's BYOC shape (their API returns the cluster's domain; **unverified** beyond the researcher's WebFetch of their public docs).
4. Any CP that receives a request for a foreign sandbox forwards the *same request* to the owning CP with a signed `AuthCtx` assertion, tunnelling WS/SSE with the socket-hijack shape already proven twice in this codebase (`server.ts:2177` raw `Bun.connect` for the PTY; `sandboxProxy.ts:547` `forwardOverTcp` for previews). Correct always; +1 RTT only when unpinned.
5. Point each host's `CONTROL_PLANE_URL` at its **own** region's hostname.

Why this ordering and not the reverse: the receiving CP has already run `authenticate()` and `loadSbxCached` (1s TTL, `sandboxes.ts:810` region on prod) by the time it knows the region, so the routing decision is *free* inside the CP and *expensive* in front of it (89.6ms to look up sandbox→region from a US edge). Route inside, not in front.

Non-negotiable detail in (4): the inter-CP hop must carry a **signed assertion of the resolved AuthCtx**, not the customer's bearer. Otherwise a US CP pays 2×89.6ms to authenticate, then the EU CP pays 2×13.75ms to authenticate the *same* credential again — ~180ms of pure duplicate auth before the proxy hop. It also avoids relaying customer credentials between datacenters. `hmac.ts` has the primitive; no CP↔CP trust relationship exists today.

### D2. Where does the sandbox→region binding live?

IDs are `sbx_${ulid()}` (`sandboxes.ts:1783`) with no region, and ~1,600 non-deleted rows in prod will never have one. **RECOMMENDATION: do not build an external routing catalog (no Redis, no Cloudflare KV). Keep the binding in the sandbox row and rely on the existing 1s in-process cache.** Optionally embed the region in *new* IDs so a future edge tier can short-circuit — but do not depend on it, because you must handle the unlabelled 1,600 anyway, and once you handle them the labelled fast path saves nothing that the 1s cache doesn't already save.

E2B keeps the hot sandbox→node map in Redis precisely to keep it out of the primary DB; we get the same effect from `loadSbxCached` + `_proxyCache` (5s, `invmAgent.ts:33`) without a new dependency. Note `commandWake.ts:20-23` independently rules out `LISTEN/NOTIFY` through the PlanetScale transaction pooler, so "just use the DB as a bus" is not on the table either.

### D3. Cross-region host dialling

Two independent hard blocks today: `vsockProxyURLFor` prefers `internal_ip` with **no region predicate** (`invmAgent.ts:49` — verified: `const hostIp = rows[0]?.internal_ip || rows[0]?.public_ip`), and each host's nft chain accepts `:18048` from exactly one CP IP (`setup-vsock-rpc.sh`; live chain on 51.158.248.121 accepts 172.16.4.2 and 51.158.243.127, drops everything else).

**RECOMMENDATION: make cross-region host dialling structurally forbidden, not merely slow.** A host is dialled only by its own region's CP; every other CP proxies at the CP layer (D1.4). Enforce it with an explicit region check in `vsockProxyURLFor` that throws a named error rather than building a URL, and keep the single-CP-per-region firewall as the second line. Corollary: **the US private range must not overlap `172.16.4.0/22`** — pick `172.16.8.0/22` before the first US box is racked, because otherwise a mis-routed dial reaches a *live EU host* instead of timing out. This is a five-minute decision with an unbounded blast radius if deferred.

### D4. Database topology

**Options.** (a) Stay on PlanetScale, EU primary, add regional caching. (b) Self-host Patroni in the EU. (c) Split the schema: region-local primary per region for the control loop, one global primary for the read-mostly set.

**RECOMMENDATION for region #2: (a), with three prerequisites landed first. Do not self-host. Do not split the schema yet — but design the schema split now and don't add anything that makes it harder.**

Reasoning:

- Self-hosting **does not fix US write latency** — a US CP still crosses the Atlantic to a single primary. It buys 16.7ms→0.09ms on the EU hop, removes the 25-connection ceiling, and removes the read-replica prohibition. Those are real, but none of them is the thing blocking a US region.
- The middle path is closed: our role has `rolreplication=false` (measured by the DB researcher), so we cannot stream a physical or logical replica out of PlanetScale even manually. "Keep PlanetScale, put a read replica in the US" is not achievable at any price without them granting the attribute.
- The actual blockers are all in *our* code: uncached auth (2 sequential round trips, `auth.ts:257,269`), a create transaction that holds a global per-org advisory lock across ~10 sequential round trips, and a 25-backend server budget. All three are fixable without touching the vendor.

**The one thing that must change in the DB layer before a US CP exists: the per-org spawn lock.** `pg_advisory_xact_lock(hashtext('sbx-spawn:' || orgId))` (`sandboxes.ts:1615`, verified) is region-blind and held across the count query, the inflight query, `schedule()`'s `SELECT … FOR UPDATE` + `UPDATE hosts`, the host-region lookup, the INSERT, and the command enqueue. At 16.7ms that is ~167ms; at 89.6ms it is ~900ms, and because the key is global a US spawn head-of-line-blocks **EU spawns for the same org**. Fix: (i) region-scope the key to `sbx-spawn:<org>:<region>`, (ii) collapse the two count queries into one statement, (iii) move the `host_commands` enqueue out of the lock. Consequence to state plainly: with a region-scoped lock and a still-global pool count, two regions can concurrently admit past the org pool — bounded over-admission of at most (regions−1) sandboxes per burst, self-correcting on the next create. That is acceptable for a resource pool; it is not acceptable for a hard billing cap, so if any cap is ever made hard it must be enforced at a different layer.

**Decision criteria to revisit self-hosting** (measure these, let them decide): after the auth cache lands, if ≥4 primary round trips remain under the spawn lock; if peak server backends exceed ~20 of 25 with one region; if read-only/failover incidents recur (see §5 — one is happening right now).

### D5. Auth in a distant region

`authenticate()` has no cache except the process-lifetime `cachedAdminOrgId` (`auth.ts:62,85`). Verified paths: API key = `api_keys` by prefix (`auth.ts:257`) then, for user-attributed keys, `bauth_member` (`auth.ts:269`); session = `getSession` (0 or 2 RTs) + a mandatory `bauth_session` PK read (`auth.ts:516`) + `bauth_member` (`auth.ts:533`) + a conditional fallback (`auth.ts:543`). From a US CP: 90ms machine key, 179ms user key, 358ms SDK bearer-session.

**RECOMMENDATION: a per-CP read-through auth cache keyed on the credential's public half, with a polled `auth_invalidations` table as the cross-region channel.** Specifics that matter:

- Cache `apikey:<prefix>` → the row *including the hash*, 30s positive / 3s negative. The sha256 + `ctEq` still runs on every request (`auth.ts:259-260`), so a cache hit remains a real credential check, not an allowlist. Expiry self-enforces from the cached `expiresAt`.
- Cache `member:<org>:<user>` → role, 30s/3s.
- Cache `session:<id>` → `{activeOrganizationId, impersonatedBy}` at **5s, positive only, never negative**. `auth.ts:520-527` is explicit that a missing row means *revoked* and fails closed; a long positive TTL reopens the exact hole the 30s cookie cache already creates, and a negative cache would break the org-switch guarantee at `auth.ts:513-519`.
- **Never** cache `host_bootstrap_tokens` — it is single-use, and the read/claim split is deliberate (`hosts.ts:743-758`). Negative-cache only.
- Invalidation must be a **polled table**, not `NOTIFY`: the CP already emits `pg_notify('pt_token_revoked')` and the edge already documents that it doesn't survive the pooler, with the 30s poll as the primary path (`edge/src/server.ts:233-245`). Write an invalidation row in the same transaction as the revoke. Call sites to extend: admin suspend/unsuspend, org tombstone, API-key revoke, member removal, org leave. **Gotcha:** the member-removal key revoke returns only `{id}` but the cache is keyed by `prefix` — widen the `RETURNING`.

The whole working set is ~90 rows (37 active keys, 28 live sessions, 25 memberships). This is a few KB per CP, not a caching *system*.

Two cheap independent wins found alongside: a *failed* `pt_live_` credential costs 2 extra round trips because better-auth's bearer plugin turns the rejected token into a session lookup (`auth.ts:481-484` falls through with the original headers) — gate the fallthrough on the token not being `pt_live_`/`htok_`-shaped. And better-auth's session read is 2 queries where 1 would do, because the drizzle adapter has no native join and `experimental.joins` is unset.

### D6. Template distribution to a second region

Today: `templates` has `manifest_s3_key` but **no bucket column** (`schema.ts:323`, verified — contrast sandboxes at `:482,495,513`), the spawn payload ships the key alone, and the host materializes from its single boot-time bucket (`main.go:612`, `materialize.go` uses `m.bucket` throughout). Meanwhile `sandboxes.ts:1557` lets `body.region` **override** the template's own region pin with no availability check, so a US create against an EU template is a `template materialize failed` waiting to happen.

**Options.** (a) Rebuild per region. (b) Eager replication at build time. (c) Lazy pull on materialize miss, with write-back.

**RECOMMENDATION: (c), plus a `template_regions` residency table and a create-time gate.**

- (a) breaks `template_id` portability, which is the whole point of "one endpoint, region as a parameter" — a user's template id would stop meaning the same thing in us-east. Reject.
- (b) is 6,887 GB of ready-template logical bytes replicated for templates that may never be used in the US. Reject as a default; keep it as an explicit pre-warm operation.
- (c) fits the existing code best: the CAS keyspace is already globally unique (sha256 chunks, ULID manifests), so a cross-bucket pull is a **pure byte copy with no key rewrite**, and `primeLocalCache`/`ChunkAndUpload` already do write-back. The precedent is `chunkKeyPrefixFromManifest` (`materialize.go:379-389`), which already solved this exact indirection problem for *prefixes* and simply never had it applied to *bucket*.

Required to make (c) work: a bucket (or a region→bucket resolver) travelling with `manifestS3Key` in the spawn payload, and a Materializer that can address more than one bucket+endpoint. Add `template_regions(template_id, region, bucket, manifest_key, state)` — you need it anyway for GC correctness (D7), and it gives the create-time gate something authoritative to check. Gate behaviour: if the template is not resident in the target region, kick replication and return a state the caller can poll, rather than placing a sandbox that will fail-start. Model the refusal message on `migration.ts:115-135`, which already refuses cross-region migration with an operator-legible reason.

Also fix while you are in there: `refsBucket()` exists specifically so a target host can pull from the source's bucket, but is used at exactly **one** call site (the 62 KiB sidecar); the rootfs and memory pulls go through the local-bucket Materializer. So cross-bucket resume currently succeeds at the metadata and 404s on every byte that matters.

### D7. Garbage collection

Both sweeps fail-closed over a **globally computed** live-manifest set:

- `casGC.ts` emits template manifests with `bucket: null` → the CP's own bucket (`casGC.ts:135,188-189`, verified). The first US-built template's manifest 404s in the EU bucket → `manifest fetch … failed (abort, fail-closed)` (`casGC.ts:196`) → nothing is deleted, every day, forever. `clientFor` also only swaps bucket, not endpoint (`casGC.ts:89-96`), so even an explicit foreign bucket on another S3 endpoint is unreachable.
- `/internal/gc/chunk-manifests` returns the unfiltered global set (`server.ts:1688-1690`), so a US host's local sweep fail-closes identically — on a directory that is **1.6 TiB** on a single prod host today.

**RECOMMENDATION: keep the whitelist global, make the sweep per-bucket and delegate it to `regionLeader`.** The whitelist *must* stay global (a chunk is shared across orgs and regions), but the DELETE pass must run once per regional bucket, by the CP that holds that region's credentials. And `/internal/gc/chunk-manifests` must be region-filtered per requesting host, with explicit buckets on every entry. This is a small change and it is a **prerequisite**, not a follow-up: the failure mode is silent disk exhaustion in both regions, which is the exact class that produced the ENOSPC incident.

Same shape, same fix, three more places: `reconciler.ts:154-178` reaps S3 keys from `PT_S3_BUCKET` only, ignoring the per-row bucket columns — so US archive tarballs (8-13 GB each) leak forever and, worse, a key collision would delete the wrong object. `archive_s3_bucket` / `backup_s3_bucket` are **write-only columns** — nothing reads them at restore time; the system avoids the problem by never scheduling cross-region, which is a defensible invariant but must be *stated*, because the columns imply a portability that doesn't exist.

### D8. Apps URLs

`<slug>.apps.platinum.dev` cannot carry a region label as-is: `matchAppHost` requires a single dot-free slug (`sandboxProxy.ts:72-82`), and a DNS wildcard matches exactly one label — the same rule that forced a separate `*.eu-west.sbx.platinum.dev` block. Dash-encoding (`slug--us-east.apps…`) does **not** help, because wildcards cannot match a partial label.

**RECOMMENDATION: `<slug>.<region>.apps.platinum.dev`, one wildcard + Caddy block per region, `matchAppHost` extended to accept an optional second label, flat form retained as an EU-only legacy alias.** Identical in shape to what previews already do; ~20 LOC plus DNS. Do it before any US app exists, because app URLs are stable customer-facing handles.

### D9. US host provider

**RECOMMENDATION: do not build a Hivelocity provider adapter for region #2.** All four prod hosts have `provider=''` — the adapter path (`providers.ts:37-49,149-153`) has never been used in production, `hetzner.sh` is a stub that exits 2, and the Scaleway provision endpoint is a 501 design stub. The shipped path is "mint a bootstrap token, `curl | bash`". Use it.

But the CP-served installer is materially behind `host-install.sh` and that gap **is** a blocker: no edge-proxy stage (so the host registers schedulable and 502s every preview — the exact failure recorded for prod node-4), no `pt-vms.slice`/`pt-builds.slice`, no `REGION` in `host.env` (and the agent's own default is `fr-par`), and a hardcoded `eu-west` default for the region argument. Bring it to parity before the first US box.

Provider-agnostic already (do not rebuild): NIC derived from the default route, the 10.42.0.0/16 guest bridge + nft masquerade, the CH fork built from source on the box, the guest vmlinux + modules shipped in the CP bundle. Provider-specific and unbuilt: OS-install partitioning that leaves free >100 GiB NVMe partitions for the XFS-`reflink=1` RAID0 (Scaleway does this via its custom-partitioning API; **Hivelocity's equivalent is unverified**), the private VLAN (prod's `pn2832` netplan file exists on the hosts and **nowhere in the repo** — a repo-wide grep for `netplan`/`vlans` returns zero hits), an `ubuntu` login user + the CI deploy key that the roll workflow hardcodes, and IPMI/rescue ergonomics.

Order **one** box before designing anything further on this axis. The partitioning recipe and the rescue path are the two things that cannot be learned from here.

---

## 4. Build order

Sizing is my estimate; "days" means focused engineering days, not calendar.

**Phase 0 — fix what is broken right now (blocks everything, ~1 day)**

0.1 **Write-dead connection eviction.** A poisoned pooled connection currently serves `cannot execute … in a read-only transaction` for up to `max_lifetime: 60*30` = 30 minutes (`db/client.ts:29`). Detect SQLSTATE 25006 and evict + reconnect. This is live right now (§5) and it gets strictly worse with a distant CP.
0.2 **Leader tick fail-open must not fail open on this class.** `leader.ts:115-121` keeps the role on any claim exception, reasoning that "no standby can claim while the DB is unreachable to it either." That reasoning is false for a per-connection read-only poison: another CP *can* write. With two CPs both running `createLeader('global')`, that is a genuine split-brain on the billing sampler and CAS GC. Distinguish "DB unreachable" from "my connection is write-dead".

**Phase 1 — prerequisites for a *usable* US CP (must all land before the first US host registers)**

| # | Item | Size | Parallel with |
|---|---|---|---|
| 1.1 | Auth cache + polled `auth_invalidations` + widened revoke `RETURNING` | 2-3d | 1.2-1.6 |
| 1.2 | Region-scope the spawn advisory lock; collapse count queries; move enqueue out of the lock | 2d | 1.1, 1.3+ |
| 1.3 | `api_url` on the sandbox object + `RegionDef` hostname + DNS/Caddy per region | 1d | all |
| 1.4 | CP→CP proxy: signed AuthCtx assertion, loop guard, WS/SSE tunnel | 4-5d | 1.1, 1.2 |
| 1.5 | Forbid cross-region host dial (region check in `vsockProxyURLFor`) + per-region nft CP list + disjoint US /22 | 1d | all |
| 1.6 | Per-region S3: bucket on the template payload, multi-bucket Materializer, `template_regions`, create-time residency gate | 4-5d | 1.1, 1.3 |
| 1.7 | Region-aware GC: per-bucket sweep under `regionLeader`, region-filtered `/internal/gc/chunk-manifests`, bucket-aware `reapS3Keys` | 2d | 1.6 (shares the bucket resolver) |
| 1.8 | CP-served installer to parity: edge-proxy stage, cgroup slices, mandatory `REGION`, per-region S3 env, regional `CONTROL_PLANE_URL` | 1-2d | all |
| 1.9 | Pin `PT_ADMIN_ORG_ID` before US bring-up | 10min | — |

1.1 / 1.2 / 1.3 / 1.5 / 1.8 / 1.9 are all independent and can run fully in parallel. 1.4 depends on 1.1 (it forwards the resolved AuthCtx). 1.7 depends on 1.6.

**Phase 2 — SDK / client (can start once 1.3 lands, ships independently)**

2.1 TS SDK, Python SDK, CLI: pin the sandbox handle to `api_url`. ~0.5d each. Old clients keep working via 1.4, so this is not a gate.
2.2 Dashboard: `PT_DASHBOARD_ORIGINS` must be populated *if* a second dashboard origin ever appears — today the dashboard works purely because `next.config.ts` rewrites make it same-origin and the CP emits **zero** CORS headers. Not a blocker for region #2; a landmine if anyone splits the frontend.

**Phase 3 — hardware (calendar-bound, start immediately, blocks nothing in Phase 1)**

3.1 Order one US box. Prove: OS install can leave free NVMe partitions; `xfs_info` reports `reflink=1`; kernel can be pinned to 6.8.0-88-generic; private network shape; IPMI/rescue.
3.2 One microarch row in `family.go` for whatever CPU the US SKU has — an unrecognised CPU yields `family=""`, which `scheduler.ts:237-246` *excludes* rather than matches.
3.3 `nosmt` and `amd_iommu=on` are unconditional in `01-bootstrap.sh:120-134`; an Intel SKU needs `intel_iommu=on` and verify only warns.
3.4 The US region starts with **zero** warm/stateful templates — family includes the region by construction, so no EU snapshot will ever restore there. `seedBaker` is already region-scoped; budget for a bake cycle before declaring the region open.

**Nice-to-have, explicitly deferred:** apps regional URLs (D8) — do it before the first US app, not before the first US host. Provider adapter — skip. Self-hosted Postgres — skip, revisit on the D4 criteria. Schema split into region-local primaries — design now, build when the criteria fire.

---

## 5. What would make this fail

**1. The thing that is failing right now.** The prod CP has been logging `cannot execute UPDATE/INSERT/DELETE in a read-only transaction` continuously — I verified 592 occurrences in the last 45 minutes, most recent at 16:41 UTC, including `[leader] tick error (scope=global, keeping role=leader)`. It is *partial*: the leases are still renewing (8s since last renew, both scopes valid), heartbeats still land. So some pooled connections are attached to a demoted backend and some are not, and nothing evicts them for up to 30 minutes. This is the counterweight to "PlanetScale owns HA for you": we get failover pain with no visibility and no ability to intervene. With two CPs it also becomes a split-brain vector via the leader fail-open (Phase 0.2).

**2. The wake bus silently costs 20 seconds and nothing errors.** `commandWake.ts:34` is an in-process `Map`. Fifteen sandbox routes are *correct* from any CP because the queue is the shared Postgres — but if the enqueue happens on the wrong CP, the wakeup never crosses and the command waits out the host's 20s long-poll. Against a prod create p50 of 0.38s that is a 25-50× regression on the flagship path, invisible in code review, invisible in logs, and it will present as "the US region feels slow" rather than as an error. This is the strongest argument for D1.5 (hosts poll their own CP) being non-optional.

**3. GC fail-closed, in both directions, on day one.** The moment a US template exists, `casGC.ts` aborts every run fleet-wide and every US host's local sweep aborts too. Neither logs an error a human will notice — `casGC` returns a `reason` string and `otherBuckets` are merely *logged as unswept* (`casGC.ts:296`). The first symptom is a disk-full incident weeks later. Ship D7 with the first US host, not after.

**4. `body.region` overriding the template pin.** `sandboxes.ts:1557` — the caller's region wins over the template's, with no availability check. A user typing `region: 'us-east'` with an EU-only template gets a placed sandbox that fails to start. Related fail-open: a template with `region: NULL` yields `effectiveRegion = null`, and `resolveRegionToDatacenters(null)` returns null = **anywhere**. Zero NULL-region templates in prod today, so it is latent — but the default is fail-*open*, which is the wrong direction once two regions exist.

**5. Plaintext CP→host-edge forwarding leaving the datacenter.** `forwardOverTcp(publicIp, EDGE_PORT=80)` (`sandboxProxy.ts:44,524`) and `ws://${publicIp}:80` (`:352`) have no TLS. Fine at 0.09ms in-DC. But a *legacy flat preview URL* (`<port>-<shortid>.sbx.platinum.dev`, still parsed at `sandboxProxy.ts:51`) resolves to the apex CP regardless of which region owns the sandbox — so a cached or previously-issued flat URL sends tenant HTTP bodies and credentials unencrypted across the public internet. Either the hop gets TLS, or cross-region forwarding must be refused outright (421) rather than silently proxied. **Decide this before the first US sandbox mints a URL.**

**6. Overlapping private ranges.** If the US private network reuses `172.16.4.0/22`, a mis-routed exec doesn't time out — it reaches a live EU host. Renumbering later means re-registering every host.

**7. `/etc/caddy/Caddyfile` on prod is hand-maintained and has drifted from the repo.** It has both the flat and the `*.eu-west.sbx.platinum.dev` blocks; `infra/caddy/Caddyfile` has only the flat one. The keystone of regional preview routing exists as untracked drift on one box. US bring-up means hand-editing a file nobody can diff. Commit it before you need a second copy of it.

**8. Silent performance cliffs that look like health.** `warmCandidates` filters templates with a literal `t.region = <dc>` comparison (`hosts.ts:419`) rather than expanding the public region to its DC set — and prod already contains a host registered with `region='eu-west'` (a public region, not a DC), which the CP only *warns* about. A US host stamped `us-east` instead of a DC code gets zero warm candidates and cold-materializes everything. Same class: nothing verifies `reflink=1` at readiness (`02-verify.sh:61-66` is run with `|| true`, and `capabilities.go` checks kvm/TAP/writability but not reflink), so a mis-partitioned US box goes ready and turns every sub-second fork into a multi-GB copy.

**9. The 25-connection ceiling.** `max_connections = 25`, of which the single EU CP already holds ~14-16, against `PT_DB_POOL_MAX=40` (verified on prod). A US CP holds each connection 5.5× longer per query. Blue-green deploys briefly run two colours. Every US *host's* edge-proxy also opens its own direct connection to the same EU pooler. Land the auth cache and the lock-hold reduction before a US CP connects, or bump the tier — otherwise the US region's failure mode on day one is connection exhaustion in the EU.

**10. The long inline waits.** `waitForCommand` polls every 25ms (`_helpers.ts:88`); `/snapshot` and `/fork` hold 180s of that, `/start` and `/resume` 45s. From a US CP each iteration is RTT-bound at ~90ms, i.e. ~2,000 transatlantic queries holding a pooled connection for one fork. This is why the routing split must be **by sandbox region for everything that touches a specific sandbox** — not by the narrower "does this route dial a host".