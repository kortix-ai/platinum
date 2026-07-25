# Environment + secrets

Platinum's control-plane config lives in the repo, encrypted with
[dotenvx](https://dotenvx.com). The ciphertext is committed; only the private
decryption key is secret. Git is the source of truth for what a control plane
runs — `/etc/platinum.env` is a rendered artifact, not a file you edit.

Platinum has its **own keypairs**, one per environment. They are unrelated to
Kortix's keys: different repo, different blast radius, no shared key material.

| File | What it is | In git |
| --- | --- | --- |
| `apps/api/.env.dev` | dev control plane (`dnah-cp`) | yes — ciphertext |
| `apps/api/.env.prod` | prod control plane (`pt-cp`) | yes — ciphertext |
| `apps/api/.env.local` | your machine's plaintext env | **no** |
| `apps/api/.env.keys` | the private decryption keys | **never** |
| `apps/api/.env.example` | every key, documented, no values | yes |

There is deliberately no committed `.env`: Bun auto-loads `.env` and `.env.local`
from the working directory, and the control plane's working directory *is*
`apps/api` — a committed `.env` would inject `encrypted:…` strings over the real
values on the box. `.env.dev` and `.env.prod` are never auto-loaded.

## Get set up

You need the private keys. They are not in the repo — get them from an existing
engineer (1Password, or `dotenvx-armor` if we adopt it) and drop them into
`apps/api/.env.keys`:

```bash
DOTENV_PRIVATE_KEY_DEV="…"
DOTENV_PRIVATE_KEY_PROD="…"
```

Then confirm everything decrypts:

```bash
cd apps/api && bun install     # installs the pinned dotenvx
bun run env:check
```

`env:check` also runs in CI **without** the keys, where it proves a weaker but
important thing: every value in the committed profiles is ciphertext.

## Run the API locally

```bash
cd apps/api
bun run env:pull dev     # writes .env.local from the dev profile (plaintext, gitignored)
bun run dev              # Bun auto-loads .env.local

bun run dev:dev-env      # or: run against dev without materializing plaintext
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

## How prod gets it

`infra/deploy-bundle.sh` renders the profile onto the box before the blue-green
swap, if — and only if — the matching `DOTENV_PRIVATE_KEY_*` is present in the
deploy environment:

```
apps/api/.env.prod  ──decrypt──▶  /etc/platinum.env (0600)  ──▶ systemd EnvironmentFile
```

Guards, in order:

1. **No silent removals.** The render refuses if a key exists on the box but not
   in the profile. `PT_ENV_ALLOW_REMOVE=1` is the deliberate override.
2. **Machine-managed keys survive.** `PT_SOURCE_VERSION` (stamped by the deploy)
   and `PUBLIC_HOST_IP` (per node) are read off the box and re-appended.
3. **A backup per render.** `/etc/platinum.env.bak.<timestamp>`.
4. **Blue-green contains the blast.** A broken env only fails the *incoming*
   color; the health gate aborts the swap and the old color keeps serving with
   the env it already loaded.
5. **Opt-in.** Without the key the deploy leaves `/etc/platinum.env` untouched,
   which is exactly the behaviour that predates this system.

CI holds the keys as the repo secrets `DOTENV_PRIVATE_KEY_DEV` and
`DOTENV_PRIVATE_KEY_PROD`; `deploy-cp.yml` pins the profile from the branch
(`main` → dev, `prod` → prod) rather than guessing from a host alias.

## Check a box for drift

```bash
bash infra/env.sh diff prod
```

It compares the profile against the live `/etc/platinum.env` and prints key
names with `differs` / `on box only` / `profile only` — **never values**. A
drift report that leaks the secret it reports on is worse than no report.

Run it after any manual intervention on a CP. `in sync` means the box runs
exactly what the repo says.

## Rotate a key

```bash
cd apps/api
bunx dotenvx rotate -f .env.prod        # new keypair, re-encrypts every value
```

Then update `DOTENV_PRIVATE_KEY_PROD` in the GitHub secrets and in every
engineer's `.env.keys`, and commit the re-encrypted profile. Rotating the
*keypair* does not change any secret value — rotate the values themselves if a
key was actually exposed.

## Not covered here

- **Sandbox hosts.** Host agents get their config from the bootstrap-token
  install flow, per node, not from these profiles.
- **The web app.** `apps/web` has no secrets — only `NEXT_PUBLIC_API_ORIGIN`,
  which is public and set in the Vercel project. If it ever gains a real secret,
  add an `apps/web/.env.prod` profile with its own keypair.
