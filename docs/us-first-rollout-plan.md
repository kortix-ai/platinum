# US-first multi-region rollout plan

Status: draft for review, 2026-10-03. This plan sequences the work from
"US ready for authorized organizations" to "US serving Essentia" to
"multi-region for all Kortix workloads plus optimizations".

Priority order is fixed by product:

1. **US production-real** — the region must survive a hardware fault before a
   customer depends on it.
2. **Essentia live** — first real US customer, isolated and measured.
3. **Kortix-wide + optimizations** — open placement, scale, and the
   performance / isolation backlog.

This document is the source for the Linear milestones. It cites the code and
runbooks that already exist; it does not replace them.

## 1. Where we are today (measured 2026-10-03)

- EU (apex, Frankfurt global database) and US (`us-east`) both serve
  `git:72279a0bc1d6`, the current `main` head. Both answer `/health` and the
  manifest; both deny unauthenticated `/v1/sandboxes` with `401`.
- US is selected-access. Only the operator organization and the admin
  organization hold a US grant. No customer has placement.
- US topology: one blue-green control-plane machine (`us-cp`) and one sandbox
  host at Hivelocity OGB1 (`23.29.127.142`, private `172.16.8.10`). The host is
  left quarantined between canaries.
- US data plane: PlanetScale `prod-us-east` in AWS `us-east-1` (the regional
  database), the Frankfurt production database as the global publisher, and
  Wasabi `platinum-prod-us` for regional object storage.
- The multi-region code is on the Production line. The September 27 receipt
  proves the release, the replication repair, the private RPC path, and 19
  selected-access checks.

The gap to a customer is not the code. It is redundancy, the remaining
non-code switches, and customer onboarding.

