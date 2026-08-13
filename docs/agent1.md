# agent1 — bring-up and operations runbook (agent1 lane)

The agent1 lane is a fourth, production-parallel Platinum cell operated
around the clock by the continual-harness agent (architecture:
`agent1/README.md`; harness definition: `kortix.yaml` + `.kortix/opencode/`).
This runbook stands the lane up from zero. Pattern is copy-paste for
`agent2..N`: replace `agent1` throughout.

Everything repo-side is already wired on the `agent1` branch:
`infra/env.sh` knows the `agent1` profile, `deploy-bundle.sh` maps
`agent1-cp*`, `deploy-cp.yml` deploys pushes to `agent1` into the
`Agent-1` GitHub Environment, `smoke.yml` accepts `agent1`, and
`apps/api/.env.agent1` (ciphertext) carries the lane config with
`REPLACE_AT_PROVISION` markers for the values created below.

## 1. Scaleway cell — one command

The entire cell is code: `agent1/bootstrap/provision-agent1.sh` creates the
project → IAM app + scoped key → SSH key → VPC → bucket → CP instance →
bare-metal sandbox host → DNS → folds the real values into `.env.agent1` →
bootstraps + blue-green deploys → verifies. Idempotent (found-by-name), with a
hard spend gate on the billable phases.

```sh
# The ONE credential the script can't mint for itself: an org-level IAM key.
export SCW_DEFAULT_ORGANIZATION_ID=7b698f3e-1ddd-4336-8fb8-526dc1931d9a
export SCW_ORG_SECRET_KEY=…            # org key with IAM (create project + keys)
export CLOUDFLARE_API_TOKEN=…          # optional; else DNS records are printed

agent1/bootstrap/provision-agent1.sh --dry-run      # inspect the full plan
agent1/bootstrap/provision-agent1.sh                # free/cheap phases (project→bucket)
PT_AGENT1_CONFIRM_SPEND=yes \
  agent1/bootstrap/provision-agent1.sh              # buy the CP + bare-metal host too
```

Why an org key: the dev/staging/prod Scaleway keys are project-scoped and are
refused `read project` / `create application` — they cannot create the
isolated `platinum-agent1` project. That refusal is the isolation working.

The rest of this section is the manual equivalent, if you prefer to click
through the console. A separate Scaleway **Project** (`platinum-agent1`) with
its own API keypair so the lane's credentials cannot touch other lanes'
resources:

- 1× PRO2-S control plane (`agent1-cp`) — single node is fine; the harness's
  job includes killing it and proving recovery.
- 1× (to start) bare-metal/KVM-capable sandbox host — must have KVM; the CH
  fork build needs it (`infra/01-bootstrap.sh` → `host-install.sh` flow).
- Managed PG (or on-box Postgres to start — the durability objective will
  make the harness earn the managed setup with evidence).
- Object Storage bucket `platinum-agent1` (fr-par), an API key scoped to it.

After provisioning, replace the placeholders (each: commit ciphertext):

```sh
bash infra/env.sh set agent1 DATABASE_URL '<real url>'
bash infra/env.sh set agent1 PT_S3_ACCESS_KEY '<key>'
bash infra/env.sh set agent1 PT_S3_SECRET_KEY '<secret>'
bash infra/env.sh set agent1 SCW_ACCESS_KEY '<key>'      # lane-scoped project key
bash infra/env.sh set agent1 SCW_SECRET_KEY '<secret>'
bash infra/env.sh set agent1 SCW_PROJECT_ID '<id>'
bash infra/env.sh set agent1 SCW_ORG_ID '<id>'
# regenerate the snapshot signing key properly (openssl rand placeholder shipped):
bash infra/env.sh set agent1 PT_SIG_PRIVATE_KEY '<ed25519 seed per docs/snapshots.md>'
bash infra/env.sh check
```

## 2. DNS + TLS (Cloudflare)

- `agent1-api.platinum.dev` → A record to `agent1-cp` (proxied like the other
  API hosts).
