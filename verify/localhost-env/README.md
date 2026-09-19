# Unified Volumes — localhost environment

A self-contained development stack for the unified Volumes work. It runs the real
control plane and the real dashboard against a real database and real object
storage. Nothing here is mocked: the dashboard talks to the control plane, and the
control plane talks to the same code paths production uses.

## Quick start

```bash
cd verify/localhost-env
./up.sh        # start control plane + dashboard (idempotent)
./check.sh     # validate every moving part, one PASS/FAIL line each
./down.sh      # stop only this environment
./reset.sh     # drop + rebuild this database, re-apply BOTH migration lanes
```

| Surface | URL |
|---|---|
| **Dashboard** | **http://localhost:3083** |
| **Control plane API** | **http://localhost:3082** |
| Health | http://localhost:3082/health |
| Admin panel | http://localhost:3083/_admin |

Database: `pt_unified_volumes` on the local PostgreSQL 16.

## What must stay running

Two processes, both started by `up.sh`:

- the **control plane** — `bun src/server.ts` from `apps/api`, bound to `:3082`
- the **dashboard** — Next dev server from `apps/web`, bound to `:3083`

Logs: `/tmp/uv-cp.log` and `/tmp/uv-web.log`.

## Ports, and why these ones

This machine already hosts several unrelated stacks. These ports were chosen to
collide with none of them:

| Port | Owner |
|---|---|
| 3000 | suna `apps/web` — **leave alone** |
| 3002 | legacy local-rig control plane |
| 3062 | another session's rig control plane — **leave alone** |
| 3074 | storage-billing rig control plane |
| 3031, 3035, 3075 | unrelated services |
| **3082 / 3083** | **this environment** |
| 3092 / 3093 | reserved for the Lix evaluation |

## Secrets

Live only in `apps/api/.env.local`, which is gitignored (`.gitignore:10`). It is
generated with freshly minted per-environment secrets; **no production value is
copied into it**. Object storage points at the disposable bucket
`platinum-storage-bench-disposable` under task-scoped prefixes, never at
`platinum-local-storage`.

To recreate it, see `apps/api/.env.example` for the full documented env surface.

## Two things that will bite you

**1. Bun must be ≥ 1.4.2.** The control plane refuses to boot below that floor
(streamed HTTP responses are unbounded when a client stops reading on older
builds). `env.sh` pins a known-good interpreter; override with `UV_BUN=…`.

**2. The control plane sets `SO_REUSEPORT`.** A second instance silently
*co-binds* the same port instead of failing, and traffic is then split between
them — which makes any before/after comparison meaningless. `up.sh` refuses to
start a second CP, and `check.sh` asserts exactly one listener per port. If a
result looks impossible, run `./check.sh` first.

`down.sh` never pattern-kills. Other control planes on this machine run from
temporary worktrees and are reparented to `ppid 1`, so `pkill -f "bun src/server.ts"`
would take them down too. It resolves each pid by port and verifies its working
directory is inside this worktree before signalling it.

## Migrations — both lanes

`reset.sh` applies both, because the repo has two systems and only one is
automatic:

1. `apps/api/drizzle/migrations/*.sql` — drizzle-kit, hash-tracked, run by the
   migrator.
2. `apps/api/migrations/*.sql` — hand-written and idempotent, **not** run by the
   migrator. Applied with `psql -f`.

Applying only lane 1 leaves the schema subtly incomplete. Never use
`drizzle-kit push` — it is destructive and untracked.

`bauth_cutover.sql` is deliberately skipped: it is a historical one-time cutover
that truncates auth tables, and a freshly created database has nothing to cut over.

## Connection to the remote test infrastructure

The control plane is reachable from the fleet over Tailscale at
`http://100.90.243.126:3082`.

| Host | Tailnet | Role |
|---|---|---|
| allen-metal | 100.85.91.114 | compute |
| em-trusting-jang | 100.84.113.65 | compute |
| midday-hot-storage | 100.110.106.21 | storage node |

Compute hosts poll exactly one control plane, set by `CONTROL_PLANE_URL` in
root-owned `/etc/platinum/host.env`. **They currently point at a different rig.**
Repointing them at this environment is a deliberate, reversible operator action —
snapshot the existing value first, and restore it afterwards.

## Troubleshooting

| Symptom | Cause |
|---|---|
| `check.sh` says 2 listeners | a second CP co-bound the port; stop the stray pid by id |
| CP exits immediately at boot | unwritable `TMPDIR` — `env.sh` pins `/tmp` |
| CP refuses to start, mentions 1.4.2 | Bun below the floor; set `UV_BUN` |
| dashboard 500s on sign-in | the CP is down; the web app proxies `/api/*` to it |
| `no capacity` on sandbox create | no host agent is polling this CP — expected until a repoint |
| schema looks incomplete | lane 2 was not applied; run `./reset.sh` |
