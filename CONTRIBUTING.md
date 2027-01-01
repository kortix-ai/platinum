# Contributing

Bug reports, fixes and improvements are welcome.

- **Open an issue first** for anything bigger than a small fix, so we can agree on the approach before you write it.
- **Security issues:** report them privately, never in a public issue. See [SECURITY.md](SECURITY.md#reporting-a-vulnerability).
- **Questions about running Platinum:** start with the [self-hosting docs](docs/self-hosting/index.md) and [`infra/compose/README.md`](infra/compose/README.md).

## Set up

```bash
bash infra/install-git-hooks.sh   # secret scan on every commit
cd apps/api
bun install
cp .env.example .env.local        # point DATABASE_URL at a local Postgres
bun run db:migrate
bun run dev
```

The control plane runs anywhere Bun and Postgres do. Running sandboxes needs a Linux machine with `/dev/kvm`; see [Self-hosting](README.md#self-hosting).

## Make a change

- Branch from `main` and open a pull request into `main`. Keep it to one change.
- Add or update tests next to the code (`*.test.ts` in `apps/api/src`, `_test.go` in `hosts/`), and make sure CI passes.
- Write commit messages and PR descriptions that explain the change on their own.

## Database changes

- Apply schema changes with `bun run db:migrate`, never `db:push`.
- Keep them backward compatible: add, don't rename or drop. A migration must be safe to apply before the code that uses it ships.
- Versioned migrations live in `apps/api/drizzle/migrations/`. Hand-written, idempotent SQL lives in `apps/api/migrations/` and is applied separately.

## Licensing

Platinum is under the [Elastic License 2.0](LICENSE); the SDKs, CLI and MCP server in `packages/` are MIT. By submitting a contribution you agree it is licensed under the license of the files it changes.