- `*.sbx-agent1.platinum.dev` and `*.eu-west.sbx-agent1.platinum.dev` →
  `agent1-cp`, **DNS-only**. Caddy on the CP terminates a publicly trusted
  DNS-01 certificate, then the Bun preview gateway resolves the owning host and
  forwards to that host's private edge proxy. Never pin preview DNS to one
  sandbox host: the two-host recovery cell can place or restore on either one.
  Provision with `infra/configure-preview-gateway.sh`; pass the scoped Cloudflare
  token on stdin. The credential stays root-only and Certbot's deploy hook refreshes
  Caddy after renewal.
- No web app for this lane (the harness talks to the API; humans use the
  dashboard of other lanes).

## 3. GitHub Environment `Agent-1`

Create environment `Agent-1` with:

- var `CP_HOSTS` — `agent1-cp=<user>@<ip>`
- var `CP_KNOWN_HOSTS` — `ssh-keyscan` output for that node
- secret `DOTENV_PRIVATE_KEY` — the **agent1** private key only
  (`bash infra/env.sh keys agent1` to copy it)
- secret `PT_SMOKE_TOKEN` — a lane API token for the authenticated smoke check
- optional secret `CP_DEPLOY_SSH_KEY` — if not using the repo-wide deploy key

Push to `agent1` → tests → blue-green deploy → smoke, identical to
the other lanes.

## 4. Kortix Cloud (the harness itself)

Store the harness's lane-scoped material in the Kortix Secrets Manager —
names must match the `agents.harness.secrets` grant in `kortix.yaml`:

```sh
kortix secrets set DOTENV_PRIVATE_KEY_AGENT1=<value>
kortix secrets set AGENT1_CP_SSH_KEY_B64=<base64 private key for agent1-cp>
kortix secrets set AGENT1_HOST_SSH_KEY_B64=<base64 private key for agent1 hosts>
kortix secrets set PT_SMOKE_TOKEN_AGENT1=<value>
kortix secrets set PT_QA_API_KEY_AGENT1=<lane tenant API key>
kortix secrets set SCW_AGENT1_ACCESS_KEY=<value>
kortix secrets set SCW_AGENT1_SECRET_KEY=<value>
kortix secrets set SCW_AGENT1_PROJECT_ID=<value>
```

Then merge the `kortix.yaml` + `.kortix/` changes to the repo's default
branch — **triggers and sessions are read from `main`**, so the harness goes
live only when that merge lands. The lane's deploy branch stays
`agent1`; harness sessions check it out to operate the lane.

The 24/7 loop is two triggers (`kortix.yaml`):

- `agent1-cycle` — every 2 h, fresh session of the `harness` agent: one
  improvement cycle (orient → one objective → execute → score → land CRs).
- `agent1-reflect` — nightly, `harness-reflector`: per-session reviewer
  fan-out, four-pass refinement, one `harness:` CR.

Objectives backlog: `.kortix/memory/agent1/objectives.md`. Cycle logs and
verify JSON: `reports/agent1/`.

## 4b. Split-box gotchas (learned bringing agent1 up e2e — read before host join)

The CP-instance + bare-metal-host split (matching staging/prod) has sharp edges
the first bring-up hit. Provision the sandbox host with these in mind:

