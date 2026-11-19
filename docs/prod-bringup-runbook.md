# Platinum prod bring-up runbook (turnkey)

Greenfield production fleet, separate from the dev domain. Provision **in this
order** — each step depends on the previous. The BOM decision (Scaleway +
PlanetScale, ~€740/mo, scale 1→2 for HA) lives in the project notes; this doc is
the *how*, with exact commands.

> Layout: **1 CP box** (Scaleway STANDARD3-X4C-16G, Ubuntu 24.04, nl-ams) +
> **1 sandbox host** (EM-I520E-NVMe EPYC Siena + 10 Gbps Private Network) +
> **PlanetScale Postgres PS-10** (EU region, transaction pooler). CP and host are
> separate boxes → the `:18048` RPC proxy is in play (split-box).

Conventions: `<CP_IP>` / `<HOST_IP>` are the public IPs; `api.platinum.dev` is the
CP's public hostname. Run CP steps on the CP box, host steps on the host box.

---

## 0. Generate all secrets up front

Generate once, keep them in your password manager — several must be **identical**
on both boxes. Run locally:

```sh
echo "ADMIN_TOKEN=$(openssl rand -hex 32)"            # CP super-admin + host bearer
echo "EDGE_HMAC_SECRET=$(openssl rand -hex 32)"       # edge<->CP request signing
echo "PT_SECRETS_KEY=$(openssl rand -hex 32)"         # stored-secret encryption (64 hex)
echo "PT_BAUTH_SECRET=$(openssl rand -hex 32)"        # Better Auth JWT signing
echo "PT_PROXY_TOKEN=$(openssl rand -hex 32)"          # :18048 bearer (CP == host)
# Snapshot-signing seed — 32-byte ed25519, base64url, NO padding. PIN IT: if unset
# the CP uses an ephemeral key and every signed snapshot is invalidated on restart.
echo "PT_SIG_PRIVATE_KEY=$(openssl rand 32 | basenc --base64url | tr -d '=')"
```

The CP **refuses to boot** in `PT_PRODUCTION=1` if `ADMIN_TOKEN`, `EDGE_HMAC_SECRET`,
`PT_SECRETS_KEY`, or `PT_BAUTH_SECRET` is missing/the dev default (auth.ts, hmac.ts,
secrets.ts, auth/index.ts). `PT_SIG_PRIVATE_KEY` only warns — but pin it.

---

## 1. PlanetScale Postgres (do this first — the CP needs DATABASE_URL)

1. Create a **PS-10 Postgres** database in an **EU region** (Frankfurt/Ireland —
   NOT us-east-1, or every query eats ~80ms transatlantic). Default storage
   (Amazon EBS, ~10 GB) is fine — the schema is ~431 MB of low-I/O metadata.
2. Create a password, and copy the **transaction-pooler** connection string (PSBouncer),
   not the direct one. It looks like:
   `postgres://<user>:<pass>@<host>.<region>.psdb.cloud:5432/<db>?sslmode=require`
3. **Pooler caveat (already handled in code):** the transaction pooler does not
   keep prepared statements or `LISTEN/NOTIFY` across checkouts. The CP
   (`db/client.ts`) and edge (`edge/src/server.ts`) already set `prepare:false`
   and poll for token revocation instead of `LISTEN` — no action needed, just
   don't swap in the direct/session endpoint expecting `LISTEN` to work.

---

## 2. Provision the CP box

Scaleway STANDARD3-X4C-16G, Ubuntu 24.04, nl-ams. As root:

