# Prod rollout — Scaleway

How we take the control plane from one box (`pt-cp`) to an HA prod cell, with a
`prod` branch. No new services, no rewrite — same Bun-on-systemd CP, same
blue-green swap, just rolled across 2 nodes behind a load balancer.

## Branch / environment model

| Branch | Deploys to | How |
|---|---|---|
| `main` | **development** CP | auto on push (`deploy-cp.yml`) |
| `staging` | **staging** CP | fast-forward promotion from `main` |
| `prod` | **production** CP | fast-forward promotion from `staging` |

Use `promote-staging.yml` for `main → staging`.
Use `promote-prod.yml` for `staging → prod`.
Both workflows refuse divergent or out-of-lane commits.
Rollback starts with a revert on `main`, then follows the same promotion path.

## What changed in the repo (the whole change)

1. `deploy-bundle.sh` now takes **N nodes**: `deploy-bundle.sh cp1 cp2` rolls each
   sequentially. One arg = today's behaviour, untouched. Safe because each node's
   swap is already zero-downtime (SO_REUSEPORT) and migrations are idempotent, so
   a half-rolled fleet keeps serving (expand-only schema tolerated both sides).
2. `deploy-cp.yml` reads `CP_HOSTS`, `CP_KNOWN_HOSTS`, and `DOTENV_PRIVATE_KEY`
   from the selected GitHub Environment. Empty configuration fails before deployment.

That's it. No new daemon, no orchestrator, no LB-drain dance — the per-node
zero-downtime swap means we don't even pull a node out of the LB to deploy it.

## Prod topology (one VPC, region fr-par)

```
user → Scaleway LB (L4/TCP passthrough :443, HA)
     → CP node A / CP node B   (Caddy → Bun CP, leader-elected reconciler)
     → bare-metal hosts (microVMs)
DB:  Scaleway Managed PostgreSQL (HA standby), private-network only
S3:  Scaleway Object Storage (CAS)
```

- **CP = 2 Scaleway Instances**, not bare metal, not co-located with a host
  (control/data-plane isolation). PRO2-S/M class; size up after a load test.
- **LB = L4 passthrough** so Caddy still terminates TLS + does wildcard/L7/WS
  (see `infra/caddy/`). Do not let the LB terminate TLS or wildcard ACME breaks.
  Every CP node, in every region, needs Caddy built with
  `dns.providers.cloudflare` and `CLOUDFLARE_API_TOKEN` in the caddy unit's
  environment (`docs/prod-bringup-runbook.md` §2); the deploy's
  `install-sbx-edge.sh` refuses a node that has the token but not the module.
- **PG = Managed PostgreSQL, HA mode**, attached to the private network. Stop
  self-hosting on the CP box.
- **Hosts = bare-metal** (hardware virtualization), provisioned via the existing
  `/install.sh` bootstrap (or the Scaleway provision endpoint in
  `docs/SCALEWAY-INTEGRATION.md`).
- **Everything on one VPC private network** — Scaleway attaches Instances + EM +
  Managed DB + LB to the same PN (this is the reason Scaleway fits well here:
  one network, no Cloud/Robot split).

## Provision (scw CLI — concrete)

```sh
scw vpc private-network create name=pt-prod region=fr-par
# 2 CP instances
scw instance server create name=cp1 type=PRO2-S image=ubuntu_jammy zone=fr-par-1
scw instance server create name=cp2 type=PRO2-S image=ubuntu_jammy zone=fr-par-2
# attach each to the PN (scw instance private-nic create ...)
# Managed PG, HA, private-network only
scw rdb instance create name=pt-prod engine=PostgreSQL-15 is-ha-cluster=true \
  node-type=DB-DEV-S region=fr-par
# Load balancer (L4 passthrough), backend = cp1+cp2:443, TCP health check
scw lb lb create name=pt-prod type=LB-S zone=fr-par-1
# Object storage bucket for CAS
scw object bucket create name=pt-prod-cas region=fr-par
```

Adjust SKUs after sizing. Bootstrap each CP node the same way `pt-cp` was
(install bun, `/etc/platinum.env`, systemd unit) — or snapshot `pt-cp` to an
image and clone it twice, then re-point `DATABASE_URL` at Managed PG.

## CI → private nodes (the one real gotcha)

GitHub Actions runs outside the VPC, so it can't reach private CP IPs. Pick one:
- **Public IP on each CP node, firewalled** to GitHub's Actions IP ranges + the
  deploy key (what `pt-cp` does today — simplest, fine for 2 nodes).
- **Bastion**: set the `alias=ip` to a jump-host-forwarded address.

Set `CP_HOSTS="cp1=<reachable-ip> cp2=<reachable-ip>"` and `CP_KNOWN_HOSTS`
inside the Production GitHub Environment. Reuse `CP_DEPLOY_SSH_KEY`.

Every sandbox host in a GitHub Environment's `HOSTS` variable must authorize
the public half of the repository `CP_DEPLOY_SSH_KEY` for the `ubuntu` user.
`deploy-hosts.yml` now checks that before compiling or syncing and prints the
exact public key needed when a fresh host is missing it.

## Cutover (current pt-cp → Scaleway prod, minimal downtime)

1. Stand up the 2 CP nodes + LB + Managed PG in the VPC (above).
2. Migrate the DB: dump `pt-cp`'s PG → restore into Managed PG (or use it as the
   new primary; one short maintenance window for the final dump+switch).
3. Set Production `CP_HOSTS` and `CP_KNOWN_HOSTS`; point both nodes'
   `DATABASE_URL` at Managed PG.
4. Protect the `staging` and `prod` promotion branches.
5. Promote `staging → prod`; the workflow rolls every production node.
6. Flip DNS / the LB to the new nodes; keep `pt-cp` warm as rollback for a day.
7. Re-point host `CONTROL_PLANE_URL` at the LB; hosts re-register (rolling, via
   `deploy-hosts`).

Every control-plane deployment runs both committed migration lanes before its
blue-green swap: checksum-tracked Drizzle migrations and the idempotent
`apps/api/migrations/*.sql` operational files. The latter is where concurrent
hot-table indexes live; skipping it is not a supported deployment path.

## Host updates in prod (unchanged + one gap)

Hosts already roll zero-downtime: `KillMode=process` keeps microVMs alive across a
host-agent restart (proven 6997/6997, max gap 26ms; `infra/zdt-probe`). Reboots
use drain (`POST /v1/admin/hosts/:id/drain`) → reconciler cold-migrates stopped
sandboxes off, ephemeral auto-stop empties the rest. **Gap to close later:**
hypervisor updates aren't in the pipeline — they need a manual rebuild +
drain-reboot. Fold a hypervisor-version check into `deploy-hosts` when it matters.

## Verify / rollback

- After a prod deploy the workflow checks every node reports the new
  `git:<sha>` on its active health port (fails the run otherwise).
- Health gate + auto-rollback per node means a broken build never takes traffic;
  the LB only ever sees healthy nodes.
- Full rollback: revert the prod commit (re-deploys prior code) or `pt-cp` stays
  warm during the cutover window.

## To verify before go-live (not yet confirmed)

PG HA failover behaviour/time · LB L4 passthrough preserves client source IP
(PROXY protocol)? · Private-network MTU + whether it spans fr-par AZs · CP
instance size under real WS/proxy load · Caddy memory at 10k+ WS.
