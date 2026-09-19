# Lix volume demo rig (EXPERIMENTAL)

A self-contained localhost rig for the **experimental** Lix-backed volume
backend. It runs the real control plane, the real dashboard and the real
`lixvold` daemon against a scratch database. Nothing is mocked, and nothing
here replaces JuiceFS: `driver: 'lix'` is selected explicitly and is off by
default everywhere else.

```bash
cd infra/lix-demo
./reset.sh     # create the schema in pt_uv_lix (both migration lanes)
./start.sh     # lixvold + control plane + dashboard, with pid files under .run/
./seed.sh      # one org, one API key, one lix volume, a few files
./check.sh     # one PASS/FAIL line per moving part
./stop.sh      # stop exactly the pids this rig started
```

| Surface | URL |
|---|---|
| **Dashboard** | **http://localhost:3093** |
| **Control plane API** | **http://localhost:3092** (health: `/health`) |
| lixvold | http://127.0.0.1:3094 (loopback only, `/lixvol/v1/health`) |

Database: **`pt_uv_lix`** on the local PostgreSQL, connected as this machine's
login user (the local default superuser).

## Ports, and what must not be touched

This machine hosts several unrelated stacks. These three ports collide with
none of them, and the rig **refuses to start** if any is already bound rather
than adopting or killing whatever owns it.

| Port | Owner |
|---|---|
| 3000 | `suna` `apps/web` — **leave alone** |
| 3002 | the local Platinum control plane — **leave alone** |
| 3062, 3074, 3082, 3083 | other rigs on this machine — **leave alone** |
| **3092 / 3093 / 3094** | **this rig** |

`stop.sh` never pattern-kills. Other control planes here run from temporary
worktrees and are reparented to `ppid 1`, so `pkill -f "bun src/server.ts"`
would take them down too. Each pid comes from a pid file this rig wrote, and is
re-checked (alive, and working directory inside this checkout) before it is
signalled. Anything still holding a port that did not come from a pid file is
reported, never killed.

`reset.sh` drops and recreates **only** `pt_uv_lix` (the name is checked, and
`pt_uv_lix*` is the only pattern it will accept) and deletes **only** the data
directory under this rig's own `.run/`.

## What lives under `.run/`

Created on first start, git-ignored by `infra/lix-demo/.gitignore`, mode 0700:

| File | What it is |
|---|---|
| `cp.env` | the generated control-plane environment (mode 0600) |
| `cp.pid`, `web.pid`, `lixvold.pid` | the only pids `stop.sh` will signal |
| `cp.log`, `web.log`, `lixvold.log` | the three process logs |
| `api-key` | the demo API key `seed.sh` minted (mode 0600) |
| `org-id`, `volume-id` | the seeded identifiers |
| `data/` | lixvold's repositories — the only data directory `reset.sh` deletes |

## Secrets

Every secret this rig uses is **generated on the machine, on first start**, with
`openssl rand`, straight into `.run/cp.env` (mode 0600). No production value is
copied in, no secret is printed, and nothing in `fixtures/` contains a
credential: the only credential-shaped value in the SQL is the SHA-256 of a
token `seed.sh` mints and stores in `.run/api-key`.

To use the seeded key: `-H "authorization: Bearer $(cat .run/api-key)"`.

## Environment variables

Written to `.run/cp.env` by `start.sh`. Values below are shown only where they
are a fixed, non-secret coordinate.

| Variable | Value in this rig | Why |
|---|---|---|
| `DATABASE_URL` | `postgres://<you>@localhost:5432/pt_uv_lix` | the scratch database |
| `PORT` | `3092` | control-plane port |
| `PT_LIX_DAEMON_URL` | `http://127.0.0.1:3094` | where the control plane reaches `lixvold`. Must be http/https or the backend gate refuses. |
| `PT_LIX_DAEMON_TOKEN` | *(generated)* | bearer for that daemon. It owns every repository on the host, so it is never printed or committed. |
| `PT_LIX_S3_BUCKET` | `platinum-storage-bench-disposable` | isolation rule. The control plane **refuses** `platinum-local-storage`; there is no override. |
| `PT_LIX_S3_PREFIX` | `uvlix/demo/` | isolation rule. Must start with `uvlix/`. |
| `PT_LIX_SERVER_URL` | *(unset)* | a `lix-server` to replicate to. **Unset here**, which is why the durability barrier honestly refuses (see below). |
| `PT_LIX_SERVER_TOKEN` | *(unset)* | bearer for that server, when one is configured |
| `PT_LIX_DATA_DIR` | `.run/data` | lixvold's local repositories |
| `PT_LIX_DAEMON_PORT` | `3094` | lixvold's own listener |

Other `PT_LIX_*` knobs `lixvold` accepts, all optional: `PT_LIX_MAX_OPEN_REPOS`,
`PT_LIX_REPO_IDLE_CLOSE_MS`, `PT_LIX_MAX_FILE_BYTES`, `PT_LIX_BARRIER_TIMEOUT_MS`.

## The gate: four terms, plus an allowance

