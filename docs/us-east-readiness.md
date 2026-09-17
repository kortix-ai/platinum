# us-east: what is ready, what is not

Status on 2026-09-17, measured on the real boxes (CP VPS + node at Hivelocity OGB1, PlanetScale `prod-us-east`, Wasabi `platinum-prod-us`, Frankfurt as the global database).

**Short answer: not yet.** The software is there and it is fast; the region is one host, one control plane, one template, with no warm pool and an unconfigured secret keyring. Nothing below is unknown — each line is something that was run or measured.

## Ready

| | evidence |
|---|---|
| **Latency beats EU on every route** | create 865 ms vs 1586, start 502 vs 1586, stop 450 vs 1097, fork 403 vs 870, delete 230 vs 559, GET 55 vs 179, exec 16 vs 34 (p50 of 5 warmed runs) |
| **Regional database split works** | 111 tables, both migration lanes applied, app role writes only regional tables, global copies REVOKEd; zero `permission denied` in normal operation |
| **Replication is healthy** | `platinum_global_replication_lag_bytes` in the hundreds, worker up, subscription `pt_us_east` current |
| **Money settles exactly once** | flush, uptime sampler and request meter write `billing_settlement_outbox`; the shipper applies them in the global database under `billing_settlement_claims`; drained to 0 after every drill |
| **Audit survives the distance** | lifecycle audits commit locally and ship globally; `sandbox.create/stop/start/delete` rows verified present in Frankfurt |
| **A Frankfurt outage does not slow this region** | with the global database firewalled off: create 920 ms, stop 496, start 508, delete 309, exec 63, GET 46 — against 50.1 s / 5.1 / 5.3 / 5.6 before the breaker and audit outbox |
| **Health is observable** | replication lag, both outbox backlogs, circuit state and refusals on `/metrics`; the scrape answers during an outage (2 s cap on its one global read) |
| **The rig database is closed** | local Postgres bound to localhost; nothing off-box used it |

## Not ready

1. **One host, one control plane.** `aec_hosts_total 1`. A node failure is a regional outage; a CP failure is a regional outage. Production needs at least two of each, and the placement/drain paths need to be exercised with more than one host in-region.
2. **No warm pool.** Every US create is a cold boot, so US users pay ~550 ms of guest boot that EU users with a warm snapshot do not. The seed baker correctly refuses to bake templates that are not resident here; the pool follows from item 3.
3. **One template is replicated.** The templates customers actually use must be replicated into `platinum-prod-us` (and their pools baked) before anyone is routed here.
4. **The org-secret keyring is unset.** `PT_SECRETS_ACTIVE_KID` is absent, so `/v1/secrets/*` and sealed host leases answer 503 (the host retries ~155 times an hour, harmlessly). This is deliberate rather than half-configured: the ciphertext lives in the **global** `org_secret_versions`, so a regional control plane must carry the **same** keyring as the home region. A different key here would write secrets the home region cannot read.
5. **No private network.** The Hivelocity VLAN still passes no frames between the CP VPS and the node, so CP↔node traffic uses public addresses. The cutover (node `PT_INTERNAL_IP`, vsock cert SAN, edge database route) is written and waiting on their side.
6. **The multi-region code is not merged.** It lives on `us-east/integration` as a stack of pull requests. Production runs `main`.
7. **Host-pinned templates cannot be registered from a regional control plane.** `templates.host_id` has a foreign key to the regional `hosts` table while the catalogue is global. Unpinned templates (CAS + `template_regions`) are unaffected; see `docs/multi-region-db.md`.

## What a launch checklist looks like from here

1. Merge the stack, roll EU, confirm no regression there (EU gains the same guest-boot and resume fixes).
2. Add a second node and a second control plane in us-east; re-run the drills with two of each.
3. Replicate the production templates, bake their pools in-region, and re-measure create from the pool.
4. Ship the home region's secret keyring to the regional control plane, then re-enable `/v1/secrets/*`.
5. Finish the private VLAN and move CP↔node and database traffic off public addresses.
6. Point monitoring at the new gauges with the thresholds in `docs/multi-region-db.md`.

## How to re-run the evidence

- Routes: `bash /root/pt-routes-us.sh` on the CP (medians of at least three; one run straight after a deploy reads cold).
- Cold-boot breakdown: `bash /root/pt-guest-probe.sh N`, then the host agent's `[perf]` lines.
- Home-region outage: the drill drops outbound 5432 to the global database's addresses on the CP, exercises the sandbox path, a route that must write globally, and `/metrics`, then restores the firewall.