| Area | State | Source |
| --- | --- | --- |
| Multi-region code | Merged to Production | `docs/us-east-deploy-runbook.md` |
| US control plane | 1 machine, blue-green | `reports/us-east-repair-2026-09-27.md` |
| US sandbox hosts | 1, multi-host failover unproved | `docs/us-east-readiness.md` |
| US grants | operator + admin orgs only | receipt, final checkpoint |
| Private network | private RPC live; VLAN cutover still open | receipt §private-RPC |
| Secret keyring | `PT_SECRETS_ACTIVE_KID` absent, `/v1/secrets/*` 503 | `docs/us-east-readiness.md` |
| Per-region bucket | deliberately unset, residency gate inert | `docs/us-east-deploy-runbook.md` |
| Admin fan-out credential | per-deployment `ADMIN_TOKEN` | `docs/us-east-deploy-runbook.md` |
| Replication monitoring | gauges landed (#1308); alerts/drill pending | receipt §follow-up |
| Capacity / quotas | one host, standard shape unset for US | `docs/multi-region-db.md` |
| Billing enforcement | live but flag-off; disk billing off | `#platinum-dev` + `docs/billing*.md` |

## 2. Phase A — make US production-real

This phase is the gate to any customer. Each item is a stop, not a note.

### A1. Regional redundancy

- [ ] A1.1 Add a second US sandbox host (same family) — provision, register,
      add its IP to the Production `HOSTS`, confirm it joins `us-east`.
- [ ] A1.2 Add a second US control-plane machine — bring up, add to Production
      `CP_HOSTS` with a region alias the selector recognizes; confirm the sole
      `region:us-east` lease moves cleanly.
- [ ] A1.3 Prove in-region drain and failover with two hosts: drain one, watch
      stopped sandboxes cold-migrate to the peer, then reboot the drained host.
- [ ] A1.4 Prove a control-plane failure is not a regional outage: stop the
      active blue-green color, confirm the inactive color serves, then swap back.
- [ ] A1.5 Un-quarantine the US host(s) and record the ready state.

Estimate: 3–5 days. Owner: Vukasin (infra), Allen (host bring-up).
Evidence required: drain receipt, two-host placement proof, CP swap proof.

### A2. Network finish

- [ ] A2.1 Complete the Hivelocity VLAN cutover. Use the private NIC
      `ens8 02:01:01:b0:00:02 172.16.8.2/22` on the CP and the node port
      `84:16:0c:bb:4c:d0 172.16.8.10/22`, VLAN 2039.
- [ ] A2.2 Move CP↔node RPC and the edge database route fully onto private
      addresses; keep public RPC closed.
- [ ] A2.3 Re-issue the host certificate with the final SAN set after the move.
- [ ] A2.4 Re-run the region battery and the outage drill after the change.

Estimate: 1–2 days plus provider turnaround. Owner: Vukasin.

### A3. Secret keyring for the region

- [ ] A3.1 Ship the home region's ciphertext-compatible keyring to `us-cp`.
- [ ] A3.2 Set `PT_SECRETS_ACTIVE_KID`; confirm `/v1/secrets/*` and sealed host
      leases stop answering `503`.
- [ ] A3.3 Promote the host to a secret carrier
      (`infra/scripts/promote-host-secret-carrier.sh`).
- [ ] A3.4 Prove a secret binds and injects end-to-end in US.

Estimate: 0.5–1 day. Owner: Allen.

### A4. Replication monitoring and the home-outage drill

- [ ] A4.1 Wire alerts on the replication gauges in `docs/multi-region-db.md`
      (`..._healthy`, `..._progress_age_s`, error-counter increase, outbox
      pending/failing).
- [ ] A4.2 Alert on HOME database unreachable, not just lag.
- [ ] A4.3 Re-run the full home-region outage drill for US after any change to
      `db/global.ts`, `audit.ts`, the breaker, or a `dbGlobal` caller.
- [ ] A4.4 Close the residual gap in `#1300`.

Estimate: 1–2 days. Owner: Vukasin.

### A5. Admin fan-out credential

- [ ] A5.1 Choose one: share one `ADMIN_TOKEN` across the deployments, or drive
      admin/fan-out with an authenticated session.
- [ ] A5.2 Make `verify/region-e2e.sh` report `11/11` on both regions.

Estimate: 0.5 day. Owner: Vukasin.

### A6. Template residency for US

- [ ] A6.1 Set the per-region `bucket` in `placement.regions` for `us-east`
      (and EU) so the residency gate arms placement deliberately.
- [ ] A6.2 Replicate every production template the US customer needs, or build
      them in-region.
- [ ] A6.3 Validate the copy-arrival prewarm fans out to all US hosts, not one.
- [ ] A6.4 Confirm create refuses a non-resident template with a clear error.
- [ ] A6.5 Tune `PT_RESIDENCY_COPY_CONCURRENCY` for the US bucket HEAD rate.

Estimate: 1–2 days. Owner: Allen, Vukasin.

### A7. Capacity, quotas, and observability for US

- [ ] A7.1 Set the US standard sandbox shape (`PT_STD_SANDBOX_CPU`,
      `PT_STD_SANDBOX_RAM_MB`) to the real shape.
- [ ] A7.2 Set regional fleet-slot alert thresholds
      (`PT_ALERT_FLEET_SLOTS_WARN` / `_CRIT`) for US.
- [ ] A7.3 Point Better Stack and Sentry at the US region; confirm gauges
      scrape during a home outage.
- [ ] A7.4 Define the US default org quotas and tiers.

Estimate: 1 day. Owner: Vukasin, Allen.

### A8. Reliability follow-ups that gate a customer

- [ ] A8.1 `#1297` — identify the CP OOM allocation from September 27.
- [ ] A8.2 `#1299` — classify residual HTTP 5xx and preserve response codes.
- [ ] A8.3 `#1299` — root-cause the intermittent slow-reader failure.

Estimate: 2–4 days. Owner: Vukasin.

## 3. Phase B — Essentia, the first customer

Essentia moves to an `ESSENTIA` organization on Platinum with US placement.

- [ ] B1.1 Create the `ESSENTIA` organization and grant `us-east`. Keep EU
      implicit.
- [ ] B1.2 Define and apply the org's tier, quotas, and spend limit.
- [ ] B1.3 Onboard billing: Stripe customer, payment method, and invoicing.
      Decide the billing-enforcement flag for a real customer.
- [ ] B1.4 Decide disk-storage billing for the customer (today it is off).
- [ ] B1.5 Build or replicate Essentia's templates in US; prewarm them.
- [ ] B1.6 Issue API keys, bind secrets and webhooks, and confirm audit rows
      ship to the global database.
- [ ] B1.7 Run an isolated canary on the exact customer shape, then remove the
      temporary grant and key.
- [ ] B1.8 Add the customer grant for real; monitor create latency, failed
      starts, and settlement backlog for 72 hours.
- [ ] B1.9 Confirm support path: incident channel, alert routing, and the
      on-call owner.
- [ ] B1.10 Confirm the org ID is visible in the UI and deletion semantics are
      honest.

Estimate: 3–5 days. Owner: Marko (commercial), Allen (billing/org), Vukasin (ops).
Gate: full US battery green, redundancy proven, secret keyring live, templates
resident, and billing correct.

### B2. On-prem / AWS option (separate track, not a blocker)

Essentia may ask for a self-hosted or AWS deployment. Record it as a distinct
track: a licensed on-prem deployment, an AWS MicroVM provider comparison, and
the BYO-cloud path. Do not couple it to the selected-access rollout.

## 4. Phase C — Kortix-wide and optimizations

### C1. Open multi-region placement

- [ ] C1.1 Enable US grants beyond operator organizations.
- [ ] C1.2 Decide the open-beta state for US.
- [ ] C1.3 Keep EU the implicit home region; make US an explicit grant or
      self-serve choice.

### C2. Client and UX parity

- [ ] C2.1 Ensure dashboard listings request `?regions=all` where intended.
- [ ] C2.2 Confirm the browser terminal uses each sandbox's returned `api_url`.
- [ ] C2.3 Confirm SDK, CLI, and MCP all route to the owning region.
- [ ] C2.4 Name unavailable regions in every fan-out response.

### C3. Scale and provisioning automation

- [ ] C3.1 Automate host provisioning (Scaleway returns `501` today, Hetzner is
      a stub, AWS is a script).
- [ ] C3.2 Prove the host ceiling with a stress test up to the real limit.
- [ ] C3.3 Keep the disk-gradient rebalancer ahead of growth.

### C4. Performance

- [ ] C4.1 P1 from `docs/PERFORMANCE-PLAN.md`: make the app runtime image
      poolable, add the pool config, validate claim and env adoption.
- [ ] C4.2 P2: trim restore e2e from ~385 ms toward ~150–200 ms.
- [ ] C4.3 P3: build parity — prebuilt app base image and parallel chunk upload.

### C5. Per-sandbox isolation (biggest production gap)

- [ ] C5.1 Per-sandbox cgroup `cpu.weight` and `io.weight`.
- [ ] C5.2 Per-TAP `tc htb` network shaping.
- This is required before mixed-tenant workloads share a host at scale.

### C6. Host authentication

- [ ] C6.1 Replace the shared `ADMIN_TOKEN` with per-host mTLS credentials.

### C7. Regional L2 cache

- [ ] C7.1 Roll out the L2 cache per region behind the documented gate:
      P95 first-command −30%, useful byte-hit >60%, origin bytes −50%.

### C8. Storage cost and garbage collection

- [ ] C8.1 Shard the CAS keyspace and make S3 GC incremental.
- [ ] C8.2 Arm the archive/backup reaping flags per region.
- [ ] C8.3 Audit stateful-snapshot fan-out against the disk valve.

### C9. Multi-region economics

- [ ] C9.1 Decide whether pricing is per-region. Today nothing is
      region-priced; metering is attributed to the org, not the region.
- [ ] C9.2 Add an internal economics view per region.

## 5. Linear seed

Team: `COR`. Project: `platinum-dev`. Estimates are hours (1 point = 1 hour).
Milestones map to the phases; cross-cutting billing and security issues sit
under their own milestones.

| Milestone | Issues (seed) | Rough size |
| --- | --- | --- |
| M1 US production-real | A1.1–A1.5, A2.1–A2.4, A3.1–A3.4, A4.1–A4.4, A5.1–A5.2, A6.1–A6.5, A7.1–A7.4 | ~60–90 h |
| M2 Essentia live | B1.1–B1.10, B2 | ~30–45 h |
| M3 Kortix-wide multi-region | C1.1–C1.3, C2.1–C2.4, C3.1–C3.3 | ~50–80 h |
| M4 Performance & scale | C4.1–C4.3, C7.1, C8.1–C8.3 | ~80–140 h |
| M5 Isolation & auth | C5.1–C5.2, C6.1 | ~60–100 h |
| M6 Billing, metering & economics | B1.3–B1.4, C9.1–C9.2, `#933` | ~40–60 h |
| M7 Reliability & security | A8.1–A8.3, `#453`, security sweep | ~40–80 h |

Each developer creates and self-assigns their own issues under the milestone
and sets their own estimate. The milestone is the shared commitment; the issue
is the unit of work.

## 6. Risks and open questions

1. **One host is a single point of failure.** Do not onboard a customer before
   A1.
2. **The VLAN depends on the provider.** A2 can slip. Keep the public-address
   fallback documented and firewall-bounded.
3. **Billing enforcement is a product decision.** Turning it on for Essentia
   while it is flag-off for everyone is a deliberate exception.
4. **Residency is a hard wall.** A template must be resident before a create
   can land. Plan template copies into the customer onboarding.
5. **The `ADMIN_TOKEN` fan-out gap keeps a verifier red.** Choose the shared
   credential or a session before claiming regional readiness.
6. **No region-scoped pricing exists.** If Essentia needs separate US
   economics, that is new work, not a config flip.

## 7. Out of scope for this plan (needs explicit authorization)

- Production mutations: adding hosts, granting a customer, changing buckets,
  setting secret keys, or moving traffic.
- The on-prem / AWS deployment for Essentia (tracked separately).
- Volumes E2E, the billing rebuild, and the broader Kortix integration work
  discussed in `#platinum-dev`.

## 8. How to verify each phase

Reuse the existing batteries; do not invent new ones.

- Region serving and fan-out: `verify/region-e2e.sh` — expect `11/11`.
- Home-outage resilience: `verify/region-outage-e2e.sh` — expect `12/12`.
- Single-region regression: `verify/feature-matrix-e2e.sh`, `verify/e2e-deep.sh`.
- Replication health: `verify/replication-health-e2e.sh`.
- Public contract: `/health`, the manifest, the unauthenticated `401`, and the
  authenticated listing on both origins.
