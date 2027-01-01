---
icon: Braces
title: Retries and idempotency
sidebarTitle: Retries
description: Send an Idempotency-Key with a sandbox create or a process start, so a retry after a lost answer never creates a second sandbox or runs a command twice.
---

A create or a start whose answer was lost (a timeout, a dropped connection) may still have happened. Retrying it blindly can create a second sandbox or run the command a second time. Send an `Idempotency-Key` header, and the retry gets the original result instead.

Two calls accept it:

- `POST /v1/sandboxes`, which creates a sandbox;
- `POST /v1/sandboxes/{id}/processes`, which starts a process.

The header is optional. Without it, both calls behave as before.

## Send a key

Use a new random key, 8 to 255 characters (a UUID works), for each operation you mean to do once. Send the same key, with the same body, on every retry of that operation.

```bash
KEY=$(uuidgen)
curl -sS -X POST "$PT_API_URL/v1/sandboxes" \
  -H "Authorization: Bearer $PT_TOKEN" \
  -H "Idempotency-Key: $KEY" \
  -H "Content-Type: application/json" \
  -d '{"template":"pt-base","name":"agent-1"}'
```

Keys belong to the caller that sent them: an API key's keys are separate from another API key's, even in the same organization.

## Create a sandbox

| What you send | Answer |
| --- | --- |
| A new key | The sandbox is created as usual. |
| The same key and body again | `200` with the sandbox the first call created, its current `state` and `expires_at`, and `"replayed": true`. `wait_for_state` applies as on a create. Preview tokens in `exposed` are not repeated. |
| The same key with a different body | `422` `idempotency_key_reused`. Use a new key. |
| The same key after that sandbox was deleted or failed to start | A new sandbox is created, and the key now refers to it. |

A key is kept for 24 hours.

## Start a process

| What you send | Answer |
| --- | --- |
| A new key | The process starts: `201` with its `handle`, `"replayed": false` and the `idempotency_key`. |
| The same key and body again | `200` with the original `handle` and `"replayed": true`. The command does not run again, even if the first run has already exited. |
| The same key while the first start has no recorded answer | `409` `idempotency_in_progress`. No second process was started. Wait, then retry with the same key, or list the sandbox's processes to find it. |
| The same key with a different body | `422` `idempotency_key_reused`. |
| The same key after the start was refused (the command could not start) | The key is released, and the retry may start the command. |

Keys of a process start belong to their sandbox.

## Retry safely

1. Make a key before the first attempt, and keep it with the operation.
2. On a timeout, a dropped connection or a `5xx`, retry with the same key and the same body.
3. On `409` `idempotency_in_progress`, wait a second and retry with the same key.
4. On `422` `idempotency_key_reused`, stop retrying with that key: it was used for a different request.

## See also

- [Sandboxes](sandboxes.md)
- [Processes](processes.md)
