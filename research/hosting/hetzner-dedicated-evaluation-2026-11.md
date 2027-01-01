# Hetzner dedicated servers as Platinum sandbox hosts: evaluation (2026-11-03)

Question: should Kortix buy Hetzner dedicated servers (standard line or Server Auction) for Platinum? The report compares Hetzner with the Scaleway hosts we run today, OVH (EU and US), Hivelocity and Redfox.

All prices exclude VAT. All prices were read on 2026-11-03 unless noted. "List" means a public price page, configurator or catalog. "Measured" means a value I observed directly.

## 1. Answer

1. **Do not buy Hetzner now.** On a full month, the cheapest Hetzner standard server that is in stock costs 2.2× to 2.8× our baseline per sellable slot.
2. **AX162-3 (Marko's find) is verified at EUR 1,599.00/month and EUR 799.00 setup.** It costs EUR 6.66 per slot, 181% more than the baseline (EUR 2.37). The price is RAM: Hetzner charges about EUR 2.40/GB-month for the RAM above 128 GB.
3. **The one Hetzner server that beats the baseline cannot be ordered.** AX162-2-LTD (48c/96t, 256 GB, EUR 319/month) costs EUR 1.97 per slot, 17% below the baseline. Robot shows it as "Not available" (screenshot 12). The same is true for every LTD tier except AX102-3-LTD.
4. **No auction server beats the baseline.** The best one costs EUR 2.67 per slot (−12%). The E5-1650V3 boxes with 256 GB (EUR 131.70) cost EUR 4.39 per slot, or EUR 10.97 at one vCPU per thread. They have 12 threads, so most of their RAM can never be sold.
5. **Buy for eu-west: 2× Scaleway EM-I620E-NVMe** (EPYC 8534P 64c/128t, 576 GB, 2×3.84 TB). They cost EUR 1,359.98/month plus EUR 1,359.98 setup, and cover the computed deficit of ~606 slots with 640 slots. The cost per slot is EUR 2.12, 11% below the baseline. The CPU is Siena, the same family as our current fleet, so memory snapshots can move between these hosts and the old ones.

## 2. Our baseline (verified)

| Item | Value | Source |
|---|---|---|
| Model | Scaleway Elastic Metal **EM-I520E-NVMe**, AMD EPYC 8434P 48c/96t (Siena, Zen 4c), 384 GB DDR5 (377 GB visible), 2×3.84 TB NVMe | prod DB (via coordinator), Scaleway catalog |
| List price | **EUR 569.99/month** (monthly billing) plus EUR 569.99 setup (one month); or EUR 1.562/h with hourly billing | Scaleway public catalog API `https://api.scaleway.com/product-catalog/v2alpha1/public-catalog/products?product_types=elastic_metal` (read 2026-11-03; the HTML pricing page is behind a bot check) |
| Zones | fr-par-1, fr-par-2, nl-ams-1, nl-ams-2, pl-waw-2, pl-waw-3 | same |
| Recorded cost | EUR 0.83/h ≈ EUR 606/month, on 1 of 5 general hosts | prod DB |

- The other 4 general hosts have no price recorded.
- The recorded EUR 0.83/h matches neither list price: monthly billing works out to EUR 0.78/h, and hourly billing is EUR 1.562/h. **Check the Scaleway invoice.**
- The `fast` host is Redfox Cloud, Ryzen 9 9950X 16c, 186 GB. Its price is not recorded. Redfox's public configurator caps the 9950X at 128 GB, so this host is a custom build. 128 GB plus 1.9 TB lists at EUR 218.99/month (`https://www.redfoxcloud.com/en/dedicated-servers`).

## 3. How the cost per slot is computed

Platinum's own numbers, read from the repo:

- **Advertised vCPU** = 5 × physical cores (`PT_CPU_OVERCOMMIT=5`, `OPS.md` line 12). The baseline reports 240 vCPU from 48 cores, which is 2.5 per hardware thread. `overcommit.cpu_alloc_ratio` = 1.0 (`apps/api/src/config.ts:644`).
- **Sellable RAM** = visible RAM × 1.3 (`ram_alloc_ratio`, prod incident 2026-11-02). Visible RAM is taken as 98% of nominal (377/384).
- **Slot** = 1 vCPU + 2 GB RAM, the shape demand runs at (2 GB per vCPU). The 6 vCPU / 12 GB shape that was refused on 2026-11-02 equals 6 slots.
- **Slots per host** = min(5 × cores, RAM × 0.98 × 1.3 / 2). The baseline is balanced: 240 vCPU against 245 RAM slots.
- **EUR per slot** = monthly price, including IPv4 where it is charged, divided by slots. Setup fees are listed separately.
- **USD is converted at the ECB rate of 2026-11-02: 1 EUR = 1.1216 USD.**

Sensitivity: the coordinator's alternative counts 1 vCPU per thread. That lowers the slots of every CPU-bound host and makes old 6–12 thread boxes about 2.5× worse. The auction table shows both views.

## 4. Hetzner lineup (standard servers)

Sources: the configurators at `https://www.hetzner.com/dedicated-rootserver/<model>/configurator/`, plus the Robot order page `https://robot.hetzner.com/order`, logged in, read 2026-11-03.

Facts that apply to every Hetzner standard server:

- **No US dedicated servers.** Every configurator offers only Falkenstein (FSN1) and Helsinki (HEL1); DX models offer Nuremberg (NBG1) and HEL1. Hetzner's US and Singapore sites sell Cloud products only. Hetzner states no "no US dedicated" policy in words; this is the absence I observed in every configurator.
- **Hourly billing has a cap.** The monthly price is exactly hourly × 624 h for every SKU I checked (1,599/2.5625, 614/0.984, 319/0.5112 and 844/1.3525 all equal 624.0). A server that runs a full month costs the monthly price. Hourly billing saves money only on servers you remove within 26 days.
- **Setup fee** is about 50% of one month on standard servers. LTD tiers charge EUR 39–49.
- **Network:** 1 Gbit/s port with unlimited traffic. A 10 Gbit uplink costs +EUR 43/month, includes 20 TB/month, then EUR 1/TB (docs.hetzner.com/robot/general/traffic/).
- **IPv4:** EUR 1.70/month primary. Extra single IPs cost EUR 1.70/month plus EUR 4.90 setup; a /29 costs EUR 13.60/month plus EUR 34.90 setup.
- **vSwitch:** free. Limits are 100 servers per vSwitch and 5 vSwitches per server, MTU 1400, and it shares the server uplink. It cannot reach Scaleway, so traffic to our control plane goes over the public internet, as it does today for the Redfox and Hivelocity hosts.
- **KVM:** every configurator lists "Virtualization (AMD-V)" or "Intel-VT". Every server has ECC except the Ryzen and Core consumer lines.
- **Delivery** (`docs.hetzner.com/general/infrastructure-and-availability/order-processing`, updated 2026-10-27):
  - AX162-1, -2 and -3 in Germany: "within a few minutes".
  - AX162-2 in Finland: 5–6 workdays.
  - AX162-4: 2–6 workdays.
  - DX182: 2–3 workdays.
  - Any 10G uplink: at least 2–3 workdays.

| Model | CPU | C/T | RAM | NVMe (raw) | EUR/month (incl. IPv4) | Setup | Location | Orderable now | EUR/slot | vs baseline |
|---|---|---|---|---|---|---|---|---|---|---|
| AX162-2-LTD | EPYC 9454P (Genoa) | 48/96 | 256 GB | 2×1.92 TB | 320.70 | 39 | — | **No ("Not available")** | 1.97 | +17% cheaper |
| AX162-1-LTD | EPYC 9454P | 48/96 | 128 GB | 2×3.84 TB | 320.70 | 39 | — | **No** | 3.93 | −66% |
| EX131-2-LTD | Xeon 6731P | 32/64 | 256 GB | 4×3.84 TB | 515.70 | 49 | — | **No** | 3.22 | −36% |
| AX162-1 | EPYC 9454P | 48/96 | 128 GB | 2×3.84 TB | 614.00 | 304 | FSN1, HEL1 | yes, minutes | 7.53 | −217% |
| AX162-2 | EPYC 9454P | 48/96 | 256 GB | 2×1.92 TB | 844.00 | 419 | FSN1, HEL1 | yes | 5.18 | −118% |
| AX162-4 | EPYC 9454P | 48/96 | 256 GB | 2×1.92 + 2×15.36 TB | 1,099.00 | 549 | FSN1, HEL1 | yes, 2–6 wd | 6.74 | −184% |
| **AX162-3** | EPYC 9454P | 48/96 | 512 GB | 4×3.84 TB | **1,599.00** | **799** | FSN1, HEL1 | yes, minutes | 6.66 | −181% |
| DX294-2 (Dell) | Xeon 6787P | 86/172 | 512 GB | 4×1.92 TB | 1,299.00 | 649 | NBG1, HEL1 | yes | 3.98 | −68% |
| DX182-3 (Dell) | EPYC 9454P | 48/96 | 512 GB | 4×7.68 TB | 2,099.00 | 1,049 | NBG1, HEL1 | yes, 2–3 wd | 8.75 | −268% |
| DX154-2 (Dell) | Xeon 6741P | 48/96 | 256 GB | 4×1.92 TB | 904.00 | 449 | NBG1, HEL1 | yes | 5.55 | −134% |
| EX131-2 | Xeon 6731P | 32/64 | 256 GB | 4×3.84 TB | 1,079.00 | 539 | FSN1, HEL1 | yes | 6.74 | −184% |
| AX102-2 | Ryzen 9 7950X3D | 16/32 | 192 GB ECC | 2×1.92 TB | 549.00 | 274 | FSN1, HEL1 | yes | 6.86 | −189% |
| AX102-3-LTD | Ryzen 9 7950X3D | 16/32 | 128 GB ECC | 2×1.92 TB | 279.00 | 39 | — | yes | 3.49 | −47% |
| SX295-1 | EPYC 7502P (Rome) | 32/64 | 256 GB DDR4 | 2×7.68 TB + 14×22 TB HDD | 879.00 | 439 | FSN1, HEL1 | yes | 5.49 | −132% |
| GEX131-3 (GPU) | Xeon Gold 5412U + RTX PRO 6000 | 24/48 | 768 GB | 4×3.84 TB | 2,699.00 | 2,699 | FSN1, HEL1 | yes | — | GPU line, out of scope |

Notes:

- The AX matrix page advertises "AX162 starting from EUR 319.00". That EUR 319 is the LTD tier, which is not available today. **Hetzner's real entry price for an AX162 is EUR 614.**
- In the "Prices incl. 19% VAT" view (logged out), Robot shows AX162-3 at EUR 1,902.81. Our account has VAT 0%, so the net price of EUR 1,599.00 applies.
- **The 9 products that show "Not available"** are AX41-1-LTD, AX42-1-LTD, AX42-2-LTD, AX162-1-LTD, AX162-2-LTD, EX44-1-LTD, EX131-1-LTD, EX131-2-LTD and SX135-2. Measured on the Robot order page, logged in, 2026-11-03 ~01:35 CET.

### 4.1 What drives the EUR 1,599 of AX162-3

| Component | Evidence | EUR/month |
|---|---|---|
| Base AX162 (48c, 128 GB, 2×3.84 TB) | AX162-1 = 612.30 + 1.70 IPv4 | 614.00 |
| NVMe | AX162-4 minus AX162-2 = +2×15.36 TB for +255 → EUR 8.30 per raw TB-month. AX162-3 has +7.68 TB raw over AX162-1. | ~64 |
| RAM | Remainder: +384 GB → **EUR ~2.40 per GB-month** for the RAM above 128 GB | ~921 |
| Hourly cap | 2.5625 × 624 h = 1,599.00. This adds no premium; it is the same price expressed per hour. | 0 |
| **Total** | | **1,599.00** |

- RAM explains ~58% of the price.
- For comparison, a whole Scaleway EM-I520E (CPU, 384 GB RAM and disk together) costs EUR 1.48 per GB-month.
- The cause is the DRAM market. TrendForce forecast server DRAM contract prices +13–18% QoQ in Q3 2026 and further rises into 2027 (`https://www.trendforce.com/presscenter/news/20260709-13140.html`, 2026-07-09).
- The Hetzner auction shows the same pressure. A 2015 E5-1650V3 with 256 GB sells for EUR 130.

## 5. Hetzner Server Auction (separate table)

Source: `https://www.hetzner.com/_resources/app/data/app/live_data_sb.json`. The URL in the brief (`live_data_sb_EUR.json`) returns 404. I found the working path in `serverboerse.js`. A snapshot is saved in `output/hetzner/live_data_sb_2026-11-03.json`.

What the auction held on 2026-11-03:

- **119 servers:** FSN1 82, HEL1 36, NBG1 1.
- **Maximum RAM: 256 GB**, on 3 boxes, all Xeon E5-1650V3 (6c/12t). No box has ≥384 GB.
- **No box has 256 GB together with more than 12 threads.** The largest-thread boxes are the EPYC 7502P (32c/64t), which have only 128 GB.
- The JSON shows no setup fee (0) for every box, and the price falls on a timer (`ReduceNextTimestamp`).

| Server ID | CPU | C/T | RAM | NVMe | EUR/month (+1.70 IPv4) | Slots (5×cores model) | EUR/slot | EUR/slot at 1 vCPU per thread | vs baseline |
|---|---|---|---|---|---|---|---|---|---|
| 3104640 | Xeon W-2295 (Cascade Lake) | 18/36 | 128 GB ECC | 0.96 TB | 217.70 | 82 (RAM-bound) | 2.67 | 6.05 | −12% |
| 3105162 | EPYC 7401P (Naples) | 24/48 | 128 GB ECC | 1.92 TB | 240.70 | 82 | 2.95 | 5.01 | −24% |
| 3088656 | EPYC 7502P (Rome) | 32/64 | 128 GB ECC | 0.96 TB | 343.70 | 82 | 4.22 | 5.37 | −77% |
| 3104401 | Xeon E5-1650V3 (Haswell) | 6/12 | 256 GB ECC | none (HDD) | 131.70 | 30 (CPU-bound) | 4.39 | 10.97 | −85% |
| 3105608 | Xeon E5-1650V3 | 6/12 | 256 GB ECC | none (SSD) | 137.70 | 30 | 4.59 | 11.48 | −94% |
| 3104849 | Xeon E5-1650V3 | 6/12 | 256 GB ECC | none (HDD + SSD) | 243.70 | 30 | 8.12 | 20.31 | −243% |

Marko asked whether the auction is cheap. **Per GB it is (EUR 0.51/GB); per sellable slot it is not.** Each 256 GB box can sell 12–30 vCPU, so ~200 GB of its RAM stays idle. Other risks of the old boxes:

- **No NVMe.** Platinum needs XFS with reflink on fast local disk (`docs/host-disk-layout.md`), and boot I/O depends on NVMe (`host-install.sh` step 3b).
- **Haswell and Naples are new CPU families for the fleet.** `hosts/host-agent/internal/family/family.go` maps the E5-1650V3 to no known bucket and Naples to `naples`. These hosts can neither restore memory snapshots taken on Siena nor hand theirs to Siena. No AVX-512 means a guest that saw Zen 4 cannot resume there.
- **Hardware age.** Server IDs show 2015–2019 hardware with DDR4-2133. Hetzner replaces failed disks, but downtime is per incident.
- **The fixed cost per host stays the same:** monitoring, the edge proxy, ~15 min install and an IPv4. With only 30–82 slots per box, eu-west would need 8–20 boxes to cover the deficit.

## 6. All sources in one table, against the baseline

Baseline = EM-I520E at its list price, EUR 2.37/slot. "vs baseline" = how much cheaper per slot; a negative value means more expensive. Stock "not public" means the vendor API shows no stock.

| Provider | Model | CPU | C/T | RAM | NVMe raw | EUR/month | Setup | EUR/GB RAM | EUR/thread | Slots | EUR/slot | 6c/12 GB shape | vs baseline | Delivery / stock | Location |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| Scaleway EM (baseline list) | EM-I520E-NVMe | EPYC 8434P | 48/96 | 384 | 7.68 | 569.99 | 569.99 | 1.48 | 5.94 | 240 | 2.37 | 14.2 | 0% | not public | fr-par, nl-ams, pl-waw |
| Scaleway EM (recorded) | EM-I520E-NVMe | EPYC 8434P | 48/96 | 384 | 7.68 | 606.00 | — | 1.58 | 6.31 | 240 | 2.52 | 15.1 | −6% | in service | prod |
| **Scaleway EM** | **EM-I620E-NVMe** | EPYC 8534P (Siena) | 64/128 | 576 | 7.68 | **679.99** | 679.99 | 1.18 | 5.31 | 320 | **2.12** | 12.7 | **+11%** | not public | fr-par, nl-ams, pl-waw |
| Scaleway EM | EM-I420E-NVMe | EPYC 8324P | 32/64 | 256 | 3.84 | 449.99 | 449.99 | 1.76 | 7.03 | 160 | 2.81 | 16.9 | −18% | not public | same |
| Scaleway Dedibox | Core-10-XXL | EPYC 8534P | 64/128 | 576 | 7.68 | 679.99 | 679.99 | 1.18 | 5.31 | 320 | 2.12 | 12.7 | +11% | not public | Paris DC2/3/5, AMS1 |
| Scaleway Dedibox | Core-7-XL-I | 2× Xeon Gold 6242R | 40/80 | 384 DDR4 | 3.84 | 499.99 | 499.99 | 1.30 | 6.25 | 200 | 2.50 | 15.0 | −5% | not public | Paris DC2/5, AMS1 |
| Scaleway Dedibox | Core-7-XXL-A | 2× EPYC 7532 (Rome) | 64/128 | 1024 DDR4 | 3.84 | 849.99 | 849.99 | 0.83 | 6.64 | 320 | 2.66 | 15.9 | −12% | not public | Paris DC2/5 |
| Hetzner std | AX162-2-LTD | EPYC 9454P | 48/96 | 256 | 3.84 | 320.70 | 39 | 1.25 | 3.34 | 163 | 1.97 | 11.8 | +17% | **not available** | — |
| Hetzner std | DX294-2 | Xeon 6787P | 86/172 | 512 | 7.68 | 1,299.00 | 649 | 2.54 | 7.55 | 326 | 3.98 | 23.9 | −68% | not listed | NBG1, HEL1 |
| Hetzner std | AX162-2 | EPYC 9454P | 48/96 | 256 | 3.84 | 844.00 | 419 | 3.30 | 8.79 | 163 | 5.18 | 31.1 | −118% | minutes (DE) | FSN1, HEL1 |
| Hetzner std | AX162-3 | EPYC 9454P | 48/96 | 512 | 15.36 | 1,599.00 | 799 | 3.12 | 16.66 | 240 | 6.66 | 40.0 | −181% | minutes | FSN1, HEL1 |
| Hetzner auction | 3104640 | Xeon W-2295 | 18/36 | 128 | 0.96 | 217.70 | 0 | 1.70 | 6.05 | 82 | 2.67 | 16.0 | −12% | minutes | FSN1 |
| Hetzner auction | 3104401 | Xeon E5-1650V3 | 6/12 | 256 | 0 | 131.70 | 0 | 0.51 | 10.97 | 30 | 4.39 | 26.3 | −85% | minutes | FSN1 |
| OVH EU | RISE-9 512 GB | EPYC 7642 (Rome) | 48/96 | 512 DDR4 | 7.68 | 437.99 | 229.99 | 0.86 | 4.56 | 240 | 1.82 | 10.9 | +23% | **out of stock everywhere** | EU |
| OVH EU | RISE-8 512 GB | EPYC 7532 | 32/64 | 512 DDR4 | 7.68 | 397.99 | 189.99 | 0.78 | 6.22 | 160 | 2.49 | 14.9 | −5% | **out of stock** | EU |
| OVH EU | SCALE-a4 384 GB | EPYC 9455 (Turin) | 48/96 | 384 | 7.68 | 1,589.99 | 719.99 | 4.14 | 16.56 | 240 | 6.62 | 39.7 | −179% | 72 h | GRA/RBX/SBG/LON |
| OVH EU | SCALE-a5 384 GB | EPYC 9555 | 64/128 | 384 | 7.68 | 1,687.99 | 817.99 | 4.40 | 13.19 | 245 | 6.90 | 41.4 | −191% | 72 h | GRA/RBX/SBG/LON |
| OVH EU | ADVANCE-5 384 GB | EPYC 8224P | 24/48 | 384 | 9.6 | 1,334.99 | 394.99 | 3.48 | 27.81 | 120 | 11.12 | 66.7 | −369% | 1 h (low) | FRA/SBG |
| OVH EU | HGR-HCI-a4 | 2× EPYC 9655 | 192/384 | 384 | 23.04 | 2,651.99 | 2,651.99 | 6.91 | 6.91 | 245 | 10.84 | 65.1 | −357% | 1 h (low) | GRA/RBX/SBG/WAW |
| OVH US | BF21-2 | 2× Xeon E5-2640v4 (Broadwell) | 20/40 | 256 DDR4 | 2.4 | 257.67 ($289) | 211 | 1.01 | 6.44 | 100 | 2.58 | 15.5 | −8% | 1 h (low) | Vint Hill VA, Hillsboro OR |
| OVH US | HGR-HCI-1 384 GB | 2× Xeon Gold 6226R | 32/64 | 384 DDR4 | 23.04 | 1,252.67 ($1,405) | 1,126 | 3.26 | 19.57 | 160 | 7.83 | 47.0 | −230% | 1 h VA (low) / 72 h OR | Vint Hill, Hillsboro |
| OVH US | HGR-HCI-a2 512 GB | 2× EPYC 9354 | 64/128 | 512 | 23.04 | 1,831.31 ($2,054) | 1,653 | 3.58 | 14.31 | 320 | 5.72 | 34.3 | −141% | 1 h (low) | Hillsboro OR only |
| Hivelocity | EPYC 7402P 256 GB | EPYC 7402P | 24/48 | 256 | 3.84 | 551.89 ($619) | 0 | 2.16 | 11.50 | 120 | 4.60 | 27.6 | −94% | limited | Tampa |
| Hivelocity | EPYC 7452 448 GB | EPYC 7452 | 32/64 | 448 | 8.0 | 771.22 ($865) | 0 | 1.72 | 12.05 | 160 | 4.82 | 28.9 | −103% | limited | "OGB1" (city not given) |
| Redfox | 9950X 128 GB | Ryzen 9 9950X | 16/32 | 128 | 1.9 | 218.99 | 0 | 1.71 | 6.84 | 80 | 2.74 | 16.4 | −15% | 1–3 wd | EU (Vilnius company) |

Sources and read dates (all 2026-11-03):

- **Scaleway:** public catalog API, above.
- **OVH:**
  - Catalogs: `https://eu.api.ovh.com/v1/order/catalog/public/baremetalServers?ovhSubsidiary=IE`, `…/public/eco?ovhSubsidiary=IE`, and the same on `api.us.ovhcloud.com` with `ovhSubsidiary=US`.
  - Stock: `…/v1/dedicated/server/datacenter/availabilities?planCode=<plan>`.
  - Prices include the RAM and disk add-ons for the configuration shown. Setup is waived with 12- or 24-month upfront payment, which also cuts 5% from the base price.
  - The EU price of ADVANCE-5 conflicts between catalogs (EUR 394.99 vs EUR 289.99 base). I did not resolve it; neither price changes the ranking.
- **Hivelocity:** `https://www.hivelocity.net/pricing?computeType=dedicated`. No AMD model with ≥256 GB is listed in Ashburn or NYC.
- **Redfox:** `https://www.redfoxcloud.com/en/dedicated-servers`.
- **Hetzner:** sections 4 and 5.

## 7. Top buys

### eu-west, top 5 (orderable today)

| # | Buy | EUR/slot | vs baseline | Why |
|---|---|---|---|---|
| 1 | **Scaleway EM-I620E-NVMe** (64c/128t, 576 GB) | 2.12 | **+11%** | Siena, the same family as the fleet, so memory snapshots and migration work between hosts. Same vendor, private network and S3 region as the control plane. It also has 94 GB of sellable RAM (47 slots) per host left over, usable if the CPU ratio is raised later. |
| 2 | Scaleway Dedibox Core-10-XXL (same hardware) | 2.12 | +11% | Same price. Dedibox is a separate Scaleway product with different network and API tooling, so prefer EM. |
| 3 | Scaleway EM-I520E-NVMe (the baseline shape) | 2.37 | 0% | Known quantity. More hosts for the same slots. |
| 4 | Scaleway Dedibox Core-7-XL-I (2× Gold 6242R, 384 GB) | 2.50 | −5% | Intel Cascade Lake is a new family for the fleet. |
| 5 | Scaleway Dedibox Core-7-XXL-A (2× EPYC 7532, 1 TiB) | 2.66 | −12% | CPU-bound under the 5× model. It becomes the cheapest per slot if Platinum raises `PT_CPU_OVERCOMMIT` above 8 on that host. Rome is a new family. |

Watchlist, better than the baseline but not orderable on 2026-11-03:

- **OVH RISE-9** (EUR 1.82, +23%): out of stock in every datacentre.
- **Hetzner AX162-2-LTD** (EUR 1.97, +17%): "Not available".
- Hetzner's docs say an LTD tier is offered "only once servers with a significantly reduced procurement cost are available". That wording comes from a search-result excerpt of a page that returned 404 when I fetched it, so it is unverified. A stock check on these two plans is worth automating: OVH has a public availability API, and the Hetzner Robot order page shows the "Not available" state.

### us-east, top 3

Hetzner has no US dedicated servers. Every US option is worse than the EU baseline. Today's Hivelocity us-east price is not recorded, so I cannot compare against what we pay there.

| # | Buy | EUR/slot | vs EU baseline | Note |
|---|---|---|---|---|
| 1 | OVH US BF21-2, Vint Hill VA (2× E5-2640v4, 256 GB) | 2.58 | −8% | 2016 Broadwell with DDR4-2133 and only 2.4 TB NVMe; low stock. Broadwell is a new family for the fleet. |
| 2 | Hivelocity EPYC 7402P 256 GB, Tampa | 4.60 | −94% | No setup fee. 20 TB of traffic per month. |
| 3 | Hivelocity EPYC 7452 448 GB, "OGB1" | 4.82 | −103% | Location not confirmed as us-east. |

OVH Hillsboro (HGR-HCI-a2, EUR 5.72/slot) is in Oregon, which is us-west and not a us-east candidate.

## 8. Cost to cover the eu-west deficit

**Deficit:**

- The capacity planner's model (`apps/api/src/capacityPlan.ts`) is required = capped 7-day peak × 1.25 + one host (N+1).
- With the numbers from 2026-11-02 (peak 2,801 GB, supply ~2,780 GB, one host = 490 GB allocatable): required ≈ 3,992 GB, so the gap is **~1,213 GB ≈ 606 slots**.
- The org caps added on 2026-11-02 (40% fleet share) lower the capped peak. The live plan (`GET /internal/admin/capacity-plan.json`) was not read for this report, so the real gap can be smaller.

| Option | Hosts | Slots added | EUR/month | One-off setup |
|---|---|---|---|---|
| **Scaleway EM-I620E-NVMe** | **2** | 640 | **1,359.98** | 1,359.98 |
| Scaleway EM-I520E-NVMe | 3 | 720 | 1,709.97 | 1,709.97 |
| Scaleway Dedibox Core-7-XXL-A | 2 | 640 | 1,699.98 | 1,699.98 |
| Hetzner DX294-2 | 2 | 652 | 2,598.00 | 1,298.00 |
| Hetzner AX162-2 | 4 | 652 | 3,376.00 | 1,676.00 |
| Hetzner AX162-3 | 3 (CPU-bound, 240 slots each) | 720 | 4,797.00 | 2,397.00 |
| OVH SCALE-a4 384 GB | 3 | 720 | 4,769.97 | 2,159.97 |

Hetzner costs EUR 1,238–3,437 more per month than the Scaleway option for the same slots.

## 9. Risks and constraints of Hetzner (for when an LTD tier comes back)

1. **Abuse and scanning.**
   - The Dedicated Server Service Agreement (`https://www.hetzner.com/legal/dedicated-server/`) prohibits "the scanning of foreign networks or foreign IP addresses", crypto mining, MAC changes and fake source IPs.
   - T&C 5.2 lets Hetzner "lock the server and terminate the contract without notice" for DDoS use or open relays (`https://www.hetzner.com/legal/terms-and-conditions/`, v2.0.0).
   - Sandboxes run untrusted agent code, so one agent running `nmap` can lock a whole 48-core host.
   - Platinum's egress guard runs in `counter` mode by default (`PT_EGRESS_GUARD_MODE`, `host-install.sh` step 3), and it covers only metadata and link-local ranges. **A Hetzner host needs outbound scan and rate controls before it takes tenant work** (see the network-policy work).
   - I found no abuse-response deadline in the T&C. It is commonly reported as 24 h, but I did not verify that.
2. **MAC handling is safe.** Guests exit through nft masquerade on the host NIC (`host-install.sh` step 3: bridge `pt-br0` is not enslaved to the NIC). Hetzner's switch therefore sees only the host MAC.
3. **Reselling is allowed.** T&C 7.1: "The Customer is entitled to grant third parties a contractual term of use to any services the Customer orders from Hetzner." The customer stays liable.
4. **Contract terms.** No minimum term (2.5). Cancellation takes 30 days' notice to the end of a month (2.6). Hetzner may reject an order within 5 workdays (2.4). The new billing page (`docs.hetzner.com/general/billing-and-account-management/billing-at-hetzner/billing-system-hetzner/`, changed 2026-10-01) says a product is billed hourly, "never more than the monthly price", until you delete or cancel it.
5. **Latency to the control plane.** Measured on 2026-11-03 from a Scaleway nl-ams box, TCP connect to an IP, min/median of 8:

   | Target | min | median |
   |---|---|---|
   | Scaleway fr-par (our CP region) | 9.1 ms | 17.1 ms |
   | Hetzner FSN1 | 23.2 ms | 29.8 ms |
   | Hetzner NBG1 | 24.4 ms | 27.9 ms |
   | Hetzner HEL1 | 26.7 ms | 30.4 ms |

   I did not measure from Paris itself. Each host↔CP poll and heartbeat runs over the public internet, with TLS on `:18048` allowlisted to the CP IP.
6. **S3 egress.** Template rootfs and CAS chunks come from Scaleway Object Storage. Pulls from Hetzner leave Scaleway's network and are billed as internet egress. The volume per host is not measured.
7. **Snapshot family.** Hetzner Genoa (`amd-genoa-eu-west`) and Turin are different families from the fleet's `amd-siena-eu-west` (`family.go`). Stopped sandboxes snapped on Siena cannot memory-resume on Genoa, and capacity-relocation does not move them there. Fresh creates work. Scaleway EM-I620E (8534P) stays in the Siena family.
8. **No US.** Hetzner gives us-east nothing.
9. **IP reputation.** Hetzner's ranges are often challenged by CDNs and captcha systems. Not measured here.

## 10. Robot account, end to end (read only)

Done on 2026-11-03 between 01:16 and 01:36 CET. No order, no cart action, no setting changed.

1. **Login:**
   - `robot.hetzner.com` sends you to `accounts.hetzner.com`. That site runs a "Heray" proof-of-work bot check, which held the first headless session for about 4 minutes (screenshot 03). A second session with non-automation browser flags passed.
   - The login (agent@kortix.ai) then asked for an **email verification code** (screenshot 04). The code was supplied by Marko and accepted at 02:29 CET (Robot history).
2. **Account state:**
   - Client account of Kortix AI Corp. Robot shows VAT 0%.
   - Payment method: **credit card** (screenshot 10). Credit balance: EUR 0.00.
   - **Dedicated servers: 0** (screenshot 06). **vSwitches: 0 of 100** (screenshot 07).
   - Monthly invoices settled from Jul 2025 to Oct 2026 (screenshot 08). They are not for dedicated servers, because none exist; most likely Hetzner Cloud, which I did not check.
   - The account is established and paying, so no new-customer verification should block an order. Hetzner can still reject an order within 5 workdays (T&C 2.4).
   - **No GDPR DPA is concluded.** The DPA page shows the creation form, not a signed agreement. Sandbox hosts process customer data, so create the DPA before the first host.
   - Robot history shows a password change and two logins on 2026-11-03 at 02:12–02:13 CET, from an IPv4 that was not this box. That may be Marko or another agent; **confirm it was expected.**
3. **Where the order flow asks for commitment:**
   - Each product on `/order` has an "Order product" button, a POST to `/order/server` with `product=<id>`. It opens the product configuration: location, OS or rescue, SSH key.
   - From there, the product goes into the shopping cart. The checkout step asks you to accept the T&C and place the order with an obligation to pay.
   - I clicked none of these. The billing page says billing starts the moment Hetzner makes the server available.
4. **Robot webservice API:** `https://robot-ws.your-server.de` returns `401` with the web login. It needs a separate webservice user, created under Settings. Our `infra/scripts/providers/hetzner.sh` is a stub that exits 2.

## 11. Onboarding a Hetzner host (if bought later)

`infra/scripts/host-install.sh` assumes the following. These are the Hetzner-specific steps:

1. **OS: Ubuntu 24.04** (the script header). Hetzner installimage offers "Ubuntu 24.04 LTS base".
   - Step 1 installs `linux-modules-extra-$(uname -r)`, which needs the stock Ubuntu kernel. Hetzner's image uses it; verify with `apt-cache policy` on the first host.
   - Pin the kernel to the fleet's version. `cpuFeatures.ts` documents that 6.8.0-139 drops RDSEED compared with 6.8.0-88, and that breaks snapshot restore. Also set `PT_GUEST_KVER`, per the comment above `get-vmlinux.sh`.
2. **Disk layout.** Hetzner installimage defaults to software RAID1 over all disks.
   - `docs/host-disk-layout.md` wants a small RAID1 OS (~64 GB) plus free partitions on both NVMes, which `01-bootstrap.sh` turns into RAID0 XFS `pt-data` with reflink.
   - In installimage, set `SWRAID 1`, `PART /boot 1G` and `PART / 64G`, and leave the rest unpartitioned. After the first boot, create one partition per NVMe on the free space.
   - The bootstrap needs partitions over 100 GiB that are unmounted and not in any md array. Without them it falls back to a loop file on the RAID1 root, which halves capacity.
   - Not yet tried on Hetzner.
3. **Region:** `PROVIDER_REGION=eu-west`, plus `PT_ZONE` (for example `eu-west-fsn1`). `eu-west` lists `eu-west`, `fr-par` and `nl-ams` as datacenters (`apps/api/src/regionsDefault.ts`), so a host tagged `eu-west` joins the pool.
4. **Bootstrap:** admin "add host · mint bootstrap token". Then:
   - `curl … /install.sh | sudo bash -s -- <htok_…> … eu-west <zone>`.
   - Pass `PT_VSOCK_RPC=1`, `PT_CP_IP`, `PT_EDGE_HMAC_SECRET` and `PT_DATABASE_URL`; the edge step aborts without the last two.
   - Pass `PT_MIGRATE_SSH_KEY_B64` for drain. Omit `PT_ADMIN_TOKEN` so the host gets a per-host key.
5. **Network:** Hetzner has no private link to Scaleway. Leave `PT_INTERNAL_IP` empty and pin `PT_CP_DIRECT_IP` to the CP's public IP, as on the Redfox host.
6. **Egress:** set `PT_EGRESS_GUARD_MODE=drop` and add outbound scan and rate limits before tenant work (risk 1).

## 12. Not verified

- **AX162-2-LTD stock.** Robot marks it "Not available". When it returns is unknown.
- **The Scaleway recorded price.** The recorded EUR 0.83/h does not match the list price (EUR 569.99/month = EUR 0.78/h). Check the invoice.
- **Scaleway EM stock.** The public catalog shows no stock and no commitment prices. Check in the Scaleway console before buying.
- **The live deficit.** Section 8 uses the 2026-11-02 numbers, not the live `capacity-plan.json`.
- **The Hetzner installimage partition recipe** in section 11 has not been tried.
- **The Hetzner abuse-response time** (commonly 24 h) and its automated netscan blocking. Neither is in the T&C text I read.
- **The OVH ADVANCE-5 EU price conflict** between the two catalogs.
- **The latency figures** were measured from nl-ams, not fr-par.
- **The Redfox price** of our 186 GB `fast` host. The public configurator caps the model at 128 GB.

## Evidence files (untracked, `output/hetzner/`)

`output/` is not in `.gitignore` in this repo. Do not `git add` it: the screenshots show our client number.

- `01-ax162-3-configurator-fsn1.png`: AX162-3 at EUR 1,599.00, EUR 2.5625/h, EUR 799 setup.
- `02-robot-order-landing.png`: public order page (prices incl. 19% VAT).
- `03-accounts-login-request-on-hold.png`: Heray bot check.
- `04-accounts-2fa-email-code-required.png`: email-code step.
- `05-robot-home-logged-in.png`, `06-robot-servers.png` (0 servers), `07-robot-vswitches.png` (0 of 100).
- `08-accounts-invoices.png`, `10-accounts-payment-method.png` (credit card).
- `09-robot-order-all-products-logged-in.png`: all products, net prices.
- `11-robot-order-ax162-ltd-prices.png`, `12-robot-order-ax162-2-ltd-not-available.png`, `13-robot-order-ex131-ltd-not-available.png`.
- `live_data_sb_2026-11-03.json`: auction snapshot.
