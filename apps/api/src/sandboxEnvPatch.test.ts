// `envVars` was settable only at create. Nothing could change it afterwards:
// `/start` and `/resume` take an empty body, and `PATCH /:id` takes only `name`.
// A sandbox's environment was therefore immutable for its entire life — fine,
// until one of those values is a CREDENTIAL that has to be rotated.
//
// REPORTED BY KORTIX, 2026-09-28, with a measured failure:
//
//   Their control plane rotates a sandbox's API token, writes the new value
//   into the guest at runtime, and records it. The guest accepts it while it is
//   running. Then the sandbox cold-boots, host-agent rewrites /etc/pt-env from
//   the `env_vars` column, pt-init seeds /etc/environment from that file, and
//   the guest comes back holding the ORIGINAL create-time token.
//
//   Their control plane is now signing requests with a token the guest will
//   never accept, and no retry fixes it — every boot re-asserts the old value.
//   Observed on many sandboxes: the guest answers its own health endpoint
//   `{"daemon":"ok","opencode":"ok","runtimeReady":true}` while rejecting every
//   authenticated call with 401 `{"error":"unauthorized","reason":"bad_signature"}`.
//   One sandbox restarted at 16:14:06, hours after its 06:58:37 rotation, and
//   still rejected the rotated token at 17:01:18.
//
//   Healthy sandboxes, permanently unreachable, with no API to correct them.
//
// The merge semantics below are the load-bearing part: these values are
// credentials, and a replace-instead-of-merge would let a caller that knows
// about one variable silently drop the rest — turning a rotation into exactly
// the outage it was meant to prevent.

import { describe, expect, test } from 'bun:test'
import { mergeSandboxEnv } from './api/sandboxes'

describe('mergeSandboxEnv', () => {
  test('sets a new key and overwrites an existing one', () => {
    expect(mergeSandboxEnv({ A: '1', B: '2' }, { B: '9', C: '3' })).toEqual({ A: '1', B: '9', C: '3' })
  })

  test('null removes a key', () => {
    expect(mergeSandboxEnv({ A: '1', B: '2' }, { A: null })).toEqual({ B: '2' })
  })

  test('keys not mentioned are left untouched — the whole point', () => {
    // The rotation case: patch one credential, keep everything else the
    // sandbox was created with.
    const current = { KORTIX_TOKEN: 'old', DB_URL: 'postgres://x', TZ: 'UTC' }
    expect(mergeSandboxEnv(current, { KORTIX_TOKEN: 'new' })).toEqual({
      KORTIX_TOKEN: 'new',
      DB_URL: 'postgres://x',
      TZ: 'UTC',
    })
  })

  test('an empty patch changes nothing', () => {
    expect(mergeSandboxEnv({ A: '1' }, {})).toEqual({ A: '1' })
  })

  test('removing an absent key is not an error', () => {
    expect(mergeSandboxEnv({ A: '1' }, { NOPE: null })).toEqual({ A: '1' })
  })

  test('does not mutate the caller\'s object', () => {
    const current = { A: '1' }
    mergeSandboxEnv(current, { A: '2', B: '3' })
    expect(current).toEqual({ A: '1' })
  })
})