```sh
# Bun + git + caddy (TLS terminator) + the repo
curl -fsSL https://bun.sh/install | bash && ln -sf ~/.bun/bin/bun /usr/local/bin/bun
apt-get update && apt-get install -y git caddy
# The sandbox edge needs ONE wildcard certificate per region (DNS-01), which
# stock Caddy cannot issue. Swap in the build with the Cloudflare DNS module and
# give the service the token (a root-only file, never the Caddyfile). Not
# `Environment=` in a drop-in: any local user reads that with `systemctl show
# caddy`, and `systemctl cat caddy` prints it. And not the stock `--environ`,
# which writes caddy's whole environment, the token with it, to the journal on
# every start. systemd reads the file as root before dropping to the caddy user.
caddy add-package github.com/caddy-dns/cloudflare
caddy list-modules | grep -x dns.providers.cloudflare      # must print the module
install -d -m 0755 /etc/systemd/system/caddy.service.d
( umask 077; printf 'CLOUDFLARE_API_TOKEN=%s\n' "$CF_DNS_EDIT_TOKEN" > /etc/caddy/cf-token.env )   # DNS-edit token for the platinum.dev zone
# A node that still has Environment= in cf-token.conf moves it without printing it
# (instead of the line above; Dev's CP was moved so on 2026-10-21):
#   ( umask 077; sed -n 's/^Environment=CLOUDFLARE_API_TOKEN=/CLOUDFLARE_API_TOKEN=/p' \
#       /etc/systemd/system/caddy.service.d/cf-token.conf > /etc/caddy/cf-token.env )
printf '[Service]\nEnvironmentFile=/etc/caddy/cf-token.env\nExecStart=\nExecStart=/usr/bin/caddy run --config /etc/caddy/Caddyfile\n' \
  > /etc/systemd/system/caddy.service.d/cf-token.conf
systemctl daemon-reload && systemctl restart caddy
systemctl show caddy -p Environment --value | grep -c CLOUDFLARE   # must print 0
git clone https://github.com/kubet/platinum /opt/platinum   # or rsync your tree
```

With the token and the module present, `infra/caddy/install-sbx-edge.sh` (run by
every deploy) serves `*.<region>.<PT_SBX_DOMAIN>` from one wildcard certificate.
Without the module it refuses and prints the fix rather than falling back to one
Let's Encrypt certificate per sandbox (50 per week per domain; us-east had issued
40 by 2026-10-02, and every new box's first preview waited 3-5 s on issuance).
Without a token it stays on per-hostname on-demand certificates.

The CP runs as the blue-green templated unit `platinum-control-plane@{blue,green}`
reading `/etc/platinum.env`. Install the unit:

```sh
install -m0644 /opt/platinum/infra/systemd/platinum-control-plane@.service /etc/systemd/system/
```

---

## 3. CP env + first migration + boot

```sh
umask 077
cat > /etc/platinum.env <<EOF
PT_PRODUCTION=1
DATABASE_URL=postgres://<user>:<pass>@<host>.<region>.psdb.cloud:5432/<db>?sslmode=require
ADMIN_TOKEN=<from step 0>
EDGE_HMAC_SECRET=<from step 0>
PT_SECRETS_KEY=<from step 0>
PT_BAUTH_SECRET=<from step 0>
PT_SIG_PRIVATE_KEY=<from step 0>
PT_AUTH_BASE_URL=https://api.platinum.dev
PT_COOKIE_DOMAIN=.platinum.dev
PT_AUTH_TRUSTED_ORIGINS=https://platinum.dev,https://www.platinum.dev
# RPC to the host (filled in step 6 once you know HOST_IP + have the cert)
PT_PROXY_TOKEN=<from step 0>
# S3/CAS for templates + cross-host snapshots (set BEFORE the host registers)
PT_S3_ENDPOINT=https://s3.nl-ams.scw.cloud
PT_S3_BUCKET=<bucket>
PT_S3_ACCESS_KEY=<key>
PT_S3_SECRET_KEY=<secret>
PT_S3_REGION=nl-ams
PT_S3_PREFIX=prod
EOF

# First migration — versioned, expand-only, idempotent. (deploy-bundle.sh runs
# this automatically before every swap; for the cold first boot, run it once.)
cd /opt/platinum/apps/api && DATABASE_URL="$(grep -m1 ^DATABASE_URL= /etc/platinum.env | cut -d= -f2-)" bun src/db/migrate.ts

