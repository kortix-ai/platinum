// A /start restore re-homes an archived box to its ORIGINAL host. That is right
// for a single restore (local snap, same CPU family) but a batch archived off one
// host all re-homes to it and serializes behind its 2-wide heavyOpsGate — prod
// 2026-10-13: 18 unarchives on one host, ~9-min tail, peers idle. The /start path
// spills the overflow to the scheduler when the home host already holds
// unarchive_home_spill_max in-flight unarchives. These pin that signal and knob.
import { afterAll, beforeAll, beforeEach, describe, expect } from 'bun:test';
import type postgres from 'postgres';
import { dbTest, DB_READY, intPg } from './test/integration';
import { makeHost, makeHostCommand } from './test/factories';
import { db } from './db/client';
import { hostInflightUnarchiveCount, unarchiveHomeSpillMax } from './scheduler';
import { setConfig, resetConfig, K } from './config';

let pg: ReturnType<typeof postgres> | null = null;
const HOST = 'host_uhs_a';
const OTHER = 'host_uhs_b';
const PREFIX = 'cmd_uhs_';

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg();
  for (const h of [HOST, OTHER]) {
    await pg`DELETE FROM host_commands WHERE host_id = ${h}`;
    await pg`DELETE FROM hosts WHERE id = ${h}`;
    await makeHost(pg, { id: h, state: 'ready' });
  }
});

afterAll(async () => {
  if (!pg) return;
  await pg`DELETE FROM host_commands WHERE id LIKE ${PREFIX + '%'}`;
  for (const h of [HOST, OTHER]) await pg`DELETE FROM hosts WHERE id = ${h}`;
  await pg.end();
});

beforeEach(async () => {
  if (pg) await pg`DELETE FROM host_commands WHERE id LIKE ${PREFIX + '%'}`;
});

let n = 0;
const cmd = (hostId: string, op: string, status: string) =>
  makeHostCommand(pg!, { hostId }, { id: `${PREFIX}${++n}`, op, status });

describe('hostInflightUnarchiveCount', () => {
  dbTest('counts this host\'s pending and in-flight unarchives only', async () => {
    await cmd(HOST, 'sandbox.unarchive', 'pending');
    await cmd(HOST, 'sandbox.unarchive', 'in_progress');
    await cmd(HOST, 'sandbox.unarchive', 'done');       // finished — the heavyOps slot is free
    await cmd(HOST, 'sandbox.unarchive', 'failed');      // finished
    await cmd(HOST, 'sandbox.archive', 'pending');       // a different op (it has its OWN cap)
    await cmd(OTHER, 'sandbox.unarchive', 'pending');    // a different host
    expect(await hostInflightUnarchiveCount(db, HOST)).toBe(2);
    expect(await hostInflightUnarchiveCount(db, OTHER)).toBe(1);
  });

  dbTest('a host with nothing queued reads zero', async () => {
    expect(await hostInflightUnarchiveCount(db, HOST)).toBe(0);
  });
});

describe('unarchive_home_spill_max (the spill knob)', () => {
  dbTest('defaults to 3; the spill fires only at or above it; live-tunable', async () => {
    expect(unarchiveHomeSpillMax()).toBe(3);

    // Two in-flight: below the default 3, a restore still prefers the home host.
    await cmd(HOST, 'sandbox.unarchive', 'in_progress');
    await cmd(HOST, 'sandbox.unarchive', 'in_progress');
    expect(await hostInflightUnarchiveCount(db, HOST)).toBe(2);
    expect((await hostInflightUnarchiveCount(db, HOST)) >= unarchiveHomeSpillMax()).toBe(false);

    // Third in-flight: at the max, the next restore spills to a peer.
    await cmd(HOST, 'sandbox.unarchive', 'in_progress');
    expect(await hostInflightUnarchiveCount(db, HOST)).toBe(3);
    expect((await hostInflightUnarchiveCount(db, HOST)) >= unarchiveHomeSpillMax()).toBe(true);

    // Live-tunable like ram_alloc_ratio: raise it and the same depth no longer spills.
    try {
      await setConfig(K.UNARCHIVE_HOME_SPILL_MAX, 10, 'unarchiveHomeSpill.int');
      expect(unarchiveHomeSpillMax()).toBe(10);
      expect((await hostInflightUnarchiveCount(db, HOST)) >= unarchiveHomeSpillMax()).toBe(false);
    } finally {
      await resetConfig(K.UNARCHIVE_HOME_SPILL_MAX, 'unarchiveHomeSpill.int');
    }
    expect(unarchiveHomeSpillMax()).toBe(3);
  });
});
