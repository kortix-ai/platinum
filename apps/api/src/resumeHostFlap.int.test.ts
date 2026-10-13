// A stopped box refused for a STALE guest-IP reservation is re-placed onto another
// host each retry; when the reservation is leaked (no live neighbour holds it) the
// box walks the fleet — prod 2026-10-13, boxes 30+ hops across all 5 hosts, process
// killed each hop. resumeHostHops is the bounce signal the /start and /resume flap
// guards read (api/sandboxes.ts). These pin it and the cap knob.
import { afterAll, beforeAll, beforeEach, describe, expect } from 'bun:test';
import type postgres from 'postgres';
import { dbTest, DB_READY, intPg } from './test/integration';
import { makeHost, makeHostCommand } from './test/factories';
import { db } from './db/client';
import { resumeHostHops, resumeFlapHostCap } from './scheduler';
import { setConfig, resetConfig, K } from './config';

let pg: ReturnType<typeof postgres> | null = null;
const HOSTS = ['host_rhf_a', 'host_rhf_b', 'host_rhf_c'];
const BOX = 'sbx_rhf_box';
const OTHER = 'sbx_rhf_other';
const PREFIX = 'cmd_rhf_';

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg();
  for (const h of HOSTS) {
    await pg`DELETE FROM host_commands WHERE host_id = ${h}`;
    await pg`DELETE FROM hosts WHERE id = ${h}`;
    await makeHost(pg, { id: h, state: 'ready' });
  }
});

afterAll(async () => {
  if (!pg) return;
  await pg`DELETE FROM host_commands WHERE id LIKE ${PREFIX + '%'}`;
  for (const h of HOSTS) await pg`DELETE FROM hosts WHERE id = ${h}`;
  await pg.end();
});

beforeEach(async () => {
  if (pg) await pg`DELETE FROM host_commands WHERE id LIKE ${PREFIX + '%'}`;
});

let n = 0;
const startCmd = (hostId: string, sandboxId: string, opts: { op?: string; createdAt?: Date } = {}) =>
  makeHostCommand(pg!, { hostId, sandboxId }, {
    id: `${PREFIX}${++n}`, op: opts.op ?? 'sandbox.start', status: 'done', createdAt: opts.createdAt,
  });

describe('resumeHostHops', () => {
  dbTest('counts DISTINCT hosts this box started on in the window; ignores other ops/boxes', async () => {
    await startCmd(HOSTS[0], BOX);
    await startCmd(HOSTS[0], BOX);                       // same host — still one
    await startCmd(HOSTS[1], BOX);
    await startCmd(HOSTS[2], BOX);
    await startCmd(HOSTS[0], BOX, { op: 'sandbox.stop' }); // a different op
    await startCmd(HOSTS[1], OTHER);                       // a different box
    expect(await resumeHostHops(db, BOX)).toBe(3);
    expect(await resumeHostHops(db, OTHER)).toBe(1);
  });

  dbTest('a start outside the 10-minute window does not count', async () => {
    await startCmd(HOSTS[0], BOX, { createdAt: new Date(Date.now() - 20 * 60 * 1000) });
    expect(await resumeHostHops(db, BOX)).toBe(0);
  });
});

describe('resume_flap_host_cap (the guard knob)', () => {
  dbTest('defaults to 3; the guard trips at/above it; live-tunable', async () => {
    expect(resumeFlapHostCap()).toBe(3);

    // Two hops: below the cap, the box is still allowed to relocate once more.
    await startCmd(HOSTS[0], BOX);
    await startCmd(HOSTS[1], BOX);
    expect(await resumeHostHops(db, BOX)).toBe(2);
    expect((await resumeHostHops(db, BOX)) >= resumeFlapHostCap()).toBe(false);

    // Third distinct host: at the cap, a further stale-IP relocate is held.
    await startCmd(HOSTS[2], BOX);
    expect(await resumeHostHops(db, BOX)).toBe(3);
    expect((await resumeHostHops(db, BOX)) >= resumeFlapHostCap()).toBe(true);

    // Live-tunable: raise the cap and the same box no longer trips the guard.
    try {
      await setConfig(K.RESUME_FLAP_HOST_CAP, 10, 'resumeHostFlap.int');
      expect(resumeFlapHostCap()).toBe(10);
      expect((await resumeHostHops(db, BOX)) >= resumeFlapHostCap()).toBe(false);
    } finally {
      await resetConfig(K.RESUME_FLAP_HOST_CAP, 'resumeHostFlap.int');
    }
    expect(resumeFlapHostCap()).toBe(3);
  });
});
