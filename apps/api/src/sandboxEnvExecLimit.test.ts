// One environment string longer than Linux's MAX_ARG_STRLEN (128 KiB, counting
// `KEY=VALUE` and its NUL) makes execve fail with E2BIG. The guest's PID 1
// (pt-init) exports every envVar and then execs invm-agent, so such a sandbox
// never boots — and the platform finds out the slow way.
//
// MEASURED ON PROD, 7 days to 2026-10-14 (read-only):
//
//   Every terminal cold-boot failure — 20 boot_failed_terminal events, plus 5
//   more creates deleted mid-retry — came from one org, on two templates that
//   booted fine for everyone else (476/488 and 1,151/1,164 creates started).
//   What separated them was KORTIX_COMPILED_AGENT_CONFIG, as `KEY=VALUE\0`:
//   131,734-269,979 bytes in all 25 failures; 6,183-115,720 bytes in all 1,587
//   creates that carried it and booted (the other 40 had no such key, and booted).
//   Each failure took 212-330 s: 4 boot attempts on the first host, then the
//   reconciler's cross-host retry repeated all 4 on two more hosts, because
//   "in-VM agent didn't respond" is the retryable signature of a transient
//   vsock miss.
//
// The fix refuses the create (and an env PATCH that would produce the same
// row) with a 400 that names the key, instead of 12 boots that cannot succeed.

import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { GUEST_ENV_STRING_MAX_BYTES, oversizedGuestEnv } from './api/sandboxes'

const KEY = 'KORTIX_COMPILED_AGENT_CONFIG'
// The longest value whose `KEY=VALUE\0` is exactly the limit.
const FITS = GUEST_ENV_STRING_MAX_BYTES - KEY.length - 2

describe('oversizedGuestEnv', () => {
  test('the limit is the kernel MAX_ARG_STRLEN (32 pages)', () => {
    expect(GUEST_ENV_STRING_MAX_BYTES).toBe(131072)
  })

  test('a string of exactly the limit passes; one byte more is refused', () => {
    expect(oversizedGuestEnv({ [KEY]: 'x'.repeat(FITS) })).toEqual([])
    expect(oversizedGuestEnv({ [KEY]: 'x'.repeat(FITS + 1) })).toEqual([{ key: KEY, bytes: GUEST_ENV_STRING_MAX_BYTES + 1 }])
  })

  test('the smallest string that failed on prod (131,734 bytes) is refused', () => {
    expect(oversizedGuestEnv({ [KEY]: 'x'.repeat(131734 - KEY.length - 2) })).toEqual([{ key: KEY, bytes: 131734 }])
  })

  test('the largest string that booted on prod (115,720 bytes) passes', () => {
    expect(oversizedGuestEnv({ [KEY]: 'x'.repeat(115720 - KEY.length - 2) })).toEqual([])
  })

  test('counts UTF-8 bytes, not UTF-16 code units', () => {
    // 'é' is 2 bytes: half as many characters reach the same byte count.
    const chars = Math.floor(FITS / 2) + 1
    expect(oversizedGuestEnv({ [KEY]: 'é'.repeat(chars) })).toHaveLength(1)
    expect('é'.repeat(chars).length).toBeLessThan(FITS)
  })

  test('many small values are not the per-string limit (the total has its own cap)', () => {
    const env: Record<string, string> = {}
    for (let i = 0; i < 40; i++) env[`K${i}`] = 'x'.repeat(10_000)
    expect(oversizedGuestEnv(env)).toEqual([])
  })

  test('reports every offending key, largest first', () => {
    const r = oversizedGuestEnv({ A: 'x'.repeat(140_000), B: 'small', C: 'x'.repeat(200_000) })
    expect(r.map((o) => o.key)).toEqual(['C', 'A'])
  })
})

describe('both ways env reaches the row are guarded', () => {
  const src = readFileSync(join(import.meta.dir, 'api', 'sandboxes.ts'), 'utf8')

  test('create checks the merged envVars (env + envVars) before anything is reserved', () => {
    const check = src.indexOf('oversizedGuestEnv(raw.envVars)')
    expect(check).toBeGreaterThan(-1)
    // Before the inline-image build and the spawn transaction, so a refusal costs nothing.
    expect(check).toBeLessThan(src.indexOf('const body = {\n      ...raw,'))
  })

  test('PATCH /:id/env checks the RESULT of the merge', () => {
    const patch = src.indexOf(".patch('/:id/env'")
    const check = src.indexOf('oversizedGuestEnv(next)', patch)
    const write = src.indexOf('await db.update(sandboxes).set({\n      envVars: next,', patch)
    expect(patch).toBeGreaterThan(-1)
    expect(check).toBeGreaterThan(patch)
    expect(write).toBeGreaterThan(-1)
    expect(check).toBeLessThan(write)
  })
})
