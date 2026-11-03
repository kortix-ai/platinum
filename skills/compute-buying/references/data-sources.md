# Data sources (verified 2026-11-03)

Prices are excl. VAT everywhere. The parsers document their fields in the
header of each file under `infra/compute-market/lib/sources/`.

## Hetzner Server Auction

- Found with a HAR of `https://www.hetzner.com/sb/?ram_from=256`.
- `GET https://www.hetzner.com/_resources/app/data/app/live_data_sb.json`:
  `{server[], filter, serverCount}`, `cache-control: max-age=60`, 117–119 servers.
  The `live_data_sb_EUR.json` URL older tools use returns `404`.
- `Hardware.CPU.CoreCount` is the socket count (1 for an i7-7700): the core
  count comes from the table in `lib/cpu.ts`. An unknown model is listed with
  a note and not scored.
- `Hardware.Storage.Details.{nvme,sata,hdd}`: per-drive GB.
- `Prices.fixed: false` = the price still drops (`Timer.ReduceNextTimestamp`).
- `IPPrices.monthly.EUR` (€1.70) is added to the monthly price.
- Every server is sold with `Details.OS = ["Rescue system"]`.
- The list's "Order" button POSTs `id, server_id, culture, ip[1266]=1, currency`
  to `https://robot.hetzner.com/order/marketConfirm` (the confirmation page,
  after login). The webservice equivalent is
  `POST https://robot-ws.your-server.de/order/server_market/transaction`
  with `product_id, authorized_key[], dist, lang, addon[], test`.

## Hetzner standard dedicated

- Found with HARs of `/dedicated-rootserver/` and the AX162 configurator.
- List: `GET https://www.hetzner.com/_resources/app/data/app/live_data_en_EUR.json`
  (`server[].name`, `cpuData.cores/threads`, `product.instantAvailable`).
- Server types: `GET https://www.hetzner.com/_resources/app/data/product/<NAME>_en.json`
  (`Variations.Items[]`: `ProductID`, RAM/Drive items, `Locations`, `Limited.ProductID`).
  `DriveType: "SATA"` is a spinning disk (SX65-2: 4 × 16 TB).
- Price per datacenter: `GET https://website-price-api.hetzner.com/api/v1/products/<ProductID>`.
  Checked against the configurator screen: AX162-1 HEL1 €612.30 + €1.70 IPv4 =
  €614.00, setup €304.00; AX162-3 FSN1 €1,599.00, setup €799.00.
- LTD tiers (`Limited.ProductID`, e.g. AX162-2-LTD €320.70) show stock only in
  Robot; most showed "Not available" on 2026-11-03. They are out of stock in
  the CLI unless `--all-stock`.
- Robot webservice: `GET /order/server/product`, `POST /order/server/transaction`
  (needs the webservice user; the Robot product id of a type is unverified).

## OVHcloud

- Catalogs (public, no auth), each `{plans, products, addons, planFamilies}`:
  - EU: `https://eu.api.ovh.com/1.0/order/catalog/public/{baremetalServers,eco}?ovhSubsidiary=FR` (EUR, 23 MB + 12 MB)
  - US: `https://api.us.ovhcloud.com/1.0/order/catalog/public/{baremetalServers,eco}?ovhSubsidiary=US` (USD, 33 MB + 10 MB)
- Stock: `GET {api}/dedicated/server/datacenter/availabilities`
  (`planCode, memory, storage, datacenters[{datacenter, availability}]`).
- Price = plan + memory addon + storage addon + defaults of the other mandatory
  families (bandwidth, vrack, system-storage), `mode: "default"` (no commitment),
  monthly = phase 1, setup = `capacities: ["installation"]`. `price` is × 1e8, excl. tax.
- The same planCode can be in both catalogs at different prices (ADVANCE-5:
  €289.99 eco, €394.99 baremetalServers). The catalog is part of the offer id.
- EU catalog: EU datacenters only (Canada `bhs` dropped). US catalog: `vin`, `hil`.
- Orderable = delivery ≤ 72 h (`1H-low`, `1H-high`, `24H`, `72H`).

## Scaleway Elastic Metal

- `GET https://api.scaleway.com/baremetal/v1/zones/{zone}/offers?subscription_period={hourly|monthly}&page_size=100`,
  header `X-Auth-Token`. Without `subscription_period=monthly` the API returns hourly offers only.
- Zones: fr-par-1, fr-par-2, nl-ams-1, pl-waw-2, pl-waw-3.
- `memories[].capacity` is decimal bytes (384e9 for a 384 GiB host), `fee` is
  the one-time fee (monthly plans: one month).
- EM-I520E-NVME (the prod host shape): €569.99/month + €569.99 fee, or €1.562/h.
- The key in `apps/api/.env.dev` is a user API key ("aegent") whose default
  project is `platinum-dev`.
