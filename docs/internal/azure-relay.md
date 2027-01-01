# Azure Storage relay for runner hosts

Some bare-metal providers have a poor path to Microsoft. On the runner host
measured below, every Azure Storage download (GitHub artifacts and caches on
`productionresults*.blob.core.windows.net`, `dotnetcli`, setup-* tool
downloads) ran at 0.3–0.6 MB/s from US regions and about 2 MB/s even from
Western Europe, while GitHub-hosted runners got 10–20x that. Runner jobs are
the workload that feels it most: `actions/download-artifact`, `actions/cache`
and toolchain downloads all go to Azure Storage.

`infra/runner-relay/` fixes this with a small relay VM on Scaleway. The host
sends only Azure Storage prefixes through a WireGuard tunnel to the relay,
both its own traffic and VM traffic from the VM bridge (`pt-br0`,
`10.42.0.0/16` on a Platinum host). The relay terminates those TCP
connections and fetches from Azure itself. If the relay stops answering, a
health check removes the routing rule within about 20 s and traffic goes
direct again.

## Status: not installed anywhere

Nothing in this directory is installed on any Platinum host, and no relay VM
exists. The scripts are kept ready for a host whose path to Azure degrades.

- The measurements in this document were taken in October 2026 on an earlier
  runner host (Scaleway fr-par relay, US and EU Azure regions). They have not
  been repeated on Platinum hosts: not verified for Platinum.
- On that host the slow path went away on its own after 2026-10-17 (job VMs
  then reached Azure East US directly at about 15 MB/s), which is why the
  relay was never left installed.