1. **Register in SECURE mode — do NOT pass `PT_ADMIN_TOKEN`.** This CP rejects
   the shared admin token for host ops ("host credential not authorized for
   this host id"); the host must adopt a per-host key minted at register.
2. **The host talks to the CP DIRECTLY, not through Cloudflare.** CF resets the
   long-poll/heartbeat connections, so a CF-proxied `CONTROL_PLANE_URL` leaves
   the host registered but silent (no polls, no heartbeat → builds never
   dispatch → create hangs). On the host: pin `agent1-api.platinum.dev` → the
   CP's IP in `/etc/hosts` and trust the CP's Caddy internal CA
   (`/var/lib/caddy/.../authorities/local/root.crt` → the host's
   `/usr/local/share/ca-certificates` + `update-ca-certificates`).
3. **`PT_VSOCK_PROXY_CA` on the CP is a FILE PATH**, not cert content. Point it
   at a file (e.g. `/etc/platinum/vsock-proxy-ca.pem`) seeded with the host's
   vsock cert; the CP's `POST /vsock-cert` appends new hosts to it. Setting the
   PEM string inline gives `ENAMETOOLONG` and no vsock trust → no exec/secrets.
4. **The edge-proxy on the host reads the CP's Postgres directly**, so it needs
   `PT_EDGE_HMAC_SECRET` (= CP's `EDGE_HMAC_SECRET`) and `PT_DATABASE_URL`
   pointing at the CP's PG over the network. Open PG on the CP
   (`listen_addresses='*'` + a `pg_hba` line for the host, firewalled to the
   host IP).
5. **Data dir must be XFS reflink=1.** On plain ext4 every rootfs clone is a
   full byte-copy ("reflink REFUSED") — works but spawn latency scales with
   template size. Put `/var/platinum/data` on XFS with reflink.
6. **Forward `PT_S3_*` to the host** or template chunk-upload is skipped (no CAS
   dedup, templates stay host-pinned).

All six are open harness objectives in `.kortix/memory/agent1/objectives.md`
— the fix belongs in `host-install.sh`/the provisioner, not hand-steps.

## 5. Kill switches and blast radius

- Pause the loop: `kortix triggers disable agent1-cycle` (and
  `agent1-reflect`), or set `triggers_paused: true` in `kortix.yaml`.
- The harness agent's grant (`kortix.yaml`) names agent1 secrets only —
  deny-by-default means it cannot read prod/staging/dev keys, and
  `infra/env.sh check` enforces the lanes share no secret values.
- It may open CRs, never merge them (`project.cr.merge` not granted).
- Worst case, the lane is disposable: it holds no customer data; tear the
  Scaleway project down and re-run this runbook.

## 6. Verification loop reference

```sh
bun agent1/run-verify.ts --lane agent1 --suite smoke        # golden path
bun agent1/run-verify.ts --lane agent1 --suite deep         # adversarial
bun agent1/run-verify.ts --lane agent1 --suite stress
bun agent1/run-verify.ts --lane agent1 --suite scale
bun agent1/run-verify.ts --lane agent1 --suite compat       # real e2b/Daytona SDKs
bun agent1/run-verify.ts --lane agent1 --suite smoke --repeat 5   # flake hunt
PT_TOKEN=… bun agent1/bench/run.ts --lane agent1 --layer postgres-pitr # E3 WAL/PITR drill
```

Results are JSON under `reports/agent1/verify/`; scripts the runner marks
`needs-lane-param` still hardcode prod hosts — porting them is objective #2
in the backlog.

## 7. PostgreSQL WAL archive and PITR

The agent1 control plane keeps continuous PostgreSQL WAL plus daily physical
base backups under the lane's existing Scaleway S3 namespace. Install or repair
the policy only on `agent1-cp`:

```sh
scp infra/postgres-pitr.sh agent1-cp:/opt/platinum/infra/postgres-pitr.sh
ssh agent1-cp 'bash /opt/platinum/infra/postgres-pitr.sh install'
```

The install performs the one PostgreSQL restart required by `archive_mode=on`,
forces and confirms an archived WAL segment, takes an initial base backup, and
enables `platinum-postgres-basebackup.timer`. Credentials are derived on-box
from root-only `/etc/platinum.env` into a root-owned, `postgres`-readable file;
they are never command arguments or benchmark output.

The benchmark restore is non-destructive: it fetches the latest base backup
into a temporary data directory, replays WAL to a named restore point through a
private Unix socket, verifies the before/after markers, then removes the entire
recovery cluster. A failure must leave the live cluster untouched and the trap
stops/removes the temporary cluster.
