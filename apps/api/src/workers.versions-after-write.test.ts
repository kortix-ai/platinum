// A READ AFTER A WRITE SEES THE WRITE. GET /v1/workers/{name}/versions shares one
// bucket walk between concurrent callers (versionsInFlight, #3595). 2026-11-22 on
// the bench light proof: a walk began (workers.read_contract), then version B was
// activated, then a GET …/versions joined the older walk and reported active=A.
// A counting fake bucket whose versions LIST can be held open; no database.
import { afterEach, expect, test } from 'bun:test';
import { workerVersions, forgetWorkerList, __setWorkerStoreForTests } from './api/workers';

const A = 'aaaaaaaaaaaaaaaa', B = 'bbbbbbbbbbbbbbbb';

function bucket() {
  let current = A;
  let walks = 0;
  const held: (() => void)[] = [];
  const client = {
    async list({ prefix }: { prefix: string }) {
      if (prefix.endsWith('/deploy/')) return { contents: [] };
      walks++;
      await new Promise<void>((r) => held.push(r));
      return { contents: [A, B].map((v) => ({ key: `${prefix}${v}.json` })) };
    },
    file(key: string) {
      return {
        text: async () => key.endsWith('deploy/current.json')
          ? JSON.stringify({ script_name: 'w', version: current })
          : JSON.stringify({ script_name: 'w', bytes: 1, uploaded_at: key.includes(A) ? '2026-11-22T00:00:00Z' : '2026-11-22T00:00:01Z' }),
      };
    },
  };
  return {
    client,
    activate(v: string) { current = v; },
    release() { while (held.length) held.shift()!(); },
    releaseOldest() { held.shift()!(); },
    get walks() { return walks; },
  };
}

afterEach(() => { __setWorkerStoreForTests(null); });

test('concurrent reads with no write between them share one walk', async () => {
  const b = bucket();
  __setWorkerStoreForTests(b.client);
  const one = workerVersions('org_vaw_share', 'w');
  const two = workerVersions('org_vaw_share', 'w');
  expect(two).toBe(one);
  await new Promise((r) => setImmediate(r));
  b.release();
  expect((await one)?.active).toBe(A);
  expect(b.walks).toBe(1);
});

test('a read made after an activation does not join a walk that began before it', async () => {
  const b = bucket();
  __setWorkerStoreForTests(b.client);
  const before = workerVersions('org_vaw_write', 'w');
  await new Promise((r) => setImmediate(r));   // the walk has read current.json (A) and waits on the LIST
  b.activate(B);
  forgetWorkerList('org_vaw_write');           // what upload, activate, delete and worker-storage writes call
  const after = workerVersions('org_vaw_write', 'w');
  expect(after).not.toBe(before);
  await new Promise((r) => setImmediate(r));
  b.release();
  expect((await before)?.active).toBe(A);       // began before the write: may report the old version
  expect((await after)?.active).toBe(B);        // began after it: must report the new one
  const marked = (await after)?.versions.filter((v) => v.active).map((v) => v.version);
  expect(marked).toEqual([B]);
});

test('the older walk settling does not drop the newer walk from the key', async () => {
  const b = bucket();
  __setWorkerStoreForTests(b.client);
  const before = workerVersions('org_vaw_order', 'w');
  await new Promise((r) => setImmediate(r));
  b.activate(B);
  forgetWorkerList('org_vaw_order');
  const after = workerVersions('org_vaw_order', 'w');
  await new Promise((r) => setImmediate(r));
  b.releaseOldest();                             // only the older walk's LIST answers
  await before;
  expect(workerVersions('org_vaw_order', 'w')).toBe(after);   // the newer walk is still in flight, still shared
  b.release();
  expect((await after)?.active).toBe(B);
  expect(b.walks).toBe(2);
});

test('a write in one org leaves another org\'s walk shared', async () => {
  const b = bucket();
  __setWorkerStoreForTests(b.client);
  const mine = workerVersions('org_vaw_a', 'w');
  const theirs = workerVersions('org_vaw_b', 'w');
  forgetWorkerList('org_vaw_a');
  expect(workerVersions('org_vaw_b', 'w')).toBe(theirs);
  const mineAgain = workerVersions('org_vaw_a', 'w');
  expect(mineAgain).not.toBe(mine);
  await new Promise((r) => setImmediate(r));
  b.release();
  await Promise.all([mine, theirs, mineAgain]);
});
