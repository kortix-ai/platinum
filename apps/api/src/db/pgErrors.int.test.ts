// Proves pgConstraintName/isUniqueViolation against a REAL database round
// trip, not a synthetic `{code, constraint}` object.
//
// The bug this guards against: postgres.js sets `constraint_name` on the
// thrown error (node_modules/postgres/src/connection.js maps ErrorResponse
// field 110 -> `constraint_name`, via a bare Object.assign), and drizzle-orm
// 0.36.4 does not wrap driver errors in a `.cause`. A handler that reads
// `.constraint` or `.cause.constraint` therefore never matches a REAL
// duplicate-key error and silently falls through to its 500/default branch —
// while a unit test that hand-builds `{ code: '23505', constraint: '...' }`
// keeps passing regardless, because it never exercises the actual driver
// shape. This file inserts a real conflicting row and reads the real thrown
// error, so that specific mismatch can never hide behind a synthetic fixture
// again.
//
// Run standalone (CI: xargs -n1 bun test) like every other *.int.test.ts.

import { afterAll, beforeAll, expect } from 'bun:test';
import type postgres from 'postgres';
import { dbTest, intPg, DB_READY } from '../test/integration';
import { makeOrg, cleanupOrg } from '../test/factories';
import { db } from './client';
import { volumes } from './schema';
import { isUniqueViolation, pgConstraintName, pgErrorCode } from './pgErrors';

let pg: ReturnType<typeof postgres> | null = null;
let orgId = '';
const idA = `vol_pgerr_a_${process.pid}`;
const idB = `vol_pgerr_b_${process.pid}`;
const dupName = `pgerr-dup-${process.pid}-${Date.now()}`;

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg();
  orgId = await makeOrg(pg);
  await db.insert(volumes).values({
    id: idA, orgId, name: dupName, type: 'local', driver: 'local', sizeGb: 1, state: 'available',
  });
});

afterAll(async () => {
  if (!pg) return;
  await pg`DELETE FROM volumes WHERE id IN (${idA}, ${idB})`;
  await cleanupOrg(pg, orgId);
  await pg.end();
});

dbTest('a real duplicate-name insert raises constraint_name, not constraint or cause -- the exact shape isDuplicateVolumeName must read', async () => {
  let caught: any;
  try {
    await db.insert(volumes).values({
      id: idB, orgId, name: dupName, type: 'local', driver: 'local', sizeGb: 1, state: 'available',
    });
  } catch (e) { caught = e; }
  expect(caught).toBeDefined();
  expect(caught.code).toBe('23505');
  // The real driver shape.
  // Legacy (non-vold) rows are unique under their own index since 0112.
  expect(caught.constraint_name).toBe('volumes_legacy_org_live_name_ci_uq');
  // The shape the two dead call sites used to read instead -- neither is
  // ever set by the real driver/ORM, which is exactly why they were dead.
  expect(caught.constraint).toBeUndefined();
  expect(caught.cause).toBeUndefined();
});

dbTest('the shared helper resolves a real duplicate-name error end-to-end', async () => {
  let caught: unknown;
  try {
    await db.insert(volumes).values({
      id: idB, orgId, name: dupName, type: 'local', driver: 'local', sizeGb: 1, state: 'available',
    });
  } catch (e) { caught = e; }
  expect(caught).toBeDefined();
  expect(pgErrorCode(caught)).toBe('23505');
  expect(isUniqueViolation(caught)).toBe(true);
  expect(pgConstraintName(caught)).toBe('volumes_legacy_org_live_name_ci_uq');
});
