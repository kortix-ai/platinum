---
name: compute-buying
description: Find and buy bare-metal hosts for Platinum. Searches the Hetzner Server Auction, Hetzner standard dedicated servers (AX/EX/SX/DX), OVHcloud EU + US and Scaleway Elastic Metal in one pass, scores every offer in euros per sellable sandbox slot against the prod host, builds orders that default to a test, and prints the onboarding steps. Use when the capacity plan says to buy hosts, when someone asks for a good server deal, a Hetzner auction check, an OVH or Scaleway price comparison, or to order or onboard a new sandbox host.
---

# Buying compute for Platinum

The tool is `infra/compute-market/cm.ts` (Bun, no dependencies). It reads
public vendor feeds (Scaleway needs an API key), normalizes every offer, and
ranks it by **€ per sellable slot-month**, the unit Platinum sells.

```bash
bun infra/compute-market/cm.ts --help
```

## Hard rules

1. **Never place a real order without Marko's explicit approval in chat** of
   one specific server: vendor, offer id, location, monthly price and setup fee.
   The CLI enforces it: `order` defaults to a test (Hetzner `test=true`) or a
   dry run (Scaleway, OVH). A real order needs `--real --approve <hash>`, and the
   hash is computed from the server, location, request and price. A changed
   price or another server makes another hash, and the order is refused.
2. **Never order against a vendor account you have not named to Marko first**:
   which Robot account, which Scaleway project, which OVH NIC pays.
3. **Do not create, change or delete anything in a vendor account** (Robot
   webservice user, SSH key, settings, OVH API keys) without asking first.
   Report what is missing instead.
4. **Never print, log, commit or put a vendor password or key in a command
   argument.** Read it with `dotenvx get … -f <file>` into an environment
   variable. A HAR or a screenshot leaves the box only after
   `scripts/scrub-har.py` (cookies, auth headers, POST bodies removed). Raw HARs
   stay in the gitignored `output/` folder.
5. Never click the final order confirmation in a browser. Recording the flow up
   to that page is fine.
6. **Never retry a real order in a loop, and treat every error as a possible
   order.** Scaleway answers `400 No server available` and still creates the server
   in `delivering`. The API cannot delete it (`Server is not delivered`), and
   Scaleway may deliver and bill it when stock arrives. On 2026-11-04 a 5-min retry
   loop of one approved order left 80 such orders (account quota 80/80). After any
   non-2xx answer, list the zone's servers (`GET /baremetal/v1/zones/<z>/servers`).
   `cm.ts order` now does this itself: it prints `WARNING … exist in 'delivering'
   despite the error` and refuses to send again while an order of that name waits.
   A stray order goes to Scaleway support (console ticket) for cancellation, with
   Marko's OK.

## Decision procedure

1. **What to buy.** Read the capacity plan (admin token, read-only GET):
   ```bash
   PT_ADMIN_TOKEN=$(cd apps/api && dotenvx get ADMIN_TOKEN -f .env.prod) \
     bun infra/compute-market/cm.ts plan --api https://api.platinum.dev
   ```
   Each row is a region/pool with `hosts_to_buy`, the pool's host shape and the
   slots that buys. `slots/host` uses the global RAM ratio (1.3); a dedicated
   pool with its own `overcommit.ram_alloc_ratio_by_pool` needs `--ram-ratio`.
2. **Search every source for that region at once**:
   ```bash
   SCW_SECRET_KEY=$(cd apps/api && dotenvx get SCW_SECRET_KEY -f .env.dev) \
     bun infra/compute-market/cm.ts deals --geo eu     # eu-west: Hetzner FSN/NBG/HEL, OVH GRA/RBX/SBG/PAR/FRA/WAW/LON, Scaleway PAR/AMS/WAW
   bun infra/compute-market/cm.ts deals --geo us        # us-east: OVH Vint Hill (vin), Hillsboro (hil). Hetzner and Scaleway have no US bare metal
   ```