systemctl daemon-reload
systemctl enable --now platinum-control-plane@green
curl -fsS localhost:3000/health && echo "  ✓ CP healthy"
```

Thereafter, deploys are automatic: **push to `main`** triggers
`.github/workflows/deploy-cp.yml` (health-gated blue-green via
`deploy-bundle.sh` + `cp-swap.sh`). Manual: `PT_NO_BUILD=1 infra/deploy-bundle.sh pt-cp`.

---

## 4. DNS + TLS

Point `api.platinum.dev` at `<CP_IP>` (through Cloudflare if you want a CDN for
the public web; the host pins the CP's direct IP in `/etc/hosts` so its 40 req/s
poll bypasses the CDN — see step 6's `PT_CP_IP`). Front the CP with caddy for
Let's Encrypt:

```sh
cat > /etc/caddy/Caddyfile <<EOF
api.platinum.dev {
  reverse_proxy localhost:3000
}
EOF
systemctl reload caddy
```

The web frontend (apps/web, Next.js) deploys separately on Vercel at
`platinum.dev` and proxies `/v1/*`, `/internal/*`, `/api/*` to `api.platinum.dev`
via `apps/web/next.config.ts` rewrites — nothing to do on the CP for it.

---

## 5. Provision the host box

EM-I520E-NVMe, Ubuntu 24.04, same region (nl-ams), attached to the 10 Gbps
Private Network. `host-install.sh` installs the runtime deps and nft and builds
the agents; just clone the repo first:

```sh
git clone https://github.com/kubet/platinum /opt/platinum    # PT_REPO default
```

**Mint a bootstrap token on the CP** (single-use, gates the host's first register):

```sh
# on the CP (or anywhere with ADMIN_TOKEN):
curl -fsS -X POST https://api.platinum.dev/v1/admin/hosts/bootstrap-tokens \
  -H "authorization: Bearer $ADMIN_TOKEN" | jq -r .token       # → htok_...
```

---

## 5b. One-command install (the path prod hosts actually use)

Steps 5-6 are the manual path. Every prod host since node-2-replacement was
installed with the CP-served installer instead, and that is the path to use for
a new box. Mint a token (region **and** zone — the fleet is `eu-west` /
`nl-ams-2`; the token endpoint's `install_command` carries both):

```sh
curl -fsS -X POST https://api.platinum.dev/v1/admin/hosts/bootstrap-tokens \
  -H "authorization: Bearer $ADMIN_TOKEN" -H 'content-type: application/json' \
  -d '{"label":"node-7","region":"eu-west","zone":"nl-ams-2","ttl_seconds":3600}' | jq -r .install_command
```

Paste the printed command on the fresh box as `ubuntu` (it sudo's). It phones
home immediately (the host shows as `installing` in the admin topology), then:
RAID0 xfs data volume across the free NVMe partitions (a small-OS Scaleway
layout; a whole-disk image falls back to a loop file), bridge/NAT, Cloud
Hypervisor fork, guest kernel, the `:18048` vsock proxy with CP auto-trust,
`host.env` with the fleet S3 + observability env, the **edge proxy on :80**
(the install FAILS before enabling the host-agent if :80 does not answer), and
reboots into the hardened kernel cmdline. After the reboot the agent registers,
self-tests and promotes the host to `ready` on its own.

A host **cannot be held out of traffic during install**: a bootstrap-token
register is refused (409) against any row state other than `installing` /
`verifying`, so setting the row `draining` before the reboot makes the
post-reboot register fail and the host never adopts its key. If that happens,
`DELETE /v1/admin/hosts/<host_id>` and let the installer's announce re-create
the row. A new host takes traffic the moment its self-test passes; the
installer's `:80` gate and the CP's proxy/edge probes stand between a broken
host and `ready`. To check a host after the fact, migrate a stopped sandbox
onto it and resume it (the target only needs a fresh heartbeat):

```sh
curl -fsS -X POST https://api.platinum.dev/v1/sandboxes/<sbx>/migrate \
  -H "authorization: Bearer $ADMIN_TOKEN" -H 'content-type: application/json' -d '{"target_host_id":"<host_id>"}'
```

Expect the first spawn of each template on a fresh host to take 60-120 s
(cold CAS: a 7 GB rootfs comes from S3); the slow-boot cordon that fires on
it lifts by itself once boots complete.

Then add the public IP to the GitHub `Production` environment's `HOSTS`
variable so `Deploy Hosts` rolls it with the fleet.

---

## 6. Install the host (auto-gens the CA:TRUE proxy cert)

The headline footgun this automates: the `:18048` cert **must** be self-signed
with `basicConstraints=critical,CA:TRUE`, or the CP's reachability probe rejects
it (x509 self-signed) and **silently excludes the host from scheduling** — the
3-week waw-3 incident. `host-install.sh` now generates it correctly and prints
the second half (registering it on the CP) so it can't be forgotten.

On the host, as root:

```sh
PT_BOOTSTRAP_TOKEN=htok_...                # from step 5
PT_API_URL=https://api.platinum.dev \
PT_ADMIN_TOKEN=<ADMIN_TOKEN from step 0> \ # long-lived bearer (NOT the bootstrap token)
PT_CP_DIRECT_IP=<CP_IP> \                  # /etc/hosts pin → host<->CP bypasses CDN
PT_RPC=1 \                                 # split-box: turn on the :18048 proxy
PT_RPC_TOKEN=<PT_PROXY_TOKEN from step 0> \              # MUST match the CP
PT_CP_IP=<CP_IP> \                         # nft-allowlists :18048 to the CP only
PT_S3_ENDPOINT=... PT_S3_BUCKET=... PT_S3_ACCESS_KEY=... PT_S3_SECRET_KEY=... \
PT_S3_REGION=nl-ams PT_S3_PREFIX=prod \
REGION=nl-ams \
bash /opt/platinum/infra/scripts/host-install.sh
```

When it finishes it prints an **ACTION REQUIRED** block with the host's cert PEM.
Do exactly that on the CP:

```sh
# on the CP — add the host cert to the CP's trust bundle, then point the CP at it
mkdir -p /etc/platinum/tls
cat >> /etc/platinum/tls/host-proxy-ca.pem    # paste the printed PEM, Ctrl-D
# add these to /etc/platinum.env (PT_PROXY_TOKEN is already there from step 3):
#   PT_PROXY_URL=https://<HOST_IP>:18048
#   PT_PROXY_CA=/etc/platinum/tls/host-proxy-ca.pem
systemctl restart platinum-control-plane@green   # CA bundle is read once at boot
```

Within ~30s the host flips to `proxy_reachable` (the `host-health` probe runs
every 30s) and becomes schedulable. Verify:

```sh
curl -fsS https://api.platinum.dev/v1/admin/hosts -H "authorization: Bearer $ADMIN_TOKEN" \
  | jq '.[] | {id, region, proxy_reachable, cpu_total, ram_total}'
```

---

## 7. Build the app template against the prod domain

The app sandbox template is built from the comp repo via the Platinum API
(`from-image` + `capture: stateful`). Build it against the **prod app domain**
(stable `api.example.*`), not a dev cloudflare quick-tunnel — a throwaway tunnel
makes `APP_URL=localhost` and the capture step never exits 0 (the dev-only
flapping artifact). The opencode one-time sqlite migration is already baked into
the comp image, so capture serves opencode-ready forks. Confirm the snapshot
built on the host (`/v1/admin/...` template status = ready on all hosts) before
smoke-testing.

---

## 8. Smoke test

```sh
T=$ADMIN_TOKEN; API=https://api.platinum.dev
# pick a template that exists (the app one from step 7, or pt-base if seeded)
TPL=$(curl -fsS $API/v1/templates -H "authorization: Bearer $T" | jq -r '.[0].id // .[0].name')
# create → exec → delete on the platinum API directly. Omit region: the scheduler
# places on the only reachable host (your nl-ams host). Add region once nl-ams is
# registered as a public region (src/regions.ts).
SBX=$(curl -fsS -X POST $API/v1/sandboxes -H "authorization: Bearer $T" \
  -H 'content-type: application/json' -d "{\"template\":\"$TPL\"}" | jq -r .id)
curl -fsS -X POST $API/v1/sandboxes/$SBX/exec -H "authorization: Bearer $T" \
  -H 'content-type: application/json' -d '{"cmd":"uname -a"}' | jq .
curl -fsS -X DELETE $API/v1/sandboxes/$SBX -H "authorization: Bearer $T"
```

Then run one real **app** session end-to-end (create → opencode chat) and
confirm p50 create→running is sub-second and runtime-ready on first run.
`GET /status` and `/status.json` expose the public SLIs.

---

## 9. Scale 1 → 2 (HA, later)

- **CP HA:** stand up a 2nd CP box identical to steps 2-4, put both behind an
  **L4 / TCP-passthrough** load balancer (not L7 — WS/PTY are long-lived TCP and
  leader-election is lease-based, so any node can serve any request). The CP
  singletons (reconciler, GC, host-health, …) are already leader-gated via a DB
  lease — running two is safe.
- **2nd host:** repeat steps 5-6 with a fresh bootstrap token. All EM-I-series
  are EPYC Siena → one snapshot pool, so templates/snapshots fork freely across
  them. Add its alias to `infra/hosts.fleet` so `deploy-hosts.sh` rolls it.

### Rolling host code

`infra/deploy-hosts.sh` now reads the fleet from (first match) `$PT_HOST_FLEET`
→ `infra/hosts.fleet` (one ssh alias per line; see `hosts.fleet.example`) → the
dev default. For prod, create `infra/hosts.fleet` with your host aliases. CI:
`gh workflow run deploy-hosts.yml -f hosts="pt-host-ams-1 pt-host-ams-2"` (hosts
are live VMs → manual, never auto).

---

## Deferred / known follow-ups

- **Drop the shared `ADMIN_TOKEN` from hosts (per-host-key, "Model B").** The CP
  already mints a per-host `pt_live_…` key (scope `host:*`, bound to the host id —
  impersonation-proof) at bootstrap-register and accepts it for `/commands/poll`
  etc. But the host-agent's outbound bearer (`hostKey`, main.go:56) is frozen at
  init to `PT_HOST_KEY`/`ADMIN_TOKEN` and never adopts the minted key — so today
  the proven path ships the shared admin token (Model A, used above). Completing
  Model B is a ~1-line agent change (have `hostKey` adopt `loadHostKey()` /
  `resp.ApiKey`) **plus** e2e validation against a real CP, then set per-host
  `PT_HOST_KEY` and drop `ADMIN_TOKEN` from host.env. The dedicated
  `PT_RPC_TOKEN` (step 6) already keeps the `:18048` exec surface off the
  shared token, which is the higher-blast-radius half.
- **mTLS on `:18048` (layer 3).** The proxy is already protected by nft IP-allow +
  pinned TLS + bearer + sandbox-id scope. To also require a CP client cert, set
  `PT_RPC_CLIENT_CA` on the host and `PT_PROXY_CLIENT_CERT/_KEY` on the
  CP — see DEPLOY.md "Generating the mTLS keypair".
- **`PT_VMLINUX_SHA256` pin.** `get-vmlinux.sh` accepts a sha256 pin so a changed
  mirror can't ship a mismatched kernel. Capture the hash on first build and set
  it in the host template-build env to lock it.
