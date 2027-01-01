# Fleet and purchase plan (as of 2026-11-04)

The current prod fleet, what to buy next and why, and every open item from the 2026-11-02/03 capacity work. Update this file when a host is bought, onboarded or retired.

## Prod fleet today (8 hosts)

| Region / pool | Hosts | Vendor, location | SKU / CPU | Per host | Cost per host |
|---|---|---|---|---|---|
| eu-west `general` | 5 | Scaleway Elastic Metal, **Amsterdam AMS-2 (`nl-ams-2`)**, IPs `51.158.248.121/.122/.124/.125/.126` | EM-I520E-NVMe, AMD EPYC 8434P 48c (Siena, family `amd-siena-eu-west`) | 240 vCPU, 384 GB, 2×3.84 TB NVMe | list EUR 569.99/month + 569.99 setup; one host records EUR 0.83/h (~606), the other four record nothing. Check the invoice. |
| eu-west `general` | 1 (node-7, 2026-11-04) | Scaleway Elastic Metal, `nl-ams-2`, `51.158.248.138`, private `172.16.4.14`, server `1c1f287b-8eab-4d31-9a7c-cbabcfdb7cf6`, host `host_3V62TN4D1X5QXRK6DV9J344972` | EM-I620E-NVMe, AMD EPYC 8534P 64c (Siena, `amd-siena-eu-west`), Dell PowerEdge C6615 | 320 vCPU, 566 GB, 2×3.84 TB NVMe (6.9 TB `pt-data`) | EUR 679.99/month + 679.99 setup, monthly |
| eu-west `fast` | 1 | Redfox Cloud (AS212853), `45.81.254.124`, hostname `rfc-i22` | AMD Ryzen 9 9950X 16c (Zen 5 desktop), custom 186 GB | 80 vCPU, 186 GB, 1.7 TB | not recorded; Redfox's public 9950X tops out at 128 GB (EUR 218.99). Custom build, probably on the CI-runner org owner's account. |
| us-east `general` | 1 | Hivelocity | 32 cores | 160 vCPU, 512 GB, 7.5 TB | not recorded |

Totals: 352 physical cores, 1,760 sellable vCPU, ~3.2 TB RAM, ~51 TB NVMe. eu-west placeable supply after node-7 (capacity plan 2026-11-04 03:41 UTC): general 1,520 vCPU / 3,188 GB, fast 80 vCPU / 326 GB, total 1,600 vCPU / 3,514 GB; `hosts_to_buy` general = 0. The control plane (`pt-cp`, `51.158.243.127`) is in Amsterdam too.

`eu-west` lists the datacenter codes `eu-west`, `fr-par`, `nl-ams` (`apps/api/src/regionsDefault.ts`); the prod cluster is `nl-ams` (Scaleway AMS-2). Paris (`fr-par`) was the old EU dev box.

## Bought 2026-11-04: node-7 (EM-I620E-NVMe, `nl-ams-2`)

