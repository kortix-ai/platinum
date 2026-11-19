# Existing Hetzner auction tools (checked 2026-11-03)

| tool | repo | language / license | last push | what it does | why not reused |
|---|---|---|---|---|---|
| hctl | https://github.com/ytspar/hetzner-cli (npm `hetzner-cli` 2.4.1) | TypeScript / MIT | 2026-10-09 | `hctl auction list` with filters (price, setup, CPU, RAM, ECC, disk type/size, DC, GPU), sort, `diff`, `watch`. The library has a server-market order method with `test`. | No value score; reads a third-party cache (`auction.hctl.dev`) by default and the dead `live_data_sb_EUR.json` with `--direct`; Hetzner only. The order call is 20 lines we need to own anyway because of the approval gate. |
| hzfind | https://github.com/clouedoc/hzfind | Rust / README says MIT, no LICENSE file | 2026-09-21 | TUI + CLI ranking the auction by PassMark/€, RAM/€, storage/€ from `live_data_sb.json`. | Ranks per resource, not per sellable slot; no ordering; Hetzner auction only; no license file. |
| Apify "Hetzner Server Auction Monitor" | https://apify.com/rl1987/hetzner-server-auction-monitor | closed, pay per event | — | Pass/fail filters and one webhook per new match. | Hosted, closed, no score, no ordering. |
| hetzner-radar | https://github.com/elsbrock/hetzner-radar | AGPL-3.0 | 2026-11-02 | Price history and target-price alerts (radar.iodev.org). | AGPL; a web service, not a CLI. Useful to look up price history by hand. |
| hetzner-auction-hunter | https://github.com/danielskowronski/hetzner-auction-hunter | Python / BSD-3 | 2024-08 | Notifier. | Its default feed URL returns 404. |
| jedi4ever/hetzner-cli, gems `hetzner-api`, `hetzner-bootstrap` | GitHub / RubyGems | Ruby | 2013–2021 | Robot API wrappers, installimage bootstrap. | Dead; no auction search. |

No tool covers OVHcloud or Scaleway next to Hetzner, and none scores against
Platinum's capacity rule (cores × 5, RAM × 1.3, NVMe only). The self-built
CLI is 1,315 lines (CLI + parsers + score + orders) with no dependencies; the feeds are plain JSON.
