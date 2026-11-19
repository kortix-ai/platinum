# PTXP dev-flow parity: suna, platinum, company

Status: researched 2026-10-24 on the author's Mac, read-only. Companion to
[ptxp.md](ptxp.md). The proof script is
[`verify/experience/devflow-kortix.sh`](../../verify/experience/devflow-kortix.sh)
(run on the box as `dev`).

Goal: the author's standard local flow for `kortix-ai/suna`, `kortix-ai/platinum`
and `kortix-ai/company` works unchanged on a box (Ubuntu 26.04, `dev`,
`$HOME=/home/dev` on the shared home volume, code on `/work`, tools in `/opt/pt`,
no systemd, Docker, no Keychain).

Evidence of daily use: the author types almost nothing; agents do. Counts are
mentions in the last 30 days of Claude transcripts for the three repos (340
sessions; mentions, not exact invocations): `pnpm worktree create` 1.6k,
`pnpm worktree start` 2.1k, `pnpm test -- --id` 1.4k, `pnpm test -- --db-only` 1.3k,
`bun test src/` (platinum) 2.7k, `git worktree add` 1.4k, `dotenvx get` 3.8k,
`gh pr create|merge` 3.4k, `gh workflow run deploy-dev` 1.1k, `agent-browser` 9.5k,
`kortix validate` 0.6k. Rare: `lint:biome` 8, `stripe listen` 95,
`bun run env:pull` 57, `scripts/company-suites` 185.

## 1. The flows

### suna (`/Users/…/kortix/suna`, trunk `dev`, 84 linked worktrees, 2.7 GB `.git`)