- Ordered 01:08 UTC by an agent with Marko's approval, into the prod project `fb547a3d-7fd0-43a3-9180-092c502060c9`; it was the last unit in `nl-ams-2` (a second order answered "Server stock is empty").
- Schedulable 03:40 UTC. The full procedure and its pitfalls: `references/scaleway-host-onboarding.md`.
- Stock on 2026-11-04: EM-I520E empty in all 9 zones; EM-I620E empty in `nl-ams-2` after the order. `fr-par-2` reported `low` but every order answered `400 No server available`. The stock feed lags reality.
- **80 stray orders, 2026-11-04.** An agent retried the approved `fr-par-2` EM-I620E order (hash `f75846c5c904`) every 5 min. Each `400 No server available` still created a server named `pt-host-fr-par-2` in `delivering` in the prod project: 80 by 07:26 UTC, when Scaleway's quota (80/80) stopped it. The API cannot delete them. Nothing bills while `delivering` (November consumption at 13:15 UTC showed only node-7), but Scaleway may deliver and bill them when stock arrives (EUR 679.99/month + 679.99 setup each). Scaleway support ticket #1632730 (opened 2026-11-04 13:4x UTC, console, asks to cancel all 80; Marko: no Paris box). `cm.ts` now refuses to re-order while one waits (hard rule 6).
- Org caps after node-7 (`limits.org_overrides`, share `limits.org_max_fleet_share_pct` = 55): Kortix 864 vCPU / 1,920 GB, Kortix Dev 224 / 512 GB, the CI-runner org 160 / 480 GB, one external org 32 / 96 GB. Sum 1,280 vCPU / 3,008 GB against supply 1,600 / 3,514: about one host of slack. Rollback of the 11-04 changes: share 40, the CI-runner org 384 / 1,048,576 MB, unset the other three.
- 14-day eu-west RAM demand (2026-11-04): p50 632, p95 1,381, p99 1,980, peak 2,824 GB; vCPU peak 1,010.
- `cm.ts` scanned 5 Scaleway zones and missed `nl-ams-2` (fixed 2026-11-04: every zone that lists Elastic Metal offers: fr-par-1/2, nl-ams-1/2, pl-waw-2/3).
- node-7 took real work only at 04:50 UTC, after the host and guest kernel were moved to 6.8.0-88 (see the runbook, step 7). Proof: a prod Kortix session migrated onto it ran a shell command through the agent.

## Earlier plan (2026-11-03): 1× Scaleway EM-I620E-NVMe in `nl-ams-1` (superseded by node-7) (decided 2026-11-03, NOT ordered yet)

- **What:** EM-I620E-NVMe, AMD EPYC 8534P 64c (Siena, same family as the fleet, so stopped sandboxes resume and migrate across), 576 GB DDR5, 2×3.84 TB NVMe. EUR 679.99/month + EUR 679.99 setup (one month), monthly billing, about EUR 22.40/day.
- **Why this SKU:** EUR 2.12/slot against 2.37 for our EM-I520E (11% cheaper per slot, 20% cheaper per GB RAM); EM-I520E is out of stock in every zone on 2026-11-03.
- **Why `nl-ams-1`:** the fleet is in `nl-ams-2`, where EM-I620E is out of stock. `nl-ams-1` is the same Amsterdam region (regional Private Network, ~1 ms). Stock on 2026-11-03: `nl-ams-1` low, `fr-par-2` low, every other zone empty.
- **Account:** the Scaleway project that owns the 5 prod hosts. The SCW key in `apps/api/.env.dev`/`.env.staging` belongs to project `platinum-dev`; never order prod hardware with it.
- **Capacity effect:** eu-west general allocatable RAM 2,452 → 3,186 GB (+30%), vCPU 1,200 → 1,520. Against the plan's need with the new org caps (~1,900 GB worst-case peak × 1.25 + one host ≈ 2,865 GB): +11% margin. A second I620E (+37% total) waits for the capacity plan's buy alert.
- **Steps when approved:** order in the Scaleway console (Elastic Metal → EM-I620E-NVMe → `nl-ams-1` → monthly → Ubuntu 24.04 → attach the prod Private Network), or `bun infra/compute-market/cm.ts order scaleway EM-I620E-NVME:monthly@nl-ams-1 --scw-project <prod project>` (dry run first; a real order needs `--real --approve <hash>`). Then `onboard-hint`: admin "add host · mint bootstrap token" → `infra/scripts/host-install.sh` → check the host registers in pool `general`, family `amd-siena-eu-west`, and the capacity plan's eu-west buy count drops.

### Standing instruction (Marko, 2026-11-03)

