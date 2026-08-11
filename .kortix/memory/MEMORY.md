# Platinum — project memory

Hardware-isolated sandboxes: one Cloud Hypervisor microVM per sandbox, on our own
bare metal. Drop-in for E2B / Daytona / Modal.

## ⇒ agent-env CORE MEMORY (read first if you are the `harness` agent)

The 24/7 loop's persistent brain lives in **`agentenv/memory/`** — start there:
`agentenv/memory/MEMORY.md` (root index) → `INTENT.md` (Marko's directives, the goal) →
`SEMANTIC.md` (the loop architecture, benchmark, competitive numbers, the agent1 cell) →
tail of `EPISODIC.md` (build log) → `PROCEDURAL.md` (runbooks). **Append to `EPISODIC.md`
every cycle and to `INTENT.md` whenever Marko gives a new directive** — never end a
session with undocumented work. The one goal: a verifiably competitive, on-scale,
most-reliable sandbox cloud you can switch to from Daytona/e2b with 100% verification.

## Layout

| path | what |
| --- | --- |
| `apps/api` | control plane (Bun + Hono + drizzle/Postgres) |
| `apps/web` | the live Vercel frontend (Next 16). **There is no `apps/web-next`** |
| `apps/edge` | edge proxy |
| `hosts/host-agent` | per-host Go agent: builds, VM lifecycle, S3/CAS |
| `hosts/invm-agent` | agent **inside** each guest, reached over vsock |
| `infra/` | deploy scripts, env rendering, host install |

## Agents

`engineer` (default — codes, tests, opens PRs) · `kortix` (admin) · `qa` (verification) ·
`harness` (24/7 continual-harness loop on the **agent1 lane only** — objectives in
`agent-env/objectives.md`, architecture in `agentenv/README.md`; agent1 creds only,
never dev/staging/prod) · `harness-reflector` + `session-reviewer` (its nightly
cross-session refinement pair).

## Deploy

- **CP auto-deploys** on push to `main` (blue-green). Nothing to run by hand.
- **Prod is the `prod` branch** — promote by opening `main` → `prod` and merging.
- **Hosts roll MANUALLY**, and only when host/invm-agent code changed:
  `gh workflow run deploy-hosts.yml --ref prod -f environment=Production`
- Vercel tracks `prod`, so the frontend ships on promote too.

Prod: CP `root@51.158.243.127`, hosts `ubuntu@51.158.248.121` and `.119`
(key `~/.ssh/platinum_prod_ed25519`). Read the prod DB with
`PT_DBURL=$(grep -m1 '^DATABASE_URL=' /etc/platinum.env | cut -d= -f2- | tr -d '"')`.

## Non-obvious things that have burned us

- **`invm-agent` is baked into the rootfs at build time.** Fixing it reaches
  sandboxes only when a template is **rebuilt** — existing boxes keep the old
  agent. Roll hosts so new builds pick it up.
- **`go test` cannot build `cmd/host-agent` on macOS** (`st.Atim` undefined).
  Cross-compile and run it on a host:
  `GOOS=linux GOARCH=amd64 go test -c -o /tmp/x.test ./cmd/host-agent/`
- **podman 4.9 / buildah 1.33 cannot parse Dockerfile heredocs**, and Ubuntu
  noble has no newer podman. The builder expands them itself (`heredoc.go`) —
  don't "simplify" that away.
- **Host binaries are stripped (`-s -w`)**, so `strings` proves nothing about
  what is deployed. Check mtime, or run a real e2e.
- **`host_events` timestamps live in `ts`, not `created_at`.**
- **`sandboxes` has no `updated_at`;** `host_commands` uses `picked_at`, not
  `claimed_at`.
- **The API create field is `template`** (or `templateID`), never `template_id` —
  a wrong key silently falls back to `pt-base` and 404s.
- **The prod `Caddyfile` is hand-maintained** at `/etc/caddy/Caddyfile` and
  drifts from the repo.
- **CP env is rendered from committed dotenvx ciphertext**
  (`apps/api/.env.{dev,prod}`) by `infra/env.sh`; keys live only in `.env.keys`
  and GH secrets.

## Credentials in this project

Secrets are injected into the session sandbox as env vars at boot.

**Env values are NOT duplicated here.** `apps/api/.env.{dev,prod}` are committed
dotenvx CIPHERTEXT; the project holds only the decryption keys, so values can
never drift from the repo:

```sh
cd apps/api
DOTENV_PRIVATE_KEY_PROD=$DOTENV_PRIVATE_KEY_PROD \
  npx @dotenvx/dotenvx get --env-file=.env.prod          # 38 keys, JSON
# ...or _DEV against .env.dev. Package is @dotenvx/dotenvx — plain `dotenvx` 404s.
```

**SSH keys** are base64 (a PEM does not survive env injection):

```sh
umask 077; printf %s "$PLATINUM_PROD_SSH_KEY_B64" | base64 -d > /tmp/k; chmod 600 /tmp/k
ssh -i /tmp/k root@51.158.243.127        # prod CP
ssh -i /tmp/k ubuntu@51.158.248.121      # prod host   (.119 is the other)
```

`PLATINUM_DEV_SSH_KEY_B64` is the dev-host key.

**These are production credentials.** `PLATINUM_PROD_SSH_KEY_B64` is root on the
CP and both hosts; `DOTENV_PRIVATE_KEY_PROD` unlocks the prod DATABASE_URL,
ADMIN_TOKEN and S3 keys. Every agent gets them (`secrets: all` in kortix.yaml).
Read prod freely; think before you write, and never run a destructive statement
against it without being asked to.

## Concurrency limits that exist for a reason

Three gates bound host byte-movers, each added after a real incident:
`archiveGate(2)` (archive + backup), `heavyOpsGate(2)` (downloads, materialize,
restore), `buildGate(2)` — plus a host-wide cap on in-flight S3 PUTs, because
per-upload parallelism multiplied across concurrent uploads and saturated the
NIC. Raising any of them re-opens a storm that has already taken prod down.

## Working agreements

- **Done means a real end-to-end proved the user path.** Merged ≠ done.
- **Prove it in isolation, fix it in isolation.** Reproduce first — a test that
  passes before the fix proves nothing.
- **No warm pools**, ever. The fast path is stateful snapshots forked on demand
  plus ephemeral auto-stop.
- **No invented env-var knobs.** Hardcode a sensible value inline.
- **Commit each tested fix on its own,** with a message that says what broke.
- **Ask "what changed, and when"** on any incident — dated `git log` and row
  timestamps, not just symptoms.
