# DEPLOY.md — provisioning Platinum

> **Config for an existing control plane lives in the repo, not on the box.**
> `/etc/platinum.env` is rendered from the dotenvx-encrypted profiles
> (`apps/api/.env.dev`, `apps/api/.env.prod`) at deploy time. To change a value
> on a running CP, do NOT edit the file over SSH — run `bun run env:set` and
> commit. See **[docs/env-management.md](docs/env-management.md)**. The
> hand-written `/etc/platinum.env` blocks below are for bringing up a **brand
> new box**, where there is nothing to render from yet.

End-to-end deploy guide. Two topologies are supported:

| Topology | Boxes | Use case |
|---|---|---|
| **Single-box** (legacy) | One bare-metal host runs everything — control plane, Postgres, host-agent, edge-proxy, sandboxes. | Trial / single-tenant dev. Cheapest. |
| **Split-box** (recommended for prod / multi-host) | CP box (Bun + Postgres) + N sandbox hosts (host-agent + CH + edge-proxy). CP-→-sandbox-host RPC goes over an HTTPS vsock-rpc proxy with cert pinning + IP allowlist. | Production, multi-tenant, multi-host. |

Skip to ["Split-box deployment"](#split-box-deployment-control-plane--sandbox-hosts) if you already have a working single-box and want to move CP onto its own machine. The single-box steps below build the sandbox-host half — same procedure either way.

## Hardware requirements

- Linux x86_64 with KVM (`/dev/kvm` exists).
- ≥ 4 cores (more is better; 6+ recommended).
- ≥ 16 GB RAM (more = more sandboxes).
- ≥ 100 GB local NVMe.
- Public IP for the bare-metal box.

Tested on **Scaleway EM-B130E-NVMe-64G** (AMD EPYC 4245P, 6c, 60GB, 2× 1.02TB NVMe RAID1) in PAR2.

## Step-by-step

### 1. Provision the box

Pick any bare-metal provider with KVM access. Ubuntu 24.04 LTS is what we run on. The bootstrap script at `infra/01-bootstrap.sh` handles the rest.

```sh
# from the box, as root
git clone https://github.com/kortix-ai/platinum /opt/platinum
cd /opt/platinum/infra
sudo ./01-bootstrap.sh   # KSPP sysctls, GRUB cmdline, XFS loop file, platinum user, Postgres 16
sudo reboot              # apply nosmt, lockdown=integrity, hugepages
```

After reboot:

```sh
sudo /opt/platinum/infra/02-verify.sh   # confirm SMT off, KSM available, /dev/kvm present
sudo /opt/platinum/infra/03-network.sh  # creates pt-br0 (10.42.0.1/16), nftables NAT, persistence
sudo /opt/platinum/infra/ch/install.sh  # installs cloud-hypervisor v51.1 + ch-remote
```

### 2. Build the base template

```sh
cd /opt/platinum/infra/scripts
sudo ./get-vmlinux.sh                # uses the host kernel as the guest vmlinux
sudo ./build-guest-rootfs.sh         # alpine 3.20 + invm-agent + sshd + pt-init
```

Or build from a Docker image:

```sh
sudo ./template-from-docker.sh python:3.13-slim aec-python --size-mb 768
```

### 3. Build the Go agents

```sh
cd /opt/platinum/hosts/host-agent
go build -o /usr/local/bin/host-agent ./cmd/host-agent

cd /opt/platinum/hosts/invm-agent
CGO_ENABLED=0 GOOS=linux go build -ldflags='-s -w' -o /var/platinum/data/builds/invm-agent ./cmd/invm-agent
# Bake invm-agent into the rootfs (see template-from-docker.sh / build-guest-rootfs.sh
# for the mount-loop-and-cp pattern).
```

### 4. Install the control-plane and edge-proxy

```sh
cd /opt/platinum/apps/api
bun install
# DB migrations:
bunx drizzle-kit push   # creates orgs, hosts, sandboxes, etc. in the local Postgres

cd /opt/platinum/apps/edge
bun install
```

### 5. systemd units

The bootstrap script writes `/etc/systemd/system/platinum-*.service` for:

- `platinum-network.service`     — bridge + NAT (Type=oneshot, applied at boot)
- `platinum-control-plane.service` — Bun API on :3000
- `platinum-host-agent.service`  — Go agent (runs as root, polls control plane)
- `platinum-edge-proxy.service`  — Bun reverse proxy on :80

Enable + start:

```sh
sudo systemctl enable --now platinum-network platinum-control-plane platinum-host-agent platinum-edge-proxy
```

Verify:

```sh
sudo systemctl status platinum-control-plane platinum-host-agent platinum-edge-proxy
curl http://127.0.0.1:3000/health
```

### 6. Enable KSM

KSM does not deduplicate guest RAM. Guest memory is mapped `shared=on` (required
for snapshot/restore) and is never marked mergeable, so KSM merges none of it.
The host agent also turns KSM on and sets its own scan rate at startup
(`hosts/host-agent/cmd/host-agent/ksm.go`).

```sh
echo 1    | sudo tee /sys/kernel/mm/ksm/run
echo 1000 | sudo tee /sys/kernel/mm/ksm/pages_to_scan
echo 100  | sudo tee /sys/kernel/mm/ksm/sleep_millisecs
# Persist:
cat <<EOF | sudo tee /etc/tmpfiles.d/platinum-ksm.conf
w /sys/kernel/mm/ksm/run - - - - 1
w /sys/kernel/mm/ksm/pages_to_scan - - - - 1000
w /sys/kernel/mm/ksm/sleep_millisecs - - - - 100
EOF
```

### 7. Smoke test

```sh
curl http://127.0.0.1:3000/health

# create a sandbox — set PT_ADMIN_TOKEN from your env first
export PT_ADMIN_TOKEN="$(grep '^ADMIN_TOKEN=' /etc/systemd/system/platinum-control-plane.service.d/*.conf 2>/dev/null | head -1 | cut -d= -f3- | tr -d ' \"')"
curl -X POST http://127.0.0.1:3000/v1/sandboxes \
  -H "Authorization: Bearer $PT_ADMIN_TOKEN" \
  -H 'Content-Type: application/json' \
  -d '{"template":"pt-base","ram_mb":256}'

# wait for it to reach state=running (~10 s for first cold boot, then sub-50 ms via warm pool)
```

Run the verify suite (per wave, against the live cluster):

```sh
bash verify/p0-features-e2e.sh
bash verify/p1-features-e2e.sh
bash verify/p1-wave2-e2e.sh
bash verify/p1-wave3-e2e.sh
bash verify/p1-wave4-security-e2e.sh
bash verify/p1-wave5-tenant-isolation-e2e.sh    # needs PT_PSQL (psql to CP DB)
bash verify/p1-wave6-s3-archive-e2e.sh           # needs PT_S3_* env
bash verify/p1-wave7-continuous-backup-e2e.sh    # needs psql + sudo on a sandbox host
bash verify/p1-wave8-bounty-audit.sh             # from outside the cluster
bash verify/perf-quick.sh                        # P50/P95 numbers
```

## Adding a second host (multi-host cluster)

**Modern flow (recommended).** Use the bundled one-line installer rather than steps 1-3:

```sh
# super-admin on the CP:
curl -X POST "$API_URL/v1/admin/hosts/bootstrap-tokens" \
  -H "Authorization: Bearer $ADMIN_TOKEN" -H 'Content-Type: application/json' \
  -d '{"region":"fr-par","zone":"fr-par-2"}'
# copy the `install_command` from the response, run it on the new box:
TOK=htok_…
curl -fsSL -H "Authorization: Bearer $TOK" $API_URL/install.sh \
  | sudo bash -s -- $TOK $API_URL fr-par fr-par-2
# auto-reboots, host-agent comes up on the post-reboot boot and self-tests:
#   kvm, data root, cloud-hypervisor, virtiofsd, invm-agent (static),
#   guest kernel (vmlinux), template-from-docker.sh, podman, zstd,
#   /lib/modules/$(uname -r) has vsock + virtiofs.
# On success the host flips to state=ready and the scheduler starts placing
# sandboxes. Failure: host stays in 'verifying' — `journalctl -u
# platinum-host-agent` for the specific reason.
```

**Dedicated host pool (e.g. fast CI hosts).** Add `"pool":"fast"` to the bootstrap-token body; the host joins that pool at its first register and only sandboxes created with `pool: "fast"` are placed on it (see OPS.md "Host pools"). An already-enrolled host: `curl -X PATCH "$API_URL/v1/admin/hosts/$HOST_ID/pool" -H "Authorization: Bearer $ADMIN_TOKEN" -H 'Content-Type: application/json' -d '{"pool":"fast"}'`. Enable the pool for the caller's org with `limits.org_overrides["<org>"].pools = ["fast"]`.

**Private network / tailnet control plane.** By default the installer firewalls the host's `:18048` to the CP's *public egress* IP (from api.ipify.org) and registers the host under its own public IP. When the CP reaches hosts only over a private network or a tailnet, set `PT_CP_ADVERTISE_IP=<CP private/tailnet IPv4>` in the CP env (used as the `:18048` allow rule) and pass the host's private/tailnet IP as the fifth argument (`… $TOK $API_URL <REGION> <ZONE> <HOST_IP>`, or `PT_HOST_IP` if your sudo keeps env). `HOST_IP` replaces auto-detect for registration, the `:18048` cert SAN, and `/etc/platinum/host.env` (`PUBLIC_IP` + `PT_INTERNAL_IP`). The host's registered public IP becomes `HOST_IP`. Point `API_URL` at the CP's private address too, so polls ride the same network. Both unset = unchanged behaviour.

**/boot preflight.** Before its first `apt-get` the installer runs `infra/scripts/boot-space-preflight.sh`. If `/boot` has less than 200 MB free (`PT_BOOT_MIN_FREE_MB`) or dpkg has unfinished work, it purges, oldest first, only kernels that are not running, not the GRUB default and not the pinned kernel (`PIN_KVER`). It logs every package, runs `dpkg --configure -a`, and stops the install with the numbers if dpkg still fails or `/boot` stays under 100 MB (`PT_BOOT_FAIL_FREE_MB`). On a healthy `/boot` it changes nothing. Set `PT_BOOT_PREFLIGHT_DRY_RUN=1` to see what it would remove.

**SMT is turned off on every host.** `01-bootstrap.sh` puts `nosmt` on the GRUB cmdline unconditionally (with `mds=full,nosmt`, `retbleed=auto,nosmt` and the rest), and `02-verify.sh` warns if SMT is still active. This is deliberate: SECURITY.md lists SMT off as a host hardening control, so tenant guests cannot attack each other through hyperthread side channels. There is no knob for it. It halves the thread count, so a 16-core/32-thread desktop CPU (e.g. Ryzen 9950X) comes up with 16 CPUs. Size capacity on cores.

For sandbox→CP RPC over an untrusted network you still need the vsock-rpc TLS cert + nft rules from the "Split-box deployment" section below; bake those into a systemd drop-in AFTER the installer's reboot, then `systemctl restart platinum-host-agent`.

**Legacy / manual flow.** Same steps 1-3 + 6 on the new host. For step 4-5, configure the host agent to point at the existing control plane's DATABASE_URL and the same `pt-br0` subnet (different IP range allocated by your scheduler). The new host registers itself into the `hosts` table on first heartbeat; the scheduler picks it up automatically.

## Split-box deployment (control plane ↔ sandbox hosts)

### What runs where

| Box | Listens on | Why |
|---|---|---|
| **CP box** | `:3000` API · `:5432` Postgres (allowlist) | API + admin panel + DB. Operators reach this. No sandbox bridge — never sees user-uploaded workloads. |
| **Sandbox host(s)** | `:80` edge-proxy (public) · `:18048` vsock-rpc HTTPS proxy (CP-IP-only) | Where CH runs. Where `pt-br0` lives. Where exposed-port URLs land. |

### Configuration

The same control-plane binary works in either mode — `PT_VSOCK_PROXY_URL` toggles. Unset → dial local unix sockets (single-box). Set → POST framed-JSON RPCs to the named HTTPS proxy. Same wire format on both paths so the rest of the code is naive.

### Provisioning the CP box

```sh
# (1) Install deps
apt-get install -y postgresql postgresql-contrib curl git
curl -fsSL https://bun.sh/install | bash

# (2) Provision Postgres (use a real password, not the dev default)
DB_PASS=$(openssl rand -hex 24)
sudo -u postgres psql <<SQL
CREATE USER platinum_admin WITH PASSWORD '$DB_PASS';
CREATE DATABASE platinum OWNER platinum_admin;
GRANT ALL ON SCHEMA public TO platinum_admin;
SQL

# (3) Open Postgres to the sandbox host (only). Single-IP allowlist in
#     pg_hba; iptables as belt-and-braces; postgresql.conf listens on *.
sed -i "s/^#\?listen_addresses.*/listen_addresses = '*'/" /etc/postgresql/*/main/postgresql.conf
echo "host platinum platinum_admin <SANDBOX_HOST_IP>/32 scram-sha-256" >> /etc/postgresql/*/main/pg_hba.conf
systemctl restart postgresql
iptables -I INPUT -p tcp --dport 5432 -j DROP
iptables -I INPUT -p tcp --dport 5432 -s <SANDBOX_HOST_IP> -j ACCEPT
iptables -I INPUT -p tcp --dport 5432 -s 127.0.0.1 -j ACCEPT
# :3000 (Bun CP) — localhost (caddy) + each sandbox host. The host edge
# proxies call the CP directly on :3000 for auto-resume (Bun's fetch does
# not reliably honor /etc/hosts pins, so the api domain isn't usable there).
iptables -I INPUT -p tcp --dport 3000 -j DROP
iptables -I INPUT -p tcp --dport 3000 -s <SANDBOX_HOST_IP> -j ACCEPT
iptables -I INPUT -p tcp --dport 3000 -s 127.0.0.1 -j ACCEPT
# NOTE: these rules are NOT persisted by default (nftables.service disabled) —
# re-apply after a CP reboot or wire them into /etc/nftables.conf + enable.

# (4) Bring schema across from any existing single-box deploy
# (single-box → split-box migration)
sudo -u postgres pg_dump --schema-only platinum > schema.sql
sudo -u postgres pg_dump --data-only --table=templates --table=orgs --table=api_keys platinum > essential.sql
# ship to new CP box, restore there.

# (5) Pin the sandbox-host's vsock-rpc cert. (Generate it on the sandbox
#     host first — instructions below — then `scp` cert.pem over.)
scp <SANDBOX_HOST>:/etc/platinum/tls/vsock-proxy.crt /etc/platinum-host-vsock-proxy.crt
chmod 644 /etc/platinum-host-vsock-proxy.crt

# (6) systemd unit — production env, fail-closed
cat > /etc/platinum.env <<EOF
PT_PRODUCTION=1
ADMIN_TOKEN=$(openssl rand -hex 32)
EDGE_HMAC_SECRET=$(openssl rand -hex 32)
DATABASE_URL=postgres://platinum_admin:$DB_PASS@127.0.0.1:5432/platinum
PT_VSOCK_PROXY_URL=https://<SANDBOX_HOST_IP>:18048
PT_VSOCK_PROXY_CA=/etc/platinum-host-vsock-proxy.crt
PUBLIC_HOST_IP=<SANDBOX_HOST_IP>
EDGE_PORT=80
# … S3 creds as in the single-box section
EOF
chmod 600 /etc/platinum.env

cat > /etc/systemd/system/platinum-control-plane.service <<'EOF'
[Unit]
Description=Platinum control plane (Bun)
After=network-online.target postgresql.service
Wants=network-online.target
[Service]
Type=simple
EnvironmentFile=/etc/platinum.env
WorkingDirectory=/opt/platinum/apps/api
ExecStart=/usr/local/bin/bun run src/server.ts
Restart=always
RestartSec=2
[Install]
WantedBy=multi-user.target
EOF
systemctl enable --now platinum-control-plane
```

### Provisioning the sandbox host(s)

Same single-box procedure (steps 1-6 above) PLUS:

```sh
# (a) Generate the vsock-rpc TLS cert. ECDSA P-256 — Bun's TLS client
#     doesn't accept ed25519. SAN binds the cert to this host's public IP.
#     basicConstraints=critical,CA:TRUE is NOT optional: the CP pins each host
#     cert as its own trust anchor, and a CA:FALSE cert is rejected with x509
#     "self-signed certificate" — the reachability probe then SILENTLY excludes
#     this host from scheduling (the 3-week waw-3 incident). Prefer the automated
#     path: `PT_VSOCK_RPC=1 … infra/scripts/host-install.sh` generates this for you.
mkdir -p /etc/platinum/tls
openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes \
  -keyout /etc/platinum/tls/vsock-proxy.key \
  -out    /etc/platinum/tls/vsock-proxy.crt \
  -subj '/CN=platinum-host-vsock-proxy' \
  -addext 'basicConstraints=critical,CA:TRUE' \
  -addext "subjectAltName=IP:$(curl -fsS https://api.ipify.org),IP:127.0.0.1" \
  -days 825
chmod 600 /etc/platinum/tls/vsock-proxy.key
chmod 644 /etc/platinum/tls/vsock-proxy.crt

# (b) systemd drop-in turns the proxy on. PT_VSOCK_RPC_CLIENT_CA flips it
#     into mTLS-mode — the host-agent then rejects connections that don't
#     present a client cert signed by the named CA (the CP's CA). Drop this
#     line on a single-box deploy or you'd need to also generate a client
#     cert for the local CP process.
mkdir -p /etc/systemd/system/platinum-host-agent.service.d
cat > /etc/systemd/system/platinum-host-agent.service.d/20-vsock-proxy.conf <<EOF
[Service]
Environment=PT_VSOCK_RPC_LISTEN=:18048
Environment=PT_VSOCK_RPC_TLS_CERT=/etc/platinum/tls/vsock-proxy.crt
Environment=PT_VSOCK_RPC_TLS_KEY=/etc/platinum/tls/vsock-proxy.key
Environment=PT_VSOCK_RPC_CLIENT_CA=/etc/platinum/tls/cp-vsock-client-ca.crt
EOF

# (c) Point host-agent at the CP box; same ADMIN_TOKEN as the CP's /etc/platinum.env
cat > /etc/systemd/system/platinum-host-agent.service.d/30-cp-prod.conf <<EOF
[Service]
Environment=ADMIN_TOKEN=<MATCHING_ADMIN_TOKEN>
Environment=CONTROL_PLANE_URL=http://<CP_BOX_IP>:3000
EOF

# (d) Edge-proxy points at CP box's Postgres and inherits the CP's ADMIN_TOKEN
mkdir -p /etc/systemd/system/platinum-edge-proxy.service.d
cat > /etc/systemd/system/platinum-edge-proxy.service.d/20-cp-url.conf <<EOF
[Service]
Environment=DATABASE_URL=postgres://platinum_admin:<DB_PASS>@<CP_BOX_IP>:5432/platinum
Environment=EDGE_HMAC_SECRET=<MATCHING_HMAC>
Environment=CONTROL_PLANE_URL=http://<CP_BOX_IP>:3000
Environment=ADMIN_TOKEN=<MATCHING_ADMIN_TOKEN>
EOF

# (e) Lock the vsock-rpc listener to the CP box's IP only. The chain name
#     `platinum_filter` already exists if you bootstrapped via infra/03-network.sh.
nft "add rule inet platinum_filter input tcp dport 18048 ip saddr <CP_BOX_IP> accept"
nft "add rule inet platinum_filter input tcp dport 18048 drop"

systemctl daemon-reload
systemctl restart platinum-host-agent platinum-edge-proxy
# Stop the bundled CP — the new CP box is in charge now
systemctl disable --now platinum-control-plane
```

### Defence-in-depth on the vsock-rpc proxy

The HTTPS endpoint at `:18048` is the most powerful API in the cluster — anyone with valid creds can `/exec` any guest. Five layers protect it:

1. **L4 firewall (nft)** — only the CP box's IP can SYN to `:18048`. Everyone else gets dropped (timeout, no info leak).
2. **TLS with pinned cert** — the CP only trusts the SAN-matched, self-signed cert from `/etc/platinum/tls/vsock-proxy.crt` (PEM pinned in `PT_VSOCK_PROXY_CA`). MITM with an attacker-supplied cert is rejected.
3. **mTLS client cert** — when `PT_VSOCK_RPC_CLIENT_CA` is set on the host-agent, the proxy refuses callers that don't present a cert signed by that CA. The CP authenticates as itself via `PT_VSOCK_PROXY_CLIENT_CERT` / `_KEY`. Pure-TLS without client cert no longer reaches the bearer-check layer. (See "Generating the mTLS keypair" below.)
4. **Bearer ADMIN_TOKEN** — same value on both boxes. Rotated by editing both `/etc/platinum.env` (CP) and the systemd drop-in (sandbox host).
5. **Per-request `sandboxId` scope** — proxy refuses paths that don't match a `sbx_` ULID; refuses to dial a vsock socket that doesn't exist locally.

#### Generating the mTLS keypair (CP box)

```sh
sudo mkdir -p /etc/platinum/tls && cd /etc/platinum/tls

# CA — signs client certs the CP presents
openssl ecparam -name prime256v1 -genkey -noout -out cp-vsock-ca.key
openssl req -x509 -new -key cp-vsock-ca.key -days 1825 \
  -subj "/CN=platinum-cp-vsock-ca" -out cp-vsock-ca.crt

# Client keypair — P-256 (Bun TLS client incompat with ed25519; see top of file)
openssl ecparam -name prime256v1 -genkey -noout -out cp-vsock-client.key
openssl req -new -key cp-vsock-client.key \
  -subj "/CN=platinum-cp-vsock-client" -out /tmp/req.csr
openssl x509 -req -in /tmp/req.csr -CA cp-vsock-ca.crt -CAkey cp-vsock-ca.key \
  -CAcreateserial -days 1825 -out cp-vsock-client.crt
rm /tmp/req.csr cp-vsock-ca.srl
chmod 600 *.key && chmod 644 *.crt
```

Push **just the CA cert** to every sandbox host (never the CA key):

```sh
sudo cat /etc/platinum/tls/cp-vsock-ca.crt | ssh host-N \
  'sudo tee /etc/platinum/tls/cp-vsock-client-ca.crt > /dev/null'
```

Then add to `/etc/platinum.env` on the CP:

```
PT_VSOCK_PROXY_CLIENT_CERT=/etc/platinum/tls/cp-vsock-client.crt
PT_VSOCK_PROXY_CLIENT_KEY=/etc/platinum/tls/cp-vsock-client.key
```

### HTTPS for the public API (Caddy)

The Bun control plane listens cleartext on `:3000`. Front it with Caddy on `:443` so the public-facing API is TLS-terminated. `infra/caddy/Caddyfile` ships an IP-listener configuration with a Caddy-internal self-signed cert, suitable until you wire a real domain:

```sh
sudo apt-get install -y caddy
sudo install -m 644 /opt/platinum/infra/caddy/Caddyfile /etc/caddy/Caddyfile
# Replace the IP in the Caddyfile with your CP box's public IP, or swap the
# `https://<IP>` site address for `{$PT_DOMAIN}` and drop `tls internal`.
# Caddy will auto-issue a Let's Encrypt cert once the domain resolves.
sudo systemctl enable --now caddy

The **sandbox preview edge** (`*.<PT_SBX_DOMAIN>`, `*.<region>.<PT_SBX_DOMAIN>`, and `*.apps.<PT_SBX_DOMAIN>` for apps) is installed by every CP deploy: `infra/caddy/install-sbx-edge.sh` adds a site block with on-demand TLS (a certificate per preview hostname, issued on first handshake; Caddy asks `/internal/tls-ask` first so only hostnames of existing sandboxes get one), validates, and reloads — or restores the file untouched. A Caddyfile that already serves `*.<PT_SBX_DOMAIN>` (production's wildcard block) is left alone.
```

### What runs WHERE in split-box mode — quick reference

| Service | CP box | Sandbox host |
|---|:-:|:-:|
| `platinum-control-plane` (Bun + Hono + Drizzle) | ✅ | — |
| Postgres | ✅ | — |
| `platinum-host-agent` (Go) — runs CH children, manages TAPs, polls CP | — | ✅ |
| `platinum-edge-proxy` (Bun) — `<port>-<sbx>.<host_ip>.nip.io` URLs | — | ✅ |
| `vsock-rpc-proxy` (inside host-agent, HTTPS :18048) | — | ✅ |
| `invm-agent` (Go, PID 1 inside each sandbox, AF_VSOCK only) | — | ✅ |

### Limitations of the cross-box path today

- **One Postgres** — for HA you'd add a read replica and pg_bouncer in front. Out of scope here.

(Previously listed gaps for `/files GET` and mTLS were closed in wave 8 — readFile now streams through `/v1/vsock-rpc-stream/<sbx>` and the proxy enforces client-cert auth.)

## GPU support (EXPERIMENTAL whole-GPU passthrough)

A sandbox created with `gpus: N` gets N whole GPUs of its host, passed through
with VFIO. There is no sharing (no MIG, no vGPU). GPU sandboxes are not
generally available: an organization needs GPU access, and no price is set.
This experimental sandbox prototype is not a hosted GPU offering. Entry points:
`apps/api/src/api/sandboxes.ts` (create/start/restore) and `apps/api/src/gpu.ts`
(shared admission). Its default-off feature flag is the existing per-org
`gpuEnabled` grant, not a second global switch. Test opt-in on Development only;
prototype review does not provision GPUs or enable Staging/Production.

### 1. Prepare the host

It must be bare metal with an IOMMU. A cloud GPU instance that is itself a VM
usually exposes none, and the host agent then offers no GPU.

1. Kernel command line: `intel_iommu=on iommu=pt` (Intel) or `iommu=pt` (AMD),
   "Above 4G decoding" on in the firmware, then reboot.
2. Remove the host's NVIDIA driver, or keep it off the cards. The host never
   uses them.
3. Bind each GPU to `vfio-pci` at every boot. By device id, before any other
   driver can take it:

   ```
   lspci -Dnn | grep -iE '3d|vga|display'      # 0000:01:00.0 ... [10de:26b9]
   echo 'options vfio-pci ids=10de:26b9' > /etc/modprobe.d/vfio.conf
   echo vfio-pci > /etc/modules-load.d/vfio.conf
   update-initramfs -u && reboot
   ```

4. Install the host agent as usual. At start it logs every device it offers,
   and why it left one out:

   ```
   journalctl -u platinum-host-agent | grep '\[gpu\]'
   ```

The agent offers the display-class devices bound to `vfio-pci`.
`GPU_PCIS=0000:01:00.0,0000:02:00.0` in `/etc/platinum/host.env` names them
instead. A device is left out when:

| Reason in the log | What to do |
|---|---|
| bound to another driver | step 3 |
| no VFIO group: the IOMMU is off | step 1 |
| shares its IOMMU group with a host device, or with another GPU | another slot, or ACS in the firmware |
| has no function or bus reset | the card cannot be reset between tenants; use one that can (data-center cards) |

Cards joined by an NVSwitch (SXM boards) need NVIDIA's fabric manager on the
host, which this does not manage. Use PCIe cards.

### 2. Clear GPU memory between tenants

When a sandbox stops, its GPU is reset by the kernel before anyone else can get
it. A PCI reset does not promise to clear the card's memory, so the agent clears
it: it starts a small VM of its own with that GPU, whose driver writes all the
memory CUDA hands out, reads all of it back, does both again with zeros, and
reports. The GPU is reset once more and is free. If anything about that fails, it
takes over a minute, or more than 1 GiB of what CUDA counts as the card's memory
was left out, the GPU is quarantined: offered to nobody until the agent restarts,
with the reason in the log and on the host's page.

All GPUs of a host may be cleared at once. A scrub VM can use 2.5 GiB of RAM at
most, so the host registers 2.5 GiB less RAM for each of its GPUs.
Its memory and time are limited by its systemd scope: where `pt-vms.slice` is not
loaded it is not started, and the GPU is quarantined.

The VM boots `/var/platinum/data/builds/gpu-scrub-<version>.ext4`, and an agent
runs only the version it was built with. `/install.sh --gpu` and every host deploy
build that one on the host, before they put the agent in place; it needs the
Ubuntu archive's snapshot service and some minutes. On a host set up by hand:

```
sudo bash /opt/platinum/infra/gpu-scrub/build-image.sh    # before the agent of the same tree
sudo systemctl restart platinum-host-agent
```

**Without that image every GPU is quarantined.** What it does not cover: memory
the card's firmware and driver keep for themselves, which CUDA never hands out.
A card CUDA does not show is quarantined too, which is what we expect of one that
a tenant left in MIG mode; that was not tried on a real card.

To clear memory your own way, name a command. The agent then runs it instead of
the VM, with the PCI address as its only argument, and quarantines the GPU if it
fails or takes over a minute:

```
PT_GPU_SCRUB_CMD=/usr/local/sbin/gpu-scrub     # /etc/platinum/host.env
```

Step 5 marks a card's memory as one tenant and looks for the marks as the next.
Run it once on every new model of card.

### 3. Build the template

`infra/templates/cuda` is a Dockerfile with the driver for the guest kernel, by
default the 595 server branch with NVIDIA's open modules (Turing cards and
newer). Its build fails when the kernel module and the user space differ:

```
pt template build cuda --repo https://github.com/kortix-ai/platinum \
  --subdir infra/templates/cuda --cpu 4 --ram 16384 --disk 40 --size-mb 12288 --wait
```

`infra/templates/cuda-pytorch` is the same with PyTorch for CUDA installed, every
package pinned. `import torch` works in `python3`, and `pip install` adds to it:

```
pt template build cuda-pytorch --repo https://github.com/kortix-ai/platinum \
  --subdir infra/templates/cuda-pytorch --cpu 4 --ram 16384 --disk 40 --size-mb 20480 --wait
```

To make it a built-in template of the whole deployment, publish it with the admin
token from a checkout of the version you run. The same command again builds nothing
until the files change; then it builds the new version beside the old one:

```sh
cd apps/api && PT_API_URL="$API" PT_ADMIN_TOKEN="$ADMIN_TOKEN" bun scripts/gpu-template.ts --production
```

`--production` says that you mean this address: without it the script talks only to
`localhost` and Platinum's own test deployments.

With hosts in several regions add `--region` with the GPU hosts' one: a sandbox that
names no region starts where its template is. The template is named
`cuda-pytorch-<PyTorch version>-<hash>`, and `cuda-pytorch` means the version your
control plane was released with. A sandbox with `gpus` and no `template` boots it, or
a template named `cuda` where it is not ready. With neither the create answers
`409 gpu_template_unavailable`: a sandbox without the driver could not use its GPU.
Only organizations with GPU access are listed it.

Old versions stay, about 7 GB each. Delete one with `DELETE /v1/templates/:id` once no
sandbox uses it; templates that were made from it go with it.

A sandbox is `running` a little before its driver is loaded. `/dev/pt-gpu` in the
guest tells: `ok`, one line on what went wrong, or no file while it still loads.

### 4. Give an organization access

An admin turns GPUs on for one organization at a time, on a self-hosted install
too. Off by default; `POST /v1/sandboxes` with `gpus` answers
`403 gpu_not_enabled`. Starting a stopped GPU sandbox once access is taken
away answers the same 403. What is running keeps running. The admin token can
create anywhere.

In the console, open `/admin#orgs/flags` and click the organization's button
under "gpu access". Or with the API (self-hosted: `ADMIN_TOKEN` is in
`infra/compose/.env`, and `GET /internal/admin/orgs.json` lists the ids):

```sh
curl -X POST "$API/internal/admin/orgs/$ORG_ID/gpu-enabled" \
  -H "Authorization: Bearer $ADMIN_TOKEN" -H "Content-Type: application/json" \
  -d '{"enabled": true}'
```

An organization without a plan gets 2 vCPUs, 2 GB of RAM and a 10 GB disk per
sandbox. The two templates above need at least 4 vCPUs, 16384 MB of RAM and a 40 GB
disk, so the organization's `maxCpu`, `maxRamMb` and `maxDiskGb` must be that or more;
below it a create answers `400 spec_over_tier_cap`. Raise the limits as well. A GPU
sandbox may have up to 64 vCPUs and 256 GB. Its disk may have up to 100 GB, as
any sandbox's; one whose root disk is a volume keeps the limit of root volumes.
`maxTotal` is for all of the organization's sandboxes together:

```sh
curl -X PATCH "$API/internal/admin/org-overrides/$ORG_ID" \
  -H "Authorization: Bearer $ADMIN_TOKEN" -H "Content-Type: application/json" \
  -d '{"set": {"maxCpu": 16, "maxRamMb": 65536, "maxDiskGb": 100,
               "maxTotalCpu": 128, "maxTotalRamMb": 524288, "maxTotalDiskGb": 2000,
               "maxTotalGpus": 4}}'
```

`maxTotalGpus` is the most GPUs the organization may hold at once. Without an override
its plan decides (2 on the lowest). As the other `maxTotal` limits, it is per region: an
organization that uses two regions may hold that many in each.

A host pins all of a GPU sandbox's RAM before it boots, so a big one starts later.

Add `"gpu_type"` to ask for a model: a name (`h100`, `l40s`, `rtx-4090`; the list is
`apps/api/src/gpuModels.ts`) or, for any other card, its PCI `vendor:device` id
(`10de:2330`). The sandbox keeps the type for every later start. Only hosts whose GPUs
are all that model take a typed request, so put one model in each host: a host that
mixes models serves requests without a type only.

`GET /internal/admin/orgs.json` shows each organization's access and its GPUs in
use. The dashboard and `GET /v1/auth/me` (`features.gpuEnabled`) follow it.

### 5. Prove the host

```
PT_API_URL=$API PT_API_KEY=$KEY PT_GPU_TPL=cuda PT_GPU_HOST="ssh root@$HOST" \
  PT_ADMIN_TOKEN=$ADMIN_TOKEN \
  bash verify/p1-wave11-gpu-sandbox-e2e.sh --strict --drill-quarantine
```

It needs every GPU idle, and two of them. Before the run, set the GPU limit of the
organization you test with to the number of GPUs in the host, here 2. The script
only reads the limit and never changes it:

```sh
curl -X PATCH "$API/internal/admin/org-overrides/$ORG_ID" \
  -H "Authorization: Bearer $ADMIN_TOKEN" -H "Content-Type: application/json" \
  -d '{"set": {"maxTotalGpus": 2}}'
```

The answer's `old.maxTotalGpus` is the value to put back afterwards. If there is
none, send `{"unset": ["maxTotalGpus"]}`. With a lower limit the run does not start. With a
higher one it cannot reach the limit with a start, and above 8 not with a create
either: those checks are skipped. It checks:

- `nvidia-smi` and a CUDA kernel with a known answer on each card and on all at once;
- stop and start, an agent restart under a live GPU sandbox and a `kill -9` of
  one hypervisor;
- the memory check above, and in the agent's journal that its own scrub cleared
  at least 90% of every card's memory, as `nvidia-smi` shows it (the driver keeps
  the rest), between the two tenants. With `PT_GPU_SCRUB_CMD`
  set there is no such record: the check is skipped, and `--strict` fails;
- `gpu_type` by name and by PCI id, kept over a stop and start, and refused for a
  model that is not there. A host that mixes models skips this;
- PyTorch from the `cuda-pytorch` template (`PT_GPU_PYTORCH_TPL` names another):
  its driver reports `ok` in `/dev/pt-gpu`, it sees every card and multiplies on
  each as on the CPU;
- GPU time in usage and, when a price is set, what it costs, on the sandbox and
  in the organization's usage over the same minutes. No other GPU sandbox of the
  organization may run meanwhile. If the boards of this type have several prices,
  the charge must be within them. If one of those is 0 and the sandbox is not
  charged, that proves nothing: the check is skipped;
- the organization's GPU limit: a create of one GPU too many, and the start of a
  stopped sandbox while others hold all that the limit allows, answer 429;
- only with `--drill-quarantine`, which needs `PT_ADMIN_TOKEN`: the scrub of one
  card is made to fail, and that card alone leaves service until it is cleared. It restarts the host agent twice. The
  agent's own scrub is off in between; the second restart clears every idle card.

With `--strict` a skipped step fails the run; without it, one GPU is enough and a
skip is printed. A feature this version does not have, or a GPU price that is not
set, is `NOT HERE`: it fails nothing, and the result line names it. Read that line:
only `RESULT: PASSED` with nothing after it means that all of the above was proven,
and that needs `--drill-quarantine`. Without the drill the best result is
`RESULT: PASSED, without the quarantine drill`.

If a run with the drill is killed before its cleanup, run this on the host. Until
then the next drill refuses to start:

```
rm -f /run/systemd/system/platinum-host-agent.service.d/zz-gpu-drill.conf \
  /run/pt-gpu-drill.env /usr/local/sbin/pt-gpu-scrub-drill
systemctl daemon-reload && systemctl restart platinum-host-agent
```

### What a GPU sandbox can do

| | |
|---|---|
| create, exec, files, ports, volumes, env | as any sandbox |
| stop, pause, auto-stop | keeps the disk, not the memory, and gives the GPU back |
| start, resume | cold boot on the same host, with a GPU claimed again; `503 capacity` while that host has none free |
| backup, restore-from-backup, archive | as any sandbox; an archived one starts on any host with a free GPU |
| resize | `cpu`/`ram_mb` while stopped; `disk_gb` also while running |
| fork, clone of a `root_volume` sandbox | a new sandbox with its own GPUs |
| snapshot, restore, any other fork or clone, migrate, stop with `"memory": "keep"`, live `cpu`/`ram_mb` resize | `409 gpu_unsupported`, and nothing changes |

### Operating it

- `hosts.metadata.gpus` lists each device with its PCI id and state: `free`,
  `assigned`, `resetting` or `quarantined` with the reason.
- A GPU that could not be reset is quarantined and leaves `gpu_total` with the
  next heartbeat; one that a process still holds a minute after its release leaves
  it until that process is gone. Restarting the host agent tries it again; a running sandbox
  is not affected by that restart.
- `gpu_seconds` is in `GET /v1/sandboxes/:id/usage` and in the organization's
  usage. It is not priced.

## Add a regional cache node

Regional cache nodes are optional, disposable accelerators. They run only
`platinum-cache-agent`; they are not compute hosts and must not receive Object Storage
credentials.

The supported path is **managed enrollment**: the admin panel drives it and the box
reports its own hardware, so nobody has to read `lsblk` or hand-build a mount. The one
external prerequisite the product cannot do for you is putting the cache box and the
compute hosts on the same private network.

1. Attach the cache box to the same private network as the region's compute hosts. Its
   public address is for SSH only; cache traffic uses the private address.
2. Admin -> fleet -> cache nodes -> **add cache node**. Supply a label, the region
   identifier the compute hosts already use, and a token lifetime. Minting refuses when
   the cache grant signer is unconfigured or when the control plane has no
   `dist/cache-agent` to serve, so a token is never burned against a setup that cannot
   finish.
3. Paste the single command the panel shows onto the new box as root, then paste the
   one-time token at the hidden prompt. The token travels on stdin only: never argv,
   never an environment file, never shell history.
4. The box probes its disks and addresses read-only, reports them, installs
   `platinum-cache-enroll.service`, and tells you it is safe to close the terminal. The
   node appears in the panel within seconds and streams its install stage.
5. Pick the storage in the panel. Two choices are offered, and the first is the usual one:
   - **Use existing storage.** The cache gets a dedicated directory on a filesystem that
     already exists, capped at 70% of its free space. Nothing is formatted and nothing is
     erased. This is what most bare metal needs, because a machine whose disks are all
     members of the RAID carrying the OS has no spare disk to give — only free space.
   - **Format a whole disk.** For a machine that genuinely has a spare disk. Blocked
     devices (OS disk, mounted, LVM or RAID member, no stable serial) cannot be selected,
     and confirming requires typing the device serial.

   Either way, approval is what binds the node's endpoint and capacity, and it is audited.
6. The enroll unit applies the approved plan: it re-verifies the device fingerprint,
   prepares the filesystem, generates a TLS identity whose SAN is the approved private
   address, and registers. The node then reports ready.
7. Enable L2 on one compute host first (**enable l2** on the host row), confirm the hit
   rate moves, then use **enable l2 on all `<region>` hosts**.
8. Configure `/etc/platinum/cache-agent-alert.env` with mode `0600` and
   `PT_ONFAILURE_URL` when crash-loop paging is required.

Reusing a disk that already holds a filesystem is deliberately harder: the installer
refuses every device carrying a filesystem or partition signature, and no field in the
control-plane plan can override that. Relaxing it requires `--allow-wipe-signatures` and
the device serial typed at the box's own terminal. A hostile or mistaken control plane can
therefore, at worst, format a blank disk.

The manual `--token-stdin` invocation with explicit `--data-root`, `--capacity-bytes`,
`--listen`, and TLS flags still works and is the break-glass path for an air-gapped or
already-prepared box. It is not the path to document to operators.

The installer writes capacity-derived `MemoryHigh` and `MemoryMax` values in
`platinum-cache-agent.service.d/20-storage.conf`. The base unit carries the crash-loop
limit and `OnFailure` target. Run `infra/deploy-cache-nodes.sh` for every later binary
or unit upgrade. Re-running enrollment is not an upgrade procedure.

Object Storage remains the production authority. Configure `PT_S3_*` only on compute
hosts through the matching encrypted environment profile. Before enabling L2 in a
lane, prove from a compute host that its lane-specific credentials can read and write
the configured chunk prefix. A cache node must have no Object Storage or AWS key.

## Production hardening checklist

- [ ] Override `ADMIN_TOKEN` (the dev default refuses to start when `PT_PRODUCTION=1`). Generate with `openssl rand -hex 32`.
- [ ] Override `EDGE_HMAC_SECRET` (same hard-stop rule). Generate with `openssl rand -hex 32`.
- [ ] Override `DATABASE_URL` so it doesn't include the `devpass_change_me` placeholder.
- [ ] Front the edge proxy with Caddy / nginx + Let's Encrypt for TLS.
- [ ] Enable per-org quotas (see GAPS.md N6).
- [ ] Confirm every sandbox host reports `metadata.cgroupIsolation.vmSlice = true`, then set `PT_REQUIRE_CGROUP_ISOLATION=1` on the CP. A host without `systemd-run` or `pt-vms.slice` runs Cloud Hypervisor with no `MemoryMax`/`CPUQuota`, inside the host-agent's own cgroup, so a guest OOM can kill the agent. With the flag on, such a host is cordoned (no new placement; existing pinned sandboxes still start and resume) and uncordoned automatically on the next healthy heartbeat. Absent from metadata means UNKNOWN (older agent), not degraded.
- [ ] Set up Postgres backup (pg_basebackup nightly + WAL archiving).
- [ ] Set up log shipping for systemd journal (vector → Loki/S3).
- [ ] Add Prometheus scrape (see GAPS.md N7).
- [ ] Disable the dev `pt-base` template; bake org-specific templates with locked-down sshd.
- [ ] Set up host firewall: only allow public traffic on 80, 443, 22 (admin); hide 3000.

## Operational runbook

```sh
# Status
sudo systemctl status platinum-control-plane platinum-host-agent platinum-edge-proxy

# Logs
sudo journalctl -u platinum-control-plane -f
sudo journalctl -u platinum-host-agent -f

# DB
sudo -u postgres psql platinum

# KSM merged pages (host-wide; guest RAM is never mergeable, so this is not guest dedup)
echo "$(($(cat /sys/kernel/mm/ksm/pages_sharing) * 4 / 1024)) MB merged"

# Force snapshot template rebuild
sudo rm -rf /var/platinum/data/snapshot-templates && sudo systemctl restart platinum-control-plane

# Drain a sandbox manually
curl -X DELETE http://127.0.0.1:3000/v1/sandboxes/sbx_xxx -H 'Authorization: Bearer ...'

# Restart everything
sudo systemctl restart platinum-control-plane platinum-host-agent platinum-edge-proxy
```