- **Buy in `nl-ams-2` whenever EM-I620E-NVMe is in stock there** ("if it's available there feel free go buy there more"); that is the fleet's own zone. On 2026-11-03 02:10 UTC it was sold out in `nl-ams-2`, low in `nl-ams-1` and `fr-par-2`.
- Check stock: `GET https://api.scaleway.com/baremetal/v1/zones/nl-ams-2/offers?subscription_period=monthly` (any valid `X-Auth-Token`), field `stock` on `EM-I620E-NVME` (`empty` / `low` / `available`).
- **The stored key can order into prod (corrected 2026-11-03).** `SCW_*` in `apps/api/.env.staging` / `.env.dev` is a USER key whose *default* project is `platinum-dev`, but its IAM scope covers 7 projects, including the prod project (the one holding `node-1`…`node-6` and `L2-Cache-01/02` in `nl-ams-2`). A create in the prod project with an invalid offer id answered `404 Offer not found`, not `403`: the permission check passed, nothing was created. Read the prod project id from `GET /baremetal/v1/zones/nl-ams-2/servers` (the project of `node-1`); never hard-code it. Lesson: test a key's reach, do not infer it from its default project.
- How many: 1 now; the second when the capacity plan's eu-west buy count says so.

### Everything the Scaleway key sees (2026-11-03, list prices, billing mode from the offer catalog)

| Project | Servers | ~EUR/month |
|---|---|---|
| prod (`fb547a3d…`) | 5× EM-I520E (`node-*`, monthly, EUR 570 each) + 2× EM-B320E L2 caches (EUR 150 each), all `nl-ams-2` | ~3,150 |
| `platinum-dev` (`98514f7c…`) | **EM-I620E `sharingan-research` in `nl-ams-2`, HOURLY (~1,360)**, EM-I420E `sharingan-arena` `nl-ams-1` hourly (~900), 3 small dev boxes | ~2,580 |
| `7ac92d5e…` | EM-I120E `pt-bench-epyc8` + 2× EM-I420E `pt-load-h3/h4` (load tests, 2026-10-27), all hourly, `fr-par-1` | ~2,070 |
| `1adcaad3…` / `6a1011c6…` / `60c11c5f…` | personal/agent boxes (`allen-metal`, `em-trusting-jang`, `agent1-host`×2, `ganymede`) | ~760 |

