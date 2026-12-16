// THE ONE-TRIP COMPLETION LOCKS THE SANDBOX ROW AND READS ONLY WHAT IT USES.
//
// completeRunningInOneTrip (flags hosts.complete_pipelined) locks the sandbox's
// row FOR UPDATE between finalizing the command and moving the row to running.
// It read all 77 columns but env_vars to use 4 of them: the widest statement
// drizzle built per create, and 73 columns sent back and parsed on every
// create's completion. The lock is the row's either way. The type
// (OneTripLockedRow) keeps the completion from reading a column the statement
// no longer carries; hosts.complete-one-trip.int.test.ts runs it against Postgres.
import { expect, test } from 'bun:test';
import { drizzle } from 'drizzle-orm/postgres-js';
import * as schema from '../db/schema';
import { ONE_TRIP_LOCKED_COLUMNS, oneTripSandboxLock } from './hosts';

test("the lock is the sandbox's row, FOR UPDATE, and reads its org, runtime, relocation origin and stop epoch", () => {
  const db = drizzle.mock({ schema });
  expect(oneTripSandboxLock(db, 'sbx_1').toSQL()).toEqual({
    sql: 'select "org_id", "runtime", "relocation_origin_host_id", "snap_capture_token" from "sandboxes" '
      + 'where "sandboxes"."id" = $1 limit $2 for update',
    params: ['sbx_1', 1],
  });
  expect(Object.keys(ONE_TRIP_LOCKED_COLUMNS)).toEqual(['orgId', 'runtime', 'relocationOriginHostId', 'snapCaptureToken']);
});
