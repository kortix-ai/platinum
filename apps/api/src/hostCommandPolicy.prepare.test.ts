// prepareHostCommand: enqueueHostCommand in two halves. /start sends the
// command's reads (egress replay, size) beside its claim re-check and inserts
// only once the claim holds — one sequential database round trip fewer per
// start (scripts/cp-roundtrips.sh: start 9 -> 8). This pins the contract the
// route relies on: the reads go out at prepare time, nothing is written before
// insert(), a read failure surfaces from insert() and nowhere else, and a
// caller that never inserts writes nothing.
import { test, expect, mock, beforeEach } from 'bun:test';

let executed = 0;
let inserted: any[] = [];
let failReads = false;

mock.module('./db/client', () => ({
  db: {
    execute: async () => {
      executed++;
      if (failReads) throw new Error('connection reset');
      return [{ metadata: {}, secretPolicyV: 3, hasLiveSecrets: false, hasVolMounts: false,
                ramMb: 2048, diskGb: 10, cpu: 2, vsockCid: 7, volRw: false }];
    },
    insert: () => ({ values: async (v: any) => { inserted.push(v); } }),
  },
  sql: {}, url: '',
}));
mock.module('./commandWake', () => ({ wakeHost: () => {} }));
const { prepareHostCommand } = await import('./hostCommandPolicy');

const start = () => prepareHostCommand({
  hostId: 'host_a', sandboxId: 'sbx_a', op: 'sandbox.start',
  payload: { sandboxId: 'sbx_a', runtime: 'firecracker', orgId: 'org_a' },
});

beforeEach(() => { executed = 0; inserted = []; failReads = false; });

test('the reads go out at prepare time, the insert only on insert()', async () => {
  const cmd = start();
  expect(executed).toBe(2);              // egress replay + size read, both issued now
  await Bun.sleep(5);
  expect(inserted).toEqual([]);          // nothing written while the caller re-checks its claim
  const id = await cmd.insert();
  expect(inserted.length).toBe(1);
  expect(inserted[0].id).toBe(id);
  expect(inserted[0].op).toBe('sandbox.start');
  expect(inserted[0].payload.orgId).toBe('org_a');
  expect(executed).toBe(2);              // insert() reads nothing again
});

test('a caller that never inserts writes nothing', async () => {
  start();
  await Bun.sleep(5);
  expect(inserted).toEqual([]);
});

test('a read failure surfaces from insert(), not before, and writes nothing', async () => {
  failReads = true;
  const cmd = start();                   // must not reject unhandled while the caller works
  await Bun.sleep(5);
  await expect(cmd.insert()).rejects.toThrow('connection reset');
  expect(inserted).toEqual([]);
});

test('a dropped prepare whose reads failed leaves no unhandled rejection', async () => {
  failReads = true;
  let unhandled: unknown = null;
  const on = (e: unknown) => { unhandled = e; };
  process.on('unhandledRejection', on);
  try {
    start();
    await Bun.sleep(20);
  } finally {
    process.off('unhandledRejection', on);
  }
  expect(unhandled).toBeNull();
});
