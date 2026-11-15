# Platinum's celld: upstream plus one security patch

`pt-celld` runs celld **v0.6.3 plus the patches in this directory**. It is built
by `build.sh` and published as a release of
[`kortix-ai/celld`](https://github.com/kortix-ai/celld) (a fork of
`denoland/celld`). `pt-celld.spec.json` pins that release's asset by sha256.
This is the same arrangement as `infra/ch/` for cloud-hypervisor.

## Why a fork

celld's internal listener serves the peer protocol **and** an operator API that
upstream does not authenticate (docs/security.md, v0.6.2/v0.6.3):

| route | does |
| --- | --- |
| `/state` | lists every resident cell's scope |
| `/do/<scope>` | sends a request straight to any ordinary Durable Object, past the Worker's routing |
| `/cell/<scope>`, `/evict/<scope>` | resolves, activates or evicts a cell |
| `POST /shutdown`, `/reload`, `/rebalance/*` | stops the node, reloads, toggles rebalancing |

Upstream's answer is a trusted private network. On Platinum that network is
the fleet's own peer pairs plus the host. Other fleets, other orgs and the
internet cannot reach it (`src/peerGroups.ts`, and the expose refusal
`celld_internal_port`). **The node itself can.** Measured on 0.6.3
(2026-11-13, local MinIO, the repo's `testdata/worker`):

```
Worker fetch("http://127.0.0.1:<internal>/state")          -> 200, every resident scope
Worker fetch("http://127.0.0.1:<internal>/do/Counter:<id>") -> 200, that object's state
```

So a single SSRF in a Worker, such as an agent fetching a URL it was handed,
reaches every user's Durable Object and a shutdown switch. celld has no option
to restrict a Worker's outbound fetch. A guest firewall cannot tell a Worker's
fetch to a peer's `:8090` from celld's own peer traffic, because both leave
the same process for the same destination. Only celld can tell them apart.

## The patch (`0001-operator-token.patch`, `crates/celld/main.rs` only)

When `CELLD_OPERATOR_TOKEN` is set and non-empty, the operator routes above
require `Authorization: Bearer <token>`. The comparison is constant-time
(`subtle`, already a celld dependency), and anything else gets `401`. When it
is unset, behaviour is exactly upstream's. The peer and runtime routes
(`/peer/*`, `/runtime/*`) are not touched: they already verify the fleet HMAC.

Platinum's side:
- The host derives one token per sandbox: `HMAC(host secret, "celld-operator" ‖ sandbox id)`, in host-agent `cell_operator.go`.
- The host passes it to the cell as `CELLD_OPERATOR_TOKEN`.
- The host presents it on its `/state` poll (`cellstate.go`).
- `celld-stop.sh` reads it from the node's own environment, on stdin, never argv.
- The CP refuses a caller-set value (`CELL_CREDENTIAL_ENV_KEYS`).

A stock celld ignores the variable and starts normally (checked on 0.6.2 and
0.6.3), so the host hands it to every cell whatever binary a template pins.

## Verified (2026-11-13, patched 0.6.3 against local MinIO)

1. A Worker's own `fetch` to `/state`, `/do`, `/cell`, `/evict` and `/reload` gets `401`.
2. The host with no token or a wrong token gets `401`, including `POST /shutdown`, and the node stays up.
3. The host with the right token gets `200`.
4. The public Worker and Durable Objects are unaffected.
5. Two nodes with **different** tokens peer normally: a call through node B is routed to owner A (`route: remote`), and three increments landed in order with zero peer errors.
6. An authorised `POST /shutdown` hands cells to the peer in 0.3 s with the state intact.
7. `celld-stop.sh preserve` stops both nodes cleanly in 0.33 s, and a restart reads the state back.
8. Under `nodejs_compat`, Worker code sees an empty `process.env`, no `Deno.env` and no matching globals, so neither the token nor the storage keys are visible to it.

## Rebasing onto a new upstream tag

1. In `build.sh`, set `TAG` to the new tag and `RUST` to that tag's `release.yml` `RUST_VERSION`.
2. Re-apply the patch onto the tag (`git am`). If it no longer applies, re-check `handle_internal` for new operator routes and gate them too.
3. Run `build.sh`.
4. Publish `<tag>-pt.N` on `kortix-ai/celld` with the `.gz`.
5. Update the URL, `SHA` and the `--version` line in `pt-celld.spec.json`.
6. Run `infra/celld/test/boot_test.sh` and the live suites (`hosts/host-agent` `TestCellS3Live*`).