3. **Pick.** Prefer, in order:
   - the best `€/slot` that is in stock now (`1H-*`, `available`, `low`, `instant`, `now`);
   - the same CPU family as the pool's hosts. The snapshot-compat family is
     vendor-microarch-region: a host of another microarchitecture cannot take
     resumes or migrations from the existing hosts. Today eu-west general runs
     EPYC 8434P (Zen 4c "Siena"); the 8534P/8324P/8224P are the same family;
   - fewer, larger hosts (default `--min-slots 100`);
   - enough hosts to cover `slots to buy` from step 1, plus N+1.
   Check per-core speed by hand: the score counts cores, and a 2.2 GHz
   Cascade Lake core sells the same 5 vCPUs as a 3.1 GHz Zen 4 core.
4. **Ask Marko** with one message per server: vendor, offer id, CPU, cores, RAM,
   NVMe, datacenter, stock, €/month, setup fee, slots, €/slot, "beats baseline
   by X%", why this one, and the account that pays. Paste the `order` test
   output, which carries the approval hash.
5. **Order** only after his explicit OK, with the hash he approved:
   ```bash
   bun infra/compute-market/cm.ts order <source> <offer-id> --ssh-key <md5 fingerprint> --real --approve <hash>
   ```
6. **Onboard**: `bun infra/compute-market/cm.ts onboard-hint <source> <offer-id> --region eu-west --zone <zone> --hostname <name>`
   prints the OS install (Ubuntu 24.04, small RAID1 OS, NVMe rest free for
   `pt-data`), the bootstrap-token mint, and the `install.sh` line.
   For Scaleway Elastic Metal follow `references/scaleway-host-onboarding.md`: the operator SSH key
   in dotenvx, no cloud-init, the Private Network VLAN, `PT_INTERNAL_IP`, the :18048 allowlist,
   the regional cache toggle and the `HOSTS` variable. node-7 (2026-11-04) is the worked example.
7. **Verify**: the host registers `ready`; `cpu_total` = physical cores × 5
   (twice that means `nosmt` did not apply: reboot); the next `plan` shows
   `hosts_to_buy` one lower for that pool.

## Commands

| command | does |
|---|---|
| `search` | offers that match filters, cheapest first |
| `deals` | offers ranked by €/slot with "vs base" % |
| `watch --interval 10m --threshold 5` | prints offers that newly beat the baseline by ≥ 5% (a price drop is a new offer); `--once` for one round |
| `order <source> <id>` | Hetzner: Robot test order (`test=true`). Scaleway/OVH: dry run. Prints the request and the approval hash |
| `onboard-hint [<source> <id>]` | the steps from delivered server to `ready` host |
| `plan` | the capacity plan's buy rows in slots |
| `baseline` | the scoring model applied to the baseline host |

Sources (`--source`, comma list, default `all`): `hetzner-auction`, `hetzner`,
`ovh-eu`, `ovh-us`, `scaleway`. Filters: `--geo`, `--location`, `--ram-min/max`,
`--cores-min`, `--threads-min`, `--cpu`, `--nvme-min`, `--ssd-min`,
`--disk-type`, `--ecc`, `--price-max`, `--setup-max`, `--auction`, `--fixed`,
`--all-stock`. Every command takes `--json`.

## The score

A slot is what Platinum sells: 1 vCPU + 2048 MB RAM + 20 GB SSD.

- CPU slots = physical cores × 5. The host-agent reports
  `cpu_total = /proc/cpuinfo processors × PT_CPU_OVERCOMMIT (5)`, and hosts boot
  with `nosmt`, so processors = cores (prod EPYC 8434P: 48 × 5 = 240).
  `overcommit.cpu_alloc_ratio` is 1.0.
- RAM slots = RAM × 0.982 (MemTotal) × 1.3 (`overcommit.ram_alloc_ratio` in prod) / 2048 MB.
- Disk slots = (NVMe + SATA SSD − 500 GB reserve) / 20 GB. HDD counts as 0.
- slots = min of the three; the table shows the bottleneck (c/r/d).
- €/slot = (monthly + setup / 12) / slots × penalties: SATA SSD only ×1.25,
  old CPU ×1.5 (pre-Zen2 AMD, pre-Cascade-Lake Intel: they pay for the
  `l1tf=full`/`mds=full` mitigations 01-bootstrap.sh forces), no ECC ×1.1,
  Intel hybrid E-cores ×1.1. HDD-only and unknown CPUs are disqualified.
