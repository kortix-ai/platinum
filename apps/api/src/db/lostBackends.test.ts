// A report outlives a database that cannot answer: it is the only thing that
// will ever end a backend left idle in a transaction (db/lostBackends.ts).
import { expect, mock, test } from 'bun:test';

let failing = 0;
let calls = 0;
mock.module('./client', () => ({
  dbControl: {
    execute: async () => {
      calls++;
      if (failing-- > 0) throw new Error('the database cannot answer');
      return [];
    },
  },
}));
mock.module('../config', () => ({ cfgBool: () => true, K: { DB_END_LOST_BACKENDS: 'db.end_lost_backends' } }));

const { LOST_TRIES, noteLostBackend, sayTally, setLostRetryMs } = await import('./lostBackends');
setLostRetryMs(1);

async function settled(want: number) {
  for (let i = 0; i < 400 && calls < want; i++) await new Promise((r) => setTimeout(r, 5));
  await new Promise((r) => setTimeout(r, 40));
}

test('a failed pass is retried until the report lands', async () => {
  calls = 0; failing = 2;
  noteLostBackend(101, 'app');
  await settled(3);
  expect(calls).toBe(3);
});

test('a report that keeps failing stops, and the next one still runs', async () => {
  calls = 0; failing = 1_000;
  noteLostBackend(102, 'app');
  await settled(LOST_TRIES);
  expect(calls).toBe(LOST_TRIES);
  calls = 0; failing = 0;
  noteLostBackend(103, 'app');
  await settled(1);
  expect(calls).toBe(1);
});

test('no pid, no pass', async () => {
  calls = 0;
  noteLostBackend(null, 'app');
  noteLostBackend(0, 'app');
  await new Promise((r) => setTimeout(r, 30));
  expect(calls).toBe(0);
});

test('reports that find nothing are counted, and said at most once a minute', async () => {
  const later = (s: number) => Date.now() + s * 1000;
  sayTally(later(600)); // what the tests above left
  failing = 0;
  noteLostBackend(301, 'a', 'warm-up');
  noteLostBackend(302, 'a', 'nothing');
  noteLostBackend(303, 'a', 'nothing');
  expect(sayTally(later(5))).toBeNull();
  const line = sayTally(later(61));
  expect(line).toContain('3 socket(s) lost in 61 s (2 nothing, 1 warm-up)');
  expect(line).toContain('0 backend(s) still on the server, 0 ended');
  expect(sayTally(later(122))).toBeNull(); // nothing since
});
