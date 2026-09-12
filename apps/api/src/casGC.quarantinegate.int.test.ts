// The gate's QUERY half: which hosts the sweep asks about, and whether the
// capability can fall. The policy it feeds is covered purely in
// casGC.quarantinegate.test.ts; what needs a real database is the SQL — the
// state filter, and that cas_trash_v is a column that can go back down.
//
// Every assertion here is about rows this suite created, so it holds whatever
// else the database contains (see test/integration.ts: no test reads ambient
// rows). "The gate opens" cannot be asserted that way — an unrelated stale host
// would fail it — so that case lives in the pure suite.
import { expect, beforeAll, afterAll, describe } from 'bun:test';
import type postgres from 'postgres';
import { dbTest, intPg, DB_READY } from './test/integration';
import { makeHost } from './test/factories';
import { fleetCanReadQuarantine, CAS_TRASH_WIRE_VERSION } from './casGC';

let pg: ReturnType<typeof postgres> | null = null;
const hostIds: string[] = [];

/** A host in `state` advertising quarantine-reader version `v`. */
async function host(state: string, v: number): Promise<string> {
  const id = await makeHost(pg!, { state });
  hostIds.push(id);
  await pg!`UPDATE hosts SET cas_trash_v = ${v} WHERE id = ${id}`;
  return id;
}

beforeAll(async () => { if (DB_READY) pg = intPg(); });
afterAll(async () => {
  if (!pg) return;
  if (hostIds.length) await pg`DELETE FROM hosts WHERE id = ANY(${hostIds})`;
  await pg.end();
});

describe('quarantine gate (SQL)', () => {
  dbTest('a ready host that cannot read the trash closes the gate and is named', async () => {
    const lagging = await host('ready', 0);
    const g = await fleetCanReadQuarantine();
    expect(g.ok).toBe(false);
    expect(g.reason).toContain(lagging);
  });

  dbTest('the capability can FALL — a rolled-back host reappears in the reason', async () => {
    const h = await host('ready', CAS_TRASH_WIRE_VERSION);
    expect((await fleetCanReadQuarantine()).reason ?? '').not.toContain(h);
    // An agent without the fallback sends no casTrashV and the heartbeat
    // handler writes 0. If this value could only climb, the sweep would keep
    // moving chunks out from under a host that stopped being able to find them.
    await pg!`UPDATE hosts SET cas_trash_v = 0 WHERE id = ${h}`;
    expect((await fleetCanReadQuarantine()).reason ?? '').toContain(h);
  });

  dbTest('a lost or gone host is not asked, and cannot wedge the sweep', async () => {
    // Waiting on a machine that is not answering would hold the GC behind a
    // dead box indefinitely, and a sweep that silently never runs is this
    // module's oldest failure mode.
    const dead = [await host('lost', 0), await host('gone', 0)];
    const reason = (await fleetCanReadQuarantine()).reason ?? '';
    for (const id of dead) expect(reason).not.toContain(id);
  });
});

describe('states that can become active later', () => {
  // The failure this closes: a host sits out the gate at v0 because its state
  // was not counted, an operator flips it to ready, and it is immediately asked
  // to materialize something whose chunks moved while nobody was counting it.
  for (const state of ['quarantined', 'verifying'] as const) {
    dbTest(`a v0 ${state} host is NOT silently ignored`, async () => {
      const h = await host(state, 0);
      const g = await fleetCanReadQuarantine();
      expect(g.ok).toBe(false);
      expect(g.reason).toContain(h);
    });
  }

  dbTest('an installing host is ignored — it has no agent yet to ask', async () => {
    // Counting it would gate the sweep on every install in progress. It reaches
    // `verifying` (gated above) before it can serve anything.
    const h = await host('installing', 0);
    expect((await fleetCanReadQuarantine()).reason ?? '').not.toContain(h);
  });
});
