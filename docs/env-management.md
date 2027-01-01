# Control-plane environment

The control plane reads its configuration from env profiles committed in this
repo. [dotenvx](https://dotenvx.com) encrypts each profile, so git holds only
ciphertext, and only the private decryption keys are secret. For a tenant
credential that a sandbox spends without holding it, see [secrets](secrets.md).

Git is the source of truth for what a control plane runs. `/etc/platinum.env`
is rendered from a profile at deploy; do not edit it.

Platinum has its own keypairs, one per environment. They share no key material
with the Kortix repo's keys.

| File | What it is | In git |
| --- | --- | --- |
| `apps/api/.env.dev` | development control plane | yes — ciphertext |
| `apps/api/.env.staging` | staging control plane | yes — ciphertext |
| `apps/api/.env.prod` | production control plane | yes — ciphertext |
| `apps/api/.env.local` | your machine's plaintext env | **no** |
| `apps/api/.env.keys` | private keys — optional, the vault can serve them instead | **never** |
| `apps/api/.env.example` | every key, documented, no values | yes |

Never commit a `.env`. Bun auto-loads `.env` and `.env.local` from the working
directory, and the control plane runs in `apps/api`. A committed `.env` would
load `encrypted:…` strings over the real values on the box. The named profiles
never auto-load.

## Get set up

You need to be able to decrypt. The normal way is the team key vault — no key
file on your disk:

```bash
curl -sfS https://dotenvx.sh/armor | sh   # once per machine
dotenvx-armor login                       # must be in the kortix team
```

If you'd rather hold the keys locally, `bash infra/env.sh keys pull` writes
them to `apps/api/.env.keys` (0600, gitignored). Then confirm:

```bash
cd apps/api && bun install     # installs the pinned dotenvx
bun run env:check
```

`env:check` also runs in CI **without** the keys, where it proves a weaker but
important thing: every value in the committed profiles is ciphertext.

## Add a teammate

Keys are shared through **[Dotenv Armor](https://dotenvx.com/armor)** — the key
vault dotenvx ships with, the same one the Kortix repo uses. All Platinum keys
are pushed to the `kortix` team. Nobody emails a key around, and no
password manager is involved.

All keys are already in the vault (`bash infra/env.sh keys push` re-pushes
after a rotation). So onboarding is:

```bash
curl -sfS https://dotenvx.sh/armor | sh    # once per machine
dotenvx-armor login                        # their account, in the team
git clone git@github.com:kortix-ai/platinum.git && cd platinum/apps/api
bun install
bun run env:check                          # dev, staging, and prod decrypt
bun run env:pull dev && bun run dev
```

That is the whole handover. Their machine holds **no key file at all** —
dotenvx fetches the private key from the vault at decrypt time. If they prefer a
local copy: `bash infra/env.sh keys pull` writes `apps/api/.env.keys` (0600).

Membership of the Armor team is therefore the access control. Someone who
shouldn't decrypt prod shouldn't be in the team that holds the prod key —
`dotenvx armor move` relocates a key to a different team.

**No vault session (a CI box, an air-gapped machine)?** Then a raw key:
`bash infra/env.sh keys dev` copies it to the clipboard — deliberately not to
the terminal, where a key survives in scrollback, screen shares and shell
history. `--print` overrides that. `keys dev` is enough to run everything
locally; hand over `prod` only to people who deploy.

**When someone leaves**, rotate the keypair (see below), `bash infra/env.sh keys
push` the new one, and remove them from the Armor team. A new keypair stops
**future** decryption, but they may already have seen the values — if the
departure is unfriendly, rotate the values themselves (DB password,
`ADMIN_TOKEN`, `PT_BAUTH_SECRET`, S3 and Stripe keys), not just the keypair.

## Run the API locally

```bash
cd apps/api
bun run env:pull dev     # writes .env.local from the dev profile (plaintext, gitignored)
bun run dev              # Bun auto-loads .env.local

bun run dev:dev-env      # or: run against dev without materializing plaintext
bun run dev:staging-env  # staging data and integrations
bun run dev:prod-env     # against PRODUCTION data — real DB, LIVE Stripe. Read-only work only.
```

`dev:prod-env` exists for debugging against prod state. It is the same code path
prod runs, pointed at prod's database. Treat every write as a production write.

## Change a value

```bash
cd apps/api
bun run env:get prod STRIPE_SECRET_KEY          # read one value
bun run env:set prod PT_SIGNUP_MODE invite      # encrypt a new value in
git add .env.prod && git commit                 # the ciphertext is the change
```

The value reaches the box on the next deploy of that branch. Nothing else to do
— no SSH, no hand-editing `/etc/platinum.env`.

Adding a *new* key: set it in the profile, add it to `.env.example` with a
one-line description, and use it in code. `env:set` on a key that isn't in
`.env.example` is fine but leaves the surface undocumented.

## Know how a deploy renders the profile

`infra/deploy-bundle.sh` renders the profile onto the box before the blue-green
swap, if — and only if — the matching `DOTENV_PRIVATE_KEY_*` is present in the
deploy environment:

```
apps/api/.env.prod  ──decrypt──▶  /etc/platinum.env (0600)  ──▶ systemd EnvironmentFile
```

Guards, in order:

1. **No silent removals.** The render refuses if a key exists on the box but not
   in the profile. `PT_ENV_ALLOW_REMOVE=1` is the deliberate override.
2. **Machine-managed keys survive.** `PT_SOURCE_VERSION` and
   `PT_HOST_SOURCE_VERSIONS` (stamped by the deploy) and `PUBLIC_HOST_IP` (per
   node) are read off the box and re-appended.
3. **A backup per render.** `/etc/platinum.env.bak.<timestamp>`.
4. **Blue-green contains the blast.** A broken env only fails the *incoming*
   color; the health gate aborts the swap and the old color keeps serving with
   the env it already loaded.
5. **Opt-in.** Without the key the deploy leaves `/etc/platinum.env` untouched,
   which is exactly the behaviour that predates this system.

Each GitHub Environment holds one `DOTENV_PRIVATE_KEY` secret.
`deploy-cp.yml` maps `main → dev`, `staging → staging`, and `prod → prod`.
The workflow never guesses an environment from a host alias.

## Set per-node values for a second region

One lane profile renders onto **every** node in `CP_HOSTS`, so it can only hold
what is true for all of them. A control plane in another region differs in a
handful of keys, and those live in a second file that the unit reads *after*
the profile:

```
/etc/platinum.env          rendered from the lane profile, identical on every node
/etc/platinum/node.env     hand-managed on the box, only what differs on THIS node
/etc/platinum/cp-<color>.env   per colour (PT_HEALTH_PORT)
```

`node.env` is optional. A node without overrides needs no file. `env.sh` never
reads or writes it, so `render`, `diff` and the no-silent-removal guard are
unaffected. Keys that belong there, and only these:

| Key | US control plane | Why per node |
| --- | --- | --- |
| `PT_REGION` | `us-east` | which hosts this CP owns, which lease it holds |
| `PT_REGIONAL_API` | `1` | resolve configured regional API origins; enable on each participating CP after its peers are verified |
| `PT_HOME_REGION` | `eu-west` | global workers remain in the home region |
| `DATABASE_URL` | US regional application role | hosts, sandboxes and regional state live in the US database |
| `PT_DATABASE_URL_GLOBAL` | home database writer role | global writes use the authoritative home database |
| `PT_EDGE_DATABASE_URL` | US regional application role | a newly installed US edge must read the same regional sandbox index |
| `EDGE_TRUSTED_PEERS` | the US CP's public address | a newly installed US edge must trust the CP that proxies to it, not the profile's EU address |
| `PT_DB_POOL_MIN`, `PT_DB_POOL_MAX`, `PT_DB_POOL_GLOBAL_MAX` | regional connection budget | sized for that database and CP count. They size the API server: the floor (`PT_DB_POOL_MIN`) starts only in `server.ts`, and the script units that also load `node.env` (alert-cron, vol-sweep, cas-gc, the deploy's prebuild) cap their own pools with `PT_DB_SCRIPT_POOL_MAX=4`, set in the unit (also cas-gc-tick and the telemetry schema step), never in `node.env`; the API server ignores it |
| `PT_S3_ENDPOINT` `PT_S3_REGION` `PT_S3_BUCKET` `PT_S3_ACCESS_KEY` `PT_S3_SECRET_KEY` | the US object store | templates and snapshots must not cross the Atlantic |
| `PT_S3_PREFIX`, `PT_S3_PEER_*` | regional namespace and home object store | regional objects and explicit template replication |
| `PT_S3_FALLBACK_ENDPOINT` `PT_S3_FALLBACK_REGION` `PT_S3_FALLBACK_ACCESS_KEY` `PT_S3_FALLBACK_SECRET_KEY` | unset, except during a bucket move: the store the bucket moved from. Set on the control plane (`node.env`) AND on every host (`host.env`; `host-install.sh` carries them across a reinstall) | an object read the new store answers not-found (code `NoSuchKey`) is asked there, same bucket and key; writes, deletes, listings and copies never are (`apps/api/src/s3.ts`, `hosts/host-agent/internal/s3/fallback.go`). A fallback that cannot answer is an error (CP: 502 / thrown; host: 424 `ReadFallbackFailed`), never "absent". Remove once `platinum_s3_fallback_hits_total` (CP `/metrics`) and the hosts' `[s3] fallback summary` log lines have not moved for 72 h, and before the old store goes away |
| `PT_PUBLIC_API_URL` | `https://us-east.api.platinum.dev` | the origin hosts in this region are told to poll |
| `PT_CP_PEER_ORIGINS` | `eu-west=https://api.platinum.dev,us-east=https://us-east.api.platinum.dev` | where a wake for a foreign host is sent |
| `PT_VSOCK_PROXY_CA`, `PT_VSOCK_PROXY_TOKEN` | regional host trust configuration | preserve the local trust bundle and host RPC identity |
| `EDGE_HINT_SECRET` | matching CP/host regional hint secret, or unset (derived from `EDGE_HMAC_SECRET` on both ends) | authenticate regional edge route hints |
| `PT_SIG_RETIRED_KEYS` | prior public verification keys | preserve old snapshot verification when adopting the canonical signing identity |
| `PT_SHAREDFS_WRITERS_PER_VOLUME` | unset (the global `vol.sharedfs_writers_per_volume` row applies) | the shared-volume writer cap follows the region's metadata store; set it on a region whose metad runs a store that takes more writers |
| `PT_TELEMETRY_READ_URL`, `PT_TELEMETRY_WRITE_URL` | this region's telemetry store, `https://user:password@host:port/database` | app logs and charts never cross regions; a store remembers the region it was made for and refuses another |

Do not set `PT_SENTRY_ENV` per node. It names the lane (`production` in every
region), and the code reads it as the lane marker: the alert-cron's capacity
checks and the host and cache roll buttons all key on it. Errors carry the
region as a `region` tag from `PT_REGION`. A deploy removes a `node.env` value.

`ADMIN_TOKEN`, auth/signing and stored-secret keys, `EDGE_HMAC_SECRET` and
`PT_SBX_DOMAIN` must agree with the intended global identity and edge contract.
The regions have separate databases: global identity/catalogue tables are
replicated read-only into US, while regional tables are local. See
[multi-region-db.md](multi-region-db.md). `PT_CP_PEER_TOKEN` falls back to
`ADMIN_TOKEN`; mismatched deployment tokens break authenticated peer calls.

The US schema-owner credential belongs only in root-owned, mode-0600
`/etc/platinum/migrate.env` as `PT_MIGRATE_DATABASE_URL`. That file is not loaded
by the serving process. Deploy resolves it before runtime credentials and
checks the target against the active database. Keep the app role distinct from
the owner and reconcile regional grants/publication membership after schema
changes. A running replication worker alone is not proof of applied progress.

The telemetry store (saved app logs, requests and resource use) is optional. With
none of its three variables set, nothing of it runs. `PT_TELEMETRY_OWNER_URL`, the
login that may create tables and users, belongs only in `/etc/platinum/migrate.env`.
Each deploy uses it before the swap to apply `apps/api/clickhouse/*.sql`, to make the
two logins the other URLs name, and to prove that one org cannot read another's rows.
All three URLs name the same database and three different users. A step that fails is
reported and never stops the deploy. `GET /internal/admin/runtime` says under
`telemetry` whether the process may read the store, and if not why.

Where `PT_TELEMETRY_WRITE_URL` is set, a deploy also runs `platinum-telemetry.service` on the
box. The deploy copies the few lines this service needs from `/etc/platinum.env` and
`/etc/platinum/node.env` to `/etc/platinum/telemetry.env`, the only file it reads, so a change
to one of them reaches it with the next deploy. It takes rows from the control planes over a root-only socket, keeps them under
`/var/lib/platinum/telemetry` (2 GiB at most) until the store has them, and may use 512 MiB
of memory and one core. A store that is down for hours, or a process that is gone, costs
apps nothing: `telemetry.process` on the same page says what waits, since when, and up to
when each signal is stored. An installation that runs no systemd unit runs
`bun scripts/telemetry.ts` from `apps/api` itself. One process has the folder at a time; a second
ends at once.

That process also reads apps' logs from their VMs, through the hosts, so it needs
`PT_VSOCK_PROXY_TOKEN`. Its unit is not given `ADMIN_TOKEN`: an installation that leaves the
host token to that one has to set `PT_VSOCK_PROXY_TOKEN` too, or its apps' logs are not saved.

Write it once, by hand, before the first deploy to that node:

```bash
umask 077
mkdir -p /etc/platinum
cat > /etc/platinum/node.env <<'EOF'
PT_REGION=us-east
PT_HOME_REGION=eu-west
DATABASE_URL=...
PT_DATABASE_URL_GLOBAL=...
PT_PUBLIC_API_URL=https://us-east.api.platinum.dev
PT_S3_ENDPOINT=...
PT_S3_REGION=...
PT_S3_BUCKET=...
PT_S3_ACCESS_KEY=...
PT_S3_SECRET_KEY=...
PT_CP_PEER_ORIGINS=eu-west=https://api.platinum.dev,us-east=https://us-east.api.platinum.dev
EOF
```

Then add the node to the lane's `CP_HOSTS` with an alias the profile mapping
recognises (`pt-cp-us=root@<ip>` for prod) and its host key to
`CP_KNOWN_HOSTS`; the normal deploy rolls it with the same bundle and the same
migrations as the EU node. The SHA gate proves the build on every node; the
region a node serves is visible as its `region:<x>` row in `leader_lease`.

Before enrolling a formerly hand-managed node, preserve every required regional
override in `node.env` and verify the merged lane+node result. Otherwise the
first canonical render can silently replace its region, database or bucket with
home-region values. Keep a root-only backup and validate the active process's
region, database, storage and authenticated regional API after the swap.

## Check a box for drift

```bash
bash infra/env.sh diff prod
```

It compares the profile against the live `/etc/platinum.env` and prints key
names with `differs` / `on box only` / `profile only` — **never values**. A
drift report that leaks the secret it reports on is worse than no report.

Run it after any manual intervention on a CP. `in sync` means the box runs
exactly what the repo says.

## Rotate a keypair

There is no `dotenvx rotate` in the pinned version — rotation is decrypt,
drop the old key, re-encrypt. Using `prod` as the example:

```bash
cd apps/api
bun run env:pull prod                                          # plaintext → .env.local
grep -v '^DOTENV_PRIVATE_KEY_PROD=' .env.keys > /tmp/k && mv /tmp/k .env.keys
# rewrite .env.prod from .env.local, WITHOUT the DOTENV_PUBLIC_KEY_PROD line —
# dotenvx mints a fresh keypair for any file that has no public key
bunx dotenvx encrypt --no-armor --no-native -f .env.prod       # new pair → .env.keys
rm .env.local
cd ../.. && bash infra/env.sh check && bash infra/env.sh diff prod   # must be: in sync
bash infra/env.sh keys push prod                                    # new key → team vault
```

Then put the new key in the lane's **GitHub Environment** secret, the one
`deploy-cp.yml` reads (`DOTENV_PRIVATE_KEY` in `Production`, `Staging` or
`Development`), and commit the re-encrypted profile. Pipe it from
`.env.keys` so it never reaches a terminal:

```bash
grep -m1 '^DOTENV_PRIVATE_KEY_PROD=' apps/api/.env.keys | cut -d= -f2- | tr -d '"\n' \
  | gh secret set DOTENV_PRIVATE_KEY --env Production --repo kortix-ai/platinum
```

The repository-level `DOTENV_PRIVATE_KEY_PROD` is not what the deploy reads.
Updating only that one leaves every deploy of the lane failing with
`[DECRYPTION_FAILED]` while the old color keeps serving, so nothing pages:
the 2026-10-04 rotation did this, and no Production deploy succeeded until
2026-10-25. After the commit lands, a deploy of the lane is the proof.

Teammates pick the new key up from the vault automatically; anyone holding a
local `.env.keys` runs `env.sh keys pull`.

A new keypair only stops *future* decryption. The old ciphertext is still in git
history and anyone who had the old key can still read it there. If a key was
genuinely exposed, rotate the **values** too.

## Replace PT_SECRETS_KEY

`PT_SECRETS_KEY` encrypts secrets that are stored in the database. A row stays
under the key it was written with, so a new key needs two deploys, and then a
command that encrypts the rows again. This is not the keyring of organization
secrets (`PT_SECRETS_KEY_<KID>`), which has [its own steps](../OPS.md).

Each lane has a key of its own. Both scripts below need the environment of a
control plane. On its box, as root:

```bash
cd /opt/platinum/apps/api && set -a; . /etc/platinum.env; [ -f /etc/platinum/node.env ] && . /etc/platinum/node.env; set +a
bun scripts/secrets-keys.ts    # which key each process on this box writes with
```

Neither shows a key. They show its fingerprint, 16 digits of a hash, which can
be written down and compared. Before you begin, write down the fingerprint of the
key that is there: it is the **old** one.

`secrets-keys.ts` names the service of each process. The control plane has to be
in the list: `platinum-control-plane@blue.service` or
`platinum-control-plane@green.service`, and both where
`systemctl list-units 'platinum-control-plane*'` shows both running. If one that
runs is not in the list, it was not checked, whatever the exit code is.

1. **Let every control plane read the new key.** In the lane's profile add
   `PT_SECRETS_PREVIOUS_KEY` with the *new* key (`openssl rand -hex 32`), and
   leave `PT_SECRETS_KEY` as it is. Deploy to every node of every region. A
   control plane writes with the first and reads with both. Without this step,
   one that has not restarted yet cannot read what one that has writes. Staging
   alone with a line that Production has not fails `env:check`: name it in
   `infra/env-profile-exceptions` meanwhile.
   *Check on every node:* `secrets-keys.ts` says of every process `writes with`
   the old fingerprint and `reads` the new one too, and exits with 0.
2. **Write with the new key.** Swap the two values: `PT_SECRETS_KEY` is the new
   key, `PT_SECRETS_PREVIOUS_KEY` the old one. Deploy to every node of every
   region again.
   *Check on every node:* every process `writes with` the **new** fingerprint, and
   the exit code is 0. A process keeps the key it was started with, so one line
   `OTHER` means that something still writes with the old key: the old color, a
   job, or a script somebody left running. Do not go on before it is gone. Think
   of machines that are no node, too, if scripts are run on them for this lane.
   If the two keys were swapped the wrong way, or not at all, only the
   fingerprint says so: everything else looks right.
3. **Encrypt the rows again**, on a control-plane box **in every region**.
   Before the first run, every control plane has to have the release that
   compares the secrets of an app by their value (#5393). One from before
   compares the encrypted text: once that is made anew it takes the app for
   edited, and builds or deploys it at its next edit or push for nothing.

   ```bash
   bun scripts/rekey-secrets.ts --dry-run   # only looks and counts
   bun scripts/rekey-secrets.ts             # encrypts again
   ```

   Its first line has the two fingerprints: the first has to be the new one. It
   ends with how many rows are under the new key, how many still under the old
   one, and how many neither opens, and then with what it did **not** look at:
   other regions, and what another script does. Run those scripts too. All of
   them can be stopped, and run again.

   A script is done when it exits with 0. `backfill-webhook-enc.ts` does so only
   when no webhook is under the old key, none `FAILED`, and none was changed
   while it ran.
4. **Count once more**, an hour later or more: `--dry-run` in every region, and
   the other scripts again. This is for values that were copied while step 3 ran:
   a release takes the encrypted variables of its app along, and a request that
   had read them before can write them after. Such a copy is under the old key
   though every process has the new one. If there is one, go back to step 3.
5. **Take the old key away.** A count says only what was there when it was made.
   The old key may go when all of these are true, in this order:

   - `secrets-keys.ts` found no process with another key on any node (step 2),
     and nothing was started with the old key since;
   - after that, step 3 ran in every region;
   - an hour after that or more, step 4 found 0 "still under the previous key"
     and 0 "that neither opens" for every kind in every region;
   - nothing is left on the list of what was not looked at: every script on it
     was run and exited with 0, and there is no line `this command cannot do it yet`.

   Then set the line to nothing, and do not remove it. A deploy refuses to drop
   a key that is on the box, and it has no way to be told otherwise
   (`PT_ENV_ALLOW_REMOVE` works only for a render by hand):

   ```bash
   cd apps/api && node_modules/.bin/dotenvx set PT_SECRETS_PREVIOUS_KEY "" -f .env.<lane>
   ```

   Commit, and deploy to every node of every region.
   *Check on every node:* every process `writes with` the new fingerprint and
   `reads no other`, exit code 0. Until then a process can still read the old
   key's rows, and would hide one that was missed.

   Keep the old key somewhere safe for as long as there are database backups from
   before step 4: a backup that is put back needs it again, as
   `PT_SECRETS_PREVIOUS_KEY`, and then steps 3 to 5.

**Going back.** After step 1, set `PT_SECRETS_PREVIOUS_KEY` to nothing and
deploy: nothing is under the new key yet. After step 2 or 3 there are rows under
both keys, so **both keys stay**, whatever happens: swap the two values again
(`PT_SECRETS_KEY` the old one, `PT_SECRETS_PREVIOUS_KEY` the new one) and deploy
to every node. Everything can be read, and new rows are under the old key. To be
rid of the new key, do steps 3 to 5 with the two keys in each other's place. Do
not put back an `/etc/platinum.env.bak.*` from before step 1: it has only the old
key. After step 5, first give the old key back as `PT_SECRETS_PREVIOUS_KEY`.

If a row opens with neither key, first ask whether the previous key is the one
that was there before: compare its fingerprint. If it is, the row was unreadable
already, and only its owner can set that secret again.

**The certificate account key.** Unless `PT_ACME_ACCOUNT_KEY` is set, the account
that orders certificates for direct host names is made from `PT_SECRETS_KEY`. So
step 2 makes a new account, by itself, at the next order. Certificates that are
there stay valid. The CAA records that name the account are written anew with it.
While control planes of both kinds run, each writes its own, so an order can be
refused; it is tried again. Nothing is to be done, but do not do step 2 on a day
when many hosts join.

## Know what this page does not cover

- **Other per-host settings.** Enrollment identity, control-plane URL, region,
  zone, and machine-specific values still come from the bootstrap-token install
  flow.
- **The web app.** `apps/web` has no secrets. Vercel holds its public API and
  site origins per branch, and `deploy-web.yml` pulls them into the CI build.
  The only credential is the `VERCEL_TOKEN` secret in each GitHub Environment.
  Add a separate encrypted profile if the web app gains secrets.

## Respond to a leaked secret

It happened on 2026-07-25: `apps/api/.env.uitest` — 30 plaintext values — was
committed in `3252751c` and deleted two commits later in the SAME PR. CI passed
because `gitleaks dir .` scans the final working tree, which was clean. The blob
is in main's history permanently.

**Rotate first, always.** Deleting from history does not un-leak anything: the
value was pushed, and anyone with repo access (or a cached view of that commit)
could have taken it. Rewriting history is cleanup, not remediation.

Order of operations:

1. **Rotate every credential in the file**, at its source (Google console,
   Stripe dashboard, Scaleway IAM, …). Not the ones that "look like test" —
   all of them; test keys still read and write test data.
2. **Remove it from the tree** and make sure it is gitignored.
3. **Decide about history.** Rewriting means `git filter-repo --path <file>
   --invert-paths` plus a force-push of every affected branch — disruptive with
   collaborators mid-flight, and GitHub still serves the object by SHA until it
   GCs, so ask GitHub Support to purge if the exposure warrants it. For a
   private repo with rotated credentials, rotation alone is usually the right
   call.

### Know the three layers that stop a leak

| layer | what it catches | when |
| --- | --- | --- |
| `.gitignore` | every `.env*` is denied by default; the committable ones are allow-listed by name | before staging |
| `.githooks/pre-commit` | a staged env file that isn't allow-listed, an allow-listed profile with plaintext values, and credential patterns anywhere in the staged diff | before commit |
| `secret-scan` CI | the same, plus a scan of the **commit range**, so add-then-delete in one PR still fails | before merge |

Enable the hook once per clone — git does not share `.git/hooks`, which is why
"we have gitleaks" meant nothing on the laptop where this was committed:

```bash
bash infra/install-git-hooks.sh
```

`infra/env.sh check` also refuses any tracked `.env*` outside the allow-list,
and it needs no key, so CI enforces it on every PR.

`infra/env.sh check` also fails when the Staging profile has a key the Production
profile lacks, unless `infra/env-profile-exceptions` names the key with the reason
Production is right without it. A listed key that Production now has, or Staging
dropped, fails as stale. Why: Staging got `EDGE_HINT_SECRET` in July and Production
never did; nothing compared the two, and the drift hung two hosts' previews on
2026-11-11 (kortix-ai/platinum#3249). The check reads key names only, so it needs no key.
