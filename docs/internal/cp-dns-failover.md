# A region's second control plane and DNS failover

A region API name (`us-east.api.platinum.dev`) is a DNS-only A record on the primary CP node.
Clients and every host agent (`CONTROL_PLANE_URL`) follow it.
A standby CP node of the region serves the same database. It is in the environment's `CP_HOSTS`, so every deploy keeps it on the released commit.
It runs `platinum-cp-dns-failover.service` (`infra/scripts/cp-dns-failover.sh`), which works like this:

- It probes the primary's `/health` every 10 s, on the primary's IP with the region name as SNI.
- **Fail over.** After 6 failed probes (60 s), if the standby's own CP answers and the standby reaches the internet, the record moves to the standby (TTL 60 s). Hosts reconnect to it, and it takes the region leader lease once the primary's lapses.
- **Fail back.** Once the record is on the standby, it moves back after 60 passing probes (10 min).
- Every change is logged to the journal and `/var/log/platinum-cp-dns-failover.log`.
- The Cloudflare token is the one caddy already holds for its DNS-01 certificates (`caddy.service.d/cf-token.conf`). It is read at start, sent on stdin to curl, and never printed.

## Set up a standby node

1. Add it to the region hosts' `PT_CP_EXTRA_IPS` (#4817), so they admit it on `:18048`.
   A node off the hosts' private network sets `PT_VSOCK_DIAL_PUBLIC=1` in `/etc/platinum/node.env` (#4820).
2. Add `alias=root@<ip>` to `CP_HOSTS` and its host key to `CP_KNOWN_HOSTS`, then dispatch `deploy-cp.yml` on the lane's branch with `cp_alias=<alias>`.
   Two preflights must pass first: netplan pinned by MAC (`verify-nic-pinned.sh`), and the CI deploy key authorized.
3. Fit both nodes in the database's connections. Each node's startup line `[db] pool budget ok: N of M usable` counts only itself.
   us-cp alone budgets 53 of us-east's 97 (16 request + 33 fixed lanes + 4 global), and a second node at the same size would pass 100 under load.
   The standby sets `PT_DB_POOL_MIN=0` (it holds no floor) and a small `PT_DB_POOL_MAX` in its `node.env`. After a failover, the primary's connections are gone.
4. Turn on `flags.sandbox_events_db_wake` (#4822). Otherwise a create served by the node the hosts do not report to waits up to 500 ms after its sandbox is running.
   Turn on `flags.snapshot_resolve_followers` too. Otherwise every create the standby serves cold-boots, because only the region leader resolves warm snapshots: prod us-east 2026-12-25, 6/6 cold through the standby (301-528 ms) against 6/6 restored through the leader (184-315 ms). `GET /internal/admin/snapshot-resolve` on the standby shows its follower passes and the configs it holds.
5. Install the watchdog:
   ```
   printf 'NAME=us-east.api.platinum.dev\nPRIMARY=<primary ip>\nSELF=<this ip>\n' > /etc/platinum/cp-failover.env
   install -m0644 /opt/platinum/infra/systemd/platinum-cp-dns-failover.service /etc/systemd/system/
   systemctl daemon-reload && systemctl enable --now platinum-cp-dns-failover
   ```
   Dry run first: `DRY=1 /opt/platinum/infra/scripts/cp-dns-failover.sh` logs what it would change.

## Serve the region's sandbox wildcard from the standby

`*.<region>.sbx.platinum.dev` (previews, browsers' CDP URLs) is a DNS-only A record too. Caddy on whichever node it points at terminates TLS (its `sbx.caddy` site holds the wildcard certificate) and that node's CP proxies each request to the sandbox's host.
Every CDP command is one round trip through it, so the wildcard belongs on the node nearest the clients and the hosts. In us-east that is the Ashburn standby: 0.65 ms from the Ashburn clouds, 2.1 ms from the Vint Hill host and 7 ms from the New York host. The New York primary is 7 ms from Ashburn, so a browser on the Vint Hill host paid about 14 ms per command through it, against about 3 ms through Ashburn.

1. Check that the standby serves the wildcard certificate: `echo | openssl s_client -connect 127.0.0.1:443 -servername x.<region>.sbx.platinum.dev` on it.
2. Point the wildcard at the standby (TTL 60) once a browser's CDP URL works through it (`curl --resolve <cdp host>:443:<standby ip> https://<cdp host>/json/version?t=…`).
3. Install the watchdog on the PRIMARY. It moves the wildcard back to the primary while the standby is down:
   ```
   printf 'NAME=*.us-east.sbx.platinum.dev\nPROBE_NAME=us-east.api.platinum.dev\nPRIMARY=<standby ip>\nSELF=<primary ip>\n' > /etc/platinum/sbx-failover.env
   install -m0644 /opt/platinum/infra/systemd/platinum-sbx-dns-failover.service /etc/systemd/system/
   systemctl daemon-reload && systemctl enable --now platinum-sbx-dns-failover
   ```
   Here PRIMARY is the node the wildcard prefers (the standby) and SELF is the fallback, the node the watchdog runs on. `PROBE_NAME` is the name whose `/health` it probes on PRIMARY's IP, since a wildcard has no name to probe.
