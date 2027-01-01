// A lock timeout rolls the waiter back, so its holder must still be nameable afterwards, on real locks.
import { afterAll, beforeAll, expect } from 'bun:test';
import postgres from 'postgres';
import { dbTest, intPg, DB_READY } from '../test/integration';
import { url } from './client';
import { lockHolders, migrateRetrying, type LockHolder } from './migrateRetry';

const APP = 'lock-holder-int-test';
let pg: ReturnType<typeof postgres>;
beforeAll(() => { if (DB_READY) pg = intPg(); });
afterAll(async () => { if (pg) await pg.end(); });

dbTest('a migration timed out behind a reader names that reader, and nothing is applied', async () => {
  const peer = postgres(url, { max: 1, connection: { application_name: APP } });
  let release!: () => void;
  const held = new Promise<void>((r) => { release = r; });
  let taken!: () => void;
  const hasLock = new Promise<void>((r) => { taken = r; });
  const reader = peer.begin(async (tx) => {
    await tx`SELECT 1 FROM volume_mounts LIMIT 1`;
    taken();
    await held;
  });
  await hasLock;
  let attempts = 0;
  const seen: LockHolder[] = [];
  const { warn } = console;
  console.warn = () => {};
  try {
    const err: any = await migrateRetrying(() => pg.begin(async (tx) => {
      attempts++;
      await tx.unsafe(`SET LOCAL lock_timeout = '100ms'`);
      await tx.unsafe('ALTER TABLE volume_mounts ADD COLUMN lock_holder_probe int');
      throw new Error('took the lock it should have waited for');
    }), [1], async () => {}, async () => {
      const rows = await lockHolders(pg, 0);
      seen.push(...rows);
      return rows;
    }).then(() => null, (e) => e);
    expect(err?.code).toBe('55P03');
    expect(attempts).toBe(2);
  } finally {
    console.warn = warn;
    release();
    await reader;
    await peer.end({ timeout: 1 });
  }
  const mine = seen.filter((h) => h.app === APP);
  expect(mine).toHaveLength(2);
  expect(mine[0]!.state).toBe('idle in transaction');
  expect(mine[0]!.tables.split(',')).toContain('volume_mounts');
  const [col] = await pg`SELECT 1 FROM information_schema.columns
    WHERE table_name = 'volume_mounts' AND column_name = 'lock_holder_probe'`;
  expect(col).toBeUndefined();
});

dbTest('a holder younger than the age floor is left out', async () => {
  const peer = postgres(url, { max: 1, connection: { application_name: APP } });
  let release!: () => void;
  const held = new Promise<void>((r) => { release = r; });
  let taken!: () => void;
  const hasLock = new Promise<void>((r) => { taken = r; });
  const reader = peer.begin(async (tx) => {
    await tx`SELECT 1 FROM volume_mounts LIMIT 1`;
    taken();
    await held;
  });
  await hasLock;
  try {
    expect((await lockHolders(pg, 3600)).filter((h) => h.app === APP)).toHaveLength(0);
  } finally {
    release();
    await reader;
    await peer.end({ timeout: 1 });
  }
});