- Install it only when job VMs on a Platinum host measure Azure East US
  below 3 MB/s on two days running, on a relay box that serves nothing else,
  never on a production jump or proxy host. Tell before provisioning: the
  relay VM and its IP are billed (see [Cost](#cost)).
- "The VM provider" below is whatever owns the host's VM networking and its
  nft tables; on a Platinum host that is the host agent
  (`hosts/host-agent/cmd/host-agent/egress.go`). The relay uses its own nft
  table and never touches others, but how it interacts with the host
  agent's egress rules has not been tested on a Platinum host: run the
  pre-flight and the smoke checks before trusting it.

- [Why: measurements](#why-measurements)
- [How it works](#how-it-works)
- [Cost](#cost)
- [Install runbook](#install-runbook)
- [Operate: status, refresh, failover](#operate)
- [Rollback](#rollback)
- [Testing](#testing)

## Why: measurements

All figures are single-stream `curl` downloads to `/dev/null`, taken
2026-10-16. They use the per-region 100 MB test blobs behind azurespeed.com,
plus real GitHub artifact downloads (signed `productionresultssa*` URLs).
"Scaleway" is two Elastic Metal servers in fr-par.

| Target (region)                         | Runner host direct | Scaleway direct | Runner host via relay* |
|-----------------------------------------|-----------------:|----------------:|--------------------:|
| GitHub artifact, productionresultssa3 (East US)   | 0.65 MB/s | 16.4–17.0 MB/s | **18.9 MB/s** |
| GitHub artifact, productionresultssa9 (East US 2) | 0.56 MB/s | 9.9–10.0 MB/s  | **13.8 MB/s** |
| GitHub artifact, productionresultssa14 (East US)  | 0.62 MB/s | 8.4–9.4 MB/s   | n/a |
| Azure East US                           | 0.62 MB/s | 13.4–14.9 MB/s | **18.4 MB/s** |
| Azure East US 2                         | 0.58 MB/s | 13.4–14.8 MB/s | **18.8 MB/s** |
| Azure West US (dotnetcli)               | 0.25 MB/s | 8.4–10.9 MB/s  | **12.2 MB/s** |
| Azure Central US                        | 0.55 MB/s | 11.8 MB/s      | n/a |
| Azure West Europe                       | 2.29 MB/s | 72–78 MB/s     | n/a |
| Azure North Europe                      | 1.79 MB/s | 49.5 MB/s      | n/a |

\* Prototype of the relay design, run as user processes: Azure to the
Scaleway box, then that box to the runner host over its public IP or a
WireGuard path, sending with BBR.

**Where GitHub's results storage lives.** `productionresultssa0`–`sa20`
resolve to `blob.blz25prdstrz09a`, `bl5prdstrz24a`, `bn3prdstrz12a`,
`bnz49prdstrz09a`, `bn9prdstrz04a` and `dub14prdstr24c`. In the Service Tags
JSON these are **Storage.EastUS** (sa0–4, sa10–14),
**Storage.EastUS2** (sa5–9, sa15–19) and **Storage.NorthEurope** (sa20).

**What is actually wrong.** The runner host's TCP settings are fine. It pulls
45–50 MB/s single-stream from a Scaleway speed-test server in Paris. Its
upstream hands Azure traffic to Microsoft (AS8075) about 25 ms out. For every
Azure region, throughput × RTT comes to about 64 KB. That is the signature of
loss on the return path, where the sender's congestion control (Azure's, not
ours, so changing our congestion control does nothing) never opens the window.

**Why the relay terminates TCP instead of just routing packets.** The
Scaleway-to-host leg is lossy too, just less so:

| Scaleway → runner host, one TCP stream | cubic     | BBR       |
|--------------------------------------|----------:|----------:|
| over the public internet             | 3.6 MB/s  | 37.6 MB/s |
| inside one WireGuard UDP flow        | 3.4 MB/s  | 66.5 MB/s |
| 4 cubic streams inside one WireGuard flow | 5.0 MB/s total | n/a |

A plain routed tunnel keeps Azure's cubic sender end to end, now over a
longer RTT (about 35 ms plus 90 ms) and with that loss. It would land around
1–4 MB/s, under the 5x bar. Splitting the connection at the relay solves it:
the Azure-to-relay leg is short and clean, and the relay sends to the host
with BBR, which tolerates the loss. That is the 12–19 MB/s column above, a
**20–50x** speedup for the US regions GitHub uses. Expect about 25x on
typical artifact and cache downloads.

**Region choice.** These numbers come from Scaleway **fr-par**. nl-ams should
behave the same, but its path to the host has not been measured. Before
committing, run the [pre-flight check](#1-create-the-relay-vm) on the new VM.
If nl-ams is worse, create the relay in fr-par.

## How it works

```
 VM ──► VM bridge ─┐                                         ┌─► Azure Storage
                   │  runner host                  relay VM  │   (TCP 80/443 re-opened
 host sockets ─────┤  nft: dst ∈ @azure4 → fwmark            │    by the splice proxy)
                   │  ip rule fwmark → table 7120 → azr0 ════╪═► splice proxy ──┘
                   │  masquerade on azr0, MSS clamp          │   (BBR back to host)
                   └─► everything else: uplink, unchanged     └─► other ports: forward + MASQUERADE
```

**Host** (`host-setup.sh`) uses its own table, `inet azure_relay`. It never
touches the VM provider's tables and never flushes the ruleset.

- `prerouting`, `filter` at priority `mangle` (-150): marks packets from the
  VM bridge to `@azure4` with fwmark `0x7a000000/0xff000000`. This runs before
  the VM provider's dstnat (-100), so it also sees traffic that the
  provider's own egress proxy would redirect. That traffic is then
  re-originated locally and caught by the next chain. Only the top byte of
  the mark is used, so the mark never collides with Tailscale's `0xff0000`
  bits.
- `output`, `type route`: marks the host's own packets to `@azure4`. The
  kernel re-routes them after the hook.
- `ip rule 5300: fwmark 0x7a000000/0xff000000 lookup 7120`: table 7120 holds
  `default dev azr0` and the way back to every VM subnet,
  `10.42.0.0/16 dev <VM bridge>` (see the next section). **Only the health
  check adds this rule**, and only after the relay answers and a simulated VM
  packet would be routed into the tunnel. Install alone never changes routing.
- `nat_postrouting` (srcnat - 10): masquerades on `azr0`. The VM provider's
  SNAT only matches its uplink (`oifname <uplink>`), so without this rule VM
  packets would enter the tunnel with VM bridge source addresses.
- `postrouting`: clamps the MSS to `rt mtu` on SYNs leaving through `azr0`.
- `rp_filter` on `azr0` is loose (2). The host runs strict rp_filter, and
  replies from Azure arrive on `azr0` while the unmarked reverse route points
  at the uplink.
- The tunnel MTU is 1420 (1500 minus WireGuard's 80-byte worst case). The
  interface is a plain `ip link … type wireguard` plus `wg set`, with no
  wg-quick, so nothing else (DNS, routes, `Table=`) gets touched.
- The WireGuard private key is `/etc/wireguard/azr0.key` on both ends (see
  [AppArmor](#apparmor-and-the-key-path)).

### Why table 7120 carries the VM subnet

The first install on the runner host broke Azure Storage for every VM on it
for about 11 minutes, until it was rolled back. Host traffic was fine. The
cause was two settings that are normal on that host:

- `net.ipv4.conf.all.src_valid_mark=1`, which Tailscale sets. With it, the
  kernel's reverse-path check of an incoming packet uses the packet's
  fwmark.
- strict `rp_filter=1` on the VM bridge.

A VM packet to Azure gets our mark in `prerouting`. Its reverse-path check
then asks "how would I reach this VM address, with this mark?", follows
rule 5300 into table 7120, and finds only `default dev azr0`. That is not the
bridge the packet came in on, so strict rp_filter drops it. Every VM
connection to Azure timed out.

The fix:

- table 7120 also holds `<VM subnet> dev <VM bridge>`, added before the
  default route. The subnets are `AZR_VM_SUBNETS` (default `10.42.0.0/16`,
  set with `--vm-subnet CIDR[@IFNAME]`; a plain CIDR uses the first
  `--vm-bridge`) plus every connected route of each VM bridge in `main`;
- the health check re-adds those routes on every run, because the kernel
  drops them whenever a bridge goes down;
- while rule 5300 is present, every health check runs the kernel's own
  lookup for a marked packet from a VM address on each bridge
  (`ip route get <azure ip> from <vm ip> iif <bridge> mark 0x7a000000`, which
  includes the reverse-path check). If that would not leave through `azr0`,
  the rule is removed at once, without waiting for two failed checks.
  `host-setup.sh vm-check` runs the same check by hand.

### AppArmor and the key path

From Ubuntu 25.04 on (including 26.04), the `apparmor` package ships a
profile for `/usr/bin/wg` (`/etc/apparmor.d/wg`). Its only file rule is:

```
file rw @{etc_rw}/wireguard/{,**},
```

with `@{etc_rw}=/etc/`. So `wg` may read and write keys only under
`/etc/wireguard/`. Earlier versions of these scripts kept the key in
`/etc/azure-relay/wg.key`, which `wg set … private-key` was denied. AppArmor
also re-checks file descriptors inherited across `exec`, so
`wg pubkey < /etc/azure-relay/wg.key` fails the same way.

The scripts now keep the key in `AZR_WG_DIR` (default `/etc/wireguard`) as
`azr0.key`. An existing `/etc/azure-relay/wg.key` is moved there on the next
`keygen` or `install`, so the public key, and the other side's config, stay
the same. After `wg set`, the scripts compare the interface's public key with
the key file and stop with an error if wg could not load it. `install` and
`keygen` also refuse to run if AppArmor confines `wg` and `AZR_WG_DIR` is not
under `/etc/wireguard/`. Check the profile with
`sudo aa-status | grep -w wg`.

**Relay** (`relay-setup.sh`) also uses its own table, `inet azure_relay`.

- It REDIRECTs TCP 80/443 arriving from the host's tunnel address to the
  splice proxy, `splice-proxy.py`. The proxy reads `SO_ORIGINAL_DST`,
  connects to the real destination, sets BBR on the host-facing socket and
  moves bytes with `splice(2)`. TLS passes through untouched; only bytes move.
- Other traffic from the tunnel is forwarded and masqueraded out of the
  uplink.
- `ip_forward=1`, and `tcp_bbr` is loaded at boot. The system default
  congestion control is not changed; the proxy sets BBR per socket, which is
  why its unit gets `CAP_NET_ADMIN`.
- `--firewall on` (the default) adds an input chain with `policy drop`:
  - WireGuard only from the host's public IP;
  - SSH only on `tailscale0`;
  - Tailscale's UDP 41641, ICMP, ICMPv6 and DHCP for the VM itself.

  Install refuses `on` when `tailscale0` does not exist, so you cannot lock
  yourself out.

**Failover.** `azure-relay-health.timer` runs `healthcheck.sh` every 10 s.

- A check is healthy when all three hold:
  - `azr0` is up;
  - the relay's tunnel address answers ping;
  - the relay's splice proxy accepts a TCP connection.
- After 2 failed checks in a row the rule is deleted and Azure traffic goes
  direct, so failover takes about 20 s. After 2 good checks the rule comes
  back.
- If the `azr0` link vanishes, the default route in table 7120 goes with it
  and marked packets fall through to `main`, so traffic is direct even
  before the next check.
- If a VM bridge flaps, its route in table 7120 is gone until the next check
  re-adds it (at most 10 s); if the check cannot, the rule is removed.
- Connections already open through the relay break on failover. New ones go
  direct.
- **Self-heal.** The VM provider persists its firewall as an nftables
  `flush ruleset` snapshot, and any reload of `nftables.service` wipes
  foreign tables. The health check re-creates `inet azure_relay` from
  `/etc/azure-relay/host.nft` and the saved prefix list. Until it does,
  traffic is simply direct, because no mark means no relay.

**Prefixes.** `azure-prefixes.sh refresh` follows these steps:

1. Finds the current `ServiceTags_Public_*.json` link on Microsoft's
   download page (id 56519).
2. Extracts the IPv4 prefixes of the **Storage** tag (496 prefixes as of
   changeNumber 422).
3. Writes them to `/etc/azure-relay/prefixes-v4.txt`.
4. Swaps the nft set in one transaction.

A failed download or a suspiciously short list (fewer than 50 prefixes)
keeps the previous list. `azure-relay-prefixes.timer` runs it weekly;
Microsoft publishes weekly. To relay only GitHub's regions, set
`AZR_SERVICE_TAG=Storage.EastUS,Storage.EastUS2,Storage.NorthEurope` in
`/etc/azure-relay/host.conf`. The full tag is the default, because the relay
speeds up every Azure region, including Europe.

**GitHub's own front ends (opt-in).** The runner host also gets about 5.9 MB/s
from github.com, against 13.4 MB/s through the relay box. `--relay-github on`
(saved as `AZR_RELAY_GITHUB=1`) adds the IPv4 ranges of the `git` and `web`
lists of [api.github.com/meta](https://api.github.com/meta) (github.com,
codeload) to the same nft set; `AZR_GITHUB_META_KEYS` picks other lists. They
are written to `/etc/azure-relay/prefixes-github-v4.txt` on every refresh. A
failed GitHub download keeps the previous GitHub list and never blocks the
Storage refresh. `--relay-github off` deletes the list on the next refresh.
It is off by default.

IPv6 is not relayed. The runner host has no IPv6 uplink route, and blob
endpoints are IPv4.

## Cost

Scaleway Instance list prices (PAR, before VAT, checked 2026-10-17 on
[scaleway.com/en/pricing/virtual-instances](https://www.scaleway.com/en/pricing/virtual-instances/)):

| Type        | vCPU / RAM | Bandwidth cap | €/hour  | ≈ €/month |
|-------------|------------|--------------:|--------:|----------:|
| STARDUST1-S | 1 / 1 GB   | 100 Mbit/s    | 0.0006  | 0.43      |
| DEV1-S      | 2 / 2 GB   | 200 Mbit/s    | 0.00898 | 6.55      |
| DEV1-M      | 3 / 4 GB   | 300 Mbit/s    | 0.0202  | 14.74     |
| DEV1-L      | 4 / 8 GB   | 400 Mbit/s    | 0.04284 | 31.27     |

On top of that you pay for a flexible IPv4: €0.004/hour, about €2.90 a month.
Scaleway has announced €0.005/hour. Block storage for the root volume is a
few euros more.

**Egress is not metered.** Scaleway's list prices include egress, and
WireGuard plus proxy traffic is ordinary instance traffic. The real limit is
the instance's **bandwidth cap**, which is shared by everything the host
relays at once:

- STARDUST1-S (100 Mbit/s, about 12 MB/s) would cap a single download below
  what the path can do.
- **DEV1-S (200 Mbit/s, about 25 MB/s), roughly €9.50 a month all-in,** is the
  sensible start.
- Move to DEV1-M or DEV1-L if many VMs pull artifacts at once. Watch the
  relay's `azr0` rx/tx in `wg show` or with `ip -s link`.

## Install runbook

The host stays usable at every step. Routing changes only when the health
check sees a working relay **and** a simulated VM packet routes into the
tunnel. Do the steps in this order. Keep a second shell open on the runner
host for the rollback command in step 6.

### 1. Create the relay VM

In the Scaleway console or CLI, create a DEV1-S in **nl-ams-1** (or
fr-par-2) running Ubuntu 24.04 or 26.04, with a flexible IPv4. Example with
`scw`:

```sh
scw instance server create type=DEV1-S zone=nl-ams-1 image=ubuntu_noble \
  name=azure-relay ip=new root-volume=b:20G
```

Then, on the relay:

```sh
sudo apt-get update && sudo apt-get install -y wireguard-tools nftables python3 curl
curl -fsSL https://tailscale.com/install.sh | sh && sudo tailscale up   # SSH will be Tailscale-only
```

Speed check, from the relay. Expect 10 MB/s or more to East US:

```sh
curl -s -o /dev/null -w '%{speed_download}\n' \
  "$(curl -s 'https://www.azurespeed.com/api/sas?regionName=eastus&blobName=100MB.bin&operation=download' | python3 -c 'import json,sys;print(json.load(sys.stdin)["url"])')"
```

### 2. Pre-flight on the runner host

```sh
git clone … && cd platinum/infra/runner-relay   # or copy infra/runner-relay/ over
sudo ./host-setup.sh preflight --vm-bridge pt-br0
```

It changes nothing lasting (it creates and deletes one test WireGuard link)
and checks:

- the kernel has WireGuard;
- ip rule priority 5300 and route table 7120 are free (or already ours);
- the WireGuard key path is one AppArmor lets `wg` read;
- it prints `src_valid_mark`, `rp_filter` (all and per bridge), the bridge's
  connected subnets and the VM return routes table 7120 will get.

Confirm by eye that the VM return routes cover every subnet the VMs use
(`10.42.0.0/16 pt-br0` on the runner host). If not, pass `--vm-subnet` in
step 4. Also note what `ip -4 rule show` prints now, to compare after.

### 3. Keys and relay

On the runner host:

```sh
sudo ./host-setup.sh keygen                # prints: host public key: <HOST_PUB>
```

A key from an earlier install in `/etc/azure-relay/wg.key` is moved to
`/etc/wireguard/azr0.key` and keeps its public key. On the relay VM:

```sh
sudo ./relay-setup.sh install --host-ip <HOST_PUBLIC_IP> --host-pubkey <HOST_PUB>
# prints: relay public key: <RELAY_PUB>; status shows azr0 and the nft table
```

On a relay that already ran an older version, run the same `install` again:
it moves the key, keeps the public key, and restarts the units.

### 4. Host install

```sh
sudo ./host-setup.sh install --relay-endpoint <RELAY_PUBLIC_IP>:51820 \
  --relay-pubkey <RELAY_PUB> --vm-bridge pt-br0
# optional: --vm-subnet 10.42.0.0/16 (the default), --relay-github on
```

`install` takes these steps:

1. Runs the pre-flight checks. If one fails it stops, and nothing has
   changed yet.
2. Downloads the prefix list. If that fails it stops here too.
3. Copies the scripts to `/usr/local/lib/azure-relay/` and writes
   `/etc/azure-relay/host.conf`.
4. Brings up `azr0`, fills table 7120 (VM subnets first, then the default),
   and loads the nft table.
5. Enables `azure-relay-host.service`, `azure-relay-health.timer` and
   `azure-relay-prefixes.timer`.
6. Runs one health check, which adds the rule if the relay answers and the
   VM path check passes.

Re-running `install` over a live install is safe. It is also how you apply
config changes.

### 5. Smoke checks

Right after install, on the runner host:

```sh
sudo /usr/local/lib/azure-relay/host-setup.sh status   # rule present, ~496 prefixes, units active, vm path ok
# VM traffic, without a VM: the kernel's own decision for a marked packet from
# a VM address on the bridge, reverse-path check included. Must say "dev azr0".
ip -4 route get 20.60.0.1 from 10.42.255.254 iif pt-br0 mark 0x7a000000
# "RTNETLINK answers: Invalid argument" here is the incident: roll back.
sudo /usr/local/lib/azure-relay/host-setup.sh vm-check  # same check, every bridge and subnet
# Host traffic: should be ~15 MB/s, not ~0.5
curl -s -o /dev/null -w '%{speed_download}\n' https://dotnetcli.blob.core.windows.net/dotnet/Sdk/8.0.100/dotnet-sdk-8.0.100-linux-x64.tar.gz
```

Then watch one real VM job that downloads artifacts or caches. Its download
step should finish in seconds, and `sudo wg show azr0 transfer` should grow
while it runs.

### 6. If anything looks wrong

```sh
sudo /usr/local/lib/azure-relay/host-setup.sh rollback
```

One command; VM and host traffic go direct again at once (the rule goes
first). See [Rollback](#rollback).

## Operate

- **Status:**
  - host: `sudo /usr/local/lib/azure-relay/host-setup.sh status`
  - relay: `sudo /usr/local/lib/azure-relay/relay-setup.sh status`
- **Logs:** `journalctl -u azure-relay-health -u azure-relay-prefixes -u azure-relay-host`
  shows every failover and restore, logged as "relay unreachable…" and
  "relay healthy…".
- **Refresh prefixes now:** `sudo /usr/local/lib/azure-relay/azure-prefixes.sh refresh`
- **Force direct temporarily:** `sudo systemctl stop azure-relay-health.timer && sudo ip rule del priority 5300`.
  Start the timer again to resume.
- **VM path:** `sudo /usr/local/lib/azure-relay/host-setup.sh vm-check`.
  The log line "VM return path check failed" means the health check found a
  VM subnet that would not route into the tunnel and removed the rule.
- **Tunables** live in `/etc/azure-relay/host.conf` and `relay.conf`, read by
  every script:
  - `AZR_SERVICE_TAG`;
  - `AZR_VM_SUBNETS` and `AZR_VM_BRIDGES`;
  - `AZR_RELAY_GITHUB` and `AZR_GITHUB_META_KEYS`;
  - `AZR_WG_DIR` (keep it under `/etc/wireguard` on Ubuntu 25.04+);
  - `AZR_PROXY_PORTS`;
  - `AZR_MTU`;
  - `AZR_TABLE`, `AZR_RULE_PRIO` and `AZR_MARK`;
  - the tunnel addresses (default `10.250.77.0/30`);
  - `AZR_DOWN_AFTER` and `AZR_UP_AFTER` (in the health-check environment).

  After editing, re-run `install` with the same flags.

## Rollback

One command on each side. Both are idempotent and safe to run on a
half-installed system.

```sh
sudo /usr/local/lib/azure-relay/host-setup.sh rollback     # on the runner host
sudo /usr/local/lib/azure-relay/relay-setup.sh rollback    # on the relay
```

**Host rollback:**
- stops and removes the units;
- deletes the `ip rule` first, then every route it put in table 7120 (the
  default and the VM subnet routes);
- deletes nft table `inet azure_relay` (the only table it ever created);
- deletes `azr0`;
- removes `/usr/local/lib/azure-relay`.

**Relay rollback:**
- removes its units, table, `azr0`, sysctl and modules-load files;
- restores `ip_forward` to its value before install.

Both keep the WireGuard key (`/etc/wireguard/azr0.key`) and
`/etc/azure-relay` (config, prefix lists) so you can reinstall with the same
keys. Add `--purge` to delete those too. Then delete the Scaleway
instance and its flexible IP.

## Testing

`infra/runner-relay/test/netns-test.sh` builds a host, a VM, a relay and an "internet"
in network namespaces. The host is set up like the runner host:
`src_valid_mark=1`, strict `rp_filter` on the VM bridge `pt-br0`, and a
stand-in for the VM provider's tables (SNAT only on the uplink, an input
chain that drops new connections). The test then runs the real scripts
against them and checks:

- **Keys:** an old `/etc/azure-relay/wg.key` moves to the WireGuard dir with
  the same public key; the relay's key lives there too.
- **Routing:** table 7120 has the VM subnet; the smoke `ip route get` says
  `dev azr0`. VM and host traffic to Azure prefixes reaches the server from
  the relay's address, on both the proxied port and a forwarded port. Other
  traffic still comes from the host's address. 8 MB transfers pass through
  the tunnel.
- **VM return route lost:** `vm-check` flags it; the next health check
  re-adds it.
- **Reinstall:** `install` over a live install, with `--relay-github on`
  (GitHub server via relay, 3 prefixes) and then `off` (GitHub direct).
- **Failover at timer cadence:** with the health check every 10 s and the
  default 2 failed checks, the relay box dropping off the network sends VM
  traffic direct in about 20 s, and it comes back once the box returns.
- **Failover, fast:** tunnel down or proxy down removes the rule and traffic
  goes direct; recovery restores the rule.
- **Self-heal:** a flushed table is reloaded.
- **Prefix refresh:** a bad refresh keeps the old list.
- **Rollback:** both rollbacks remove everything (including keys with
  `--purge`), a second run succeeds, and the provider's tables are intact.

Against the scripts before this change, the same test reproduces the
incident: the rule goes in, host traffic is relayed, and every VM request to
Azure gets no answer.

```sh
bash infra/runner-relay/test/run-in-docker.sh     # any machine with Docker (privileged container, Ubuntu 26.04)
AZR_TEST_IMAGE=ubuntu:24.04 bash infra/runner-relay/test/run-in-docker.sh
AZR_TEST_SCRIPTS=/abs/path/to/other/infra/runner-relay bash infra/runner-relay/test/run-in-docker.sh   # another version
sudo bash infra/runner-relay/test/netns-test.sh   # directly on Linux; CI runs this
```

The kernels Docker Desktop and CI use have no AppArmor, so the test checks
the key path, not the AppArmor denial itself.
