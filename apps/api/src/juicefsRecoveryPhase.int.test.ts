import { afterAll, beforeAll, expect } from 'bun:test';
import type postgres from 'postgres';
import { DB_READY, dbTest, intPg } from './test/integration';

// This is deliberately a real PostgreSQL two-connection regression rather
// than a source assertion. The root-loss phase uses this exact lock order:
// epoch -> org advisory -> canonical volume/project rows -> lifecycle rows.
// An operation admitted just before the epoch must either settle while it owns
// its root, or be observed under the same root lock before the recovery code
// captures the immutable quota/generation repair identity. Capturing first
// would strand a later resize/restore/checkpoint completion behind a stale
// recovery parent.
const ROOTS = `__juicefs_recovery_phase_roots_${process.pid}`;
const OPS = `__juicefs_recovery_phase_ops_${process.pid}`;
const CAPTURES = `__juicefs_recovery_phase_captures_${process.pid}`;

let pg: ReturnType<typeof postgres> | null = null;

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg(4);
  await pg.unsafe(`CREATE TABLE ${ROOTS} (id text PRIMARY KEY, generation integer NOT NULL, quota_bytes bigint NOT NULL)`);
  await pg.unsafe(`CREATE TABLE ${OPS} (id text PRIMARY KEY, root_id text NOT NULL REFERENCES ${ROOTS}(id), state text NOT NULL)`);
  await pg.unsafe(`CREATE TABLE ${CAPTURES} (root_id text PRIMARY KEY, generation integer NOT NULL, quota_bytes bigint NOT NULL, op_state text NOT NULL)`);
});

afterAll(async () => {
  if (!pg) return;
  await pg.unsafe(`DROP TABLE IF EXISTS ${CAPTURES}`);
  await pg.unsafe(`DROP TABLE IF EXISTS ${OPS}`);
  await pg.unsafe(`DROP TABLE IF EXISTS ${ROOTS}`);
  await pg.end();
});

dbTest('root recovery drains a pre-incident lifecycle writer before it captures the canonical repair root', async () => {
  const rootId = `vol_phase_${Date.now()}`;
  const opId = `op_phase_${Date.now()}`;
  await pg!.unsafe(`INSERT INTO ${ROOTS}(id,generation,quota_bytes) VALUES($1,1,1073741824)`, [rootId]);
  await pg!.unsafe(`INSERT INTO ${OPS}(id,root_id,state) VALUES($1,$2,'dispatched')`, [opId, rootId]);

  let releaseLifecycle!: () => void;
  const lifecycleMayFinish = new Promise<void>((resolve) => { releaseLifecycle = resolve; });
  let lifecycleLocked!: () => void;
  const lifecycleOwnsRoot = new Promise<void>((resolve) => { lifecycleLocked = resolve; });
  let recoveryLocked = false;

  const lifecycle = pg!.begin(async (tx) => {
    await tx.unsafe(`SELECT id FROM ${ROOTS} WHERE id=$1 FOR UPDATE`, [rootId]);
    lifecycleLocked();
    await tx.unsafe(`UPDATE ${ROOTS} SET generation=2, quota_bytes=1610612736 WHERE id=$1`, [rootId]);
    // Public lifecycle paths lock the resource before their operation. Hold
    // that resource lock until recovery is waiting, then finish atomically.
    await lifecycleMayFinish;
    await tx.unsafe(`SELECT id FROM ${OPS} WHERE id=$1 FOR UPDATE`, [opId]);
    await tx.unsafe(`UPDATE ${OPS} SET state='succeeded' WHERE id=$1 AND state='dispatched'`, [opId]);
  });
  await lifecycleOwnsRoot;

  const recovery = pg!.begin(async (tx) => {
    // Same resource-first ordering as advanceJuicefsFilesystemRecoveryRootFencing.
    const [root] = await tx.unsafe(`SELECT generation,quota_bytes FROM ${ROOTS} WHERE id=$1 FOR UPDATE`, [rootId]) as any[];
    recoveryLocked = true;
    const [op] = await tx.unsafe(`SELECT state FROM ${OPS} WHERE id=$1 FOR UPDATE`, [opId]) as any[];
    await tx.unsafe(`INSERT INTO ${CAPTURES}(root_id,generation,quota_bytes,op_state) VALUES($1,$2,$3,$4)`, [
      rootId, root.generation, root.quota_bytes, op.state,
    ]);
  });

  // If recovery had snapshotted before the pre-epoch lifecycle root lock
  // drained, this would already be true and it would have captured generation
  // 1. PostgreSQL keeps it blocked until the lifecycle transaction settles.
  await Bun.sleep(20);
  expect(recoveryLocked).toBe(false);
  releaseLifecycle();
  await lifecycle;
  await recovery;

  const [capture] = await pg!.unsafe(`SELECT generation,quota_bytes,op_state FROM ${CAPTURES} WHERE root_id=$1`, [rootId]) as any[];
  expect(capture).toEqual({ generation: 2, quota_bytes: '1610612736', op_state: 'succeeded' });
});
