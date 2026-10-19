// A build must not be sent to a host we have already cordoned.
//
// PROD 2026-08-06: node-4 was cordoned at 13:35:39 because its /dev had decayed
// to 10 entries (podman had lost /dev/null). A template build was queued to that
// exact host at 13:37:43 — TWO MINUTES LATER — while .121 and .125 sat healthy
// and uncordoned. It produced no output for 45 minutes and was terminalized to
// failed, which is a customer's build lost to a machine we already knew was sick.
//
// pickHealthyBuildHost had no cordon filter at all. That is the same blind spot
// scheduleOnHost() had for sandbox placement, fixed earlier the same day: a
// cordon that only some placement paths honour is not a cordon.
//
// PREFERENCE, NOT EXCLUSION — deliberately. Ordering cordoned hosts last fixes
// the observed bug (never pick a sick host while a healthy one exists) without
// inventing a new failure mode where a fleet-wide cordon makes every build 503.
// This path is already deliberately reluctant to fail the caller: it has a
// two-tier heartbeat tolerance for exactly that reason, because 6 hard 503s in
// 14 days were read by Kortix as "Platinum runs out of build capacity" when it
// was a liveness window failing closed.

//
// Runs the REAL pickHealthyBuildHost. This file used to assert against a copy of
// its SQL; that copy went stale the day the pick learned to read build load
// (2026-10-18, buildPlacement.ts), which is the reason not to keep one. Every
// other ready host is parked for the duration, so a pick can only be one of
// these two.

import { expect, beforeAll, afterAll, beforeEach, describe } from 'bun:test';
import type postgres from 'postgres';
import { dbTest, DB_READY, intPg } from './test/integration';
import { pickHealthyBuildHost, BUILD_HOST_FRESH_S, BUILD_HOST_TOLERANCE_S } from './api/templates';
import { resetBuildReservations } from './buildPlacement';

let pg: ReturnType<typeof postgres> | null = null;
let parked: string[] = [];
const HEALTHY = 'host_bhc_healthy';
const CORDONED = 'host_bhc_cordoned';

const pick = async () => (await pickHealthyBuildHost(null))?.id ?? null;

async function host(id: string, opts: { cordoned?: boolean; hbAgeSec?: number } = {}) {
  const md = pg!.json(opts.cordoned
    ? { cordoned: 'true', cordonReason: 'host_reset' }
    : {} as any);
  await pg!`
    INSERT INTO hosts (id, region, zone, public_ip, state, pool, cpu_total, ram_total_mb, disk_total_gb,
                       last_heartbeat, created_at, metadata)
    VALUES (${id}, 'test-dc', 'tz', ${'203.0.113.' + (id === HEALTHY ? '97' : '98')}, 'ready', 'general',
            8, 16384, 1000, now() - ${`${opts.hbAgeSec ?? 0} seconds`}::interval, now(), ${md})
    ON CONFLICT (id) DO UPDATE
      SET state = 'ready', pool = 'general',
          last_heartbeat = now() - ${`${opts.hbAgeSec ?? 0} seconds`}::interval,
          metadata = ${md}`;
}

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg(4);
  parked = ((await pg`UPDATE hosts SET state = 'lost'
                       WHERE state = 'ready' AND id NOT IN (${HEALTHY}, ${CORDONED}) RETURNING id`) as any[]).map((r) => r.id);
});
afterAll(async () => {
  if (!pg) return;
  await pg`DELETE FROM hosts WHERE id IN (${HEALTHY}, ${CORDONED})`;
  if (parked.length) await pg`UPDATE hosts SET state = 'ready' WHERE id = ANY(${parked})`;
  await pg.end();
});
// Each pick reserves a build on the host it chose; these cases are about the
// cordon and liveness keys alone, so start each one with no load anywhere.
beforeEach(() => resetBuildReservations());

describe('build placement and the cordon', () => {
  dbTest('THE INCIDENT: a healthy host is chosen over a cordoned one', async () => {
    // The cordoned host is given the FRESHER heartbeat on purpose — under the
    // old `ORDER BY last_heartbeat DESC` that is exactly what made it win.
    await host(CORDONED, { cordoned: true, hbAgeSec: 0 });
    await host(HEALTHY, { hbAgeSec: 5 });
    expect(await pick()).toBe(HEALTHY);
  });

  dbTest('a cordoned host is still usable when it is the ONLY one', async () => {
    // Preference, not exclusion: a fleet-wide cordon must not turn every build
    // into a 503. Better a build on a suspect host than no builds at all.
    await pg!`DELETE FROM hosts WHERE id = ${HEALTHY}`;
    await host(CORDONED, { cordoned: true });
    expect(await pick()).toBe(CORDONED);
  });

  dbTest('among two healthy hosts the freshest heartbeat still wins', async () => {
    // The original ordering must survive underneath the cordon preference.
    await host(CORDONED, { hbAgeSec: 30 });   // not cordoned here
    await host(HEALTHY, { hbAgeSec: 1 });
    expect(await pick()).toBe(HEALTHY);
  });

  dbTest('among two CORDONED hosts the freshest still wins', async () => {
    await host(CORDONED, { cordoned: true, hbAgeSec: 1 });
    await host(HEALTHY, { cordoned: true, hbAgeSec: 30 });
    expect(await pick()).toBe(CORDONED);
  });

  dbTest('the heartbeat window still excludes a silent host entirely', async () => {
    // The cordon preference must not accidentally resurrect a host that the
    // liveness tier already ruled out.
    await pg!`DELETE FROM hosts WHERE id IN (${HEALTHY}, ${CORDONED})`;
    // Past the tolerance tier: no host at all.
    await host(HEALTHY, { hbAgeSec: BUILD_HOST_TOLERANCE_S + 60 });
    expect(await pick()).toBeNull();
    // …and inside it (stale, not fresh) the tolerance tier still rescues it.
    await host(HEALTHY, { hbAgeSec: BUILD_HOST_FRESH_S + 30 });
    expect(await pick()).toBe(HEALTHY);
  });
});