| Step | Command | Notes |
|---|---|---|
| Clone | `git clone https://github.com/kortix-ai/suna.git` | HTTPS + `gh auth git-credential`. Repo-local identity `marko-kraemer <marko@kortix.ai>` overrides the global `Kortix Agent`. `pull.rebase=true`, `merge.conflictstyle=diff3`, `gc.auto=0`, `diff.renamelimit=4000` |
| Toolchain | node 22.x (`apps/web` `engines.node: 22.x`, CI 22; Mac 22.22.2 via nvm), pnpm **8.11.0** (`packageManager`, lockfile v6), bun (CI pin **1.4.3**, `tests/bin/local.ts` warns on any other; Mac 1.3.14), go ≥ 1.24 (`apps/kortix-app-runtime`, optional), Docker, `psql`, `lsof`, `cloudflared`, optional `stripe` | `pnpm worktree doctor --yes` installs missing ones |
| Install | `pnpm install` | `.npmrc`: `ignore-scripts=true`, `minimum-release-age=4320`. `ignore-scripts` also skips the root `prepare` (hooksPath + merge driver), so a fresh clone gets neither |
| Hooks | `core.hooksPath=/Users/…/suna/.githooks` (absolute on purpose: every worktree runs the primary's hooks) | `pre-commit` (encrypted-env gate, starter templates, i18n check, `check-worktree-branch.sh`, `check-blocked-terms.sh`, binary dumps), `commit-msg`, `pre-push` (no `docs/`, fake merge, blocked terms, dumps, migration order, `dotenvx ext precommit`) |
| Merge driver | `sh scripts/register-merge-drivers.sh` → `merge.i18n-catalog.driver` (node) | `.gitattributes`: `apps/web/translations/*.json merge=i18n-catalog` |
| Secrets | `apps/{api,web}/.env` (local), `.env.dev`, `.env.staging`, `.env.prod`: dotenvx ciphertext, tracked. Keys in ignored `apps/{api,web}/.env.keys` (each holds `DOTENV_PRIVATE_KEY`, `_DEV`, `_STAGING`, `_PROD`) or Dotenv Armor. Personal plaintext overrides in ignored `apps/api/.env.local` | repo dotenvx 1.75.1; `dotenvx get`/`set` daily |
| Primary stack | `pnpm dev` → `scripts/dev-local.sh`: decrypts `apps/{api,web}/.env`, sources `.env.local`, Docker (Mac: `open -a Docker`), `supabase start` (`kortix-local`, pg 17, 54321–54324), builds `kortix-agent` + CLI, cloudflared quick tunnel (`KORTIX_URL`, watchdog), LLM gateway :8090, web :3000 (`next dev`), API :8008 (`/v1/health`) | Sandboxes are real Platinum cloud sandboxes (`PLATINUM_API_KEY` in the local profile); they call back through the tunnel |
| Worktree (daily) | `pnpm worktree create --name <slug> --yes --no-start [--db\|--full-supabase]` | Creates `../suna-<slug>` on branch `<slug>` from a freshly fetched `origin/dev`; slot N = lowest free (one `lsof` scan); ports `13000/13008/13090 + 100·N` (Supabase 13321–13329 only `--full-supabase`); registry `${KORTIX_HOME:-~/.kortix}/worktrees/registry.json` (lock file, 367 slots on the Mac, absolute `/Users/…` paths); `pnpm install` against the global store (`~/Library/pnpm/store` on Mac); builds `kortixd`, `@kortix/cli`, Go app runtime; writes gitignored `.kortix-worktree.json`. `--db` copies the primary DB into `kortix_wt_<slug>` (`docker exec pg_dump`, dblink triggers); `--full-supabase` renders `~/.kortix/worktrees/<n>/sb` |
| Worktree run | `pnpm worktree start <slug> [--no-web] [--no-tunnel] [--stripe]`, `stop`, `nuke --force`, `list --json`, `doctor`, `sweep` | Pre-sets PORT/DATABASE_URL/SUPABASE_*/KORTIX_URL/… over dotenvx; reads `SUNA_{API,WEB}_DOTENV_PRIVATE_KEY{,_DEV,_STAGING}` from the env if set. Kills by process tree (`ps`, `lsof -d cwd`, `lsof -iTCP`) |
| T0 | `pnpm --filter kortix-api typecheck` / `lint`, `pnpm --filter Kortix-Computer-Frontend typecheck`, `pnpm --filter @kortix/db typecheck`, `pnpm check` (touched packages vs `origin/dev`) | tsgo |
| Tests | `pnpm test -- --id <FLOW>`, `--db-only <filter>`, `--sdk-only`; `pnpm --filter <pkg> test <file>` | Mac refuses suite-wide runs (`scripts/test-guard.mjs`, `tests/bin`); **Linux does not**, so a bare `pnpm --filter X test` on the box runs the whole package suite. Runner reads ports from `.kortix-worktree.json` |
| Migrations | `pnpm migrate` / `migrate:local` / `migrate:status` / `migrate:create` / `migrate:lint` (node-pg-migrate, `packages/db`) | worktree start re-applies |
| Release | PR into `dev` (`gh pr create/merge`), `gh workflow run deploy-dev.yml`, promote via PR into `prod` | Read-only on the box by default |
| Rare | `pnpm stripe:listen`, `pnpm preview`, `pnpm dev:dev-env`/`dev:staging-env`/`dev:prod-env`, `dev:mobile` (Expo), `dev:desktop` (Electron) | `dev:prod-env` = production access |

### platinum (`/Users/…/kortix/platinum`, trunk `main`, 17 sibling worktrees `../platinum-<slug>`)

| Step | Command | Notes |
|---|---|---|
| Clone | `git clone https://github.com/kortix-ai/platinum.git` | `core.hooksPath=.githooks` (relative); global identity |
| Toolchain | bun ≥ **1.4.2** (CI 1.4.2; web job 1.3.14), node (Next 16), go 1.22 modules (`hosts/*`), gitleaks, psql, Python 3 (`packages/sdk-py`, `infra/ci` unittest) | |
| Hooks | `bash infra/install-git-hooks.sh` | pre-commit: env-file policy + `gitleaks git --staged` |
| Install | `cd apps/api && bun install` (postinstall builds `packages/sdk-ts`, installs `packages/mcp`); `cd apps/web && bun install`; root `bun install` for `tests/` | separate `bun.lock` per package |
| Secrets | `apps/api/.env.{dev,staging,prod}` ciphertext (dotenvx 2.18.0 pinned). **No `.env.keys` on the Mac**: keys come from Armor (Keychain service `dotenvx`, account `DOTENVX_ARMOR_TOKEN`). `bun run env:check`, `bun run env:pull dev` → ignored `apps/api/.env.local` (0600, 40 keys, dev lane). Also ignored `apps/api/.env.dev.local` (9 keys, overrides) and `apps/web/.env.local` (`NEXT_PUBLIC_API_ORIGIN`) | `infra/env.sh`: `PT_ENV_NO_ARMOR=1` or `CI` → `--no-armor --no-native`; `-fk apps/api/.env.keys` when present |
| Local DB | the dev profile's `DATABASE_URL` is loopback `:5432`, role `platinum_admin`, db `platinum`; on the Mac a **Homebrew `postgresql@15` under launchd** serves it | CI tests use `postgres:16` |
| Run | `bun run db:migrate`, `bun run dev` (API `bun --watch src/server.ts`, PORT default 3000, `/health`); `cd apps/web && bun run dev` (Next, :3000, proxies to `NEXT_PUBLIC_API_ORIGIN`) | API and web both default to 3000 |
| Worktree (daily) | `git worktree add -b <type>/<name> ../platinum-<name> origin/main` | no CLI, no registry |
| Tests | `cd apps/api && bun test <file>` (daily), `bash scripts/test-isolated.sh` (full), `bun tests/test.ts validate` / `run offline`, `cd apps/edge && bun test`, `cd apps/web && bun test test`, `bun run lint` + `typecheck` (web), `go vet ./...` + `gofmt -l` (hosts) | host-agent tests are Linux-only: they run natively on the box |
| Release | PR → `main` (deploys Development), `promote-staging.yml`, `promote-prod.yml`, `node infra/ci/dispatch.mjs` (needs `PLATINUM_CI_TOKEN`), `env:diff`/`render` (SSH to CP hosts) | staging/prod lanes: explicit approval only |

### company (`/Users/…/kortix/company`, trunk `main`, 30 worktrees, most in `/private/tmp` scratchpads)

| Step | Command | Notes |
|---|---|---|
| Clone | `git clone https://github.com/kortix-ai/company.git` | repo-local identity `Kortix Agent`, `pull.ff=only`, second remote `github`, repo-local `credential.https://github.com.helper=!gh auth git-credential` |
| Toolchain | bun, node, jq, git, the `kortix` CLI (Mac: Mach-O at `~/.local/bin/kortix`, v0.14.7) | no package.json, no hooks |
| Check | `kortix validate`, `scripts/company-suites [--fast]` (17 suites: validator + negative tests, auth-gate tests with stubbed `gh`, `bun test` in `scripts/` and skill references; synthetic data) | the gate of every company PR (C5) |
| Live work | `scripts/compliance-loop --dry-run`, `scripts/check-pr-evidence --pr N`, `kortix sessions/triggers …`, `. scripts/agent-kortix-github-auth` (needs `AGENT_KORTIX_GITHUB_TOKEN`) | live systems; not part of the default dev flow |
| Mac-only | `scripts/kc` (pushes Claude login into a Kortix session: `security`, BSD `date -j`, `stat -f`, `sed -i ''`), `scripts/compliance-policies-pdf` (`MAC_SHELL=/Users/…/ms-playwright/…mac-arm64`) | a box does not need `kc`: it is the cloud terminal |
| Prior art | `Dockerfile.dev` + `scripts/cloud-terminal-setup` + `suna-keys`: node 22.11, pnpm 8.11.0, bun 1.4.3, cloudflared, dotenvx 2.32.4, Supabase images baked; **local/dev/staging keys only, never prod, never an Armor token** (an Armor automation token leaked in a crash dump on 2026-10-04) | PTXP adopts this policy (minus staging by default) |

## 2. macOS assumptions that break on the box, and the fix

| # | Assumption (where) | Breaks how | PTXP fix |
|---|---|---|---|
| M1 | `~/.local/bin` (claude, kortix, bunx, k, …), `~/.bun`, `~/.nvm`, `~/.opencode/bin`, `~/.docker/cli-plugins`, `~/.kortix/kortix` hold **Mach-O arm64** binaries; image `env.sh` puts `$HOME/.local/bin` **first** on PATH | `exec format error` for `claude`, `kortix`, `bunx` on every box | home move skips Mach-O files (magic `cffaedfe`/`cafebabe`) and the dirs `~/.bun ~/.nvm ~/.pyenv ~/.opencode/bin ~/.docker/cli-plugins ~/.kortix/kortix*`; move text scripts only after the portability check; put `$HOME/.local/bin` **after** `/opt/pt/*` in `env.sh`; `ptxp doctor` fails on a Mach-O on PATH |
| M2 | `~/.docker/config.json`: `credsStore: desktop`, `currentContext: desktop-linux` (socket `/Users/…/.docker/run/docker.sock`) | every `docker` call on the box fails (helper missing, context socket missing) → Supabase, `--db` worktrees, tests | do not move `~/.docker`; box setup writes `{}`; registry logins move as a separate approved kind |
| M3 | suna `core.hooksPath=/Users/…/suna/.githooks`; a fresh clone has **no** hooksPath and no merge driver (pnpm `ignore-scripts` skips root `prepare`) | hooks silently off: blocked-terms, worktree-branch, encrypted-env gates do not run | repo move carries a filtered `.git/config` (user.*, pull.*, merge.*, diff.renamelimit, gc.auto, extra remotes, credential helper) and rewrites absolute paths to the box path; then runs `sh scripts/register-merge-drivers.sh` (suna) / `bash infra/install-git-hooks.sh` (platinum) |
| M4 | `core.ignorecase=true`, `core.precomposeunicode=true` in all three `.git/config` | wrong on ext4 if copied | never carry `core.*` except `hooksPath` |
| M5 | `~/.gitconfig`: 2,843 `safe.directory` entries (2,842 under `/var/folders`), `difftool.vscode.cmd=code --wait` | noise, dead tools | `portable.rs` already drops `/var/folders` and `code --wait`; also drop every `safe.directory` |
| M6 | worktree registry `~/.kortix/worktrees/registry.json` on the **shared home**, absolute `/Users` paths, slots bound to this Mac's ports | boxes share one slot table and one lock across different hosts; moved paths are wrong; `list` shows ghosts | box env sets `KORTIX_HOME=/work/.kortix` (per box, forks with `/work`; the kortix CLI does not read it); do not move `~/.kortix/worktrees`; after moving each suna worktree run `pnpm worktree create --name <slug> --branch <branch> --no-start --yes` in the primary (idempotent "reuse" path: writes registry + `.kortix-worktree.json`, installs deps) |
| M7 | `.kortix-worktree.json` is ignored but not "config-like", so the move drops it | `pnpm test` in a moved worktree takes the primary's ports (AGENTS.md rule 5), branch guard off | covered by M6 re-registration |
| M8 | pnpm store `~/Library/pnpm/store`; on Linux the default is `~/.local/share/pnpm/store` = the FUSE home | slow installs, no hardlinks to `/work`, cross-box writes | `/etc/pt-experience/env.sh`: `PNPM_STORE_DIR=/work/.cache/pnpm-store` (or `store-dir` in `/etc/npmrc`) |
| M9 | `scripts/dev-local.sh`: `open -a Docker` on Darwin; Docker Desktop VM | on the box no daemon → "start Docker Desktop" | box setup starts dockerd (spec) and adds `dev` to group `docker`; doctor checks `docker info` as dev |
| M10 | platinum dev DB = Homebrew `postgresql@15` via launchd on `127.0.0.1:5432` | nothing listens on the box; `bun run dev`/`db:migrate` fail | **done**: the plan marks a moved `.env.local` with a loopback `DATABASE_URL` (`RepoPlan::prepare`: `postgres:apps/api/.env.local`); after the moves a background job runs `pt-postgres up --env-file …` (`postgres:16`, `--restart unless-stopped`, data on `/work/.data/pg-<port>`, credentials through docker's env) and the folder's `bun run db:migrate`, logged to `/tmp/ptxp-prepare.log`. Local data (dbs `platinum`, `veyris`, test dbs) is not moved |
| M11 | Supabase `kortix-local` data lives in Docker Desktop volumes | fresh box: empty DB, no `kortix` schema: the first `supabase start` itself fails (PostgREST 503 `schema "kortix" does not exist`, then it stops its containers), so `pnpm dev` and `pnpm worktree start` die | **done**: same job, for a repo with `supabase/config.toml` and `@kortix/db`'s `migrate:local`: `pnpm install --frozen-lockfile`, `supabase start --ignore-health-check`, `psql -f packages/db/scripts/test-prereqs.sql`, `pnpm --filter @kortix/db migrate:local` against the stack's `DB_URL`, `supabase stop` (data stays in Docker's volumes; `pnpm dev` then starts it healthy) |
| M12 | Keychain: `dotenvx`/`DOTENVX_ARMOR_TOKEN`, `dotenvx-armor-automation-token`, 180 services incl. `kortix/*`, `platinum-cli`; `~/.zshrc` `cloudflare-env()` uses `security` + `pbpaste`; company `kc` uses `security` | functions and scripts fail on the box | a box `security` shim (`find-generic-password -s S [-a A] -w`) that asks the Mac over the link (`ptxp local keychain get`) under an allowlist the plan sets (default empty; `*_PROD*`, `dotenvx*` hard-denied); `ptxp doctor` lists rc functions that call `security` |
| M13 | `pbcopy` (platinum `env.sh keys`) | falls back to `wl-copy`/`xclip`, both absent | `pbcopy`/`pbpaste` shims over OSC 52 / the link clipboard |
| M14 | Homebrew CLIs: `supabase` 2.75.0 on PATH (pin is 2.116.0), `dotenvx` 2.14.0, `psql`, `gitleaks`, `stripe`, `cloudflared` | missing on the box | image: cloudflared, gitleaks; on demand: stripe; Supabase comes from `node_modules` (JS dist, pinned) |
| M15 | macOS test guard refuses suite-wide runs | box allows them: an agent's bare `pnpm --filter X test` runs a whole suite | keep (AGENTS.md: Linux runs the full suite); the skill says "still pass files on a shared box". `KORTIX_TEST_GUARD_PLATFORM=darwin` would restore the Mac refusal for package scripts if wanted |
| M16 | macOS has no inotify limit; Next/Turbopack + 80 worktrees watch huge trees | `ENOSPC: System limit for number of file watchers` | image sysctl `fs.inotify.max_user_watches=1048576`, `max_user_instances=1024`; `ulimit -n 65536` |
| M17 | case-insensitive APFS | an import whose case differs from the file name works on the Mac only | none needed: 0 case collisions in all three repos; CI is Linux. Doctor runs one probe |
| M18 | iOS/Android (`apps/mobile`, `adb` on :5037), Electron (`dev:desktop:build` macOS), `cua-driver`, `osascript` hooks | cannot run on the box | out of scope; plan lists them as "stay on this Mac" |

## 3. Secrets for the development flow

### What the flows need

| Repo | Needed for dev | Source on this Mac | Lands on the box |
|---|---|---|---|
| suna | `DOTENV_PRIVATE_KEY` (local profile) + `DOTENV_PRIVATE_KEY_DEV`, for api **and** web (different keypairs) | `apps/api/.env.keys`, `apps/web/.env.keys` (also hold `_STAGING`, `_PROD`) | `apps/{api,web}/.env.keys`, mode 0600, **only those two lines** |
| suna | personal overrides | `apps/api/.env.local` (14 keys; 4 plain settings + 10 credentials: `CLOUDFLARE_GLOBAL_API_*`, `SUPABASE_MGMT_TOKEN`, `LEGACY_SOURCE_*`) | the 4 settings by default; the 10 credentials held |
| suna | local test/auth config | `tests/.env` (local), `tests/.env.dev`, `supabase/.env` (GitHub OAuth app), `apps/mobile/.env` (public `EXPO_PUBLIC_*`) | moved |
| platinum | `DOTENV_PRIVATE_KEY_DEV` | Armor (no key file). Pull it per file: copy only `apps/api/.env.dev` to a temp dir, `dotenvx armor pull --team kortix -f .env.dev` there, read the `.env.keys` in-process, delete the temp dir | `apps/api/.env.keys` (0600) with only `DOTENV_PRIVATE_KEY_DEV`; box env `PT_ENV_NO_ARMOR=1` |
| platinum | materialized dev profile + overrides | `apps/api/.env.local` (0600, dev lane, 40 keys), `apps/api/.env.dev.local`, `apps/web/.env.local` | moved (0600) |
| company | nothing for `kortix validate` / `company-suites` | — | — |
| all | GitHub (`gh auth token`), Claude/Codex logins, git identity | spec kinds | spec kinds |

Where the keys live on the box: the canonical copy goes to the home volume at
`~/.pt/secrets/<path under /work>` (dir 0700, file 0600, shared by every
box); the repo file (`/work/suna/apps/api/.env.keys`) is a symlink to it.
dotenvx, `check-blocked-terms.sh` (reads the primary's `apps/api/.env.keys`)
and `infra/env.sh -fk` find them by their usual path. No key is exported into
the environment of every shell.

**New suna worktrees (round 1, S12; box-side accommodation, suna unchanged).**
On the Mac a new worktree has no `.env.keys` either, and its API and web
still decrypt: the worktree CLI passes `SUNA_{API,WEB}_DOTENV_PRIVATE_KEY{,_DEV,_STAGING}`
from its environment (`scripts/worktree/lib/launch-env.ts`) and dotenvx falls
back to Armor. A box has no Armor, so `pnpm worktree start` died on
`PLATINUM_INFERENCE_URL Must be a valid HTTP(S) URL` (values left encrypted).
Choice: not an export into every shell (any agent's `env` dump, crash
report or child would carry the keys), not links into each worktree (the
CLI has no hook for it, and suna's tracked `.githooks` cannot take a
`post-checkout` without dirtying the repo). Box setup writes
`/opt/pt/bin/pnpm` (ahead of corepack's on PATH): it execs the real pnpm,
and only for `pnpm worktree …` inside a checkout whose primary has
`scripts/worktree/lib/launch-env.ts` it reads the primary's moved
`apps/{api,web}/.env.keys` and exports those `SUNA_*` variables for that
command and the stack it starts (only keys the files hold: staging only when
approved, production never under `--secrets dev`). `PTXP_WORKTREE_KEYS=0`
turns it off.

**platinum's dev key (round 1, P03): done.** `ptxp_move::armor`: a folder
with tracked dotenvx profiles (`DOTENV_PUBLIC_KEY_<LANE>` inside) and no
`.env.keys` is planned as `<folder>/.env.keys` with one key per lane, classed
by lane, so `--secrets dev` keeps `DOTENV_PRIVATE_KEY_DEV` only. At move time
each kept key is pulled alone: the profile copied into a fresh 0700 temp dir,
the repo's own `node_modules/.bin/dotenvx armor pull -f .env.dev` there
(output discarded, 60 s cap; `--team` is not needed, the login's team is
used), the one line read in-process, the dir removed. Verified on the Mac
(2026-10-24): the pull writes only `DOTENV_PRIVATE_KEY_DEV`. Armor's login is
read from `$HOME` (`~/Library/Preferences/dotenvx`): under a fixture home set
`PTXP_ARMOR_HOME` to the real one; `PTXP_NO_ARMOR=1` plans no pull.

**platinum's dev-lane files (round 1, P06/P07): done.** `apps/api/.env.local`
is `bun run env:pull dev` output: its first line is `# generated by
infra/env.sh pull dev` and all 40 key names are in `apps/api/.env.dev`. The
classifier now takes such a file (and a dev-named one, `.env.dev.local`) as
the dev lane: its `DATABASE_URL`, tokens and keys move with `--secrets dev`.
`PT_PRODUCTION` is a lane switch, not production access. suna's
`apps/api/.env.local` (11 keys not in its `.env.dev`: the Cloudflare global
key, Supabase management token, legacy sources) keeps its credentials held.

### What does not move by default

Superseded by R23 (2026-10-24): everything moves by default, classified and
marked in the plan; `--secrets dev+staging` (`--skip-prod`) or `--secrets dev`
holds the rows below back. The table is what `--secrets dev` holds.

| Held | Why | How to release |
|---|---|---|
| `DOTENV_PRIVATE_KEY_STAGING` (suna api/web), platinum staging key, suna `tests/.env.staging` | shared staging data plane | explicit `--allow staging-keys` (second confirmation, not the one Enter); company precedent ships staging to sandboxes |
| `DOTENV_PRIVATE_KEY_PROD` (suna api/web), platinum prod key | production access (AGENTS.md: `dev:prod-env` is production access) | not offered. Prod work stays on this Mac (Armor at run time) |
| Armor token (Keychain `dotenvx`, `dotenvx-armor-automation-token`; also `DOTENV_ARMOR_TOKEN` in `company/.env`) | pulls every team key, prod included | not offered |
| `company/.env` (74 plaintext keys, mode 0644: `DOTENV_ARMOR_TOKEN`, `STRIPE_SECRET_KEY`, `SLACK_BOT_TOKEN`, `AGENT_KORTIX_GITHUB_TOKEN`, `GITHUB_WEBHOOK_SECRET`, …) | business/prod credentials, not needed by the dev flow | `ptxp move-file` per key, with approval |
| `suna/apps/web/.vercel/.env.production.local` (41 keys) | production web env | not offered |
| `suna/apps/{api,web}/.env.keys.stale-*`, root `suna/.env.keys` (unknown consumer) | stale/unknown | listed, at every `--secrets` level (`envclass::not_used`: a `stale`/`bak`/`backup`/`orig`/`old` name word, or a `.env.keys` with no tracked `.env`/`.env.*` profile in its folder; the plan's `env_held` entry carries `unused`) |
| 10 credential keys in `suna/apps/api/.env.local` | org-wide tokens (Cloudflare global key, Supabase management PAT, legacy prod sources) | per-key approval |
| `~/.kortix/{master.key,secrets.json,api-key,kortix.db}` | kortix CLI state and secrets | per-kind approval |

Classifier the move needs (replaces today's "every ignored `.env*`" rule in
`repos.rs::keeps_ignored` and `migrate.ts::KEEP_IGNORED`): `.env.keys*` never
copied raw (only through the key filter); names matching `prod|production`
held; `staging` held unless approved; `*.stale-*` skipped; any file whose key
names match `DOTENV_ARMOR_TOKEN|*_PROD*|SUPABASE_MGMT_TOKEN|*GLOBAL_API_KEY|LEGACY_SOURCE_*`,
or whose `STRIPE_SECRET_KEY` value starts `sk_live` (checked in-process), is
moved filtered (held keys removed) and the plan names the held keys.

## 4. Tools and versions

| Tool | suna | platinum | company | Image today | Required |
|---|---|---|---|---|---|
| node | 22.x (engines, CI 22) | ≥ 20 (Next 16) | any | mise node 24 | **22** for `/work` (all three) |
| pnpm | **8.11.0** (`packageManager`, lockfile 6.0; pnpm 11 ignores `package.json` `pnpm.overrides`) | — | — | mise `pnpm = latest` | corepack, no global pnpm; or pin 8.11.0 |
| bun | CI **1.4.3** | ≥ **1.4.2** (CI 1.4.2; web 1.3.14) | any | mise `bun = latest` | **1.4.3** pinned |
| go | ≥ 1.24 (optional) | 1.22 modules | — | 1.27 | ok |
| dotenvx | repo 1.75.1 | repo 2.18.0 | — | — | repo-pinned; no global needed |
| Supabase CLI | 2.116.0 from `node_modules` | — | — | — | ok (JS dist) + Docker images on first start (~2 GB) |
| Docker + compose | Supabase, `--db`, DB suites | `postgres:16` | — | yes | dockerd started, `dev` in group |
| psql / pg_dump | prereqs, branch DB | migrations SQL in CI | — | client 18 | ok (pg_dump runs in the container) |
| lsof, ps | worktree CLI | — | — | yes | ok |
| cloudflared | `pnpm dev` hard-requires with the Platinum provider | — | — | no | **bake** |
| gitleaks | — | pre-commit | — | no | **bake** |
| stripe | optional | — | — | no | on demand |
| agent-browser 0.38.1 + Chromium | browser verification | — | — | Chromium libs only | onboarding: `npm i -g agent-browser@<the Mac's version>` + `agent-browser install` when the Mac has it or a repo has `agent-browser.json` |
| kortix CLI | builds its own | — | `kortix validate` | no | **done**: onboarding / `ptxp move` install suna's release `kortix-linux-<arch>` (SHA256SUMS checked; the Mac's version, else latest) into `/opt/pt/bin` when the Mac has a kortix CLI or a moved repo has `kortix.yaml` (`ptxp_move::tools`) |
| python3, jq, gh, git-lfs | yes | yes (`infra/ci` unittest) | jq | yes | ok (global `filter.lfs.required=true`) |

Version pins live outside the tracked files: the image's `/etc/mise/config.toml`
(`node = "22"`, `bun = "1.4.3"`) applies to every checkout. **bun for
platinum (round 1, P13): 1.4.2.** On the box, bun 1.4.3's `fetch` to a closed
port reports `code: "ECONNREFUSED"`, 1.4.2's `"ConnectionRefused"`, and
`apps/api/src/hostAgentRestartRetry.test.ts` pins the latter (28/28 pass on
1.4.2, 2 fail on 1.4.3; `api-unit` exited 123). platinum's CI pins 1.4.2. So
the plan reads each repo's CI pin (`ci_bun_pin`: the most frequent exact
`bun-version:` in `.github/workflows`) and, when it is not the box's, the
restore writes `mise.local.toml` (`[tools] bun = "1.4.2"`) and lists
`/mise.local.toml` in `.git/info/exclude` (no tracked file, `git status`
clean), then `mise install`. A worktree moved with the repo gets it too; a
new `git worktree add` of platinum does not (copy `mise.local.toml` into it).

## 5. Parity checklist

`devflow-kortix.sh` runs every row (`--only base|suna|platinum|company`,
`--deep` for the full suites, `--no-stack` to skip servers). PASS/FAIL/WARN/SKIP
per item, then a summary; exit 0 only when no FAIL.

The checklist is for a box migrated with the dev-lane secrets: `ptxp onboard
--secrets dev` (or `--skip-prod`, which also moves staging). The default
(`--secrets all`, R23) moves production-grade keys too, so B12, S05 and P03
fail on such a box by design.

| ID | Capability | Verification |
|---|---|---|
| B01 | Linux, `dev` uid 1000, `HOME=/home/dev` | `uname -s`, `id -u`, `$HOME` |
| B02 | no Mach-O on PATH | `head -c4` magic of every PATH executable |
| B03 | node 22, bun ≥ 1.4.2 (1.4.3), pnpm 8.11.0 in suna, go ≥ 1.24 | `node -v`, `bun --version`, `(cd suna && pnpm -v)`, `go version` |
| B04 | tools | `command -v git git-lfs gh jq lsof psql pg_isready python3 curl cloudflared gitleaks dotenvx` and the shims `pbcopy pbpaste security pt-open pt-postgres` |
| B05 | Docker as dev | `docker info`, `docker compose version`, `docker run --rm hello-world` |
| B06 | `~/.docker/config.json` portable | no `credsStore: desktop`, no `currentContext` |
| B07 | worktree registry per box | `${KORTIX_HOME:-~/.kortix}` not under `$HOME` |
| B08 | pnpm store on `/work` | `pnpm store path` on the same device as `/work` |
| B09 | inotify and open-files limits | `sysctl fs.inotify.max_user_watches` ≥ 524288, `ulimit -n` ≥ 65536 |
| B10 | GitHub works | `gh auth status`, `git ls-remote https://github.com/kortix-ai/suna.git HEAD` |
| B11 | `~/.gitconfig` portable | no `safe.directory` under `/Users` or `/var/folders`, no `osxkeychain` |
| B13 | user namespaces | `unshare -Ur true` as dev |
| B12 | no prod/armor secrets on the box | no `DOTENV_PRIVATE_KEY_PROD` in any `.env.keys`; no `.vercel/.env.production.local`; no `DOTENV_ARMOR_TOKEN` in env or repo env files |
| S01 | suna checkout | origin `kortix-ai/suna`, `git status` |
| S02 | hooks | `core.hooksPath` exists with `pre-commit commit-msg pre-push`, no `/Users`; `git hook run pre-commit` exit 0 |
| S03 | merge driver | `git config merge.i18n-catalog.driver` |
| S04 | install | `pnpm install --frozen-lockfile`, `git status --porcelain` unchanged, `supabase --version` = 2.116.0 |
| S05 | dev keys only | `apps/{api,web}/.env.keys` 0600, names `DOTENV_PRIVATE_KEY` + `_DEV`, no `_PROD`, `_STAGING` only if approved |
| S06 | decrypt local + dev, not prod | `dotenvx get -f apps/{api,web}/.env{,.dev} --format json` has 0 `encrypted:`; `.env.prod` does not decrypt |
| S07 | commit guard key | `dotenvx get BLOCKED_COMMIT_TERMS -f apps/api/.env` exit 0 |
| S08 | T0 | `pnpm --filter kortix-api typecheck`, `… lint`, `pnpm --filter Kortix-Computer-Frontend typecheck`, `pnpm --filter @kortix/db typecheck`, `pnpm check` |
| S09 | targeted tests | `bun test scripts/worktree/__tests__`, `node --test scripts/test-guard.test.mjs`, one `kortix-api` and one `@kortix/db` file |
| S10 | primary stack | `supabase start`, migrate local DB, `pnpm dev`; `curl :8008/v1/health`, `:3000`, `:8090/health/live`; tunnel URL answers `/v1/health`; stop; ports free |
| S11 | one flow | `pnpm test -- --id ACC-4` |
| S12 | worktree lifecycle | `pnpm worktree create --name ptxp-parity-<id> --yes --no-start` → marker + registry; `start --no-tunnel` → api/web on slot ports; `stop` → ports free; `nuke --force --yes` → dir + slot gone; branch deleted |
| S13 | release read path | `gh workflow view deploy-dev.yml -R kortix-ai/suna` |
| S14 (deep) | DB suites, full package suites | `pnpm test -- --db-only tests/migration`, `pnpm test -- --sdk-only` |
| P01 | platinum checkout + hooks | origin, `core.hooksPath=.githooks`, `gitleaks version` |
| P02 | installs | `bun install --frozen-lockfile` in `apps/api` (postinstall), `apps/web`, root; `git status` unchanged |
| P03 | dev key only | `apps/api/.env.keys` 0600 with only `DOTENV_PRIVATE_KEY_DEV` |
| P04 | env check | `PT_ENV_NO_ARMOR=1 bun run env:check` exit 0, `ok   dev`, staging/prod do not decrypt |
| P05 | dev profile materialized | `apps/api/.env.local` 0600, `PT_PUBLIC_API_URL` host `api-dev.platinum.dev` |
| P06 | local Postgres + migrate | `pt-postgres up --env-file apps/api/.env.local` (the loopback `DATABASE_URL` as `postgres:16` in Docker, kept as the box's dev DB; a throwaway container only as fallback), `pg_isready`, `bun run db:migrate` |
| P07 | API runs | `bun run dev`, `curl :PORT/health` 200, stop |
| P08 | tests | `bun tests/test.ts validate`, two `apps/api` files, `apps/edge` `bun test`, `apps/web` `bun test test` |
| P09 | web | `bun run lint`, `bun run typecheck`, `bun run dev` → `:3000` < 500 |
| P10 | Go hosts | `go vet ./...` per `hosts/*` module |
| P11 | worktree | `git worktree add -b ptxp-parity-<id> ../platinum-ptxp-parity-<id> origin/main`, remove, delete branch |
| P12 | release read path | `gh workflow view deploy-cp.yml -R kortix-ai/platinum` |
| P13 (deep) | full offline suite | `bun tests/test.ts run offline`, `bash scripts/test-isolated.sh` |
| C01 | company checkout | origin, remote `github`, `pull.ff=only`, repo identity `Kortix Agent` |
| C02 | kortix CLI | `kortix --version`, not Mach-O |
| C03 | validate | `kortix validate` |
| C04 | suites | `scripts/company-suites --fast` (deep: full) |
| C05 | business secrets held | no `company/.env` unless approved |

## 6. Required PTXP changes, ranked

1. **Secret classifier for repo env files** (`ptxp-move` `repos.rs::keeps_ignored`, `migrate.ts::KEEP_IGNORED`). Today every ignored `.env*` moves raw: suna's `.env.keys` (with `_PROD`), `.vercel/.env.production.local`, `company/.env` (Armor token, live keys) would land on the shared home. Implement section 3: key-filtered `.env.keys`, held lanes, per-key filtering, the plan lists every held item.
2. **dotenvx dev-key kind** (done: `ptxp_move::armor` for Armor-only repos; suna's `.env.keys` through the classifier): suna keys from `.env.keys` (local + dev), platinum dev key via a per-file Armor pull in a temp dir; write to `~/.pt/secrets/…` 0600 + symlink; box env `PT_ENV_NO_ARMOR=1`. Staging only with `--allow staging-keys`; prod and the Armor token never.
3. **Box image** (`ptxp/image/setup.sh`): node 22 (not 24) or `/work/mise.toml`; pnpm via corepack (drop `pnpm = "latest"`); bun pinned 1.4.3 (drop `latest`); bake cloudflared + gitleaks; `PNPM_STORE_DIR=/work/.cache/pnpm-store`; `KORTIX_HOME=/work/.kortix`; `$HOME/.local/bin` after `/opt/pt` on PATH; inotify + nofile limits; `dev` in group `docker`; `pbcopy`/`pbpaste` and `security` shims.
4. **Home move portability** (`portable.rs`, `home.rs`): skip Mach-O and binary trees (M1), skip `~/.docker` (M2), skip `~/.kortix/worktrees` and kortix CLI secrets (M6), drop every `safe.directory` (M5).
5. **Repo-local git config carry** (`repos.rs` restore script): filtered `.git/config` with path rewrite (M3, M4), then each repo's hook installer.
6. **suna worktree re-registration** (M6, M7): after the move, `pnpm worktree create --name <slug> --branch <branch> --no-start --yes` per `suna-<slug>`; move only the 30-day-active ones (71 of 84 touched in 30 days; 8 prunable).
7. **Local services** (done: `repos::prepare_script` after the moves): Postgres for platinum (M10), Supabase schema for suna (M11), first `supabase start` image pull in the background.
8. **Migration prompt** (`ptxp/prompts/migrate.md`): name the held secrets and why; detect launchd/brew services and Docker Desktop contexts; propose `/work/mise.toml`; run `verify/experience/devflow-kortix.sh` as each repo's quick check (`--only <repo>`); keep `scripts/kc` and mobile/desktop on the Mac.
9. **`ptxp doctor`**: B02, B06, B07, B08, B09, B12, and rc functions that call `security`.
10. **Keychain bridge** (`ptxp-link`): `ptxp local keychain get <service> [account]` behind an allowlist, so `security`-based helpers work with no secret at rest.

## Round 1 (2026-10-24): what failed and what changed

`devflow-kortix.sh` on box `kortix-v1` after `ptxp onboard --secrets dev`:
101 pass, 10 fail. Root causes and fixes (all in `ptxp/`; the author's repos
unchanged):

| Check | Cause | Fix |
|---|---|---|
| onboard (platinum, company: `cloning failed (exit 128)`, `hosts.yml: permission denied`) | the repo moves' box-side clone ran next to the home upload; the uploaded gh login was root's 0600 until the pull + chown after `tokio::join!` | `onboard::run`: the home is pulled and chowned as soon as both the box and the upload are done, and each repo's clone/rebuild waits for that (`move_repo_after`); packing and uploading the stage still overlap |
| S10 | M11 | the prepare job (M11 above) |
| S12 | no dev keys for a new worktree | `/opt/pt/bin/pnpm` (section 3) |
| P03, P04 | platinum's dev key is in Armor only | `ptxp_move::armor` (section 3) |
| P06, P07 | dev-lane `.env.local` held; no dev Postgres | classifier lane rules (section 3) and the prepare job (M10) |
| P13 | bun 1.4.3 vs platinum's 1.4.2 | CI bun pin (section 4) |
| C02 | no Linux kortix CLI | `ptxp_move::tools` (section 4) |
| C04 `github-auth-realgit` | the image's `env.sh` set PATH whole in every zsh (zshenv), so the test's `PATH="$stub/bin:…" zsh -c` lost its stub `gh` | `/etc/pt-experience/path.sh`: only missing box folders, in front of the first system folder (box setup rewrites env.sh's PATH line; no rebuild) |
| P13 (after the bun pin) | `sdk-py`: the system python3 has no pytest/httpx (Ubuntu's python is externally managed; the Mac's pyenv python has them); `cli`: `packages/cli` never installed (its own `bun.lock`; the Mac has its `node_modules`) | box setup installs `python3-pytest python3-httpx` in the background when missing; the prepare job installs every tracked lockfile's folder that has `node_modules` on the Mac (`install:<dir>`, before the services). bun 1.4.2 still refuses `packages/cli`'s `file:../sdk-ts` dependency in a frozen install ("unsafe folder path"), but the suite passes |
| C04 `validate`, `negative-ponytail`, `negative-validator`, `bun-scripts-lib` (7 tests) | the same failures on the Mac at company `15d43413` (`kortix.yaml: software-factory-pentest-agency … must be enabled`, a disallowed model in `security/kortix.yaml`; the fallback-quarantine and company-suites tests) | none in PTXP: company's own state at that SHA |

Re-run on `kortix-v1` with the fixed build (box setup re-run, platinum and
suna re-moved with `--secrets dev`, suna's local Supabase wiped first so its
schema came from the prepare job): base + suna 67 pass, 0 fail (S10 and S12
all pass; WARN B04 agent-browser absent under the driver's PATH, WARN S01
`pnpm dev` rewrites the tracked `content-timestamps.json`); platinum all pass
including P03, P04, P06, P07 and P13 (`bun tests/test.ts run offline` exit 0);
company C01–C03, C05, C06 pass (`kortix` v0.14.8 installed; `kortix validate`
passes), C04 fails only on the suites that fail on the Mac at the same SHA.
Not re-run: a fresh `ptxp onboard` of all three (the onboard gating fix is
covered by unit tests and the live E2E onboarding, 230 passed).

## Round 2 (2026-10-24): fresh onboard of all three

A fresh `ptxp onboard --secrets dev` of suna, platinum and company onto the
wiped `kortix-v1`: exit 0, every repo moved first try; devflow 113 pass,
1 fail, 1 warn, 1 skip. The fail is C04 (`validate`, `negative-ponytail`,
`negative-validator`, `bun-scripts-lib` 739/7), reproduced identically on the
Mac in a scratch clone at company `15d434134` under a fixture HOME: company's
own state at that SHA, no PTXP change. WARN S01 is suna's `pnpm dev`
rewriting its tracked `content-timestamps.json`. Product findings, fixed:

| Finding | Cause | Fix |
|---|---|---|
| `apps/{api,web}/.env.keys.stale-20260723` moved (key-filtered) | nothing skipped `*.stale-*` | `envclass::not_used` + `repos::plan_repo`: listed in `env_held` (`unused: "a stale copy"`), never staged |
| root `suna/.env.keys` moved | the classifier had no notion of a key file nothing opens | the same: a `.env.keys` with no tracked profile in its folder is listed (`unused: "no tracked profile here uses it"`); `apps/{api,web}/.env.keys` still move key-filtered |
| agent-browser 0.34.0 on the box, 0.38.1 on the Mac | the Mac's copy is under `~/.nvm/versions/node/*/bin` (not on a non-interactive PATH), and the install line kept any version already present | `tools::for_box` reads the newest npm-global install under nvm, volta, `~/.npm-global`, `~/.local` from its `package.json` (nothing run); the install line replaces a copy whose `--version` is not that version |

The onboard plan line now says how many files stay because nothing uses them,
separately from what `--secrets` holds. Still documented, not changed:
platinum's `packages/cli` frozen install refusal under bun 1.4.2 (P13 passes).

## Round 3 (2026-10-24): fresh onboard after the round-2 fixes

`kortix-v1` wiped again (`/work/{suna,platinum,company}`, `/work/.kortix`,
pg data, docker containers and volumes, `~/.pt/secrets`) and all three
onboarded fresh: devflow `--deep` 113 pass, 1 fail, 1 warn, 1 skip. C04 is
the same four suites at the same company `15d434134` as round 2 (company's
own state, no PTXP change). WARN S01 as before; SKIP B04's optional stripe
CLI. The round-2 env fixes held: the stale and unused `.env.keys` files
stayed on the Mac, and a second onboard on top of the moved repos was a
no-op. Product finding, fixed:

| Finding | Cause | Fix |
|---|---|---|
| a first onboard from a non-interactive context kept agent-browser 0.34.0 | round 2's diagnosis was incomplete: Homebrew's 0.34.0 (`/opt/homebrew/bin`, first on that PATH) shadowed nvm's 0.38.1, because `tools::for_box` took the PATH copy's version and read nvm only when PATH had none | `for_box` always reads the node-manager installs too and takes the newest version of all of them (`tools::newest`), so the box gets the copy the login shell runs whatever PATH ptxp started under |

## Round 5 (2026-10-25): a detached worktree on no branch

Fresh onboard of all three on `kortix-v1`: devflow `--deep` 114 pass, 1 fail
(C04, company's own suites as before), 0 warn, 1 skip. The onboard itself
exited 1 on one of suna's ~40 moved `.claude/worktrees`. Product finding, fixed:

| Finding | Cause | Fix |
|---|---|---|
| `agent-a9e27da97d5bfe606`: `fatal: invalid reference: 961de41d76…`, adding the worktree failed (exit 128) | the worktree sits detached at a commit no local or remote branch contains; `stage_local` built the main repo's `local.bundle` from `--branches` plus stash SHAs, treating a worktree's commits as its main's, so that commit never reached the box | `stage_local` adds every detached worktree HEAD of the main repo (`detached_heads`, from `git worktree list --porcelain`) to the bundle tips, after `--not` what the remote has; a remote that cannot be asked still bundles them (`--not --remotes`). Test: `a_detached_worktree_head_no_branch_reaches_moves_in_the_main_bundle` (clone and no-remote paths) |

## Round 6 (2026-10-25): every check passes

On `7c97d00e7` (the round-5 fix). `kortix-v1` wiped as in round 3 and all
three onboarded fresh (`--yes --no-agent --no-input --plain --only gh,git
--secrets dev --repos suna,platinum,company --box kortix-v1`): exit 0 in
5 min 37 s, every repo and worktree moved (`agent-a9e27da97d5bfe606`
included), and onboarding's own verify found all 127 checks green, so
`verify --fix` had nothing to repair. devflow `--deep` (script sha256
`63b527dd…`, the worktree's copy): **115 pass, 0 fail, 0 warn, 1 skip**,
exit 0: base 22 (SKIP B04, the optional stripe CLI; B12 no production key,
prod profile or Armor token on the box), suna 49 (S01–S12), platinum 35
(P03–P07, P13; staging and prod profiles do not decrypt), company 9 (C04 as
parity: the box fails the same four suites as the Mac at `15d434134`, 739/7
both sides; the Mac baseline came from a scratch clone at that SHA with
identical tracked files, the checkout itself untouched). No product
findings. Box `kortix-v1` and volume `home-kortix-v1` were deleted after it.

## Unverified

- pnpm 8.11 `ignore-scripts=true` skipping the root `prepare` is inferred from
  pnpm's documented behavior and the Mac's absolute hooksPath; S02/S03 prove it on the box.
- Whether dotenvx 2.x on a box without a secret service stores an Armor login
  in plaintext: not tested; do not run `dotenvx armor login` on a box.
- `pnpm test -- --id ACC-4` on a fresh box: the runner starts its own stack; first-run time unknown.
