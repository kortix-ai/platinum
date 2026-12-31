# Kortix protected relay v1 (KRTX-6305, KRTX-6353)

This is an opt-in provider transport, not application authorization. Guest root,
files, environment, stdout and a guest session PAT are not provider identity.
The host attributes a connection using Cloud Hypervisor's per-VM Unix/vsock
socket, never guest-supplied sandbox or address fields. There is no custom
cryptography and no generic outbound relay.

## Authority and currentness

Each live host listener has `{v:1,sandbox_id,agent_instance_id,generation}`.
`generation` is a nonzero uint64 decimal **string**. It is local to the agent
process; `agent_instance_id` changes at host-agent restart. CP rereads current
placement, running state and exact lifecycle timestamp before and after a
read-only host command. Nothing is cached as authorization.

Lifecycle command admission retires the listener and cancels all accepted
sockets/upstream operations. Actual untracking, death and pause also retire it.
Only the latest start owner's successful exact VM can activate a replacement;
nested restore teardown does not give an old completion new authority. Hot
pause/resume rotates relay authority despite preserving the guest kernel and
CH process. Recovery only activates adopted idle non-hot running VMs, with a
new agent-process identity. Verification never creates a listener.

The admission point is the successful online live comparison. Cancellation
stops continued delivery; it cannot undo an effect already admitted or recall
bytes already delivered. CompanyOS must preserve its own current generation,
PAT, session/workspace, identifier, grant and policy checks before upstream use.
A guest process in the current VM can use that VM's relay; this does not isolate
processes inside one root-controlled guest.

## Wire

Guest helper: `/run/platinum/kortix/relay.sock` -> CH CID 2 port 18061.
One HTTP/1.1 POST per connection to `/broker`, `/relay` or `/probe` only.
Request headers:

- `content-type`
- `x-kortix-relay`, `x-kortix-relay-meta`, `x-kortix-relay-probe`
- `x-kortix-session-token` (application PAT, never provider proof)
- `x-kortix-workspace-id`, `x-kortix-secret-identifier`

Host POSTs to
`/internal/hosts/{ownHostId}/kortix-relay/{ownSandboxId}/{operation}` with its
existing host bearer and `x-pt-relay-agent`, `x-pt-relay-generation`. CP requires
host-self, current placement and live tuple. It forwards only to configured
origin plus `/v1/internal/provider-relay/platinum/{operation}`, replacing
Authorization with the integration bearer and adding `x-pt-relay-version: 1`,
`x-pt-sandbox-id`, `x-pt-relay-agent`, `x-pt-relay-generation`.

Response status, opaque body and only `content-type`, `retry-after`,
`x-kortix-relay-status`, `x-kortix-relay-error`, `x-kortix-relay` pass back. No decompression, redirect
following, automatic POST retry or sentinel rewriting. Header budget 128 KiB;
encoded relay metadata 65,536 bytes; streamed body 1 GiB each way. Header wait
30s after upload EOF, rolling stream idle 600s, no total stream lifetime.
Admission is bounded separately from eight open streams per sandbox, so the
CompanyOS online verification cannot wait for its own relay stream slot.
CompanyOS still owns its stricter broker decoded size/deadline limits.

## Read-only API

`GET /v1/sandboxes/{id}/kortix-relay/binding`: 200 exact live tuple; 409 not
running; 503 disabled, unsupported, listener absent or unavailable host.

`POST /v1/sandboxes/{id}/kortix-relay/verify`, JSON:

```json
{"v":1,"agent_instance_id":"synthetic_agent","generation":"1"}
```

Returns empty 200 only for an exact current tuple; 409 mismatch/not-running;
503 unavailable/host timeout; malformed identities are 400. Authentication and
exact organization ownership apply, including admin sessions. A host read waits
at most 3s; public operation budget 4.5s, leaving transport margin within the
CompanyOS 5s deadline. No lock spans a host queue wait or network request.

## Enablement and rollout prerequisites

Default off. No create-body field. CP requires all three:

- `PT_KORTIX_RELAY_ORIGIN`: exactly `https://dev-api.kortix.com` or
  `https://api.kortix.com` (no path, slash, query, credentials or port).
- `PT_KORTIX_RELAY_ORGS`: exact opted-in Platinum organization IDs, comma-separated.
- `PLATINUM_SECRET_RELAY_TOKEN`: dedicated environment-specific integration bearer,
  also configured on CompanyOS. Never put it in a guest, command argument or log.

Hosts separately require `PT_KORTIX_RELAY=1`; old hosts answer unavailable.
CP systemd entrypoints use Bun's native bounded `--max-http-header-size=131072`.
This code change does not dispatch deployments or create/configure secrets.

Image integration is described in `hosts/invm-agent/KORTIX-RELAY.md`: build a
separate helper from the reviewed Platinum commit, place it at
`/opt/kortix/bin/pt-kortix-relay`, supervise as the daemon user. Only child
`/run/platinum/kortix` is daemon-owned0700; `/run/platinum` and the provider's
`/usr/local/bin/invm-agent` stay untouched. SIGTERM cleans its own socket;
SIGKILL leaves a stale inode which startup refuses. Supervisor cleanup requires
proving the old process has exited. No universal image/init auto-start.

KRTX-6353 owns qualification before any real enrollment:

1. Reviewed/gated Platinum CP+host+guest commit, clean helper VCS metadata and SHA256.
2. Normal approved Dev CP/host rollout (development agents never dispatch releases).
3. Environment-specific Dev integration bearer configured securely on both services,
   exact Dev org allowlist and one reviewed CompanyOS canary image/workspace.
4. Actual intended private ingress accepts the full65,536-byte metadata header and
   bounded aggregate through every proxy. CompanyOS's current Bun launch and cloud
   edge are **not qualified**; in-process Hono tests are not parser/edge proof.
5. Real synthetic CH/vsock end-to-end cold start, stop/start, hot pause/resume,
   host-agent restart/adoption and relocation; old tuple and same-host other VM deny,
   cancellation reaches upstream, no secret/body/identity logs.
6. Effective IPv4/IPv6 observations must be at the same final destination/path.
   NAT/shared source addresses are only secondary transport observations, never VM
   identity. This change does not claim observed production addresses or dual-stack
   qualification. Proxy-specific routing must not silently reuse guest observations.

Leave CompanyOS canary off if any prerequisite fails. Revert/disable the opt-in
and preserve fail-closed provider-required admission; never roll back to a reader
that turns missing proof into permission. No production operation was performed.