- Total ~EUR 8,560/month; prod is ~37% of it.
- Hourly billing on big boxes costs ~2× monthly (EM-I620E hourly ~EUR 1,360 vs EUR 680 monthly).
- **Hourly → monthly:** Scaleway lets an Elastic Metal server switch from hourly to monthly billing once, in the console (state `migrating` for a few minutes). It is one-way, and a commitment fee is due at once, redeemable after 12 months as a voucher (https://www.scaleway.com/en/docs/elastic-metal/how-to/change-billing-period). So an hourly box is not stuck at ~2× price: switched, it costs the same as a new monthly one.
- **Before buying:** `sharingan-research` is already an EM-I620E in the fleet's own zone (`nl-ams-2`). If its owner no longer needs it, moving it into the prod project (or reinstalling it as a Platinum host) gives the planned capacity with no purchase and no stock risk. Ask its owner first; do not touch it.
- Load-test and bench boxes (`pt-load-h3/h4`, `pt-bench-epyc8`, ~EUR 2,070/month hourly) are worth a check with their owners.

### Idle / waste audit (2026-11-03 02:30 UTC)

Usage evidence per Scaleway server (prod/dev host tables via DB and admin API, cache-node heartbeats, open ports, `x-pt-edge-verdict` header = a Platinum host edge, GitHub environment vars and last deployments, repo references). Nothing was changed or deleted.

| Server(s) | What it is | Evidence of use | Est. cost | Verdict |
|---|---|---|---|---|
| `node-1/2-replacement/4/5/6` (prod) | eu-west general hosts | 17-33 running sandboxes each, 8k-22k creates/7d | ~2,850/mo | in use |
| `L2-Cache-01/02` (prod) | L2 cache nodes | heartbeats 2-4 s | ~300/mo | in use |
| Redfox `rfc-i22` | `fast` pool, Kortix CI runners | 18k creates/7d, 52-77% CPU | unknown | in use |
| `platinum-dev-h1`, `platinum-dev-h2`, `platinum-dev-h3` | Platinum Development hosts | 190-430 creates/hour on dev | ~320/mo | in use |
| `pt-bench-epyc8` + `pt-bench-cp` | giga bench lane twin + CP | CP up; owner budget ~300/mo | ~270/mo + CP | keep (budgeted) |
| **`agent1-host`, `agent1-host-2` + `agent1-cp`** | "Agent-1" Platinum environment | **last GitHub deployment 2026-08-13**; no repo references | ~460/mo hourly + CP | **likely abandoned: confirm owner, then delete** |
| **`pt-load-h3`, `pt-load-h4` + `pt-load-cp`** | giga load lane (`research_notes/autoeng-loop/load-lane.md`: "check before keeping it past the load campaign") | edge up, CP up; lane doc budget ~572/mo, actual 2× EM-I420E hourly | ~1,800/mo hourly + CP | **ask whether the load campaign is over** |
| **`sharingan-research` (EM-I620E, `nl-ams-2`)** | unknown, `platinum-dev` project | no open ports, no repo references, created 2026-10-28 | ~1,360/mo hourly | **ask owner; if done, reuse as a prod host instead of buying** |
| **`sharingan-arena` (EM-I420E, `nl-ams-1`)** | unknown (Caddy on 80/443) | no repo references | ~900/mo hourly | **ask owner** |
| `allen-metal`, `em-trusting-jang` | Allen's projects, Platinum edge | no registration in prod/dev/staging | ~270/mo | ask Allen |
| `ganymede` (EM-A116X) | unknown | SSH only, created 2026-05-07 | ~28/mo | ask |
| Instances: `scw-clever-torvalds` (BASIC3, 2026-05-13, default name), `kev-serve-par1` (L4 GPU, stopped: volumes still bill), `self-host-tester-box`, `mc-relay-ams1`, `platinum-ci-controller`, the CI-runner app instance, `kdrive-1`, `platinum-cp`, `platinum-staging-cp` | various | instance price API returned 0, not priced | — | `scw-clever-torvalds` and stopped `kev-serve-par1` are cleanup candidates; the rest are named services |

- **Deleted 2026-11-03 13:35 UTC (Marko approved "Agent-1 env"):** Elastic Metal `agent1-host` (EM-B130E-NVMe-64G, fr-par-2), VM `agent1-cp` (STANDARD3-X4C-16G) with its SBS volume and flexible IP `51.159.141.137`. All via the Scaleway API; each lookup now answers 404.
- **Not deleted: `agent1-host-2`** (EM-B130E-NVMe-64G, fr-par-2, ~EUR 230/month hourly). The API refused: "Server is protected" (deletion protection on, set by someone on purpose). It is now a lone host with no control plane. Remove the protection in the console and delete it only after its owner confirms.
- **Deleted 2026-11-03 14:10 UTC:** VM `kev-serve-par1` (L4-1-24G GPU, fr-par-1, JevCraft, stopped since 2026-10-10; the work runs on Modal) with its 100 GB SBS volume and flexible IP `78.232.55.207`. Each lookup now answers 404.
- **Keep `scw-clever-torvalds`** (BASIC3-X4C-8G, fr-par-2, `151.115.144.133`): it is the Platinum **dev control plane** (`Development` CP_HOSTS `dev-cp`, `/health` ok). The default name hides that; it is not idle.
- **Renamed 2026-11-03 14:13 UTC** (Scaleway names only; IPs, ids and OS hostnames unchanged):

  | Old name | New name | What it is |
  |---|---|---|
  | `scw-clever-torvalds` | `platinum-dev-cp` | Platinum dev control plane, `151.115.144.133` |
  | `em-hungry-lewin` | `platinum-dev-h1` | dev sandbox host, `62.210.94.136` |
  | `platinum-dev-marko-20260725` | `platinum-dev-h2` | dev sandbox host, `51.159.221.6` |
  | `platinum-dev-h3-20261017` | `platinum-dev-h3` | dev sandbox host, `51.159.110.159` |
  | `platinum-cp` | `platinum-prod-cp-eu` | Platinum prod EU control plane, `51.158.243.127` |

  Prod hosts keep `node-N` and `L2-Cache-0N`: code comments and incident notes use those names. Naming rule for new servers: `platinum-<env>-<role><n>` (`h` = sandbox host, `cp` = control plane), tags `platinum`, `<env>`, `<role>`.
- The GitHub environment `Agent-1` (CP_HOSTS, HOSTS) still exists and points at the deleted machines; delete it with the environment owner's OK.
- Staging (`platinum-staging-cp`) has **zero hosts** registered; promotions still pass because staging smoke does not need placement.
- Candidate savings if the bold rows are confirmed idle: ~EUR 4,500/month (Agent-1 ~460, load lane ~1,800, sharingan ×2 ~2,260), plus their CP instances.

## Later buys

- **us-east second host:** us-east is one host (no failover); the plan says buy 1. Demand is small (7-day peak ~85 GB), so a small box covers it. Best US value on 2026-11-03: OVH US `24sys052-us` (2× Xeon Silver 4214, 192 GB, EUR 204/month) but it is 2019 Cascade Lake at ~0.65 of our per-core speed; prefer a Zen 3+ part if one is in stock.
- **Premium "fast" tier (optional):** OVH SCALE-a6 (EPYC 9655, Zen 5, 96c, 512 GB, EUR 2,016/month) or SCALE-a7 in Vint Hill. ~1.35-1.5× the cost per compute of EM-I620E and a different CPU family, so only as a separate pool priced higher.
- **Watchlist (better than the baseline, out of stock):** OVH RISE-9 (EUR 1.82/slot), Hetzner AX162-2-LTD (EUR 1.97/slot). `cm.ts watch` alerts when either returns.

## What not to buy, and why

- **Hetzner standard dedicated:** EUR 3.06-6.66/slot (RAM above 128 GB costs ~EUR 2.40/GB-month). AX162-3 = EUR 1,599 + 799 setup = EUR 6.66/slot, 181% above baseline. Different CPU family (Genoa/Turin).
- **Hetzner Server Auction:** no box beats the baseline. The cheap 256 GB boxes are 6-core E5-1650V3 (2014): CPU-bound at ~30 slots, EUR 4.39-11/slot.
- **Hetzner Cloud VMs (CCX/CPX/CX):** ~3.5-4× bare metal per GB RAM (CCX63: 48 threads, 192 GB, EUR 853.99/month), and Hetzner Cloud reportedly exposes no nested KVM, which Platinum's microVMs need. Unverified with Hetzner; a CCX13 `/dev/kvm` check settles it.
- Full comparison: `research/hosting/hetzner-dedicated-evaluation-2026-11.md` and `cm.ts deals`.

## Open items

1. Scaleway invoice: recorded EUR 0.83/h does not match list (EUR 569.99/month = 0.78/h, or 1.562/h hourly). Record the real price per host (`hosts.price_per_hour_cents`, `provider`, `provider_sku` are blank on most hosts).
2. Prod Scaleway access: the stored user key reaches the prod project (see above). A dedicated IAM application key scoped to the prod project (Elastic Metal only) would be cleaner than a personal user key.
3. Hetzner: no GDPR data processing agreement signed; Robot showed a password change on 2026-11-03 02:13 CET to confirm; Robot webservice user (`HETZNER_ROBOT_WS_USER/PASSWORD`) needed for test orders.
4. OVH EU/US: API application keys needed for `order` (console logins are in `infra/vendors/.env.vendors`).
5. Redfox `fast` host: price and account owner unknown; `family` blank in `hosts`; 7 `failed-start` rows from 2026-10-20 to clean up; `ptxp/CONTEXT.md` says it "cannot be rolled", which is stale (it runs the current build).
6. `cm.ts order scaleway` builds the create call only (offer, name, project, tags). It does not yet send the OS install (Ubuntu 24.04, SSH key ids) or attach the prod Private Network; the dry run on 2026-11-03 (`EM-I620E-NVME:monthly@nl-ams-1`) showed it. Use the console path, or add both before the first CLI order.
7. Abuse controls before any Hetzner host: their terms ban scanning other networks; Platinum's egress guard counts packets only by default.