A `driver: 'lix'` volume is admitted only when **all four** hold
(`apps/api/src/config.ts`):

1. `flags.volumes_enabled`
2. `flags.lix_volumes_enabled`
3. `limits.org_overrides[<orgId>].lixVolumes === true`
4. a valid `PT_LIX_*` backend configuration

**And then the size still has to fit.** A Lix volume is admitted through the same
`sharedVolumeLimits()` ceilings as any other Shared Volume, and the default
free-tier allowance is **0 GiB** — so the grant alone gets you
`409 lix_volume_limit`. `fixtures/flags.sql` therefore writes
`sharedVolumeMaxCount`, `sharedVolumeMaxSizeGiB` and `sharedVolumeMaxTotalGiB`
into the same org override alongside `lixVolumes: true`. Those numbers are a demo
allowance, not a recommendation.

`seed.sh` writes 1 to 3 (and the allowance) into `app_config`; `start.sh` writes 4
into `.run/cp.env`. The control plane re-reads `app_config` on a 20 s timer, so
`seed.sh` retries a `404` create for one refresh interval and then prints the
control plane's own refusal verbatim rather than guessing.

`seed.sh` does not stop at "uploaded": it downloads each file back and compares
it with the fixture byte for byte, and **exits non-zero** if any upload or
read-back fails, saying the rig is not seeded. A partial seed is never reported
as a seeded rig. Seeding twice without a `./reset.sh` in between currently fails
on the second run (see the re-upload row in Troubleshooting); that is a real
backend limitation the seed surfaces rather than hides.

## The barrier refuses here, on purpose

With no `PT_LIX_SERVER_URL`, `POST /v1/volumes/:id/sync/barrier` answers
**409 `lix_no_remote_configured`**. Nothing in this stack will report a commit as
durable on a remote that does not exist: the SDKs raise, the CLI exits non-zero,
and the dashboard renders a failure panel. To exercise a proven barrier, point
`PT_LIX_SERVER_URL` at a running `lix-server` and restart the rig.

Likewise `GET /v1/volumes/:id/sync` reports **inbound** replication cursors.
They are not an acknowledgement of your writes, and no surface presents them
as one.

## Migrations: both lanes

`reset.sh` applies both, because the repo has two systems and only one is
automatic:

1. `apps/api/drizzle/migrations/*.sql` — drizzle-kit, hash-tracked, applied by
   `bun run db:migrate`. **Never `db:push`** (destructive and untracked).
2. `apps/api/migrations/*.sql` — hand-written and idempotent, *not* run by the
   migrator. Applied with `psql -f`.

Applying only lane 1 leaves the schema subtly incomplete.
`bauth_cutover.sql` is skipped: it is a historical one-time cutover that
truncates auth tables, and a fresh database has nothing to cut over.

## Looking at the dashboard without typing a password

The dashboard is cookie-session only. To drive it, seed a session directly in the
scratch database instead of signing up: insert a `bauth_user`, a `bauth_member`
in the seeded org, and a `bauth_session` with a known token, then sign the cookie
the way better-auth does — `encodeURIComponent(token + "." +
base64(HMAC-SHA256(PT_BAUTH_SECRET, token)))` — and set it as `pt.session_token`.
A browser extension cannot write that cookie from page script, so hand it over
from the server side (a temporary Next route that 302s to `/dashboard` with a
`Set-Cookie` header works; delete it afterwards). `PT_BAUTH_SECRET` is in
`.run/cp.env`. Everything here lives in `pt_uv_lix` and dies with `./reset.sh`.

## Troubleshooting

| Symptom | Cause |
|---|---|
| `REFUSED: … port :3092 is already in use` | something already owns it. This rig never adopts or kills a foreign process; free the port yourself. |
| `lix_backend_unavailable` on create | `lixvold` is not running, or a `PT_LIX_*` coordinate is missing/invalid |
| create refused after 45 s | the org grant has not been re-read yet, or one of the four gate terms is false |
| `lix_no_remote_configured` from the barrier | expected: no `PT_LIX_SERVER_URL` is set |
| `409 lix_volume_limit` on create | the org override has no `sharedVolumeMaxSizeGiB`; the free-tier allowance is 0 GiB |
| `409 lix_unsupported_operation` from resize | by design: `lixvold` registers a repository size at creation and exposes no quota mutation, so a Lix volume cannot be resized in place. The `reason` field carries the limitation verbatim. |
| re-uploading an existing path 502s with `daemon_status: 409` | known defect at the time of writing: a direct upload is staged under the reserved `.ptstaging/` prefix and **renamed** into place, and the daemon refuses a rename onto an existing destination (`lix_destination_exists`). A direct `PUT` over an existing file in the daemon succeeds, so the limitation is the rename step, not overwrite itself. Consequence: uploads are not idempotent and `seed.sh` is not re-runnable — run `./reset.sh` first. |
| `check.sh` reports 2 listeners | a second control plane co-bound the port (`SO_REUSEPORT`); results would be split between them |
| schema looks incomplete | lane 2 was not applied; run `./reset.sh` |
