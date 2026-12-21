# Experimental prototypes: Apps and GPU sandboxes

These prototypes are **EXPERIMENTAL**, not a hosted GPU offering or a Production
rollout. Their existing gates are intentionally different. Do not introduce a
second experimental switch. Managed PI remains experimental under its existing
`flags.agents_enabled` and `agents` org grant (`hosted-agents.md`).

| Prototype | Entry points | Default-off gate |
| --- | --- | --- |
| Apps | `apps/api/src/api/apps.ts`, `apps/api/src/apps/worker.ts`; mounted in `server.ts`; dashboard follows `/v1/auth/me` | `flags.apps_enabled` **and** `limits.org_overrides[orgId].apps` (true or positive quota). Missing/false/zero org grant denies even when the flag is true. API and GitHub callback return 404; queued deploy steps pause. A claimed operation can finish; cancellation/retirement cleanup remains allowed. |
| GPU sandboxes | `apps/api/src/api/sandboxes.ts`, shared boot admission in `apps/api/src/gpu.ts`, host passthrough in `hosts/host-agent/cmd/host-agent/gpu.go` | Existing admin-managed `bauth_organization.metadata.gpuEnabled` grant. Missing/false denies GPU create/start/restore with `403 gpu_not_enabled`; ordinary CPU requests are unaffected. Already running GPUs keep running; admin-token creates retain their documented bypass. `/v1/auth/me` mirrors the grant. |

## Explicit Development opt-in

For an authorized operator, with `API=https://api-dev.platinum.dev` and `ORG_ID`
set to the intended Kortix organization (never copy an example org id):

- Apps: `PUT /internal/admin/config/flags.apps_enabled` with `{"value":true}`,
  then `PATCH /internal/admin/org-overrides/$ORG_ID` with
  `{"set":{"apps":true}}` (or a positive quota).
- GPU prototype: `POST /internal/admin/orgs/$ORG_ID/gpu-enabled` with
  `{"enabled":true}`. This grants access only; it provisions no hardware.
- Disable Apps for that org with `{"set":{"apps":false}}`; global off hides
  Apps for everyone. Disable GPU admission with `{"enabled":false}`. Neither
  action deletes an existing resource.

These are instructions, not a record of flags changed. Prototype review never
provisions GPUs, deploys/promotes a release, or enables Staging/Production flags.
GPU hardware setup and limitations remain in `DEPLOY.md`, GPU support.

## Regression proof

- `apps/api/src/api/apps.experimental.test.ts`: real create/callback adapters,
  absent/false/zero versus explicit grants; callback makes no OAuth exchange
  while disabled.
- `apps/api/src/apps/deploy.int.test.ts`: real Postgres queue, revoked org grant
  pauses before build/boot, opt-in resumes, retirement still completes.
- `apps/api/src/api/sandboxes.gpu.int.test.ts`: absent/false grant creates no
  sandbox or GPU reservation; explicit opt-in books the test host's GPU.
  The host is a fixture, not physical GPU proof.
