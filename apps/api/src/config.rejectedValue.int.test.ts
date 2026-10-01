// A REJECTED CONFIGURATION VALUE MUST NOT BECOME THE SHIPPED DEFAULT.
//
// The write path validates and refuses, so a rejected row only reaches the
// database another way — hand-written SQL, a second control plane on older code,
// or, the one nobody plans for, a RELEASE THAT TIGHTENS A KEY'S BOUNDS while a
// larger value sits stored and valid-as-written. loadConfig then dropped the row
// and fell through to the code default.
//
// The direction of that failure is the problem. The default can be far STRICTER
// than what was already in force, so asking for MORE quietly delivered much
// LESS. Measured on the real loader against a real database, before the fix:
//
//   limits.spawn_org_rate_per_s raised 200 -> 5000 (ceiling 1000)
//     applied 20 — a quarter of what was already in force, 250x below the ask
//
//   limits.org_overrides with one bad field among four organizations
//     applied {} — every per-org grant in the map revoked at once
//
// Both now keep the value already in force and raise cp.config.rejected.

import { expect, afterAll } from 'bun:test';
import { sql } from 'drizzle-orm';
import { dbTest, DB_READY } from './test/integration';
import { db } from './db/client';
import { loadConfig, cfgNumber, cfgJson, K } from './config';

// Imported lazily, and only where they are the subject.
//
// The two headline cases below assert BEHAVIOUR through exports that predate
// this change, so they run — and fail — against the old loader instead of
// dying on a missing import. A test whose failure on the old code is
// "SyntaxError: export not found" has proved nothing about the defect.
async function rejectedConfigKeys(): Promise<string[]> {
  const m = await import('./config') as any;
  return typeof m.rejectedConfigKeys === 'function' ? m.rejectedConfigKeys() : [];
}
async function resetRejected(): Promise<void> {
  const m = await import('./config') as any;
  m.__resetRejectedConfigForTest?.();
}

const RATE = K.SPAWN_ORG_RATE_PER_S;
const GRANTS = K.ORG_OVERRIDES;

async function put(key: string, value: unknown) {
  await db.execute(sql`
    INSERT INTO app_config (key, value, updated_by, updated_at)
    VALUES (${key}, ${JSON.stringify(value)}::jsonb, 'wsd-test', now())
    ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()
  `);
  await loadConfig();
}
async function clear() {
  await db.execute(sql`DELETE FROM app_config WHERE key IN (${RATE}, ${GRANTS})`);
  await loadConfig();
  await resetRejected();
}

afterAll(async () => { if (DB_READY) await clear(); });

dbTest('raising a limit past its ceiling keeps the limit already in force', async () => {
  await clear();
  // What the operator had.
  await put(RATE, 200);
  expect(cfgNumber(RATE)).toBe(200);

  // What they asked for: MORE. The ceiling is 1000, so the row is refused.
  await put(RATE, 5000);

  // The old answer was 20 — the shipped default, a tenth of what was in force.
  // An operator loosening a limiter during a flood got a much tighter one and a
  // single console line saying so.
  expect(
    cfgNumber(RATE),
    'a refused write must change nothing, never tighten the limit that was already in force',
  ).toBe(200);
  expect(await rejectedConfigKeys()).toContain(RATE);
});

dbTest('one bad field does not revoke every per-org grant in the map', async () => {
  await clear();
  const live = {
    org_wsd_a: { sandboxes: 50 },
    org_wsd_b: { sandboxes: 60 },
    org_wsd_c: { tier: 'pro' },
  };
  await put(GRANTS, live);
  expect(cfgJson<Record<string, unknown>>(GRANTS)).toEqual(live);

  // A fourth org added by hand, with one field of the wrong type.
  await put(GRANTS, { ...live, org_wsd_d: { sandboxes: 'lots' } });

  // The old answer was {}. Three organizations lost every grant they had
  // because a fourth entry was malformed.
  expect(
    cfgJson<Record<string, unknown>>(GRANTS),
    'a malformed entry must not revoke the grants of every other organization in the map',
  ).toEqual(live);
  expect(await rejectedConfigKeys()).toContain(GRANTS);
});

dbTest('with no previously loaded value the default applies, and that is ALERTED', async () => {
  await clear();
  // A process that boots with an already-invalid row has nothing to keep, so
  // the default is the only thing left — which is exactly the case where
  // behaviour really does change, and so exactly the case that must be loud
  // rather than merely logged.
  await put(RATE, 5000);
  expect(await rejectedConfigKeys()).toContain(RATE);
  // The default is in force; the point is not the number, it is that a human
  // was told rather than left to read a console line.
  expect(cfgNumber(RATE)).toBeGreaterThan(0);
  expect(cfgNumber(RATE)).toBeLessThanOrEqual(1000);
});

dbTest('fixing the row clears the rejection', async () => {
  await clear();
  await put(RATE, 5000);
  expect(await rejectedConfigKeys()).toContain(RATE);
  // A key that loads cleanly is forgotten, so a later break alerts immediately
  // instead of waiting out the throttle interval.
  await put(RATE, 900);
  expect(cfgNumber(RATE)).toBe(900);
  expect(await rejectedConfigKeys()).not.toContain(RATE);
});

dbTest('the write path still refuses the same value outright', async () => {
  // Keeping the old value is the LAST line of defence, not the first. The
  // validated write is still where an operator finds out, and it must fail
  // loudly rather than silently store something the loader will refuse.
  const { setConfig } = await import('./config');
  await expect(setConfig(RATE, 5000, 'wsd-test')).rejects.toThrow(/must be <= 1000/);
});
