# Global object-create idempotency (KRTX-5887)

This slice covers only `POST /v1/secrets` and `POST /v1/webhooks`. Regional
sandbox, runner, Daytona and E2B create arbitration/fencing is **KRTX-5890**.
An open global transaction around a regional transaction is not atomic.

## Contract

With `flags.global_create_idempotency` enabled, or an org's
`globalCreateIdempotency: true` override, `Idempotency-Key` (8–255 characters)
names one create in that org across both routes and all authorized actors for
24 hours. Keys are independent between orgs. Headerless requests are unchanged.
A changed parsed raw JSON body, including unknown fields, or another create
operation returns `422 idempotency_key_reused`; object key order is irrelevant.
Existing authorization runs before replay. A deleted original returns
`409 idempotency_replay_gone`; it is never recreated before expiry.

The original public response is retained, not today's edited metadata. A secret
value is never returned or copied into a receipt. Its raw-body fingerprint is a
standard domain-separated HMAC using the existing org-secret keyring and a
recorded kid. Retain old keyring keys for at least 24 hours after their last
receipt write. An unavailable kid fails closed, not as a miss/new create.
Webhook receipts retain their deployed hash format for compatibility and recover
the signing secret from the owning webhook record, as in KRTX-4610.

Resource and receipt commit in one **global** transaction. Both routes use the
deployed `webhook-create:<org>` advisory transaction lock; secret quota admission
also retains `secret-create:<org>`, including non-HTTP callers such as ChatGPT
sign-in. Expiry is read with database wall time after the lock, not BEGIN time.
The existing home-region hourly 5,000-row cleanup and org erasure cover the reused
`webhook_create_receipts` table unchanged. Receipt cardinality still follows the
24-hour create rate, not the live-resource quota; no new receipt-cap claim is made.

## Rollout and rollback

The new switch defaults **off**. Migration `0277_global_create_operation` is
additive: existing receipts and old webhook INSERTs default to `operation=webhook`.
First deploy the migration and operation-aware code to **every serving control
plane in every region**, and drain old in-flight creates. Only then enable a
canary org. Cached org grants take up to 20 seconds to propagate.

An operator's exact canary call for each Kortix org is:

```sh
curl --request PATCH "$PLATINUM_API_ORIGIN/internal/admin/org-overrides/$KORTIX_ORG_ID" \
  --header @"$ADMIN_HEADER_FILE" --header 'content-type: application/json' \
  --data '{"set":{"globalCreateIdempotency":true}}'
```

`ADMIN_HEADER_FILE` is a private file containing the operator's authorization
header; never put a live token in argv. Agents do not flip Production grants.

Disable with the same route and `{"set":{"globalCreateIdempotency":false}}`.
Keep operation-aware code and old fingerprint keys for at least 24 hours after
last use before reverting past this build. **Do not revert to webhook-only code
while secret receipts remain live**: an old writer cannot interpret or correctly
replace their operation. Leave the additive column in place. The independent
webhook-only switch remains available; this shared switch enables both routes.

## Proof and boundaries

`apps/api/src/api/globalCreates.idempotency.int.test.ts` drives the real Hono
routes against PostgreSQL: org/actor/operation scope, raw-body mismatches, header
boundaries, races, metadata snapshots, deletion, expiry after lock waits, commit
rollback/acknowledgement loss, quota replay, key rotation and missing replicas.
`verify/giga/checks_global_create_idempotency.py::account.global_create_idempotency`
drives the full HTTP API, restores its canary grant, and removes only its own
synthetic resources. It never mutates Production.

The route adapter is top-level `/v1/secrets`, not a sandbox loopback. `insertOrgSecret`
also serves ChatGPT sign-in and remains unkeyed there. `globalCreateReceipt` and
`lockGlobalCreate` have only the two HTTP create callers. Native actor-scoped
`idemActorKey`, sandbox receipts, runner admission and compat translators are
unchanged and are not covered by this global-only guarantee.