- Baseline: Scaleway EM-I520E-NVME (EPYC 8434P 48c, 384 GB, 2 × 3.84 TB) at
  €606/month = 240 slots = €2.525/slot. Its live list price is €569.99/month
  monthly plan (+ €569.99 fee) or €1.562/h; pass `--baseline-eur 569.99` to
  compare against list.
- Overrides: `--ram-ratio`, `--cpu-per-core`, `--disk-per-slot`, `--amortize`,
  `--baseline-eur`, `--min-slots`, `--usd-eur` (default: ECB daily rate).

## What each vendor needs

| vendor | search | order | missing for a real or test order |
|---|---|---|---|
| Hetzner auction + standard | public JSON | Robot webservice, `test=true` supported | a Robot **webservice user** (Robot > Settings > Web service and app settings). The Robot login gets `401` on `robot-ws.your-server.de`. Then `HETZNER_ROBOT_WS_USER` / `HETZNER_ROBOT_WS_PASSWORD` in the environment and an SSH key stored in Robot (`--ssh-key <md5 fingerprint>`) |
| OVHcloud EU / US | public catalog + availability | cart API, dry run only here | an application key + secret + consumer key per region (`https://eu.api.ovh.com/createToken/`, `https://api.us.ovhcloud.com/createToken/`), rights `GET/POST /order/*`, `GET /me/*` |
| Scaleway Elastic Metal | API key (`SCW_SECRET_KEY`) | `POST /baremetal/v1/zones/{zone}/servers`, no test mode | `--scw-project <id>` naming the project that pays; Marko's OK for that project. The key in `apps/api/.env.dev`/`.env.staging` is a user key whose default project is `platinum-dev` |
| Scaleway Dedibox | not implemented | — | Dedibox has a separate API (api.online.net) and token |

Robot webservice limits: 20 order POSTs per day; 3 failed logins block the IP
for 10 minutes. Hetzner's site bot check ("Heray", `accounts.hetzner.com/_ray/pow`)
held every request from a Platinum box on 2026-11-03 (`429` on
`robot.hetzner.com/order/marketConfirm`): drive the Robot web UI from an
office/home browser, not from a box.

## Verification codes

Hetzner Robot, OVH and Scaleway logins can ask for a code sent by email.
`agent@kortix.ai` is the Hetzner Robot login (email and password:
`dotenvx get HETZNER_ROBOT_EMAIL|HETZNER_ROBOT_PASSWORD -f infra/vendors/.env.vendors`
in the capacity-plan checkout, decrypted through Dotenv Armor). Read the code
from that mailbox with the Kortix CLI Gmail connector (account
`Agent@kortix.ai`, project Kortix Company):

```bash
skills/compute-buying/scripts/latest-code.sh 'from:hetzner newer_than:1h'
```

It prints only the code of the newest matching mail (exit 3 when none). Rules:
fetch only the newest verification mail; use only the code; never print,
store or log the mail body. Tested 2026-11-03 with `'from:hetzner newer_than:1d'` and
`'newer_than:7d (subject:code OR subject:verification)'`: both returned the
newest Hetzner verification mail and exited 0 with a 6-digit code. The
underlying call is
`kortix connectors call gmail fetch_emails '{"query":…,"max_results":5}' --account "Agent@kortix.ai" --json`
with `KORTIX_PROJECT_ID` set to the Kortix Company project.

## References

- `references/fleet-and-purchase-plan.md`: the prod fleet today, the next approved-in-principle buy (1× EM-I620E-NVMe in `nl-ams-1`), what not to buy and why, and the open items. Read it first.
- `references/data-sources.md`: every endpoint and field the parsers rely on, and how each was found.
- `references/existing-tools.md`: hctl, hzfind, the Apify actor and others; why this tool is self-built.
- `scripts/scrub-har.py`: scrub a HAR before sharing it.
- `scripts/latest-code.sh`: the verification-code reader above.
