// The round-trip counter counts what the call waits for, not how fast the machine answers.
import { expect } from 'bun:test';
import { dbTest, intPg } from './integration';
import { roundTrips } from './roundTrips';

dbTest('a slow statement beside a fast branch adds no round trip; sequential ones each add one', async () => {
  const pg = intPg(4);
  try {
    const slowThenOne = async () => { await pg`SELECT pg_sleep(0.03)`; await pg`SELECT 1`; };
    const two = async () => { await pg`SELECT 2`; await pg`SELECT 3`; };
    expect((await roundTrips(() => Promise.all([slowThenOne(), two()]))).rt).toBe(2);
    expect((await roundTrips(async () => { await two(); await two(); })).rt).toBe(4);
  } finally { await pg.end(); }
});

dbTest('opening a connection is not a statement of the call', async () => {
  const pg = intPg(1);
  try {
    const { rt, stmts } = await roundTrips(async () => { await pg`SELECT 1`; });
    expect([rt, stmts.map((s) => s.sql)]).toEqual([1, ['SELECT 1']]);
  } finally { await pg.end(); }
});

dbTest('a statement that waits for a held one\'s caller still answers', async () => {
  const pg = intPg(1);
  try {
    // One connection: the second statement gets it only after the transaction ends.
    const { result } = await roundTrips(() => Promise.all([pg.begin(async (tx) => { await tx`SELECT 1`; return 'tx'; }), pg`SELECT 2 AS n`]));
    expect([result[0], result[1][0]!.n]).toEqual(['tx', 2]);
  } finally { await pg.end(); }
});
